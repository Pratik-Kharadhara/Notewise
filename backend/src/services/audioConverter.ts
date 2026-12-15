
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { env } from '../config/env';

const execFileAsync = promisify(execFile);

export interface AudioChunk {
  index: number;
  filePath: string;
  startTime: number;
  duration: number;
}

export interface ChunkAudioOptions {
  jobId?: string;
  targetDurationSec?: number;
  windowRadiusSec?: number;
  minRemainderSec?: number;
  outputRootDir?: string;
}

export interface FfmpegPaths {
  ffmpegPath: string;
  ffprobePath: string;
}

/**
 * Resolves and validates ffmpeg and ffprobe binary paths.
 * Prefers explicit env overrides, otherwise uses bundled static binaries.
 */
export function resolveFfmpegPaths(): FfmpegPaths {
  const ffmpegPath = env.FFMPEG_PATH || ffmpegStatic || '';
  const ffprobePath = env.FFPROBE_PATH || ffprobeStatic?.path || '';

  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    throw new Error(
      `FFmpeg binary not found (${ffmpegPath || 'unset'}). Install ffmpeg-static or set FFMPEG_PATH.`
    );
  }
  if (!ffprobePath || !fs.existsSync(ffprobePath)) {
    throw new Error(
      `FFprobe binary not found (${ffprobePath || 'unset'}). Install ffprobe-static or set FFPROBE_PATH.`
    );
  }

  ffmpeg.setFfmpegPath(ffmpegPath);
  ffmpeg.setFfprobePath(ffprobePath);

  return { ffmpegPath, ffprobePath };
}

// Configure fluent-ffmpeg paths on module load when binaries exist
try {
  resolveFfmpegPaths();
} catch (err: any) {
  console.warn(`[AudioConverter] ${err.message}`);
}

/**
 * Checks if a file has a valid RIFF/WAVE header
 */
export function isWavFile(filePath: string): boolean {
  try {
    const buffer = Buffer.alloc(12);
    const fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buffer, 0, 12, 0);
    fs.closeSync(fd);
    return (
      bytesRead === 12 &&
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WAVE'
    );
  } catch {
    return false;
  }
}

/**
 * Safely deletes a temporary file if it exists.
 */
function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Converts any non-WAV audio file to 16kHz mono PCM WAV suitable for Whisper and noisereduce.
 * Fails explicitly on missing inputs, missing FFmpeg binaries, or conversion errors (never silently passes through).
 */
export async function convertToWav(inputPath: string): Promise<string> {
  if (!inputPath || !fs.existsSync(inputPath)) {
    throw new Error(`Input audio file does not exist: ${inputPath || '(empty)'}`);
  }

  const ext = path.extname(inputPath).toLowerCase();
  if (ext === '.wav' && isWavFile(inputPath)) {
    return inputPath;
  }

  // Enforce FFmpeg binary availability before starting conversion
  resolveFfmpegPaths();

  const baseName = path.basename(inputPath, ext || undefined);
  const outputPath = path.join(
    env.UPLOADS_DIR,
    `converted-${Date.now()}-${baseName}.wav`
  );

  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .toFormat('wav')
      .audioChannels(1)
      .audioFrequency(16000)
      .audioCodec('pcm_s16le')
      .on('end', () => {
        try {
          const stats = fs.statSync(outputPath);
          if (stats.size <= 44) {
            safeUnlink(outputPath);
            reject(new Error(`FFmpeg produced an empty WAV file for ${path.basename(inputPath)}`));
            return;
          }
          resolve(outputPath);
        } catch (err: any) {
          safeUnlink(outputPath);
          reject(new Error(`FFmpeg output verification failed: ${err.message}`));
        }
      })
      .on('error', (err) => {
        safeUnlink(outputPath);
        reject(new Error(`FFmpeg WAV conversion failed for ${path.basename(inputPath)}: ${err.message}`));
      })
      .save(outputPath);
  });
}

const DEFAULT_CHUNK_TARGET_SEC = 300;
const DEFAULT_SILENCE_WINDOW_SEC = 30;
const DEFAULT_MIN_REMAINDER_SEC = 30;

/**
 * Probes total audio duration in seconds using ffprobe.
 */
export async function probeAudioDuration(filePath: string): Promise<number> {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Audio file not found for duration probe: ${filePath || '(empty)'}`);
  }

  const { ffprobePath } = resolveFfmpegPaths();
  const { stdout } = await execFileAsync(ffprobePath, [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=duration',
    '-of', 'json',
    filePath,
  ]);

  let parsed: any;
  try {
    parsed = JSON.parse(stdout || '{}');
  } catch (err: any) {
    throw new Error(`Failed to parse ffprobe output for ${path.basename(filePath)}: ${err.message}`);
  }

  const formatDuration = Number(parsed?.format?.duration);
  const streamDuration = Array.isArray(parsed?.streams)
    ? Number(parsed.streams[0]?.duration)
    : NaN;
  const duration = Number.isFinite(formatDuration) && formatDuration > 0
    ? formatDuration
    : streamDuration;

  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Could not determine valid audio duration for ${path.basename(filePath)}`);
  }

  return duration;
}

/**
 * Parses FFmpeg silencedetect stderr output into sorted silence_end timestamps (seconds).
 */
export function parseSilenceEnds(ffmpegStderr: string): number[] {
  const regex = /silence_end:\s*([\d.]+)/g;
  const ends: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(ffmpegStderr)) !== null) {
    const val = Number(match[1]);
    if (Number.isFinite(val) && val > 0) {
      ends.push(val);
    }
  }
  return ends.sort((a, b) => a - b);
}

/**
 * Computes silence-aware chunk boundaries around ~targetSeconds inside [mark - window, mark + window],
 * falling back to exact targetSeconds cuts and merging final remainders < minRemainder into the previous chunk.
 */
export function computeChunkBoundaries(
  totalDuration: number,
  silenceEnds: number[],
  targetSeconds = DEFAULT_CHUNK_TARGET_SEC,
  windowRadius = DEFAULT_SILENCE_WINDOW_SEC,
  minRemainder = DEFAULT_MIN_REMAINDER_SEC
): Array<{ startTime: number; endTime: number }> {
  if (!Number.isFinite(totalDuration) || totalDuration <= 0) {
    throw new Error(`Invalid audio duration for chunking: ${totalDuration}`);
  }

  if (totalDuration <= targetSeconds) {
    return [{ startTime: 0, endTime: totalDuration }];
  }

  const boundaries: Array<{ startTime: number; endTime: number }> = [];
  let currentStart = 0;

  while (totalDuration - currentStart > targetSeconds) {
    const targetCut = currentStart + targetSeconds;
    const minWindow = Math.max(currentStart + minRemainder, targetCut - windowRadius);
    const maxWindow = Math.min(totalDuration - 1, targetCut + windowRadius);

    let chosenCut = targetCut;
    let bestDist = Infinity;

    for (const endTs of silenceEnds) {
      if (endTs >= minWindow && endTs <= maxWindow) {
        const dist = Math.abs(endTs - targetCut);
        if (dist < bestDist) {
          bestDist = dist;
          chosenCut = endTs;
        }
      }
    }

    // Clamp to valid progress inside remaining audio
    chosenCut = Math.min(Math.max(chosenCut, currentStart + 1), totalDuration);

    // If remaining tail after this cut is tiny, absorb it into the current chunk and stop
    if (totalDuration - chosenCut <= minRemainder) {
      boundaries.push({ startTime: currentStart, endTime: totalDuration });
      currentStart = totalDuration;
      break;
    }

    boundaries.push({ startTime: currentStart, endTime: chosenCut });
    currentStart = chosenCut;
  }

  if (totalDuration - currentStart > 0.001) {
    if (boundaries.length > 0 && totalDuration - currentStart < minRemainder) {
      boundaries[boundaries.length - 1].endTime = totalDuration;
    } else {
      boundaries.push({ startTime: currentStart, endTime: totalDuration });
    }
  }

  return boundaries;
}

/**
 * Runs ffmpeg silencedetect (noise=-35dB:d=0.5) on an audio file.
 */
async function detectSilenceEnds(filePath: string): Promise<number[]> {
  const { ffmpegPath } = resolveFfmpegPaths();
  try {
    const { stderr } = await execFileAsync(
      ffmpegPath,
      ['-i', filePath, '-af', 'silencedetect=noise=-35dB:d=0.5', '-f', 'null', '-'],
      { maxBuffer: 16 * 1024 * 1024 }
    );
    return parseSilenceEnds(stderr || '');
  } catch (err: any) {
    // Some ffmpeg builds or edge cases still emit partial stderr; propagate real execution errors
    if (typeof err?.stderr === 'string' && err.stderr.includes('silence_end:')) {
      return parseSilenceEnds(err.stderr);
    }
    throw new Error(`FFmpeg silencedetect failed for ${path.basename(filePath)}: ${err.message}`);
  }
}

/**
 * Concatenates multiple 16kHz mono PCM WAV files into a single WAV file using FFmpeg concat demuxer.
 */
export async function concatWavFiles(
  chunkPaths: string[],
  outputPath: string,
  tempDir?: string
): Promise<string> {
  if (!chunkPaths.length) {
    throw new Error('Cannot concatenate an empty list of WAV chunks');
  }
  if (chunkPaths.length === 1) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    if (path.resolve(chunkPaths[0]) !== path.resolve(outputPath)) {
      fs.copyFileSync(chunkPaths[0], outputPath);
    }
    return outputPath;
  }

  const { ffmpegPath } = resolveFfmpegPaths();
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const listDir = tempDir || path.dirname(outputPath);
  fs.mkdirSync(listDir, { recursive: true });
  const listPath = path.join(listDir, `concat-${Date.now()}.txt`);

  const listContent = chunkPaths
    .map((p) => {
      const normalized = path.resolve(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
      return `file '${normalized}'`;
    })
    .join('\n');

  fs.writeFileSync(listPath, listContent, 'utf8');

  try {
    await execFileAsync(ffmpegPath, [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      '-ar', '16000',
      '-ac', '1',
      '-c:a', 'pcm_s16le',
      outputPath,
    ]);
    return outputPath;
  } finally {
    safeUnlink(listPath);
  }
}

/**
 * Chunks audio at natural silence boundaries around ~5-minute (300s) intervals
 * and writes 16kHz mono PCM WAV chunks under uploads/chunks/<jobId>/chunk-000.wav.
 * Returns a single chunk referencing filePath directly when duration <= targetDurationSec.
 */
export async function chunkAudio(
  filePath: string,
  jobIdOrOptions?: string | ChunkAudioOptions
): Promise<AudioChunk[]> {
  const opts: ChunkAudioOptions =
    typeof jobIdOrOptions === 'string'
      ? { jobId: jobIdOrOptions }
      : jobIdOrOptions || {};

  const targetSeconds = opts.targetDurationSec ?? DEFAULT_CHUNK_TARGET_SEC;
  const windowRadius = opts.windowRadiusSec ?? DEFAULT_SILENCE_WINDOW_SEC;
  const minRemainder = opts.minRemainderSec ?? DEFAULT_MIN_REMAINDER_SEC;
  const rawJobId = opts.jobId || `job-${Date.now()}`;
  const safeJobId = rawJobId.replace(/[^a-zA-Z0-9._-]/g, '_');

  const duration = await probeAudioDuration(filePath);
  if (duration <= targetSeconds) {
    return [
      {
        index: 0,
        filePath,
        startTime: 0,
        duration,
      },
    ];
  }

  const { ffmpegPath } = resolveFfmpegPaths();
  const silenceEnds = await detectSilenceEnds(filePath);
  const boundaries = computeChunkBoundaries(
    duration,
    silenceEnds,
    targetSeconds,
    windowRadius,
    minRemainder
  );

  const chunksRoot = opts.outputRootDir || path.join(env.UPLOADS_DIR, 'chunks');
  const jobChunkDir = path.join(chunksRoot, safeJobId);
  fs.mkdirSync(jobChunkDir, { recursive: true });

  const chunks: AudioChunk[] = [];
  for (let i = 0; i < boundaries.length; i++) {
    const boundary = boundaries[i];
    const segDuration = Math.max(0.05, boundary.endTime - boundary.startTime);
    const chunkPath = path.join(jobChunkDir, `chunk-${String(i).padStart(3, '0')}.wav`);

    await execFileAsync(ffmpegPath, [
      '-y',
      '-ss', boundary.startTime.toFixed(3),
      '-i', filePath,
      '-t', segDuration.toFixed(3),
      '-ar', '16000',
      '-ac', '1',
      '-c:a', 'pcm_s16le',
      chunkPath,
    ]);

    chunks.push({
      index: i,
      filePath: chunkPath,
      startTime: Number(boundary.startTime.toFixed(3)),
      duration: Number(segDuration.toFixed(3)),
    });
  }

  return chunks;
}
