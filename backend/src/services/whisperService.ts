import fs from 'fs';
import path from 'path';
import axios from 'axios';
import FormData from 'form-data';
import { GoogleGenAI } from '@google/genai';
import { env } from '../config/env';
import { TranscriptSegment } from '../types';
import type { AudioChunk } from './audioConverter';

export interface TranscriptionResult {
  fullText: string;
  segments: TranscriptSegment[];
  wordCount: number;
}

export interface WhisperGenAIClientLike {
  models: {
    generateContent(params: {
      model: string;
      contents: any;
      config?: {
        responseMimeType?: string;
        temperature?: number;
      };
    }): Promise<{
      text?: string;
    }>;
  };
}

export interface WhisperServiceConfig {
  audioServiceUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  genAIClient?: WhisperGenAIClientLike;
  postMultipart?: (
    url: string,
    form: FormData,
    headers: Record<string, string>,
    timeoutMs: number
  ) => Promise<any>;
}

const MIME_BY_EXT: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
};

export function formatTimestamp(seconds: number): string {
  const safeSeconds = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safeSeconds / 60);
  const secs = Math.floor(safeSeconds % 60);
  const hrs = Math.floor(mins / 60);
  if (hrs > 0) {
    const remMins = mins % 60;
    return `${String(hrs).padStart(2, '0')}:${String(remMins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Stitches chunked transcription results into a single ordered transcript:
 * - Offsets every segment start/end by chunk.startTime
 * - Recomputes formatted timestamps
 * - Enforces strictly ordered, non-overlapping boundaries across chunks
 * - Re-indexes segment IDs sequentially (seg-1, seg-2, ...)
 * - Concatenates fullText and computes total wordCount
 */
export function stitchChunkTranscriptions(
  chunkResults: Array<{
    chunk: Pick<AudioChunk, 'index' | 'startTime' | 'duration'>;
    result: TranscriptionResult;
  }>
): TranscriptionResult {
  const ordered = [...chunkResults].sort((a, b) => a.chunk.index - b.chunk.index);
  const allSegments: TranscriptSegment[] = [];
  const fullTextParts: string[] = [];
  let lastEnd = 0;

  for (const { chunk, result } of ordered) {
    const offset = Number(chunk.startTime) || 0;
    const chunkText = String(result.fullText || '').trim();
    if (chunkText) {
      fullTextParts.push(chunkText);
    }

    const segs = Array.isArray(result.segments) ? result.segments : [];
    for (const seg of segs) {
      const text = String(seg.text || '').trim();
      if (!text) continue;

      const rawStart = offset + Math.max(0, Number(seg.start) || 0);
      const rawEnd = offset + Math.max(0, Number(seg.end) || 0);
      const start = Math.max(lastEnd, Number(rawStart.toFixed(3)));
      const end = Math.max(start, Number(rawEnd.toFixed(3)));
      lastEnd = end;

      allSegments.push({
        id: `seg-${allSegments.length + 1}`,
        start,
        end,
        timestamp: formatTimestamp(start),
        speaker: seg.speaker || 'Lecturer',
        text,
      });
    }
  }

  const fullText = (
    fullTextParts.join(' ').trim() ||
    allSegments.map((s) => s.text).join(' ').trim()
  );
  const wordCount = fullText ? fullText.split(/\s+/).filter(Boolean).length : 0;

  return {
    fullText,
    segments: allSegments,
    wordCount,
  };
}

function defaultPostMultipart(
  url: string,
  form: FormData,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<any> {
  return axios
    .post(url, form, {
      headers,
      timeout: timeoutMs,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
    })
    .then((res) => res.data);
}

export class WhisperService {
  private audioServiceUrl: string;
  private geminiApiKey: string;
  private geminiModel: string;
  private genAIClient: WhisperGenAIClientLike | null;
  private postMultipart: NonNullable<WhisperServiceConfig['postMultipart']>;

  constructor(config: WhisperServiceConfig = {}) {
    this.audioServiceUrl = (config.audioServiceUrl ?? env.AUDIO_SERVICE_URL).replace(/\/$/, '');
    this.geminiApiKey = (config.geminiApiKey ?? env.GEMINI_API_KEY).trim();
    this.geminiModel = config.geminiModel ?? env.LLM_MODEL ?? 'gemini-3.6-flash';
    this.genAIClient =
      config.genAIClient ??
      (this.geminiApiKey ? new GoogleGenAI({ apiKey: this.geminiApiKey }) : null);
    this.postMultipart = config.postMultipart ?? defaultPostMultipart;
  }

  /**
   * Transcribes audio using:
   * 1. Primary: Python audio-service `POST /transcribe` (local faster-whisper).
   * 2. Fallback: Google Gemini multimodal API if GEMINI_API_KEY is configured and audio-service is unavailable.
   * Never returns hardcoded fake transcripts on failure.
   */
  async transcribe(audioPath: string): Promise<TranscriptionResult> {
    if (!audioPath || !fs.existsSync(audioPath)) {
      throw new Error(`Audio file not found for transcription: ${audioPath || '(empty)'}`);
    }

    try {
      return await this.transcribeViaAudioService(audioPath);
    } catch (err: any) {
      const status = err?.response?.status as number | undefined;
      const serviceDetail = err?.response?.data?.detail || err?.response?.data?.error;

      // Client/validation errors (400, 413, 422) indicate invalid audio, not service outage
      if (status && status >= 400 && status < 500) {
        throw new Error(
          `Audio transcription rejected (${status}): ${serviceDetail || err.message}`
        );
      }

      if (this.genAIClient) {
        console.warn(
          `[WhisperService] Audio-service transcription failed (${serviceDetail || err.message}). Falling back to Gemini API transcription.`
        );
        return await this.transcribeViaGeminiApi(audioPath);
      }

      throw new Error(
        `Transcription failed: audio-service at ${this.audioServiceUrl} returned "${serviceDetail || err.message}" and GEMINI_API_KEY is not configured.`
      );
    }
  }

  /**
   * Transcribes an ordered list of audio chunks sequentially and stitches segments & timestamps.
   */
  async transcribeChunks(chunks: AudioChunk[]): Promise<TranscriptionResult> {
    if (!Array.isArray(chunks) || chunks.length === 0) {
      throw new Error('Cannot transcribe an empty list of audio chunks');
    }

    const orderedChunks = [...chunks].sort((a, b) => a.index - b.index);
    const chunkResults: Array<{ chunk: AudioChunk; result: TranscriptionResult }> = [];

    for (const chunk of orderedChunks) {
      const result = await this.transcribe(chunk.filePath);
      chunkResults.push({ chunk, result });
    }

    return stitchChunkTranscriptions(chunkResults);
  }

  private async transcribeViaAudioService(audioPath: string): Promise<TranscriptionResult> {
    const form = new FormData();
    form.append('file', fs.createReadStream(audioPath), {
      filename: path.basename(audioPath),
      contentType: 'audio/wav',
    });

    const data = await this.postMultipart(
      `${this.audioServiceUrl}/transcribe`,
      form,
      form.getHeaders(),
      600000 // 10 minutes max for long CPU transcriptions
    );

    const rawSegments = Array.isArray(data?.segments) ? data.segments : [];
    const segments: TranscriptSegment[] = rawSegments.map((s: any, idx: number) => ({
      id: `seg-${idx + 1}`,
      start: Number(s.start) || 0,
      end: Number(s.end) || 0,
      timestamp: formatTimestamp(Number(s.start) || 0),
      speaker: 'Lecturer',
      text: String(s.text || '').trim(),
    }));

    const fullText = String(
      data?.full_text || segments.map((s) => s.text).join(' ')
    ).trim();
    const wordCount =
      typeof data?.word_count === 'number'
        ? data.word_count
        : fullText.split(/\s+/).filter(Boolean).length;

    return { fullText, segments, wordCount };
  }

  private async transcribeViaGeminiApi(audioPath: string): Promise<TranscriptionResult> {
    if (!this.genAIClient) {
      throw new Error('GEMINI_API_KEY is not configured for fallback transcription');
    }

    const ext = path.extname(audioPath).toLowerCase();
    const mimeType = MIME_BY_EXT[ext] || 'audio/wav';
    const base64Audio = fs.readFileSync(audioPath).toString('base64');

    const prompt = [
      'Transcribe the spoken lecture in this audio recording verbatim.',
      'Return strictly valid JSON matching this schema:',
      '{ "full_text": "complete verbatim transcript", "segments": [{ "start": 0, "end": 5.2, "text": "segment text" }] }',
    ].join('\n');

    const response = await this.genAIClient.models.generateContent({
      model: this.geminiModel,
      contents: [
        {
          inlineData: {
            data: base64Audio,
            mimeType,
          },
        },
        prompt,
      ],
      config: {
        responseMimeType: 'application/json',
        temperature: 0,
      },
    });

    let rawText = (response?.text || '').trim();
    const codeBlockMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (codeBlockMatch) {
      rawText = codeBlockMatch[1].trim();
    }

    if (!rawText) {
      throw new Error('Gemini transcription fallback returned an empty response');
    }

    let parsed: any;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = {
        full_text: rawText,
        segments: [{ start: 0, end: 0, text: rawText }],
      };
    }

    const rawSegments = Array.isArray(parsed?.segments) ? parsed.segments : [];
    const segments: TranscriptSegment[] = rawSegments
      .map((s: any, idx: number) => ({
        id: `seg-${idx + 1}`,
        start: Number(s.start) || 0,
        end: Number(s.end) || 0,
        timestamp: formatTimestamp(Number(s.start) || 0),
        speaker: 'Lecturer',
        text: String(s.text || '').trim(),
      }))
      .filter((s: TranscriptSegment) => Boolean(s.text));

    const fullText = String(
      parsed?.full_text || parsed?.text || segments.map((s) => s.text).join(' ')
    ).trim();

    if (segments.length === 0 && fullText) {
      segments.push({
        id: 'seg-1',
        start: 0,
        end: 0,
        timestamp: formatTimestamp(0),
        speaker: 'Lecturer',
        text: fullText,
      });
    }

    const wordCount = fullText ? fullText.split(/\s+/).filter(Boolean).length : 0;
    return { fullText, segments, wordCount };
  }
}

export const whisperService = new WhisperService();
