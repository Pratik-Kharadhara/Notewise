import { Pool } from 'pg';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { env } from '../config/env';
import { buildTranscriptTruncationWarning } from '../utils/transcriptGuard';
import {
  RecordingData,
  JobData,
  JobStatus,
  PipelineStage,
  TranscriptData,
  OutputData,
  OutputType,
  Folder,
} from '../types';

export interface QueryablePool {
  query(text: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface JobProgressState {
  hasCleanedAudio: boolean;
  hasTranscript: boolean;
  completedArtifactsCount: number;
}

/**
 * Derives UI pipeline stage and progress percentage from durable DB state
 * so restarts never reset or lose progress visibility.
 */
export function deriveJobStageAndProgress(
  status: JobStatus,
  state: JobProgressState
): { stage: PipelineStage; progress: number } {
  switch (status) {
    case 'done':
      return { stage: 'done', progress: 100 };
    case 'partial':
      return { stage: 'done', progress: 85 };
    case 'failed':
      return { stage: 'failed', progress: 0 };
    case 'queued':
      return { stage: 'uploaded', progress: 10 };
    case 'processing':
      if (state.hasTranscript || state.completedArtifactsCount > 0) {
        return { stage: 'generating_notes', progress: 75 };
      }
      if (state.hasCleanedAudio) {
        return { stage: 'transcription', progress: 55 };
      }
      return { stage: 'noise_reduction', progress: 35 };
  }
}

function toUuidOrRandom(value?: string): string {
  if (value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    return value;
  }
  return uuidv4();
}

function toIsoString(value: any, fallback?: string): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim()) return value;
  return fallback || new Date().toISOString();
}

function normalizeRecordingRow(row: any): RecordingData {
  return {
    id: row.id,
    session_id: row.session_id,
    original_filename: row.original_filename,
    raw_audio_path: row.raw_audio_path,
    cleaned_audio_path: row.cleaned_audio_path ?? null,
    created_at: toIsoString(row.created_at),
    title: row.title ?? undefined,
    folder_id: row.folder_id ?? null,
    duration_seconds:
      row.duration_seconds !== undefined && row.duration_seconds !== null
        ? Number(row.duration_seconds)
        : 1800,
    source: row.source === 'recorded' ? 'recorded' : 'uploaded',
    subject_label: row.subject_label ?? 'General',
    lecturer: row.lecturer ?? 'Prof. Lecturer',
  };
}

function normalizeFolderRow(row: any): Folder {
  return {
    id: row.id,
    user_id: row.user_id || 'default',
    name: row.name,
    description: row.description ?? '',
    color: (row.color || 'blue') as Folder['color'],
    icon: (row.icon || 'folder') as Folder['icon'],
    updatedAt: toIsoString(row.updated_at || row.updatedAt),
    ...(row.note_count !== undefined ? { noteCount: Number(row.note_count) } : {}),
  };
}

function createDefaultFolders(): Map<string, Folder> {
  const folders = new Map<string, Folder>();
  const defaults: Folder[] = [
    {
      id: 'cs101',
      user_id: 'default',
      name: 'CS101: Systems',
      description: 'Data structures, algorithms, operating systems, and memory architecture.',
      color: 'blue',
      icon: 'code',
      updatedAt: new Date().toISOString(),
    },
    {
      id: 'psychology',
      user_id: 'default',
      name: 'Psychology',
      description: 'Cognitive development, memory formation, and social behavior studies.',
      color: 'rose',
      icon: 'brain',
      updatedAt: new Date().toISOString(),
    },
    {
      id: 'history',
      user_id: 'default',
      name: 'World History',
      description: 'Industrialization, modern European geopolitics, and primary source seminars.',
      color: 'amber',
      icon: 'landmark',
      updatedAt: new Date().toISOString(),
    },
  ];
  defaults.forEach((f) => folders.set(f.id, f));
  return folders;
}

export class DatabaseStore {
  private pgPool: QueryablePool | null = null;
  private usePostgres = false;

  private memoryRecordings = new Map<string, RecordingData>();
  private memoryJobs = new Map<string, JobData>();
  private memoryTranscripts = new Map<string, TranscriptData>();
  private memoryOutputs = new Map<string, Map<OutputType, OutputData>>();
  private memoryFolders = createDefaultFolders();
  private seedJobIds = new Set<string>();

  constructor(pool?: QueryablePool | null) {
    if (pool) {
      this.pgPool = pool;
      this.usePostgres = true;
    }
  }

  isSeedJob(jobId: string): boolean {
    return this.seedJobIds.has(jobId);
  }

  loadSeeds(): void {
    const seedPath = path.resolve(__dirname, '..', '..', '..', 'database', 'seeds', 'seed_data.json');
    if (!fs.existsSync(seedPath)) return;

    try {
      const raw = fs.readFileSync(seedPath, 'utf-8');
      const data = JSON.parse(raw);
      if (!Array.isArray(data.recordings)) return;

      for (const rec of data.recordings) {
        const recObj: RecordingData = {
          id: rec.id,
          session_id: rec.session_id || 'seed-session',
          original_filename: rec.original_filename || 'lecture.wav',
          raw_audio_path: rec.raw_audio_path || '',
          cleaned_audio_path: rec.cleaned_audio_path || null,
          created_at: rec.created_at || new Date().toISOString(),
          title: rec.title || rec.original_filename?.replace(/\.[^/.]+$/, ''),
          folder_id: rec.folder_id || 'cs101',
          duration_seconds: rec.duration_seconds || 1800,
          source: 'uploaded',
          subject_label: 'Computer Science',
          lecturer: rec.lecturer || 'Prof. Lecturer',
        };
        this.memoryRecordings.set(recObj.id, recObj);

        if (rec.transcript && rec.job) {
          this.memoryTranscripts.set(rec.job.id, {
            id: `trans-${rec.job.id}`,
            job_id: rec.job.id,
            full_text: rec.transcript.full_text || '',
            segments: rec.transcript.segments || [],
            word_count: rec.transcript.word_count || 0,
            created_at: new Date().toISOString(),
          });
        }

        const outputKeys: OutputType[] = [];
        if (rec.outputs && rec.job) {
          const jobOuts = new Map<OutputType, OutputData>();
          for (const [key, content] of Object.entries(rec.outputs)) {
            const outType = key as OutputType;
            outputKeys.push(outType);
            jobOuts.set(outType, {
              id: `out-${rec.job.id}-${outType}`,
              job_id: rec.job.id,
              type: outType,
              content,
              created_at: new Date().toISOString(),
            });
          }
          this.memoryOutputs.set(rec.job.id, jobOuts);
        }

        if (rec.job) {
          this.seedJobIds.add(rec.job.id);
          const derived = deriveJobStageAndProgress(rec.job.status, {
            hasCleanedAudio: Boolean(recObj.cleaned_audio_path),
            hasTranscript: Boolean(rec.transcript),
            completedArtifactsCount: outputKeys.length,
          });
          const jobObj: JobData = {
            id: rec.job.id,
            recording_id: rec.id,
            status: rec.job.status,
            error_message: rec.job.error_message || null,
            stage: derived.stage,
            progress: derived.progress,
            completed_artifacts: outputKeys,
            created_at: rec.job.created_at || new Date().toISOString(),
            updated_at: rec.job.updated_at || new Date().toISOString(),
          };
          this.memoryJobs.set(jobObj.id, jobObj);
        }
      }
      console.log(`[Database] Loaded ${this.memoryRecordings.size} seed scenarios from seed_data.json.`);
    } catch (err) {
      console.warn('[Database] Could not parse seed_data.json:', err);
    }
  }

  async init(): Promise<void> {
    this.loadSeeds();

    if (!env.DATABASE_URL) {
      console.log('[Database] DATABASE_URL not set. Running in resilient in-memory mode.');
      return;
    }

    try {
      const pool = new Pool({
        connectionString: env.DATABASE_URL,
        ssl: env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
      });

      const client = await pool.connect();
      console.log('[Database] Connected successfully to PostgreSQL.');
      this.pgPool = pool;
      this.usePostgres = true;
      client.release();
    } catch (err) {
      console.warn('[Database] Unable to connect to PostgreSQL. Falling back to in-memory store:', (err as Error).message);
      this.usePostgres = false;
    }
  }

  // Recordings
  async createRecording(data: Omit<RecordingData, 'created_at'>): Promise<RecordingData> {
    const created_at = new Date().toISOString();
    const normalizedFolderId =
      data.folder_id && data.folder_id !== 'unassigned' ? data.folder_id : null;
    const fullData: RecordingData = {
      ...data,
      folder_id: normalizedFolderId,
      duration_seconds: data.duration_seconds ?? 1800,
      source: data.source || 'uploaded',
      subject_label: data.subject_label || 'General',
      lecturer: data.lecturer || 'Prof. Lecturer',
      created_at,
    };

    if (this.usePostgres && this.pgPool) {
      try {
        const query = `
          INSERT INTO recordings (
            id, session_id, original_filename, raw_audio_path, cleaned_audio_path,
            created_at, title, folder_id, duration_seconds, source, subject_label, lecturer
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          RETURNING *;
        `;
        const res = await this.pgPool.query(query, [
          fullData.id,
          fullData.session_id,
          fullData.original_filename,
          fullData.raw_audio_path,
          fullData.cleaned_audio_path || null,
          created_at,
          fullData.title || null,
          normalizedFolderId,
          fullData.duration_seconds,
          fullData.source,
          fullData.subject_label,
          fullData.lecturer,
        ]);
        const normalized = normalizeRecordingRow(res.rows[0]);
        this.memoryRecordings.set(fullData.id, normalized);
        return normalized;
      } catch (e) {
        console.error('[Database] Postgres createRecording error, saving to memory fallback:', e);
      }
    }

    this.memoryRecordings.set(fullData.id, fullData);
    return fullData;
  }

  async getRecording(id: string, sessionId?: string): Promise<RecordingData | null> {
    if (this.usePostgres && this.pgPool) {
      try {
        const query = sessionId
          ? 'SELECT * FROM recordings WHERE id = $1 AND session_id = $2'
          : 'SELECT * FROM recordings WHERE id = $1';
        const params = sessionId ? [id, sessionId] : [id];
        const res = await this.pgPool.query(query, params);
        if (res.rows.length > 0) {
          const normalized = normalizeRecordingRow(res.rows[0]);
          this.memoryRecordings.set(id, normalized);
          return normalized;
        }
        return null;
      } catch (e) {
        console.error('[Database] Postgres getRecording error:', e);
      }
    }
    const found = this.memoryRecordings.get(id) || null;
    if (!found) return null;
    if (sessionId && found.session_id !== sessionId) return null;
    return found;
  }

  async updateRecording(
    id: string,
    updates: Partial<RecordingData>,
    sessionId?: string
  ): Promise<RecordingData | null> {
    const existing = await this.getRecording(id, sessionId);
    if (!existing) return null;

    const cleanUpdates: Record<string, any> = {};
    if (updates.cleaned_audio_path !== undefined) {
      cleanUpdates.cleaned_audio_path = updates.cleaned_audio_path;
    }
    if (updates.title !== undefined) {
      cleanUpdates.title = updates.title;
    }
    if (updates.folder_id !== undefined) {
      cleanUpdates.folder_id =
        updates.folder_id && updates.folder_id !== 'unassigned' ? updates.folder_id : null;
    }
    if (updates.duration_seconds !== undefined) {
      cleanUpdates.duration_seconds = updates.duration_seconds;
    }
    if (updates.source !== undefined) {
      cleanUpdates.source = updates.source;
    }
    if (updates.subject_label !== undefined) {
      cleanUpdates.subject_label = updates.subject_label;
    }
    if (updates.lecturer !== undefined) {
      cleanUpdates.lecturer = updates.lecturer;
    }

    if (this.usePostgres && this.pgPool) {
      try {
        const columns = Object.keys(cleanUpdates);
        if (columns.length === 0) return existing;

        const setClauses = columns.map((col, idx) => `${col} = $${idx + 1}`);
        const values: any[] = columns.map((col) => cleanUpdates[col]);
        values.push(id);

        let whereClause = `WHERE id = $${values.length}`;
        if (sessionId) {
          values.push(sessionId);
          whereClause += ` AND session_id = $${values.length}`;
        }

        const query = `UPDATE recordings SET ${setClauses.join(', ')} ${whereClause} RETURNING *;`;
        const res = await this.pgPool.query(query, values);
        if (res.rows.length === 0) return null;

        const normalized = normalizeRecordingRow(res.rows[0]);
        this.memoryRecordings.set(id, normalized);
        return normalized;
      } catch (e) {
        console.error('[Database] Postgres updateRecording error:', e);
        throw e;
      }
    }

    const merged: RecordingData = { ...existing, ...cleanUpdates };
    this.memoryRecordings.set(id, merged);
    return merged;
  }

  async listRecordings(sessionId?: string): Promise<RecordingData[]> {
    if (this.usePostgres && this.pgPool) {
      try {
        const query = sessionId
          ? 'SELECT * FROM recordings WHERE session_id = $1 ORDER BY created_at DESC'
          : 'SELECT * FROM recordings ORDER BY created_at DESC';
        const params = sessionId ? [sessionId] : [];
        const res = await this.pgPool.query(query, params);
        return res.rows.map((row) => normalizeRecordingRow(row));
      } catch (e) {
        console.error('[Database] Postgres listRecordings error:', e);
      }
    }
    const all = Array.from(this.memoryRecordings.values());
    const filtered = sessionId ? all.filter((r) => r.session_id === sessionId) : all;
    return filtered.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  }

  async deleteRecording(id: string, sessionId?: string): Promise<boolean> {
    if (this.usePostgres && this.pgPool) {
      try {
        const query = sessionId
          ? 'DELETE FROM recordings WHERE id = $1 AND session_id = $2 RETURNING id'
          : 'DELETE FROM recordings WHERE id = $1 RETURNING id';
        const params = sessionId ? [id, sessionId] : [id];
        const res = await this.pgPool.query(query, params);
        if (res.rows.length === 0) return false;
        this.memoryRecordings.delete(id);
        return true;
      } catch (e) {
        console.error('[Database] Postgres deleteRecording error:', e);
        throw e;
      }
    }
    const existing = this.memoryRecordings.get(id);
    if (!existing) return false;
    if (sessionId && existing.session_id !== sessionId) return false;
    return this.memoryRecordings.delete(id);
  }

  // Hydrate stage, progress, and completed_artifacts from durable state when missing in memory
  private async hydrateJobRow(row: JobData): Promise<JobData> {
    const cached = this.memoryJobs.get(row.id);

    let artifacts: OutputType[] = cached?.completed_artifacts || [];
    const memTranscript = this.memoryTranscripts.get(row.id);
    let hasTranscript = Boolean(memTranscript);
    let transcriptWordCount = memTranscript?.word_count || 0;
    let hasCleanedAudio = Boolean(this.memoryRecordings.get(row.recording_id)?.cleaned_audio_path);

    if (this.usePostgres && this.pgPool) {
      try {
        const [outRes, transRes, recRes] = await Promise.all([
          this.pgPool.query('SELECT type FROM outputs WHERE job_id = $1', [row.id]),
          this.pgPool.query('SELECT word_count FROM transcripts WHERE job_id = $1 LIMIT 1', [row.id]),
          this.pgPool.query('SELECT cleaned_audio_path FROM recordings WHERE id = $1', [row.recording_id]),
        ]);
        artifacts = outRes.rows
          .map((r) => r.type as OutputType)
          .filter((t) => t !== 'qa');
        hasTranscript = transRes.rows.length > 0 || hasTranscript;
        transcriptWordCount = Number(transRes.rows[0]?.word_count) || transcriptWordCount;
        hasCleanedAudio = Boolean(recRes.rows[0]?.cleaned_audio_path) || hasCleanedAudio;
      } catch (e) {
        console.error('[Database] Postgres hydrateJobRow error:', e);
      }
    } else {
      const memOuts = this.memoryOutputs.get(row.id);
      if (memOuts) {
        artifacts = Array.from(memOuts.keys()).filter((t) => t !== 'qa');
      }
    }

    const derived = deriveJobStageAndProgress(row.status, {
      hasCleanedAudio,
      hasTranscript,
      completedArtifactsCount: artifacts.length,
    });
    const derivedWarning = buildTranscriptTruncationWarning(transcriptWordCount);
    const warning = cached?.warning ?? row.warning ?? derivedWarning;
    const transcriptTruncated = Boolean(
      cached?.transcript_truncated ?? row.transcript_truncated ?? derivedWarning
    );

    return {
      ...cached,
      ...row,
      stage: cached?.stage ?? row.stage ?? derived.stage,
      progress: cached?.progress ?? row.progress ?? derived.progress,
      warning,
      transcript_truncated: transcriptTruncated,
      completed_artifacts: artifacts,
    };
  }

  // Jobs
  async createJob(data: { id: string; recording_id: string; status: JobData['status'] }): Promise<JobData> {
    const now = new Date().toISOString();
    const job: JobData = {
      id: data.id,
      recording_id: data.recording_id,
      status: data.status,
      stage: 'uploaded',
      progress: 10,
      error_message: null,
      completed_artifacts: [],
      created_at: now,
      updated_at: now,
    };

    if (this.usePostgres && this.pgPool) {
      try {
        await this.pgPool.query(
          `INSERT INTO jobs (id, recording_id, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5);`,
          [job.id, job.recording_id, job.status, now, now]
        );
      } catch (e) {
        console.error('[Database] Postgres createJob error:', e);
      }
    }

    this.memoryJobs.set(job.id, job);
    return job;
  }

  async getJob(id: string): Promise<JobData | null> {
    if (this.usePostgres && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT * FROM jobs WHERE id = $1', [id]);
        if (res.rows.length > 0) {
          return this.hydrateJobRow(res.rows[0]);
        }
      } catch (e) {
        console.error('[Database] Postgres getJob error:', e);
      }
    }
    const mem = this.memoryJobs.get(id);
    return mem ? this.hydrateJobRow(mem) : null;
  }

  async getJobByRecordingId(recordingId: string): Promise<JobData | null> {
    if (this.usePostgres && this.pgPool) {
      try {
        const res = await this.pgPool.query(
          'SELECT * FROM jobs WHERE recording_id = $1 ORDER BY created_at DESC LIMIT 1',
          [recordingId]
        );
        if (res.rows.length > 0) {
          return this.hydrateJobRow(res.rows[0]);
        }
      } catch (e) {
        console.error('[Database] Postgres getJobByRecordingId error:', e);
      }
    }
    for (const job of this.memoryJobs.values()) {
      if (job.recording_id === recordingId) {
        return this.hydrateJobRow(job);
      }
    }
    return null;
  }

  async listJobsByStatuses(statuses: JobStatus[]): Promise<JobData[]> {
    if (statuses.length === 0) return [];

    if (this.usePostgres && this.pgPool) {
      try {
        const res = await this.pgPool.query(
          'SELECT * FROM jobs WHERE status = ANY($1) ORDER BY created_at ASC',
          [statuses]
        );
        return Promise.all(res.rows.map((row) => this.hydrateJobRow(row)));
      } catch (e) {
        console.error('[Database] Postgres listJobsByStatuses error:', e);
      }
    }

    const matching = Array.from(this.memoryJobs.values()).filter((j) =>
      statuses.includes(j.status)
    );
    return Promise.all(matching.map((j) => this.hydrateJobRow(j)));
  }

  async updateJob(id: string, updates: Partial<JobData>): Promise<JobData | null> {
    const existing = await this.getJob(id);
    if (!existing) return null;

    // Strip undefined fields so partial updates never clobber existing values like error_message
    const definedUpdates: Partial<JobData> = {};
    for (const [key, value] of Object.entries(updates)) {
      if (value !== undefined) {
        (definedUpdates as Record<string, any>)[key] = value;
      }
    }

    const merged: JobData = {
      ...existing,
      ...definedUpdates,
      updated_at: new Date().toISOString(),
    };
    this.memoryJobs.set(id, merged);

    if (this.usePostgres && this.pgPool) {
      try {
        const hasErrorMessageUpdate =
          Object.prototype.hasOwnProperty.call(updates, 'error_message') &&
          updates.error_message !== undefined;
        await this.pgPool.query(
          `UPDATE jobs 
           SET status = COALESCE($1, status),
               error_message = CASE WHEN $2::boolean THEN $3 ELSE error_message END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $4`,
          [
            updates.status || null,
            hasErrorMessageUpdate,
            hasErrorMessageUpdate ? updates.error_message : null,
            id,
          ]
        );
      } catch (e) {
        console.error('[Database] Postgres updateJob error:', e);
      }
    }

    return merged;
  }

  // Transcripts
  async saveTranscript(transcript: TranscriptData): Promise<TranscriptData> {
    this.memoryTranscripts.set(transcript.job_id, transcript);

    if (this.usePostgres && this.pgPool) {
      try {
        await this.pgPool.query(
          `INSERT INTO transcripts (id, job_id, full_text, segments, word_count, created_at)
           VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
           ON CONFLICT (job_id) DO UPDATE 
           SET full_text = EXCLUDED.full_text,
               segments = EXCLUDED.segments,
               word_count = EXCLUDED.word_count;`,
          [
            toUuidOrRandom(transcript.id || transcript.job_id),
            transcript.job_id,
            transcript.full_text,
            JSON.stringify(transcript.segments),
            transcript.word_count,
          ]
        );
      } catch (e) {
        console.error('[Database] Postgres saveTranscript error:', e);
      }
    }

    return transcript;
  }

  async getTranscript(jobId: string): Promise<TranscriptData | null> {
    if (this.usePostgres && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT * FROM transcripts WHERE job_id = $1', [jobId]);
        if (res.rows.length > 0) {
          const row = res.rows[0];
          const warning = buildTranscriptTruncationWarning(Number(row.word_count) || 0);
          return {
            id: row.id,
            job_id: row.job_id,
            full_text: row.full_text,
            segments: typeof row.segments === 'string' ? JSON.parse(row.segments) : row.segments,
            word_count: row.word_count,
            transcript_truncated: Boolean(warning),
            warning,
            created_at: row.created_at,
          };
        }
      } catch (e) {
        console.error('[Database] Postgres getTranscript error:', e);
      }
    }
    const mem = this.memoryTranscripts.get(jobId);
    if (!mem) return null;
    const warning = mem.warning ?? buildTranscriptTruncationWarning(mem.word_count);
    return {
      ...mem,
      transcript_truncated: Boolean(mem.transcript_truncated ?? warning),
      warning,
    };
  }

  // Outputs
  async saveOutput(output: OutputData): Promise<OutputData> {
    let jobOuts = this.memoryOutputs.get(output.job_id);
    if (!jobOuts) {
      jobOuts = new Map<OutputType, OutputData>();
      this.memoryOutputs.set(output.job_id, jobOuts);
    }
    jobOuts.set(output.type, output);

    const job = this.memoryJobs.get(output.job_id);
    if (job) {
      job.completed_artifacts = Array.from(jobOuts.keys()).filter((t) => t !== 'qa');
    }

    if (this.usePostgres && this.pgPool) {
      try {
        await this.pgPool.query(
          `INSERT INTO outputs (id, job_id, type, content, created_at)
           VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
           ON CONFLICT (job_id, type) DO UPDATE
           SET content = EXCLUDED.content,
               created_at = CURRENT_TIMESTAMP;`,
          [
            toUuidOrRandom(output.id),
            output.job_id,
            output.type,
            JSON.stringify(output.content),
          ]
        );
      } catch (e) {
        console.error('[Database] Postgres saveOutput error:', e);
      }
    }

    return output;
  }

  async getOutput(jobId: string, type: OutputType): Promise<OutputData | null> {
    if (this.usePostgres && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT * FROM outputs WHERE job_id = $1 AND type = $2', [jobId, type]);
        if (res.rows.length > 0) {
          const row = res.rows[0];
          return {
            id: row.id,
            job_id: row.job_id,
            type: row.type,
            content: typeof row.content === 'string' ? JSON.parse(row.content) : row.content,
            created_at: row.created_at,
          };
        }
      } catch (e) {
        console.error('[Database] Postgres getOutput error:', e);
      }
    }
    const jobOuts = this.memoryOutputs.get(jobId);
    return jobOuts?.get(type) || null;
  }

  async getAllOutputs(jobId: string): Promise<Record<string, any>> {
    const result: Record<string, any> = {};

    if (this.usePostgres && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT type, content FROM outputs WHERE job_id = $1', [jobId]);
        for (const row of res.rows) {
          result[row.type] = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
        }
        if (Object.keys(result).length > 0) return result;
      } catch (e) {
        console.error('[Database] Postgres getAllOutputs error:', e);
      }
    }

    const jobOuts = this.memoryOutputs.get(jobId);
    if (jobOuts) {
      for (const [type, data] of jobOuts.entries()) {
        result[type] = data.content;
      }
    }
    return result;
  }

  // Folders (supporting Frontend UI with Postgres + in-memory parity)
  async listFolders(userId?: string): Promise<Folder[]> {
    if (this.usePostgres && this.pgPool) {
      try {
        const query = userId
          ? `
            SELECT f.*, COUNT(r.id)::int AS note_count
            FROM folders f
            LEFT JOIN recordings r ON r.folder_id = f.id AND r.session_id = $1
            WHERE f.user_id = $1 OR f.user_id = 'default'
            GROUP BY f.id
            ORDER BY (f.user_id = $1) DESC, f.updated_at DESC
          `
          : `
            SELECT f.*, COUNT(r.id)::int AS note_count
            FROM folders f
            LEFT JOIN recordings r ON r.folder_id = f.id
            GROUP BY f.id
            ORDER BY f.updated_at DESC
          `;
        const params = userId ? [userId] : [];
        const res = await this.pgPool.query(query, params);
        return res.rows.map((row) => normalizeFolderRow(row));
      } catch (e) {
        console.error('[Database] Postgres listFolders error:', e);
      }
    }

    const all = Array.from(this.memoryFolders.values());
    if (!userId) return all;
    return all.filter((f) => !f.user_id || f.user_id === 'default' || f.user_id === userId);
  }

  async getFolder(id: string, userId?: string): Promise<Folder | null> {
    if (this.usePostgres && this.pgPool) {
      try {
        const query = userId
          ? `SELECT * FROM folders WHERE id = $1 AND (user_id = $2 OR user_id = 'default')`
          : `SELECT * FROM folders WHERE id = $1`;
        const params = userId ? [id, userId] : [id];
        const res = await this.pgPool.query(query, params);
        if (res.rows.length > 0) {
          return normalizeFolderRow(res.rows[0]);
        }
        return null;
      } catch (e) {
        console.error('[Database] Postgres getFolder error:', e);
      }
    }

    const found = this.memoryFolders.get(id) || null;
    if (!found) return null;
    if (userId && found.user_id && found.user_id !== 'default' && found.user_id !== userId) {
      return null;
    }
    return found;
  }

  async createFolder(
    folder: Omit<Folder, 'updatedAt'>,
    userId?: string
  ): Promise<Folder> {
    const nowIso = new Date().toISOString();
    const ownerId = userId || folder.user_id || 'default';
    const full: Folder = {
      ...folder,
      user_id: ownerId,
      updatedAt: nowIso,
    };

    if (this.usePostgres && this.pgPool) {
      try {
        const query = `
          INSERT INTO folders (id, user_id, name, description, color, icon, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          RETURNING *;
        `;
        const res = await this.pgPool.query(query, [
          full.id,
          ownerId,
          full.name,
          full.description || '',
          full.color || 'blue',
          full.icon || 'folder',
          nowIso,
          nowIso,
        ]);
        const normalized = normalizeFolderRow(res.rows[0]);
        this.memoryFolders.set(normalized.id, normalized);
        return normalized;
      } catch (e) {
        console.error('[Database] Postgres createFolder error, saving to memory fallback:', e);
      }
    }

    this.memoryFolders.set(full.id, full);
    return full;
  }

  async updateFolder(
    id: string,
    updates: Partial<Folder>,
    userId?: string
  ): Promise<Folder | null> {
    const cleanUpdates: Record<string, any> = {};
    if (updates.name !== undefined) cleanUpdates.name = updates.name;
    if (updates.description !== undefined) cleanUpdates.description = updates.description;
    if (updates.color !== undefined) cleanUpdates.color = updates.color;
    if (updates.icon !== undefined) cleanUpdates.icon = updates.icon;

    if (this.usePostgres && this.pgPool) {
      try {
        const nowIso = new Date().toISOString();
        const columns = Object.keys(cleanUpdates);
        if (columns.length === 0) {
          return this.getFolder(id, userId);
        }

        const setClauses = columns.map((col, idx) => `${col} = $${idx + 1}`);
        const values: any[] = columns.map((col) => cleanUpdates[col]);
        values.push(nowIso);
        setClauses.push(`updated_at = $${values.length}`);
        values.push(id);

        let whereClause = `WHERE id = $${values.length}`;
        if (userId) {
          values.push(userId);
          whereClause += ` AND user_id = $${values.length}`;
        }

        const query = `UPDATE folders SET ${setClauses.join(', ')} ${whereClause} RETURNING *;`;
        const res = await this.pgPool.query(query, values);
        if (res.rows.length === 0) return null;

        const normalized = normalizeFolderRow(res.rows[0]);
        this.memoryFolders.set(id, normalized);
        return normalized;
      } catch (e) {
        console.error('[Database] Postgres updateFolder error:', e);
        throw e;
      }
    }

    const existing = this.memoryFolders.get(id);
    if (!existing) return null;
    if (userId && existing.user_id && existing.user_id !== userId) return null;

    const merged: Folder = {
      ...existing,
      ...cleanUpdates,
      updatedAt: new Date().toISOString(),
    };
    this.memoryFolders.set(id, merged);
    return merged;
  }

  async deleteFolder(id: string, userId?: string): Promise<boolean> {
    if (this.usePostgres && this.pgPool) {
      try {
        const query = userId
          ? 'DELETE FROM folders WHERE id = $1 AND user_id = $2 RETURNING id'
          : 'DELETE FROM folders WHERE id = $1 RETURNING id';
        const params = userId ? [id, userId] : [id];
        const res = await this.pgPool.query(query, params);
        if (res.rows.length === 0) return false;
      } catch (e) {
        console.error('[Database] Postgres deleteFolder error:', e);
        throw e;
      }
    } else {
      const existing = this.memoryFolders.get(id);
      if (!existing) return false;
      if (userId && existing.user_id && existing.user_id !== userId) return false;
    }

    const deleted = this.memoryFolders.delete(id);
    // Keep in-memory recordings aligned with FK ON DELETE SET NULL
    for (const [recId, rec] of this.memoryRecordings.entries()) {
      if (rec.folder_id === id) {
        this.memoryRecordings.set(recId, { ...rec, folder_id: null });
      }
    }
    return this.usePostgres ? true : deleted;
  }
}

export const db = new DatabaseStore();

export async function initDatabase(): Promise<void> {
  return db.init();
}
