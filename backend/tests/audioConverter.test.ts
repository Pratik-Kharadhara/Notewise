import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  convertToWav,
  isWavFile,
  resolveFfmpegPaths,
} from '../src/services/audioConverter';
import { db } from '../src/db';
import { jobOrchestrator } from '../src/services/jobOrchestrator';

const execFileAsync = promisify(execFile);

describe('AudioConverter & FFmpeg Enforcement', () => {
  let tmpDir: string;
  let ffmpegPath: string;
  let ffprobePath: string;
  const createdFiles: string[] = [];

  before(() => {
    const resolved = resolveFfmpegPaths();
    ffmpegPath = resolved.ffmpegPath;
    ffprobePath = resolved.ffprobePath;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notewise-ffmpeg-test-'));
  });

  after(() => {
    for (const f of createdFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  async function synthesizeAudio(filename: string, extraArgs: string[]): Promise<string> {
    const outPath = path.join(tmpDir, filename);
    await execFileAsync(ffmpegPath, [
      '-y',
      '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=1',
      '-ar', '44100',
      '-ac', '2',
      ...extraArgs,
      outPath,
    ]);
    return outPath;
  }

  async function probeStream(filePath: string) {
    const { stdout } = await execFileAsync(ffprobePath, [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,sample_rate,channels',
      '-of', 'json',
      filePath,
    ]);
    const parsed = JSON.parse(stdout);
    return parsed.streams[0];
  }

  it('resolves valid ffmpeg and ffprobe binaries', () => {
    assert.ok(fs.existsSync(ffmpegPath), 'ffmpeg binary should exist');
    assert.ok(fs.existsSync(ffprobePath), 'ffprobe binary should exist');
  });

  it('converts MP3 to 16kHz mono pcm_s16le WAV', async () => {
    const mp3Path = await synthesizeAudio('sample.mp3', ['-c:a', 'libmp3lame']);
    const wavPath = await convertToWav(mp3Path);
    createdFiles.push(wavPath);

    assert.notEqual(wavPath, mp3Path);
    assert.equal(path.extname(wavPath).toLowerCase(), '.wav');
    assert.equal(isWavFile(wavPath), true);

    const stream = await probeStream(wavPath);
    assert.equal(stream.codec_name, 'pcm_s16le');
    assert.equal(Number(stream.sample_rate), 16000);
    assert.equal(Number(stream.channels), 1);
  });

  it('converts M4A to 16kHz mono pcm_s16le WAV', async () => {
    const m4aPath = await synthesizeAudio('sample.m4a', ['-c:a', 'aac']);
    const wavPath = await convertToWav(m4aPath);
    createdFiles.push(wavPath);

    assert.notEqual(wavPath, m4aPath);
    assert.equal(isWavFile(wavPath), true);

    const stream = await probeStream(wavPath);
    assert.equal(stream.codec_name, 'pcm_s16le');
    assert.equal(Number(stream.sample_rate), 16000);
    assert.equal(Number(stream.channels), 1);
  });

  it('passes through a valid .wav file untouched', async () => {
    const wavInput = await synthesizeAudio('already.wav', ['-c:a', 'pcm_s16le']);
    const result = await convertToWav(wavInput);
    assert.equal(result, wavInput);
  });

  it('rejects corrupt non-WAV audio instead of silently passing through', async () => {
    const corruptPath = path.join(tmpDir, 'corrupt.mp3');
    fs.writeFileSync(corruptPath, Buffer.from('NOT_A_VALID_AUDIO_FILE_BYTES'));

    await assert.rejects(
      () => convertToWav(corruptPath),
      /FFmpeg WAV conversion failed/
    );
  });

  it('rejects missing input paths explicitly', async () => {
    await assert.rejects(
      () => convertToWav(path.join(tmpDir, 'does-not-exist.mp3')),
      /Input audio file does not exist/
    );
  });

  it('marks job as failed in JobOrchestrator when FFmpeg conversion fails', async () => {
    const corruptPath = path.join(tmpDir, 'bad-lecture.m4a');
    fs.writeFileSync(corruptPath, Buffer.from('CORRUPT_M4A_PAYLOAD'));

    const recId = `test-rec-${Date.now()}`;
    const jobId = `test-job-${Date.now()}`;

    await db.createRecording({
      id: recId,
      session_id: 'test-session',
      original_filename: 'bad-lecture.m4a',
      raw_audio_path: corruptPath,
      cleaned_audio_path: null,
      title: 'Bad Lecture',
    });

    await db.createJob({
      id: jobId,
      recording_id: recId,
      status: 'queued',
    });

    await jobOrchestrator.processJob(jobId);

    // Wait briefly for setImmediate pipeline to hit FFmpeg rejection and update job
    let finalJob = await db.getJob(jobId);
    for (let i = 0; i < 20 && finalJob?.status !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      finalJob = await db.getJob(jobId);
    }

    assert.equal(finalJob?.status, 'failed');
    assert.equal(finalJob?.stage, 'failed');
    assert.match(finalJob?.error_message || '', /FFmpeg WAV conversion failed/);

    await db.deleteRecording(recId);
  });
});
