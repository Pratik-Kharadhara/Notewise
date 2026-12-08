import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseStore, deriveJobStageAndProgress, QueryablePool } from '../src/db';
import { JobOrchestrator } from '../src/services/jobOrchestrator';
import { LLMService } from '../src/services/llmService';

describe('Database updateJob, Stage Derivation & Startup Recovery', () => {
  it('derives accurate fallback stage and progress from durable DB state', () => {
    assert.deepEqual(
      deriveJobStageAndProgress('done', { hasCleanedAudio: true, hasTranscript: true, completedArtifactsCount: 3 }),
      { stage: 'done', progress: 100 }
    );
    assert.deepEqual(
      deriveJobStageAndProgress('partial', { hasCleanedAudio: true, hasTranscript: true, completedArtifactsCount: 2 }),
      { stage: 'done', progress: 85 }
    );
    assert.deepEqual(
      deriveJobStageAndProgress('failed', { hasCleanedAudio: false, hasTranscript: false, completedArtifactsCount: 0 }),
      { stage: 'failed', progress: 0 }
    );
    assert.deepEqual(
      deriveJobStageAndProgress('queued', { hasCleanedAudio: false, hasTranscript: false, completedArtifactsCount: 0 }),
      { stage: 'uploaded', progress: 10 }
    );
    assert.deepEqual(
      deriveJobStageAndProgress('processing', { hasCleanedAudio: false, hasTranscript: false, completedArtifactsCount: 0 }),
      { stage: 'noise_reduction', progress: 35 }
    );
    assert.deepEqual(
      deriveJobStageAndProgress('processing', { hasCleanedAudio: true, hasTranscript: false, completedArtifactsCount: 0 }),
      { stage: 'transcription', progress: 55 }
    );
    assert.deepEqual(
      deriveJobStageAndProgress('processing', { hasCleanedAudio: true, hasTranscript: true, completedArtifactsCount: 0 }),
      { stage: 'generating_notes', progress: 75 }
    );
  });

  it('preserves error_message in SQL and memory when error_message is omitted from updateJob', async () => {
    const executedQueries: Array<{ text: string; params: any[] }> = [];
    let currentDbRow = {
      id: 'job-sql-1',
      recording_id: 'rec-sql-1',
      status: 'partial',
      error_message: 'Previous error message',
      created_at: '2026-12-08T10:00:00Z',
      updated_at: '2026-12-08T10:00:00Z',
    };

    const mockPool: QueryablePool = {
      async query(text: string, params: any[] = []) {
        executedQueries.push({ text, params });
        if (text.startsWith('SELECT * FROM jobs WHERE id')) {
          return { rows: [{ ...currentDbRow }] };
        }
        if (text.includes('FROM outputs')) {
          return { rows: [{ type: 'notes' }] };
        }
        if (text.includes('FROM transcripts')) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (text.includes('cleaned_audio_path FROM recordings')) {
          return { rows: [{ cleaned_audio_path: '/tmp/cleaned.wav' }] };
        }
        if (text.trim().startsWith('UPDATE jobs')) {
          const [status, hasErr, errVal] = params;
          if (status) currentDbRow.status = status;
          if (hasErr) currentDbRow.error_message = errVal;
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    const store = new DatabaseStore(mockPool);

    // 1. Update status/stage/progress WITHOUT error_message -> error_message must remain intact
    const updated1 = await store.updateJob('job-sql-1', {
      status: 'processing',
      stage: 'generating_notes',
      progress: 75,
    });
    assert.equal(updated1?.error_message, 'Previous error message');
    assert.equal(currentDbRow.error_message, 'Previous error message');

    const updateQuery1 = executedQueries.find((q) => q.text.trim().startsWith('UPDATE jobs'));
    assert.ok(updateQuery1);
    assert.equal(updateQuery1.params[1], false); // hasErrorMessageUpdate === false

    // 2. Explicitly clear error_message with null -> should clear in SQL & memory
    const updated2 = await store.updateJob('job-sql-1', { error_message: null });
    assert.equal(updated2?.error_message, null);
    assert.equal(currentDbRow.error_message, null);
  });

  it('hydrates stage, progress, and completed_artifacts from Postgres after server restart', async () => {
    const mockPool: QueryablePool = {
      async query(text: string) {
        if (text.startsWith('SELECT * FROM jobs WHERE id')) {
          return {
            rows: [
              {
                id: 'job-restart-1',
                recording_id: 'rec-restart-1',
                status: 'processing',
                error_message: null,
                created_at: '2026-12-08T10:00:00Z',
                updated_at: '2026-12-08T10:01:00Z',
              },
            ],
          };
        }
        if (text.includes('FROM outputs')) {
          return { rows: [{ type: 'notes' }, { type: 'cheatsheet' }] };
        }
        if (text.includes('FROM transcripts')) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (text.includes('cleaned_audio_path FROM recordings')) {
          return { rows: [{ cleaned_audio_path: '/tmp/cleaned.wav' }] };
        }
        return { rows: [] };
      },
    };

    // Fresh store with empty memoryJobs simulates server restart
    const restartedStore = new DatabaseStore(mockPool);
    const job = await restartedStore.getJob('job-restart-1');

    assert.equal(job?.status, 'processing');
    assert.equal(job?.stage, 'generating_notes');
    assert.equal(job?.progress, 75);
    assert.deepEqual(job?.completed_artifacts, ['notes', 'cheatsheet']);
  });

  it('recovers stale queued/processing jobs on startup (re-queues recoverable, fails missing audio, skips seeds)', async () => {
    const store = new DatabaseStore();
    store.loadSeeds(); // Loads seed queued job d2e3f4a5...

    // Recoverable job: stuck in 'processing' during Stage 5 with transcript saved
    await store.createRecording({
      id: 'rec-recover-1',
      session_id: 'live-session',
      original_filename: 'lecture.wav',
      raw_audio_path: '',
      title: 'Recovery Lecture',
    });
    await store.createJob({ id: 'job-recover-1', recording_id: 'rec-recover-1', status: 'processing' });
    await store.saveTranscript({
      id: 'trans-recover-1',
      job_id: 'job-recover-1',
      full_text: 'Virtual memory separates logical pages from physical frames.',
      segments: [{ start: 0, end: 4, text: 'Virtual memory separates logical pages from physical frames.' }],
      word_count: 8,
    });

    // Unrecoverable job: stuck in 'queued' with missing raw audio file and no transcript
    await store.createRecording({
      id: 'rec-lost-1',
      session_id: 'live-session',
      original_filename: 'lost.m4a',
      raw_audio_path: '/nonexistent/path/lost.m4a',
      title: 'Lost Lecture',
    });
    await store.createJob({ id: 'job-lost-1', recording_id: 'rec-lost-1', status: 'queued' });

    const orchestrator = new JobOrchestrator(new LLMService(''), store);
    const summary = await orchestrator.recoverInterruptedJobs();

    assert.ok(summary.requeued.includes('job-recover-1'));
    assert.ok(summary.failed.includes('job-lost-1'));
    assert.ok(summary.skipped.includes('d2e3f4a5-b6c7-8d9e-0f1a-2b3c4d5e6f7a'));

    // Wait briefly for setImmediate recovery pipeline of job-recover-1 to finish
    let recovered = await store.getJob('job-recover-1');
    for (let i = 0; i < 20 && recovered?.status !== 'done'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      recovered = await store.getJob('job-recover-1');
    }

    assert.equal(recovered?.status, 'done');
    assert.deepEqual(recovered?.completed_artifacts?.sort(), ['cheatsheet', 'mindmap', 'notes']);

    const failedJob = await store.getJob('job-lost-1');
    assert.equal(failedJob?.status, 'failed');
    assert.equal(failedJob?.stage, 'failed');
    assert.match(failedJob?.error_message || '', /interrupted by a server restart/i);
  });
});
