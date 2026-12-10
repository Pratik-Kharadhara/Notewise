import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseStore } from '../src/db';
import { JobOrchestrator } from '../src/services/jobOrchestrator';
import {
  LLMService,
  GenAIClientLike,
  MAX_TRANSCRIPT_WORDS,
  applyTranscriptLengthGuard,
} from '../src/services/llmService';

describe('Transcript 10k-Word Guard, Granular Stage Resume & Async retryJob', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notewise-orch-test-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('2.5: leaves transcripts <= 10,000 words untouched and truncates > 10,000 words cleanly with warning', () => {
    const shortText = 'word '.repeat(500).trim();
    const shortRes = applyTranscriptLengthGuard(shortText);
    assert.equal(shortRes.truncated, false);
    assert.equal(shortRes.warning, null);
    assert.equal(shortRes.wordCount, 500);
    assert.equal(shortRes.text, shortText);

    const longWords = Array.from({ length: MAX_TRANSCRIPT_WORDS + 250 }, (_, i) => `w${i}`);
    const longText = longWords.join(' ');
    const longRes = applyTranscriptLengthGuard(longText);

    assert.equal(longRes.truncated, true);
    assert.equal(longRes.wordCount, MAX_TRANSCRIPT_WORDS + 250);
    assert.equal(longRes.text.split(/\s+/).length, MAX_TRANSCRIPT_WORDS);
    assert.ok(longRes.text.endsWith(`w${MAX_TRANSCRIPT_WORDS - 1}`));
    assert.match(longRes.warning || '', /truncated to 10,000 words/i);
  });

  it('2.5: sends truncated transcript to LLM and persists warning on Job & Transcript', async () => {
    let capturedPrompt = '';
    const client: GenAIClientLike = {
      getGenerativeModel() {
        return {
          async generateContent(prompt: string) {
            capturedPrompt = prompt;
            if (prompt.includes('study-notes assistant')) {
              return {
                response: {
                  text: () =>
                    JSON.stringify({
                      title: 'Long Lecture',
                      summary: 'Summary',
                      key_points: ['Point 1'],
                      definitions: [],
                      examples: [],
                      quick_revision_sheet: ['Rev 1'],
                    }),
                },
              };
            }
            if (prompt.includes('exam preparation tutor')) {
              return {
                response: {
                  text: () => JSON.stringify({ sections: [{ heading: 'S', bullets: ['B'] }] }),
                },
              };
            }
            return {
              response: {
                text: () => JSON.stringify({ title: 'Long Lecture', children: [] }),
              },
            };
          },
        };
      },
    };

    const cleanedPath = path.join(tmpDir, 'long-cleaned.wav');
    fs.writeFileSync(cleanedPath, Buffer.from('RIFF....WAVEfmt ....data....'));

    const longWords = Array.from({ length: MAX_TRANSCRIPT_WORDS + 50 }, (_, i) => `term_${i}`);
    const longTranscript = longWords.join(' ');

    const store = new DatabaseStore();
    await store.createRecording({
      id: 'rec-long-1',
      session_id: 'test-session',
      original_filename: 'long.wav',
      raw_audio_path: cleanedPath,
      cleaned_audio_path: cleanedPath,
      title: 'Long Lecture',
    });
    await store.createJob({ id: 'job-long-1', recording_id: 'rec-long-1', status: 'queued' });

    const orchestrator = new JobOrchestrator(new LLMService(client), store, {
      whisperService: {
        async transcribe() {
          return {
            fullText: longTranscript,
            segments: [{ start: 0, end: 10, text: longTranscript }],
            wordCount: longWords.length,
          };
        },
      },
    });

    await orchestrator.processJob('job-long-1');
    let job = await store.getJob('job-long-1');
    for (let i = 0; i < 40 && job?.status !== 'done'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = await store.getJob('job-long-1');
    }

    assert.equal(job?.status, 'done');
    assert.equal(job?.transcript_truncated, true);
    assert.match(job?.warning || '', /truncated to 10,000 words/i);

    const savedTranscript = await store.getTranscript('job-long-1');
    assert.equal(savedTranscript?.transcript_truncated, true);
    assert.match(savedTranscript?.warning || '', /truncated to 10,000 words/i);

    // Verify the truncated tail words (beyond 10,000) were NOT included in prompt
    assert.equal(capturedPrompt.includes(`term_${MAX_TRANSCRIPT_WORDS}`), false);
    assert.equal(capturedPrompt.includes(`term_${MAX_TRANSCRIPT_WORDS - 1}`), true);
  });

  it('2.2: skips Stage 3 (convertToWav & cleanAudio) on retry when cleaned_audio_path exists on disk', async () => {
    const cleanedPath = path.join(tmpDir, 'already-cleaned.wav');
    fs.writeFileSync(cleanedPath, Buffer.from('RIFF....WAVEfmt ....data....'));

    let convertCalls = 0;
    let cleanCalls = 0;
    let transcribeInput = '';

    const store = new DatabaseStore();
    await store.createRecording({
      id: 'rec-skip-stage3',
      session_id: 'test-session',
      original_filename: 'raw.m4a',
      raw_audio_path: path.join(tmpDir, 'raw.m4a'),
      cleaned_audio_path: cleanedPath,
      title: 'Resume Test',
    });
    await store.createJob({ id: 'job-skip-stage3', recording_id: 'rec-skip-stage3', status: 'failed' });

    const orchestrator = new JobOrchestrator(new LLMService(''), store, {
      convertToWav: async () => {
        convertCalls += 1;
        return cleanedPath;
      },
      audioClient: {
        cleanAudio: async () => {
          cleanCalls += 1;
          return cleanedPath;
        },
      },
      whisperService: {
        transcribe: async (audioPath: string) => {
          transcribeInput = audioPath;
          return {
            fullText: 'Virtual memory divides logical pages from physical frames.',
            segments: [{ start: 0, end: 5, text: 'Virtual memory divides logical pages from physical frames.' }],
            wordCount: 8,
          };
        },
      },
    });

    const retryRes = await orchestrator.retryJob('job-skip-stage3');
    assert.equal(retryRes.status, 'processing');
    assert.equal(retryRes.stage, 'transcription');
    assert.equal(retryRes.progress, 55);

    let job = await store.getJob('job-skip-stage3');
    for (let i = 0; i < 40 && job?.status !== 'done'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = await store.getJob('job-skip-stage3');
    }

    assert.equal(job?.status, 'done');
    assert.equal(convertCalls, 0);
    assert.equal(cleanCalls, 0);
    assert.equal(transcribeInput, cleanedPath);
  });

  it('2.1: retryJob sets status=processing immediately, returns full JobStatusResponse, guards duplicate calls, and executes async', async () => {
    let releaseMindmap!: () => void;
    const mindmapGate = new Promise<void>((resolve) => {
      releaseMindmap = resolve;
    });
    let llmMindmapCalls = 0;

    const client: GenAIClientLike = {
      getGenerativeModel() {
        return {
          async generateContent() {
            llmMindmapCalls += 1;
            await mindmapGate;
            return {
              response: {
                text: () => JSON.stringify({ title: 'Async Retry', children: [] }),
              },
            };
          },
        };
      },
    };

    const store = new DatabaseStore();
    await store.createRecording({
      id: 'rec-async-retry',
      session_id: 'test-session',
      original_filename: 'async.wav',
      raw_audio_path: '',
      title: 'Async Retry',
    });
    await store.createJob({ id: 'job-async-retry', recording_id: 'rec-async-retry', status: 'partial' });
    await store.saveTranscript({
      id: 'trans-async-retry',
      job_id: 'job-async-retry',
      full_text: 'Virtual memory lecture transcript.',
      segments: [{ start: 0, end: 3, text: 'Virtual memory lecture transcript.' }],
      word_count: 4,
    });
    await store.saveOutput({
      job_id: 'job-async-retry',
      type: 'notes',
      content: { key_points: ['P1'], definitions: [], examples: [], quick_revision_sheet: [] },
    });
    await store.saveOutput({
      job_id: 'job-async-retry',
      type: 'cheatsheet',
      content: { sections: [{ heading: 'H1', bullets: ['B1'] }] },
    });

    const orchestrator = new JobOrchestrator(new LLMService(client), store);

    // First call returns immediately with status='processing' and full JobStatusResponse shape
    const first = await orchestrator.retryJob('job-async-retry');
    assert.equal(first.id, 'job-async-retry');
    assert.equal(first.jobId, 'job-async-retry');
    assert.equal(first.job_id, 'job-async-retry');
    assert.equal(first.recordingId, 'rec-async-retry');
    assert.equal(first.recording_id, 'rec-async-retry');
    assert.equal(first.status, 'processing');
    assert.equal(first.stage, 'generating_notes');
    assert.equal(first.progress, 75);
    assert.deepEqual(first.retried_artifacts, ['mindmap']);
    assert.ok(first.created_at);
    assert.ok(first.updated_at);

    // Second concurrent call while first is still locked in processingJobs returns current state without double-running
    const duplicate = await orchestrator.retryJob('job-async-retry');
    assert.equal(duplicate.status, 'processing');
    assert.equal(duplicate.message, 'Job is already processing');
    assert.deepEqual(duplicate.retried_artifacts, []);

    // Let async worker run and finish
    await new Promise((r) => setTimeout(r, 20));
    releaseMindmap();

    let finished = await store.getJob('job-async-retry');
    for (let i = 0; i < 40 && finished?.status === 'processing'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      finished = await store.getJob('job-async-retry');
    }

    assert.equal(llmMindmapCalls, 1);
    assert.equal(finished?.status, 'done');
    assert.deepEqual(finished?.completed_artifacts?.sort(), ['cheatsheet', 'mindmap', 'notes']);
  });
});
