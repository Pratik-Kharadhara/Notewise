import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db, DatabaseStore } from '../db';
import { llmService, LLMService } from '../services/llmService';
import { TranscriptSegment } from '../types';

export interface QaSourceSnippet {
  id?: string;
  timestamp?: string;
  text: string;
}

export interface QaHistoryEntry {
  id: string;
  question: string;
  answer: string;
  grounded: boolean;
  sources: QaSourceSnippet[];
  created_at: string;
}

function getSessionId(req: Request): string | undefined {
  const raw = req.headers['x-session-id'];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

const QA_STOP_WORDS = new Set([
  'the', 'what', 'why', 'how', 'when', 'where', 'which', 'who', 'does',
  'with', 'from', 'about', 'and', 'for', 'are', 'you', 'can', 'explain', 'tell',
]);

export function extractTranscriptSources(
  segments: TranscriptSegment[] | undefined,
  question: string,
  answer: string,
  grounded: boolean
): QaSourceSnippet[] {
  if (!grounded || !Array.isArray(segments) || segments.length === 0) {
    return [];
  }

  const tokens = `${question} ${answer}`
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !QA_STOP_WORDS.has(w));

  const uniqueTokens = Array.from(new Set(tokens));
  if (uniqueTokens.length === 0) {
    return [];
  }

  const scored = segments
    .map((seg) => {
      const lower = String(seg.text || '').toLowerCase();
      let score = 0;
      for (const kw of uniqueTokens) {
        if (lower.includes(kw)) score += 1;
      }
      return { seg, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  return scored.map(({ seg }) => ({
    id: seg.id,
    timestamp: seg.timestamp,
    text: seg.text,
  }));
}

function normalizeQaHistory(rawContent: any): QaHistoryEntry[] {
  if (Array.isArray(rawContent)) {
    return rawContent;
  }
  if (rawContent && Array.isArray(rawContent.history)) {
    return rawContent.history;
  }
  return [];
}

async function appendAndSaveQaEntry(
  store: DatabaseStore,
  jobId: string,
  entry: QaHistoryEntry
): Promise<QaHistoryEntry[]> {
  const existing = await store.getOutput(jobId, 'qa');
  const prevHistory = normalizeQaHistory(existing?.content);
  const nextHistory = [...prevHistory, entry];

  await store.saveOutput({
    id: existing?.id || uuidv4(),
    job_id: jobId,
    type: 'qa',
    content: nextHistory,
  });

  return nextHistory;
}

export function createQaController(
  llm: Pick<LLMService, 'answerLectureQuestion'> = llmService,
  store: DatabaseStore = db
) {
  return {
    /**
     * Retrieves persisted Q&A history for a job (GET /api/jobs/:id/qa)
     */
    async getHistoryByJob(req: Request, res: Response) {
      try {
        const { id } = req.params;
        const sessionId = getSessionId(req);
        const job = await store.getJob(id);
        if (!job) {
          return res.status(404).json({ error: 'Job not found' });
        }
        if (sessionId) {
          const recording = await store.getRecording(job.recording_id, sessionId);
          if (!recording) {
            return res.status(404).json({ error: 'Job not found' });
          }
        }

        const existing = await store.getOutput(id, 'qa');
        const history = normalizeQaHistory(existing?.content);
        return res.json({ job_id: id, history });
      } catch (err: any) {
        console.error('[QAController] getHistoryByJob error:', err);
        return res.status(500).json({ error: 'Failed to retrieve Q&A history', message: err.message });
      }
    },

    /**
     * Retrieves persisted Q&A history via recording ID (GET /api/recordings/:id/ask or /qa)
     */
    async getHistoryByRecording(req: Request, res: Response) {
      try {
        const { id } = req.params;
        const sessionId = getSessionId(req);
        const recording = await store.getRecording(id, sessionId);
        if (!recording) {
          return res.status(404).json({ error: 'Recording not found' });
        }

        const job = await store.getJobByRecordingId(recording.id);
        if (!job) {
          return res.json({ job_id: '', history: [] });
        }

        const existing = await store.getOutput(job.id, 'qa');
        const history = normalizeQaHistory(existing?.content);
        return res.json({ job_id: job.id, history });
      } catch (err: any) {
        console.error('[QAController] getHistoryByRecording error:', err);
        return res.status(500).json({ error: 'Failed to retrieve Q&A history', message: err.message });
      }
    },

    /**
     * Handles Grounded Q&A via Job ID (Contract: POST /api/jobs/:id/qa)
     * Persists Q&A history with matching transcript sources to outputs(type='qa').
     */
    async askByJob(req: Request, res: Response) {
      try {
        const { id } = req.params;
        const { question } = req.body || {};
        const sessionId = getSessionId(req);

        if (!question || typeof question !== 'string' || !question.trim()) {
          return res.status(400).json({ error: 'Question is required' });
        }

        const job = await store.getJob(id);
        if (sessionId && job) {
          const rec = await store.getRecording(job.recording_id, sessionId);
          if (!rec) {
            return res.status(404).json({ error: 'Job not found' });
          }
        }

        const transcript = await store.getTranscript(id);
        if (!transcript || !transcript.full_text) {
          return res.status(404).json({ error: 'Transcript not available for this job yet' });
        }

        const trimmedQ = question.trim();
        const result = await llm.answerLectureQuestion(transcript.full_text, trimmedQ);
        const sources = extractTranscriptSources(
          transcript.segments,
          trimmedQ,
          result.answer,
          result.grounded
        );

        const entry: QaHistoryEntry = {
          id: `qa-${uuidv4().slice(0, 8)}`,
          question: trimmedQ,
          answer: result.answer,
          grounded: result.grounded,
          sources,
          created_at: new Date().toISOString(),
        };

        const history = await appendAndSaveQaEntry(store, id, entry);
        return res.json({
          ...entry,
          history,
        });
      } catch (err: any) {
        console.error('[QAController] askByJob error:', err);
        return res.status(500).json({ error: 'Failed to process question', message: err.message });
      }
    },

    /**
     * Handles Grounded Q&A via Recording ID (Frontend: POST /api/recordings/:id/ask)
     */
    async askByRecording(req: Request, res: Response) {
      try {
        const { id } = req.params;
        const { question } = req.body || {};
        const sessionId = getSessionId(req);

        if (!question || typeof question !== 'string' || !question.trim()) {
          return res.status(400).json({ error: 'Question is required' });
        }

        const recording = await store.getRecording(id, sessionId);
        if (!recording) {
          return res.status(404).json({ error: 'Recording not found' });
        }

        const job = await store.getJobByRecordingId(recording.id);
        if (!job) {
          return res.status(404).json({ error: 'No processing job associated with this recording' });
        }

        const transcript = await store.getTranscript(job.id);
        if (!transcript || !transcript.full_text) {
          return res.status(404).json({ error: 'Transcript is not ready for Q&A yet' });
        }

        const trimmedQ = question.trim();
        const result = await llm.answerLectureQuestion(transcript.full_text, trimmedQ);
        const sources = extractTranscriptSources(
          transcript.segments,
          trimmedQ,
          result.answer,
          result.grounded
        );

        const entry: QaHistoryEntry = {
          id: `qa-${uuidv4().slice(0, 8)}`,
          question: trimmedQ,
          answer: result.answer,
          grounded: result.grounded,
          sources,
          created_at: new Date().toISOString(),
        };

        const history = await appendAndSaveQaEntry(store, job.id, entry);
        return res.json({
          ...entry,
          history,
        });
      } catch (err: any) {
        console.error('[QAController] askByRecording error:', err);
        return res.status(500).json({ error: 'Failed to process question', message: err.message });
      }
    },
  };
}

export const qaController = createQaController(llmService, db);

