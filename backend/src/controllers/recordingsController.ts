import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import { db, DatabaseStore } from '../db';
import { jobOrchestrator } from '../services/jobOrchestrator';
import { RecordingData } from '../types';

function getSessionId(req: Request): string | undefined {
  const raw = req.headers['x-session-id'];
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  return undefined;
}

export async function hydrateRecording(
  r: RecordingData,
  store: DatabaseStore = db,
  sessionId?: string
) {
  const job = await store.getJobByRecordingId(r.id);
  const transcript = job ? await store.getTranscript(job.id) : null;
  const outputs = job ? await store.getAllOutputs(job.id) : {};
  const folder = r.folder_id ? await store.getFolder(r.folder_id, sessionId || r.session_id) : null;
  const title = r.title || r.original_filename.replace(/\.[^/.]+$/, '');

  return {
    id: r.id,
    jobId: job?.id || '',
    title,
    folderId: r.folder_id || 'unassigned',
    subjectLabel: folder?.name || r.subject_label || 'General',
    lecturer: r.lecturer || 'Prof. Lecturer',
    source: r.source || 'uploaded',
    status: job?.status || 'queued',
    progress: job?.progress ?? (job?.status === 'done' ? 100 : 30),
    stage: job?.stage || (job?.status === 'done' ? 'done' : 'uploaded'),
    durationSeconds: r.duration_seconds || 1800,
    createdAt: r.created_at,
    updatedAt: job?.updated_at || r.created_at,
    error: job?.error_message || undefined,
    warning: job?.warning || undefined,
    transcriptTruncated: Boolean(job?.transcript_truncated),
    transcript: transcript?.segments || [],
    notes: outputs.notes || null,
    cheatsheet: outputs.cheatsheet || null,
    mindmap: outputs.mindmap || null,
    suggestedQuestions: [
      `What are the core exam takeaways from ${title}?`,
      'Can you explain the main definitions mentioned in this lecture?',
      'What are the key trade-offs highlighted by the professor?',
    ],
  };
}

export function createRecordingsController(store: DatabaseStore = db) {
  return {
    /**
     * Uploads audio and queues pipeline processing.
     * Supports:
     * - Official contract: POST /api/recordings/upload (multipart field 'file')
     * - Frontend contract: POST /api/recordings (multipart field 'audio')
     */
    async upload(req: Request, res: Response) {
      try {
        const file = req.file;
        if (!file) {
          return res.status(400).json({ error: 'Audio file is required (multipart field "file" or "audio")' });
        }

        const sessionId =
          getSessionId(req) ||
          req.body.sessionId ||
          req.body.session_id ||
          `session-${uuidv4().slice(0, 8)}`;

        const recordingId = uuidv4();
        const jobId = uuidv4();

        const rawTitle = req.body.title || path.basename(file.originalname, path.extname(file.originalname));
        const cleanedTitle = rawTitle.replace(/[_-]+/g, ' ').trim();
        const requestedFolderId = req.body.folderId || req.body.folder_id || 'cs101';
        const resolvedFolder =
          requestedFolderId && requestedFolderId !== 'unassigned'
            ? await store.getFolder(String(requestedFolderId), sessionId)
            : null;
        const folderId = resolvedFolder ? resolvedFolder.id : null;
        const subjectLabel =
          req.body.subjectLabel ||
          req.body.subject_label ||
          resolvedFolder?.name ||
          'General';

        const parsedDuration = parseInt(req.body.durationSeconds || req.body.duration_seconds || '1800', 10);
        const durationSeconds = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 1800;
        const source = req.body.source === 'recorded' ? 'recorded' : 'uploaded';
        const lecturer =
          typeof req.body.lecturer === 'string' && req.body.lecturer.trim()
            ? req.body.lecturer.trim()
            : 'Prof. Lecturer';

        // 1. Create recording row
        const recording = await store.createRecording({
          id: recordingId,
          session_id: sessionId,
          original_filename: file.originalname,
          raw_audio_path: file.path,
          cleaned_audio_path: null,
          title: cleanedTitle,
          folder_id: folderId,
          duration_seconds: durationSeconds,
          source,
          subject_label: subjectLabel,
          lecturer,
        });

        // 2. Create job row with queued status
        const job = await store.createJob({
          id: jobId,
          recording_id: recordingId,
          status: 'queued',
        });

        // 3. Trigger asynchronous background orchestration
        jobOrchestrator.processJob(jobId);

        // 4. Return dual-compatible payload (for both official E2E contracts & frontend)
        return res.status(201).json({
          recording_id: recording.id,
          recordingId: recording.id,
          job_id: job.id,
          jobId: job.id,
          status: job.status,
          filename: recording.original_filename,
          title: recording.title,
        });
      } catch (err: any) {
        console.error('[RecordingsController] Upload error:', err);
        return res.status(500).json({ error: 'Failed to upload and queue audio', message: err.message });
      }
    },

    /**
     * Lists all recordings owned by the session (or all for local dev without header)
     */
    async list(req: Request, res: Response) {
      try {
        const sessionId = getSessionId(req);
        const recordings = await store.listRecordings(sessionId);
        const hydrated = await Promise.all(
          recordings.map((r) => hydrateRecording(r, store, sessionId))
        );
        return res.json(hydrated);
      } catch (err: any) {
        console.error('[RecordingsController] List error:', err);
        return res.status(500).json({ error: 'Failed to fetch recordings', message: err.message });
      }
    },

    /**
     * Retrieves single recording detail hydrated with all artifacts (enforcing ownership when session header present)
     */
    async getById(req: Request, res: Response) {
      try {
        const { id } = req.params;
        const sessionId = getSessionId(req);
        const recording = await store.getRecording(id, sessionId);

        if (!recording) {
          return res.status(404).json({ error: 'Recording not found' });
        }

        const responsePayload = await hydrateRecording(recording, store, sessionId);
        return res.json(responsePayload);
      } catch (err: any) {
        console.error('[RecordingsController] GetById error:', err);
        return res.status(500).json({ error: 'Failed to retrieve recording', message: err.message });
      }
    },

    /**
     * Updates recording metadata (title, folderId, lecturer, etc.) and returns the hydrated Recording object
     */
    async update(req: Request, res: Response) {
      try {
        const { id } = req.params;
        const sessionId = getSessionId(req);
        const body = req.body || {};
        const recUpdates: Partial<RecordingData> = {};

        if (body.title !== undefined) {
          if (typeof body.title !== 'string' || !body.title.trim()) {
            return res.status(400).json({ error: 'Title must be a non-empty string' });
          }
          recUpdates.title = body.title.trim();
        }

        if (body.folderId !== undefined || body.folder_id !== undefined) {
          const rawFolderId = body.folderId !== undefined ? body.folderId : body.folder_id;
          if (rawFolderId === null || rawFolderId === '' || rawFolderId === 'unassigned') {
            recUpdates.folder_id = null;
            recUpdates.subject_label = 'General';
          } else {
            const targetFolder = await store.getFolder(String(rawFolderId), sessionId);
            if (!targetFolder) {
              return res.status(404).json({ error: 'Target folder not found' });
            }
            recUpdates.folder_id = targetFolder.id;
            recUpdates.subject_label = targetFolder.name;
          }
        }

        if (body.lecturer !== undefined && typeof body.lecturer === 'string' && body.lecturer.trim()) {
          recUpdates.lecturer = body.lecturer.trim();
        }

        if (body.subjectLabel !== undefined && typeof body.subjectLabel === 'string' && body.subjectLabel.trim()) {
          recUpdates.subject_label = body.subjectLabel.trim();
        }

        if (Object.keys(recUpdates).length === 0) {
          return res.status(400).json({ error: 'No valid update fields provided' });
        }

        const updated = await store.updateRecording(id, recUpdates, sessionId);
        if (!updated) {
          return res.status(404).json({ error: 'Recording not found' });
        }

        const hydrated = await hydrateRecording(updated, store, sessionId);
        return res.json(hydrated);
      } catch (err: any) {
        console.error('[RecordingsController] Update error:', err);
        return res.status(500).json({ error: 'Failed to update recording', message: err.message });
      }
    },

    /**
     * Deletes recording (enforcing ownership when session header present)
     */
    async delete(req: Request, res: Response) {
      try {
        const { id } = req.params;
        const sessionId = getSessionId(req);
        const deleted = await store.deleteRecording(id, sessionId);
        if (!deleted) {
          return res.status(404).json({ error: 'Recording not found' });
        }
        return res.status(204).send();
      } catch (err: any) {
        console.error('[RecordingsController] Delete error:', err);
        return res.status(500).json({ error: 'Failed to delete recording', message: err.message });
      }
    },
  };
}

export const recordingsController = createRecordingsController(db);

