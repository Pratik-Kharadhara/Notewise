import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { LLMService, GenAIClientLike } from '../src/services/llmService';
import { JobOrchestrator } from '../src/services/jobOrchestrator';
import { db } from '../src/db';

function makeMockClient(
  handler: (prompt: string, callIndex: number) => Promise<string>
): GenAIClientLike {
  let calls = 0;
  return {
    getGenerativeModel() {
      return {
        async generateContent(prompt: string) {
          calls += 1;
          const text = await handler(prompt, calls);
          return {
            response: {
              text: () => text,
            },
          };
        },
      };
    },
  };
}

describe('LLMService Failure Propagation & Retry Behavior', () => {
  it('uses offline fallback only when no Gemini client/key is configured', async () => {
    const offlineLlm = new LLMService('');
    const notes = await offlineLlm.generateNotes('Lecture about paging and virtual memory.');
    assert.ok(notes.key_points.length > 0);

    const qaIn = await offlineLlm.answerLectureQuestion(
      'Paging divides memory into fixed-size pages.',
      'What does paging divide?'
    );
    assert.equal(qaIn.grounded, true);

    const qaOut = await offlineLlm.answerLectureQuestion(
      'Paging divides memory into fixed-size pages.',
      'Who won the World Cup?'
    );
    assert.equal(qaOut.grounded, false);
    assert.equal(qaOut.answer, 'This topic was not covered in the lecture.');
  });

  it('retries once on malformed JSON or invalid schema and succeeds on valid second response', async () => {
    let attempts = 0;
    const client = makeMockClient(async () => {
      attempts += 1;
      if (attempts === 1) {
        return '{"sections": []}'; // fails schema validation (empty sections)
      }
      return JSON.stringify({
        sections: [{ heading: 'Bio', bullets: ['Mitochondria produces ATP.'] }],
      });
    });

    const llm = new LLMService(client);
    const result = await llm.generateCheatsheet('Cellular respiration produces ATP.');
    assert.equal(attempts, 2);
    assert.equal(result.sections[0].heading, 'Bio');
  });

  it('throws after retry fails instead of masking with fake fallback data', async () => {
    let attempts = 0;
    const client = makeMockClient(async () => {
      attempts += 1;
      throw new Error('429 Quota exceeded');
    });

    const llm = new LLMService(client);
    await assert.rejects(
      () => llm.generateNotes('Biology lecture on DNA replication.'),
      /LLM notes generation failed after retry: 429 Quota exceeded/
    );
    assert.equal(attempts, 2);
  });

  it('throws on malformed JSON after both attempts instead of returning fake fallback', async () => {
    const client = makeMockClient(async () => 'not valid json {{{');
    const llm = new LLMService(client);

    await assert.rejects(
      () => llm.generateMindmap('Biology lecture on DNA replication.'),
      /LLM mindmap generation failed after retry/
    );
  });

  it('throws from answerLectureQuestion on Gemini error instead of returning false refusal', async () => {
    const client = makeMockClient(async () => {
      throw new Error('503 Service Unavailable');
    });
    const llm = new LLMService(client);

    await assert.rejects(
      () => llm.answerLectureQuestion('DNA polymerase synthesizes DNA.', 'What does DNA polymerase do?'),
      /503 Service Unavailable/
    );
  });

  it('marks JobOrchestrator job as partial on 1 artifact failure and completes on retry', async () => {
    let mindmapShouldFail = true;
    const client = makeMockClient(async (prompt) => {
      if (prompt.includes('study-notes assistant')) {
        return JSON.stringify({
          title: 'Cell Biology',
          summary: 'Overview of cell organelles.',
          key_points: ['Mitochondria generate ATP.'],
          definitions: [{ term: 'ATP', definition: 'Cellular energy currency' }],
          examples: ['Muscle cells have many mitochondria.'],
          quick_revision_sheet: ['ATP = energy'],
        });
      }
      if (prompt.includes('exam preparation tutor')) {
        return JSON.stringify({
          sections: [{ heading: 'Organelles', bullets: ['Mitochondria -> ATP'] }],
        });
      }
      if (mindmapShouldFail) {
        throw new Error('Gemini mindmap timeout');
      }
      return JSON.stringify({
        title: 'Cell Biology',
        children: [{ title: 'Mitochondria', children: [] }],
      });
    });

    const orchestrator = new JobOrchestrator(new LLMService(client));
    const recId = `llm-rec-${Date.now()}`;
    const jobId = `llm-job-${Date.now()}`;

    await db.createRecording({
      id: recId,
      session_id: 'test-llm-session',
      original_filename: 'cell_bio.wav',
      raw_audio_path: '',
      title: 'Cell Biology',
    });
    await db.createJob({ id: jobId, recording_id: recId, status: 'queued' });
    await db.saveTranscript({
      id: `trans-${jobId}`,
      job_id: jobId,
      full_text: 'Mitochondria generate ATP for cellular processes.',
      segments: [{ start: 0, end: 5, text: 'Mitochondria generate ATP.' }],
      word_count: 6,
    });

    // Run retryJob when transcript exists: immediately returns 'processing' and runs async
    const partialRes = await orchestrator.retryJob(jobId);
    assert.equal(partialRes.status, 'processing');
    assert.equal(partialRes.jobId, jobId);
    assert.deepEqual(partialRes.retried_artifacts.sort(), ['cheatsheet', 'mindmap', 'notes']);

    let partialJob = await db.getJob(jobId);
    for (let i = 0; i < 30 && partialJob?.status === 'processing'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      partialJob = await db.getJob(jobId);
    }
    assert.equal(partialJob?.status, 'partial');
    assert.deepEqual(partialJob?.completed_artifacts?.sort(), ['cheatsheet', 'notes']);
    assert.match(partialJob?.error_message || '', /mindmap:.*Gemini mindmap timeout/);

    // Now mindmap succeeds on retry -> transitions to done
    mindmapShouldFail = false;
    const doneRes = await orchestrator.retryJob(jobId);
    assert.equal(doneRes.status, 'processing');
    assert.deepEqual(doneRes.retried_artifacts, ['mindmap']);

    let doneJob = await db.getJob(jobId);
    for (let i = 0; i < 30 && doneJob?.status === 'processing'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      doneJob = await db.getJob(jobId);
    }
    assert.equal(doneJob?.status, 'done');
    assert.equal(doneJob?.error_message, null);
    assert.deepEqual(doneJob?.completed_artifacts?.sort(), ['cheatsheet', 'mindmap', 'notes']);

    await db.deleteRecording(recId);
  });

  it('marks JobOrchestrator job as failed when all 3 LLM calls fail', async () => {
    const client = makeMockClient(async () => {
      throw new Error('Invalid API key');
    });
    const orchestrator = new JobOrchestrator(new LLMService(client));

    const recId = `llm-fail-rec-${Date.now()}`;
    const jobId = `llm-fail-job-${Date.now()}`;

    await db.createRecording({
      id: recId,
      session_id: 'test-llm-fail-session',
      original_filename: 'physics.wav',
      raw_audio_path: '',
      title: 'Physics',
    });
    await db.createJob({ id: jobId, recording_id: recId, status: 'queued' });
    await db.saveTranscript({
      id: `trans-${jobId}`,
      job_id: jobId,
      full_text: 'Newton second law states F equals m a.',
      segments: [{ start: 0, end: 5, text: 'Newton second law states F equals m a.' }],
      word_count: 8,
    });

    const failRes = await orchestrator.retryJob(jobId);
    assert.equal(failRes.status, 'processing');

    let failedJob = await db.getJob(jobId);
    for (let i = 0; i < 30 && failedJob?.status === 'processing'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      failedJob = await db.getJob(jobId);
    }
    assert.equal(failedJob?.status, 'failed');
    assert.equal(failedJob?.stage, 'failed');
    assert.deepEqual(failedJob?.completed_artifacts, []);
    assert.match(failedJob?.error_message || '', /Invalid API key/);

    await db.deleteRecording(recId);
  });
});
