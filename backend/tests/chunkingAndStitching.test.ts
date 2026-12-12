import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  chunkAudio,
  computeChunkBoundaries,
  parseSilenceEnds,
  probeAudioDuration,
  resolveFfmpegPaths,
} from '../src/services/audioConverter';
import { stitchChunkTranscriptions } from '../src/services/whisperService';
import { DatabaseStore } from '../src/db';
import { JobOrchestrator } from '../src/services/jobOrchestrator';
import { LLMService } from '../src/services/llmService';

const execFileAsync = promisify(execFile);
const MAX_AUDIO_SERVICE_CHUNK_BYTES = 100 * 1024 * 1024;

describe('ISSUE 1: Silence-Based Chunking & Timestamp Stitching', () => {
  let tmpDir: string;
  let chunksRootDir: string;
  let ffmpegPath: string;

  before(() => {
    ffmpegPath = resolveFfmpegPaths().ffmpegPath;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notewise-chunk-test-'));
    chunksRootDir = path.join(tmpDir, 'chunks');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses FFmpeg silencedetect silence_end timestamps and selects boundaries in [270s, 330s]', () => {
    const stderr = [
      '[silencedetect @ 000001] silence_start: 120.1',
      '[silencedetect @ 000001] silence_end: 120.9 | silence_duration: 0.8',
      '[silencedetect @ 000001] silence_end: 280.2 | silence_duration: 0.6',
      '[silencedetect @ 000001] silence_end: 296.5 | silence_duration: 0.7',
      '[silencedetect @ 000001] silence_end: 640.0 | silence_duration: 0.9',
    ].join('\n');

    const ends = parseSilenceEnds(stderr);
    assert.deepEqual(ends, [120.9, 280.2, 296.5, 640]);

    // 700s audio: first mark ~300s picks 296.5 (closest in [270,330]);
    // second mark ~596.5s has no silence in [566.5, 626.5] so cuts at 596.5s.
    const boundaries = computeChunkBoundaries(700, ends, 300, 30, 30);
    assert.equal(boundaries.length, 3);
    assert.deepEqual(boundaries[0], { startTime: 0, endTime: 296.5 });
    assert.deepEqual(boundaries[1], { startTime: 296.5, endTime: 596.5 });
    assert.deepEqual(boundaries[2], { startTime: 596.5, endTime: 700 });
  });

  it('merges a short final remainder (< 30s) into the previous chunk', () => {
    const boundaries = computeChunkBoundaries(615, [298.0, 599.0], 300, 30, 30);
    assert.equal(boundaries.length, 2);
    assert.deepEqual(boundaries[0], { startTime: 0, endTime: 298.0 });
    assert.deepEqual(boundaries[1], { startTime: 298.0, endTime: 615 });
  });

  it('returns a single chunk untouched when duration <= 300s', async () => {
    const shortWav = path.join(tmpDir, 'short-5s.wav');
    await execFileAsync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
      '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', shortWav,
    ]);

    const probed = await probeAudioDuration(shortWav);
    assert.ok(Math.abs(probed - 5) < 0.1);

    const chunks = await chunkAudio(shortWav, {
      jobId: 'short-job',
      outputRootDir: chunksRootDir,
    });
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].index, 0);
    assert.equal(chunks[0].filePath, shortWav);
    assert.equal(chunks[0].startTime, 0);
    assert.ok(chunks[0].duration > 4.9 && chunks[0].duration <= 5.1);
  });

  it('stitches chunk transcripts with offset timestamps, formatted clock labels, non-overlapping order, and sequential IDs', () => {
    const stitched = stitchChunkTranscriptions([
      {
        chunk: { index: 1, startTime: 300, duration: 300 },
        result: {
          fullText: 'Second part discusses paging.',
          wordCount: 4,
          segments: [
            // First segment at 0 relative to chunk 1 touches end of chunk 0
            { id: 'seg-1', start: 0, end: 12.5, timestamp: '00:00', speaker: 'Lecturer', text: 'Second part discusses paging.' },
          ],
        },
      },
      {
        chunk: { index: 0, startTime: 0, duration: 300 },
        result: {
          fullText: 'First part introduces memory.',
          wordCount: 4,
          segments: [
            { id: 'seg-1', start: 0, end: 10, timestamp: '00:00', speaker: 'Lecturer', text: 'First part' },
            { id: 'seg-2', start: 10, end: 302, timestamp: '00:10', speaker: 'Lecturer', text: 'introduces memory.' },
          ],
        },
      },
      {
        chunk: { index: 12, startTime: 3600, duration: 300 },
        result: {
          fullText: 'Over one hour mark.',
          wordCount: 4,
          segments: [
            { id: 'seg-1', start: 65, end: 72, timestamp: '01:05', speaker: 'Lecturer', text: 'Over one hour mark.' },
          ],
        },
      },
    ]);

    assert.equal(stitched.segments.length, 4);
    assert.deepEqual(
      stitched.segments.map((s) => s.id),
      ['seg-1', 'seg-2', 'seg-3', 'seg-4']
    );
    // Chunk 1 seg-3 cannot start before Chunk 0 seg-2 end (302s)
    assert.equal(stitched.segments[2].start, 302);
    assert.equal(stitched.segments[2].end, 312.5);
    assert.equal(stitched.segments[2].timestamp, '05:02');
    // Chunk 12 over 1 hour formats HH:MM:SS
    assert.equal(stitched.segments[3].start, 3665);
    assert.equal(stitched.segments[3].timestamp, '01:01:05');

    for (let i = 1; i < stitched.segments.length; i++) {
      assert.ok(
        stitched.segments[i].start >= stitched.segments[i - 1].end,
        `Segment ${i} overlaps previous segment`
      );
    }

    assert.equal(
      stitched.fullText,
      'First part introduces memory. Second part discusses paging. Over one hour mark.'
    );
    assert.equal(stitched.wordCount, 12);
  });

  it('chunks a 75-minute synthetic lavfi lecture WAV into ~15 WAV files each < 100 MB with continuous timestamps', async () => {
    const longWav = path.join(tmpDir, 'synthetic-75min.wav');
    // 4500s (75 min) 16kHz mono sine wave with periodic 1s silences every 300s around 296-297s
    await execFileAsync(
      ffmpegPath,
      [
        '-y',
        '-f', 'lavfi',
        '-i', 'sine=frequency=440:sample_rate=16000:duration=4500',
        '-af', "volume=enable='between(mod(t,300),296,297)':volume=0",
        '-ac', '1',
        '-c:a', 'pcm_s16le',
        longWav,
      ],
      { maxBuffer: 16 * 1024 * 1024 }
    );

    const chunks = await chunkAudio(longWav, {
      jobId: 'long-75min-job',
      outputRootDir: chunksRootDir,
    });

    assert.ok(chunks.length >= 14 && chunks.length <= 16, `Expected ~15 chunks, got ${chunks.length}`);
    let coveredDuration = 0;

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      assert.equal(c.index, i);
      assert.ok(fs.existsSync(c.filePath), `Chunk ${i} missing on disk`);
      const stat = fs.statSync(c.filePath);
      assert.ok(stat.size > 44, `Chunk ${i} is empty`);
      assert.ok(
        stat.size < MAX_AUDIO_SERVICE_CHUNK_BYTES,
        `Chunk ${i} exceeds 100MB limit (${stat.size} bytes)`
      );
      if (i > 0) {
        assert.ok(
          Math.abs(c.startTime - (chunks[i - 1].startTime + chunks[i - 1].duration)) < 0.01,
          `Chunk ${i} startTime ${c.startTime} is discontinuous`
        );
      }
      coveredDuration += c.duration;
    }

    assert.ok(Math.abs(coveredDuration - 4500) < 1.0, `Total covered duration=${coveredDuration}`);
  });

  it('wires multi-chunk clean + stitch + finally cleanup in JobOrchestrator (success and failure)', async () => {
    const twelveSecWav = path.join(tmpDir, 'orch-multi.wav');
    await execFileAsync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=12',
      '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', twelveSecWav,
    ]);

    const store = new DatabaseStore();
    await store.createRecording({
      id: 'rec-multi-1',
      session_id: 's1',
      original_filename: 'orch-multi.wav',
      raw_audio_path: twelveSecWav,
      cleaned_audio_path: null,
      title: 'Multi Chunk Test',
    });
    await store.createJob({ id: 'job-multi-1', recording_id: 'rec-multi-1', status: 'queued' });

    const seenTranscribeFiles: string[] = [];
    const seenCleanTags: string[] = [];
    const perChunkCleanPaths: string[] = [];

    const orchestrator = new JobOrchestrator(new LLMService(''), store, {
      chunkAudio: (fp, jId) =>
        chunkAudio(fp, {
          jobId: jId,
          targetDurationSec: 5,
          windowRadiusSec: 1,
          minRemainderSec: 2,
          outputRootDir: chunksRootDir,
        }),
      audioClient: {
        async cleanAudio(inputPath, tag) {
          seenCleanTags.push(tag);
          const cleanedCopy = path.join(tmpDir, `cleaned-${tag}.wav`);
          fs.copyFileSync(inputPath, cleanedCopy);
          perChunkCleanPaths.push(cleanedCopy);
          return cleanedCopy;
        },
      },
      whisperService: {
        async transcribe(audioPath) {
          seenTranscribeFiles.push(audioPath);
          const idx = seenTranscribeFiles.length;
          return {
            fullText: `Chunk ${idx} speech`,
            wordCount: 3,
            segments: [{ id: 'seg-1', start: 0, end: 2, timestamp: '00:00', speaker: 'Lecturer', text: `Chunk ${idx} speech` }],
          };
        },
      },
    });

    await orchestrator.processJob('job-multi-1');
    let job = await store.getJob('job-multi-1');
    for (let i = 0; i < 60 && (job?.status === 'queued' || job?.status === 'processing'); i++) {
      await new Promise((r) => setTimeout(r, 30));
      job = await store.getJob('job-multi-1');
    }

    assert.equal(job?.status, 'done');
    assert.ok(seenCleanTags.length >= 2, 'Expected multiple chunks cleaned');
    assert.equal(seenTranscribeFiles.length, seenCleanTags.length);

    // Temp chunk dir and per-chunk cleaned temp files must be cleaned up in finally
    assert.equal(fs.existsSync(path.join(chunksRootDir, 'job-multi-1')), false);
    for (const p of perChunkCleanPaths) {
      assert.equal(fs.existsSync(p), false, `Expected temp cleaned chunk ${p} to be removed`);
    }

    // Concatenated durable cleaned_audio_path exists and stitched transcript has offset timestamps
    const rec = await store.getRecording('rec-multi-1');
    assert.ok(rec?.cleaned_audio_path && fs.existsSync(rec.cleaned_audio_path));
    // Clean up durable cleaned file from backend/cleaned after test
    if (rec?.cleaned_audio_path && fs.existsSync(rec.cleaned_audio_path)) {
      fs.unlinkSync(rec.cleaned_audio_path);
    }

    const transcript = await store.getTranscript('job-multi-1');
    assert.ok(transcript);
    assert.equal(transcript.segments.length, seenCleanTags.length);
    assert.ok(transcript.segments[1].start >= 4, `Expected stitched second chunk offset, got ${transcript.segments[1].start}`);
  });
});
