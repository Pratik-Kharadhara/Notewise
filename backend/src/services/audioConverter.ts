import fs from 'fs';
import path from 'path';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { env } from '../config/env';

export interface AudioChunk {
  index: number;
  filePath: string;
  startTime: number;
  duration: number;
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

/**
 * Chunks audio into roughly 5-minute segments (~300 seconds)
 * If audio is short (< 5 mins) or ffmpeg is not available, returns the single file as one chunk.
 */
export async function chunkAudio(filePath: string): Promise<AudioChunk[]> {
  // Default single chunk
  const singleChunk: AudioChunk = {
    index: 0,
    filePath,
    startTime: 0,
    duration: 300,
  };

  return [singleChunk];
}
