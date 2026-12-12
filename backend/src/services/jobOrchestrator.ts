import fs from 'fs';
import path from 'path';
import { env } from '../config/env';
import { db, DatabaseStore } from '../db';
import { audioClient, AudioClient } from './audioClient';
import { AudioChunk, chunkAudio, concatWavFiles, convertToWav } from './audioConverter';
import {
  stitchChunkTranscriptions,
  TranscriptionResult,
  whisperService,
  WhisperService,
} from './whisperService';
import { llmService, LLMService } from './llmService';
import { buildTranscriptTruncationWarning } from '../utils/transcriptGuard';
import { JobData, JobStatus, OutputType, PipelineStage } from '../types';

export interface OrchestratorDeps {
  convertToWav?: (inputPath: string) => Promise<string>;
  chunkAudio?: (filePath: string, jobId?: string) => Promise<AudioChunk[]>;
  audioClient?: Pick<AudioClient, 'cleanAudio'>;
  whisperService?: Pick<WhisperService, 'transcribe'> & Partial<Pick<WhisperService, 'transcribeChunks'>>;
}

export function formatJobStatusResponse(
  job: JobData,
  extra: { retried_artifacts?: OutputType[]; success?: boolean; message?: string } = {}
) {
  return {
    ...(extra.success !== undefined ? { success: extra.success } : {}),
    ...(extra.message !== undefined ? { message: extra.message } : {}),
    id: job.id,
    jobId: job.id,
    job_id: job.id,
    recording_id: job.recording_id,
    recordingId: job.recording_id,
    status: job.status,
    stage: job.stage || (job.status === 'done' ? 'done' : 'processing'),
    progress: job.progress ?? (job.status === 'done' ? 100 : 40),
    error_message: job.error_message || null,
    error: job.error_message || undefined,
    warning: job.warning || null,
    transcript_truncated: Boolean(job.transcript_truncated),
    completed_artifacts: job.completed_artifacts || [],
    ...(extra.retried_artifacts !== undefined
      ? { retried_artifacts: extra.retried_artifacts }
      : {}),
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

export class JobOrchestrator {
  private processingJobs = new Set<string>();
  private convertToWavFn: (inputPath: string) => Promise<string>;
  private chunkAudioFn: (filePath: string, jobId?: string) => Promise<AudioChunk[]>;
  private audioCleaner: Pick<AudioClient, 'cleanAudio'>;
  private transcriber: Pick<WhisperService, 'transcribe'> & Partial<Pick<WhisperService, 'transcribeChunks'>>;

  constructor(
    private llm: LLMService = llmService,
    private database: DatabaseStore = db,
    deps: OrchestratorDeps = {}
  ) {
    this.convertToWavFn = deps.convertToWav ?? convertToWav;
    this.chunkAudioFn = deps.chunkAudio ?? chunkAudio;
    this.audioCleaner = deps.audioClient ?? audioClient;
    this.transcriber = deps.whisperService ?? whisperService;
  }

  /**
   * Triggers asynchronous background pipeline execution for a newly queued job.
   */
  async processJob(jobId: string): Promise<void> {
    if (this.processingJobs.has(jobId)) {
      return;
    }
    this.processingJobs.add(jobId);

    // Run pipeline asynchronously so HTTP response returns immediately
    setImmediate(async () => {
      try {
        await this.runPipeline(jobId);
      } catch (err: any) {
        console.error(`[JobOrchestrator] Job ${jobId} failed with critical error:`, err);
        await this.database.updateJob(jobId, {
          status: 'failed',
          stage: 'failed',
          progress: 0,
          error_message: err.message || 'Pipeline execution failed',
        });
      } finally {
        this.processingJobs.delete(jobId);
      }
    });
  }

  /**
   * Core 7-stage linear pipeline
   */
  private async runPipeline(jobId: string): Promise<void> {
    const job = await this.database.getJob(jobId);
    if (!job) return;

    const recording = await this.database.getRecording(job.recording_id);
    if (!recording) throw new Error('Associated recording not found');

    console.log(`[JobOrchestrator] Starting pipeline for job: ${jobId} (${recording.original_filename})`);

    // Stage 1 & 2: Update status to processing
    await this.database.updateJob(jobId, {
      status: 'processing',
      stage: 'uploaded',
      progress: 20,
    });

    let transcript = await this.database.getTranscript(jobId);

    if (!transcript) {
      let wavPathToCleanup: string | null = null;
      let persistedCleanedPath = recording.cleaned_audio_path || '';
      const chunkDirsToCleanup = new Set<string>();
      const cleanedTempChunkFiles: string[] = [];

      try {
        let cleanedWavPath = persistedCleanedPath;
        let transcriptionChunks: AudioChunk[] | null = null;

        if (cleanedWavPath && fs.existsSync(cleanedWavPath)) {
          console.log(`[JobOrchestrator] [Stage 3] Reusing existing cleaned audio for job ${jobId}`);
        } else {
          console.log(`[JobOrchestrator] [Stage 3] Preparing, chunking & cleaning audio for job ${jobId}...`);
          await this.database.updateJob(jobId, { stage: 'noise_reduction', progress: 35 });

          if (!recording.raw_audio_path) {
            throw new Error('Recording raw_audio_path is missing');
          }

          const wavPath = await this.convertToWavFn(recording.raw_audio_path);
          if (
            path.resolve(wavPath) !== path.resolve(recording.raw_audio_path) &&
            path.basename(wavPath).startsWith('converted-')
          ) {
            wavPathToCleanup = wavPath;
          }

          const rawChunks = await this.chunkAudioFn(wavPath, jobId);
          for (const chunk of rawChunks) {
            if (
              path.resolve(chunk.filePath) !== path.resolve(wavPath) &&
              path.dirname(chunk.filePath).includes(`${path.sep}chunks${path.sep}`)
            ) {
              chunkDirsToCleanup.add(path.dirname(chunk.filePath));
            }
          }

          // Clean each chunk sequentially to respect audio-service 100 MB limit and CPU resources
          const cleanedChunks: AudioChunk[] = [];
          let anyChunkCleaned = false;

          for (const chunk of rawChunks) {
            const cleanTag = rawChunks.length > 1
              ? `${jobId}-c${String(chunk.index).padStart(3, '0')}`
              : jobId;
            const cleanedChunkPath = await this.audioCleaner.cleanAudio(chunk.filePath, cleanTag);
            const wasCleaned = path.resolve(cleanedChunkPath) !== path.resolve(chunk.filePath);
            if (wasCleaned) {
              anyChunkCleaned = true;
              if (rawChunks.length > 1) {
                cleanedTempChunkFiles.push(cleanedChunkPath);
              }
            }
            cleanedChunks.push({ ...chunk, filePath: cleanedChunkPath });
          }

          transcriptionChunks = cleanedChunks;

          if (rawChunks.length === 1) {
            if (anyChunkCleaned || !wavPathToCleanup) {
              cleanedWavPath = cleanedChunks[0].filePath;
              persistedCleanedPath = cleanedWavPath;
              await this.database.updateRecording(recording.id, { cleaned_audio_path: cleanedWavPath });
            } else {
              cleanedWavPath = wavPath;
            }
          } else if (anyChunkCleaned) {
            const mergedCleanedPath = path.join(env.CLEANED_DIR, `cleaned-${jobId}.wav`);
            const concatTempDir = chunkDirsToCleanup.values().next().value;
            cleanedWavPath = await concatWavFiles(
              cleanedChunks.map((c) => c.filePath),
              mergedCleanedPath,
              concatTempDir
            );
            persistedCleanedPath = cleanedWavPath;
            await this.database.updateRecording(recording.id, { cleaned_audio_path: cleanedWavPath });
          } else if (!wavPathToCleanup) {
            cleanedWavPath = wavPath;
            persistedCleanedPath = cleanedWavPath;
            await this.database.updateRecording(recording.id, { cleaned_audio_path: cleanedWavPath });
          } else {
            cleanedWavPath = wavPath;
          }
        }

        // Stage 4: Whisper Transcription (chunked + stitched timestamps)
        console.log(`[JobOrchestrator] [Stage 4] Transcribing audio for job ${jobId}...`);
        await this.database.updateJob(jobId, { stage: 'transcription', progress: 55 });

        if (!transcriptionChunks) {
          transcriptionChunks = await this.chunkAudioFn(cleanedWavPath, jobId);
          for (const chunk of transcriptionChunks) {
            if (
              cleanedWavPath &&
              path.resolve(chunk.filePath) !== path.resolve(cleanedWavPath) &&
              path.dirname(chunk.filePath).includes(`${path.sep}chunks${path.sep}`)
            ) {
              chunkDirsToCleanup.add(path.dirname(chunk.filePath));
            }
          }
        }

        let transcriptionResult: TranscriptionResult;
        if (transcriptionChunks.length === 1 && transcriptionChunks[0].startTime === 0) {
          transcriptionResult = await this.transcriber.transcribe(transcriptionChunks[0].filePath);
        } else if (this.transcriber.transcribeChunks) {
          transcriptionResult = await this.transcriber.transcribeChunks(transcriptionChunks);
        } else {
          const ordered = [...transcriptionChunks].sort((a, b) => a.index - b.index);
          const partialResults: Array<{ chunk: AudioChunk; result: TranscriptionResult }> = [];
          for (const chunk of ordered) {
            const res = await this.transcriber.transcribe(chunk.filePath);
            partialResults.push({ chunk, result: res });
          }
          transcriptionResult = stitchChunkTranscriptions(partialResults);
        }

        const lengthWarning = buildTranscriptTruncationWarning(transcriptionResult.wordCount);
        if (lengthWarning) {
          console.warn(`[JobOrchestrator] [Stage 4] ${lengthWarning}`);
        }

        transcript = await this.database.saveTranscript({
          id: `trans-${jobId}`,
          job_id: jobId,
          full_text: transcriptionResult.fullText,
          segments: transcriptionResult.segments,
          word_count: transcriptionResult.wordCount,
          transcript_truncated: Boolean(lengthWarning),
          warning: lengthWarning,
          created_at: new Date().toISOString(),
        });
      } finally {
        // Delete temporary chunk directories, per-chunk cleaned temp files, and temporary converted-*.wav files
        for (const chunkDir of chunkDirsToCleanup) {
          try {
            if (fs.existsSync(chunkDir)) {
              fs.rmSync(chunkDir, { recursive: true, force: true });
            }
          } catch {
            // Best-effort cleanup
          }
        }
        for (const tmpCleaned of cleanedTempChunkFiles) {
          try {
            if (
              fs.existsSync(tmpCleaned) &&
              (!persistedCleanedPath || path.resolve(tmpCleaned) !== path.resolve(persistedCleanedPath)) &&
              (!recording.raw_audio_path || path.resolve(tmpCleaned) !== path.resolve(recording.raw_audio_path))
            ) {
              fs.unlinkSync(tmpCleaned);
            }
          } catch {
            // Best-effort cleanup
          }
        }
        if (wavPathToCleanup) {
          try {
            if (
              fs.existsSync(wavPathToCleanup) &&
              (!recording.raw_audio_path || path.resolve(wavPathToCleanup) !== path.resolve(recording.raw_audio_path)) &&
              (!persistedCleanedPath || path.resolve(wavPathToCleanup) !== path.resolve(persistedCleanedPath))
            ) {
              fs.unlinkSync(wavPathToCleanup);
            }
          } catch {
            // Best-effort cleanup
          }
        }
      }
    } else {
      console.log(`[JobOrchestrator] [Stage 3-4] Reusing existing transcript for job ${jobId}`);
    }

    // Stage 5: Generation (3 Independent LLM Calls)
    const lengthWarning =
      transcript.warning ?? buildTranscriptTruncationWarning(transcript.word_count);
    console.log(`[JobOrchestrator] [Stage 5] Generating study notes, cheatsheet & mindmap...`);
    await this.database.updateJob(jobId, {
      stage: 'generating_notes',
      progress: 75,
      warning: lengthWarning,
      transcript_truncated: Boolean(lengthWarning),
    });

    await this.generateOutputsForJob(jobId, transcript.full_text, recording.title);
  }

  /**
   * Independent parallel LLM generation for missing artifacts with Partial-Success handling
   */
  private async generateOutputsForJob(
    jobId: string,
    fullText: string,
    lectureTitle?: string
  ): Promise<void> {
    const existingOutputs = await this.database.getAllOutputs(jobId);
    const completedArtifacts: OutputType[] = [];
    const failureReasons: string[] = [];

    const artifactSpecs: Array<{
      type: 'notes' | 'cheatsheet' | 'mindmap';
      label: string;
      run: () => Promise<any>;
    }> = [
      {
        type: 'notes',
        label: 'Notes',
        run: () => this.llm.generateNotes(fullText, lectureTitle),
      },
      {
        type: 'cheatsheet',
        label: 'Cheatsheet',
        run: () => this.llm.generateCheatsheet(fullText),
      },
      {
        type: 'mindmap',
        label: 'Mindmap',
        run: () => this.llm.generateMindmap(fullText, lectureTitle),
      },
    ];

    const missingTasks: Array<Promise<{ type: OutputType }>> = [];

    for (const spec of artifactSpecs) {
      if (existingOutputs[spec.type]) {
        completedArtifacts.push(spec.type);
      } else {
        missingTasks.push(
          (async () => {
            const content = await spec.run();
            await this.database.saveOutput({
              job_id: jobId,
              type: spec.type,
              content,
            });
            return { type: spec.type };
          })()
        );
      }
    }

    const missingSpecs = artifactSpecs.filter((s) => !existingOutputs[s.type]);
    const settled = await Promise.allSettled(missingTasks);

    settled.forEach((res, idx) => {
      const spec = missingSpecs[idx];
      if (res.status === 'fulfilled') {
        completedArtifacts.push(res.value.type);
      } else {
        const msg = res.reason?.message || String(res.reason || 'Unknown error');
        console.error(`[JobOrchestrator] ${spec.label} generation failed for job ${jobId}:`, msg);
        failureReasons.push(`${spec.type}: ${msg}`);
      }
    });

    // Partial-success state machine rule:
    // If all 3 succeed -> done
    // If 1 or 2 succeed -> partial
    // If 0 succeed -> failed
    let finalStatus: JobStatus = 'failed';
    let finalStage: PipelineStage = 'failed';
    let finalProgress = 0;

    if (completedArtifacts.length === 3) {
      finalStatus = 'done';
      finalStage = 'done';
      finalProgress = 100;
    } else if (completedArtifacts.length > 0) {
      finalStatus = 'partial';
      finalStage = 'done';
      finalProgress = 85;
    }

    const detailSummary = failureReasons.join('; ');
    await this.database.updateJob(jobId, {
      status: finalStatus,
      stage: finalStage,
      progress: finalProgress,
      completed_artifacts: completedArtifacts,
      error_message:
        finalStatus === 'partial'
          ? `Partial generation failure (${detailSummary || 'unknown error'}). Retry to complete remaining artifacts.`
          : finalStatus === 'failed'
            ? `Failed to generate study artifacts (${detailSummary || 'unknown error'}).`
            : null,
    });

    console.log(`[JobOrchestrator] Job ${jobId} finished with status: ${finalStatus} (${completedArtifacts.length}/3 artifacts)`);
  }

  /**
   * Recovers jobs left in 'queued' or 'processing' after a server crash or restart.
   * Re-queues jobs whose transcript or audio file is intact; marks unrecoverable jobs 'failed'.
   */
  async recoverInterruptedJobs(): Promise<{
    requeued: string[];
    failed: string[];
    skipped: string[];
  }> {
    const staleJobs = await this.database.listJobsByStatuses(['queued', 'processing']);
    const requeued: string[] = [];
    const failed: string[] = [];
    const skipped: string[] = [];

    for (const job of staleJobs) {
      if (this.database.isSeedJob(job.id) || this.processingJobs.has(job.id)) {
        skipped.push(job.id);
        continue;
      }

      const [recording, transcript] = await Promise.all([
        this.database.getRecording(job.recording_id),
        this.database.getTranscript(job.id),
      ]);

      const hasCleanedAudio = Boolean(
        recording?.cleaned_audio_path && fs.existsSync(recording.cleaned_audio_path)
      );
      const hasRawAudio = Boolean(
        recording?.raw_audio_path && fs.existsSync(recording.raw_audio_path)
      );

      if (transcript || hasCleanedAudio || hasRawAudio) {
        await this.database.updateJob(job.id, {
          status: 'queued',
          stage: transcript ? 'generating_notes' : hasCleanedAudio ? 'transcription' : 'uploaded',
          progress: transcript ? 75 : hasCleanedAudio ? 55 : 10,
          error_message: null,
        });
        await this.processJob(job.id);
        requeued.push(job.id);
      } else {
        await this.database.updateJob(job.id, {
          status: 'failed',
          stage: 'failed',
          progress: 0,
          error_message:
            'Job was interrupted by a server restart and the source audio file is no longer available.',
        });
        failed.push(job.id);
      }
    }

    if (requeued.length > 0 || failed.length > 0) {
      console.log(
        `[JobOrchestrator] Startup recovery: ${requeued.length} re-queued, ${failed.length} marked failed.`
      );
    }

    return { requeued, failed, skipped };
  }

  /**
   * Selective retry endpoint:
   * Guards against duplicate concurrent execution, sets status to 'processing' immediately,
   * runs missing stages asynchronously via setImmediate, and returns JobStatusResponse.
   */
  async retryJob(jobId: string) {
    const job = await this.database.getJob(jobId);
    if (!job) {
      throw new Error('Job not found');
    }

    // Concurrency guard: if job is already running, return current state immediately
    if (this.processingJobs.has(jobId)) {
      return formatJobStatusResponse(job, {
        success: true,
        retried_artifacts: [],
        message: 'Job is already processing',
      });
    }

    const transcript = await this.database.getTranscript(jobId);
    const recording = await this.database.getRecording(job.recording_id);

    // If transcript is missing, restart from available stage (runPipeline skips Stage 3 if cleaned WAV exists)
    if (!transcript) {
      const hasCleanedAudio = Boolean(
        recording?.cleaned_audio_path && fs.existsSync(recording.cleaned_audio_path)
      );
      const updated =
        (await this.database.updateJob(jobId, {
          status: 'processing',
          stage: hasCleanedAudio ? 'transcription' : 'uploaded',
          progress: hasCleanedAudio ? 55 : 10,
          error_message: null,
        })) || job;

      await this.processJob(jobId);
      return formatJobStatusResponse(updated, {
        success: true,
        retried_artifacts: ['notes', 'cheatsheet', 'mindmap'],
        message: 'Retry started asynchronously',
      });
    }

    const existingOutputs = await this.database.getAllOutputs(jobId);
    const retriedArtifacts = (['notes', 'cheatsheet', 'mindmap'] as OutputType[]).filter(
      (type) => !existingOutputs[type]
    );

    this.processingJobs.add(jobId);
    const updatedJob =
      (await this.database.updateJob(jobId, {
        status: 'processing',
        stage: 'generating_notes',
        progress: 75,
        error_message: null,
      })) || job;

    setImmediate(async () => {
      try {
        await this.generateOutputsForJob(jobId, transcript.full_text, recording?.title);
      } catch (err: any) {
        console.error(`[JobOrchestrator] Retry for job ${jobId} failed:`, err);
        await this.database.updateJob(jobId, {
          status: 'failed',
          stage: 'failed',
          progress: 0,
          error_message: err?.message || 'Retry execution failed',
        });
      } finally {
        this.processingJobs.delete(jobId);
      }
    });

    return formatJobStatusResponse(updatedJob, {
      success: true,
      retried_artifacts: retriedArtifacts,
      message: 'Retry started asynchronously',
    });
  }
}

export const jobOrchestrator = new JobOrchestrator();
