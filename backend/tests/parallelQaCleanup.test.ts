import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { Pool } from 'pg';
import dotenv from 'dotenv';
import { v4 as uuidv4 } from 'uuid';

import { env } from '../src/config/env';
import { DatabaseStore, QueryablePool } from '../src/db';
import { LLMService, GenAIClientLike } from '../src/services/llmService';
import { JobOrchestrator } from '../src/services/jobOrchestrator';
import { createQaController } from '../src/controllers/qaController';
import { convertToWav, resolveFfmpegPaths } from '../src/services/audioConverter';

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const execFileAsync = promisify(execFile);

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('ISSUE 4: Parallel LLM Generation, Q&A Persistence & Temp WAV Cleanup', () => {
  let tmpDir: string;
  let ffmpegPath: string;

  before(() => {
    ffmpegPath = resolveFfmpegPaths().ffmpegPath;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notewise-issue4-test-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs missing artifacts in parallel via Promise.allSettled, saves partial outputs immediately when 1 fails', async () => {
    let activeCount = 0;
    let maxConcurrent = 0;

    const client: GenAIClientLike = {
      models: {
        async generateContent(params) {
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          try {
            await new Promise((r) => setTimeout(r, 40));
            if (params.contents.includes('study-notes assistant')) {
              return {
                text: JSON.stringify({
                  title: 'Parallel Test',
                  summary: 'Summary',
                  key_points: ['K1'],
                  definitions: [],
                  examples: [],
                  quick_revision_sheet: ['R1'],
                }),
              };
            }
            if (params.contents.includes('exam preparation tutor')) {
              return {
                text: JSON.stringify({ sections: [{ heading: 'S1', bullets: ['B1'] }] }),
              };
            }
            throw new Error('Simulated mindmap failure');
          } finally {
            activeCount -= 1;
          }
        },
      },
    };

    const store = new DatabaseStore();
    await store.createRecording({
      id: 'rec-par-1',
      session_id: 's1',
      original_filename: 'par.wav',
      raw_audio_path: '',
      title: 'Parallel Test',
    });
    await store.createJob({ id: 'job-par-1', recording_id: 'rec-par-1', status: 'queued' });
    await store.saveTranscript({
      id: 'trans-par-1',
      job_id: 'job-par-1',
      full_text: 'Paging and virtual memory lecture.',
      segments: [{ start: 0, end: 4, text: 'Paging and virtual memory lecture.' }],
      word_count: 5,
    });

    const orchestrator = new JobOrchestrator(new LLMService(client), store);
    await orchestrator.processJob('job-par-1');

    let job = await store.getJob('job-par-1');
    for (let i = 0; i < 60 && (job?.status === 'queued' || job?.status === 'processing'); i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = await store.getJob('job-par-1');
    }

    assert.equal(maxConcurrent, 3, 'All 3 missing LLM calls should run concurrently');
    assert.equal(job?.status, 'partial');
    assert.deepEqual(job?.completed_artifacts?.sort(), ['cheatsheet', 'notes']);
    assert.ok(await store.getOutput('job-par-1', 'notes'));
    assert.ok(await store.getOutput('job-par-1', 'cheatsheet'));
    assert.equal(await store.getOutput('job-par-1', 'mindmap'), null);
  });

  it('retries HTTP 429 with backoff and succeeds when retry recovers', async () => {
    let calls = 0;
    const client: GenAIClientLike = {
      models: {
        async generateContent() {
          calls += 1;
          if (calls === 1) {
            const err: any = new Error('Resource exhausted (429)');
            err.status = 429;
            throw err;
          }
          return {
            text: JSON.stringify({ sections: [{ heading: 'Recovered', bullets: ['429 backoff worked'] }] }),
          };
        },
      },
    };

    const llm = new LLMService(client, 'gemini-3.6-flash', { rateLimitBackoffMs: 25 });
    const start = Date.now();
    const res = await llm.generateCheatsheet('Lecture transcript about caches.');
    const elapsed = Date.now() - start;

    assert.equal(calls, 2);
    assert.ok(elapsed >= 20, `Expected 429 backoff delay, elapsed=${elapsed}ms`);
    assert.equal(res.sections[0].heading, 'Recovered');
  });

  it('persists Q&A history array with sources in outputs(type=qa) across restart', async () => {
    const pgOutputs = new Map<string, any>();
    const pgTranscripts = new Map<string, any>();
    const pgJobs = new Map<string, any>();
    const pgRecordings = new Map<string, any>();

    const mockPool: QueryablePool = {
      async query(text: string, params: any[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim().toUpperCase();
        if (sql.startsWith('SELECT * FROM RECORDINGS WHERE ID = $1')) {
          const r = pgRecordings.get(params[0]);
          return { rows: r && (!params[1] || r.session_id === params[1]) ? [r] : [] };
        }
        if (sql.startsWith('SELECT * FROM JOBS WHERE ID = $1')) {
          const j = pgJobs.get(params[0]);
          return { rows: j ? [j] : [] };
        }
        if (sql.startsWith('SELECT * FROM JOBS WHERE RECORDING_ID = $1')) {
          const j = Array.from(pgJobs.values()).find((x) => x.recording_id === params[0]);
          return { rows: j ? [j] : [] };
        }
        if (sql.startsWith('SELECT * FROM TRANSCRIPTS WHERE JOB_ID = $1')) {
          const t = pgTranscripts.get(params[0]);
          return { rows: t ? [t] : [] };
        }
        if (sql.startsWith('SELECT WORD_COUNT FROM TRANSCRIPTS')) {
          const t = pgTranscripts.get(params[0]);
          return { rows: t ? [{ word_count: t.word_count }] : [] };
        }
        if (sql.startsWith('SELECT CLEANED_AUDIO_PATH FROM RECORDINGS')) {
          const r = pgRecordings.get(params[0]);
          return { rows: r ? [{ cleaned_audio_path: r.cleaned_audio_path }] : [] };
        }
        if (sql.startsWith('SELECT TYPE FROM OUTPUTS')) {
          const rows = Array.from(pgOutputs.values())
            .filter((o) => o.job_id === params[0])
            .map((o) => ({ type: o.type }));
          return { rows };
        }
        if (sql.startsWith('INSERT INTO OUTPUTS')) {
          const [id, job_id, type, content] = params;
          pgOutputs.set(`${job_id}:${type}`, { id, job_id, type, content, created_at: new Date().toISOString() });
          return { rows: [] };
        }
        if (sql.startsWith('SELECT * FROM OUTPUTS WHERE JOB_ID = $1 AND TYPE = $2')) {
          const o = pgOutputs.get(`${params[0]}:${params[1]}`);
          return { rows: o ? [o] : [] };
        }
        return { rows: [] };
      },
    };

    const recId = uuidv4();
    const jobId = uuidv4();
    pgRecordings.set(recId, {
      id: recId,
      session_id: 'qa-sess',
      original_filename: 'qa.wav',
      raw_audio_path: '/tmp/qa.wav',
      cleaned_audio_path: null,
      created_at: new Date().toISOString(),
    });
    pgJobs.set(jobId, {
      id: jobId,
      recording_id: recId,
      status: 'done',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    pgTranscripts.set(jobId, {
      id: uuidv4(),
      job_id: jobId,
      full_text: 'B-trees keep balanced logarithmic search time on disk pages. Hashing gives O(1) equality lookups.',
      segments: [
        { id: 'seg-1', start: 0, end: 8, timestamp: '00:00', text: 'B-trees keep balanced logarithmic search time on disk pages.' },
        { id: 'seg-2', start: 8, end: 15, timestamp: '00:08', text: 'Hashing gives O(1) equality lookups.' },
      ],
      word_count: 15,
      created_at: new Date().toISOString(),
    });

    const store1 = new DatabaseStore(mockPool);
    const qaCtrl1 = createQaController(new LLMService(''), store1);

    const askRes1 = createMockRes();
    await qaCtrl1.askByJob(
      { params: { id: jobId }, headers: { 'x-session-id': 'qa-sess' }, body: { question: 'How do B-trees help search time?' } } as any,
      askRes1
    );
    assert.equal(askRes1.statusCode, 200);
    assert.equal(askRes1.body.grounded, true);
    assert.ok(askRes1.body.sources.length >= 1);
    assert.equal(askRes1.body.sources[0].id, 'seg-1');

    const askRes2 = createMockRes();
    await qaCtrl1.askByRecording(
      { params: { id: recId }, headers: { 'x-session-id': 'qa-sess' }, body: { question: 'What does hashing give?' } } as any,
      askRes2
    );
    assert.equal(askRes2.statusCode, 200);
    assert.equal(askRes2.body.history.length, 2);

    // Simulate backend restart with fresh store & controller
    const store2 = new DatabaseStore(mockPool);
    const qaCtrl2 = createQaController(new LLMService(''), store2);
    const getRes = createMockRes();
    await qaCtrl2.getHistoryByJob(
      { params: { id: jobId }, headers: { 'x-session-id': 'qa-sess' } } as any,
      getRes
    );
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.body.history.length, 2);
    assert.equal(getRes.body.history[0].question, 'How do B-trees help search time?');
    assert.equal(getRes.body.history[1].question, 'What does hashing give?');

    // Ensure 'qa' row does not corrupt job completed_artifacts
    const reloadedJob = await store2.getJob(jobId);
    assert.equal(reloadedJob?.completed_artifacts?.includes('qa'), false);
  });

  it('persists Q&A row in real PostgreSQL when DATABASE_URL is configured', async (t) => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) {
      t.skip('DATABASE_URL not configured');
      return;
    }

    const pool = new Pool({
      connectionString: dbUrl,
      ssl: dbUrl.includes('localhost') ? false : { rejectUnauthorized: false },
    });

    try {
      await pool.query('SELECT 1');
    } catch {
      await pool.end();
      t.skip('PostgreSQL not reachable');
      return;
    }

    const session = `qa-pg-${uuidv4().slice(0, 8)}`;
    const recId = uuidv4();
    const jobId = uuidv4();

    try {
      const store1 = new DatabaseStore(pool);
      await store1.createRecording({
        id: recId,
        session_id: session,
        original_filename: 'qa_pg.wav',
        raw_audio_path: '/tmp/qa_pg.wav',
        folder_id: 'cs101',
      });
      await store1.createJob({ id: jobId, recording_id: recId, status: 'done' });
      await store1.saveTranscript({
        job_id: jobId,
        full_text: 'TCP provides reliable ordered byte streams over IP.',
        segments: [{ id: 'seg-1', start: 0, end: 4, timestamp: '00:00', text: 'TCP provides reliable ordered byte streams over IP.' }],
        word_count: 8,
      });

      const ctrl1 = createQaController(new LLMService(''), store1);
      const res1 = createMockRes();
      await ctrl1.askByJob(
        { params: { id: jobId }, headers: { 'x-session-id': session }, body: { question: 'What does TCP provide?' } } as any,
        res1
      );
      assert.equal(res1.statusCode, 200);

      // Restart store and read back from Postgres
      const store2 = new DatabaseStore(pool);
      const ctrl2 = createQaController(new LLMService(''), store2);
      const res2 = createMockRes();
      await ctrl2.getHistoryByJob(
        { params: { id: jobId }, headers: { 'x-session-id': session } } as any,
        res2
      );
      assert.equal(res2.statusCode, 200);
      assert.equal(res2.body.history.length, 1);
      assert.match(res2.body.history[0].answer, /TCP/i);
    } finally {
      await pool.query('DELETE FROM recordings WHERE id = $1', [recId]).catch(() => {});
      await pool.end();
    }
  });

  it('deletes temporary converted-*.wav files in finally while keeping original upload and cleaned output', async () => {
    const rawMp3 = path.join(tmpDir, 'lecture-source.mp3');
    await execFileAsync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', rawMp3,
    ]);

    const cleanedOut = path.join(tmpDir, 'durable-cleaned.wav');
    let producedConvertedPath = '';

    const store = new DatabaseStore();
    await store.createRecording({
      id: 'rec-cleanup-1',
      session_id: 's1',
      original_filename: 'lecture-source.mp3',
      raw_audio_path: rawMp3,
      cleaned_audio_path: null,
      title: 'Cleanup Test',
    });
    await store.createJob({ id: 'job-cleanup-1', recording_id: 'rec-cleanup-1', status: 'queued' });

    const orchestrator = new JobOrchestrator(new LLMService(''), store, {
      convertToWav: async (inputPath) => {
        const out = await convertToWav(inputPath);
        producedConvertedPath = out;
        return out;
      },
      audioClient: {
        async cleanAudio(wavPath) {
          fs.copyFileSync(wavPath, cleanedOut);
          return cleanedOut;
        },
      },
      whisperService: {
        async transcribe() {
          throw new Error('Simulated transcription failure after clean');
        },
      },
    });

    await orchestrator.processJob('job-cleanup-1');
    let job = await store.getJob('job-cleanup-1');
    for (let i = 0; i < 60 && (job?.status === 'queued' || job?.status === 'processing'); i++) {
      await new Promise((r) => setTimeout(r, 25));
      job = await store.getJob('job-cleanup-1');
    }

    assert.equal(job?.status, 'failed');
    assert.ok(producedConvertedPath && path.basename(producedConvertedPath).startsWith('converted-'));
    assert.equal(fs.existsSync(producedConvertedPath), false, 'converted-*.wav must be deleted even when transcribe fails');
    assert.equal(fs.existsSync(rawMp3), true, 'original upload must NOT be deleted');
    assert.equal(fs.existsSync(cleanedOut), true, 'durable cleaned output must NOT be deleted');

    // Verify zero stale converted-*.wav matching lecture-source remain in uploads dir
    if (fs.existsSync(env.UPLOADS_DIR)) {
      const remaining = fs.readdirSync(env.UPLOADS_DIR).filter((f) => f.includes('lecture-source'));
      assert.deepEqual(remaining, []);
    }
  });
});
