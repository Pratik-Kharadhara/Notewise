import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhisperService } from '../src/services/whisperService';

describe('WhisperService (audio-service faster-whisper integration)', () => {
  let tmpDir: string;
  let sampleWav: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notewise-whisper-test-'));
    sampleWav = path.join(tmpDir, 'lecture.wav');
    fs.writeFileSync(sampleWav, Buffer.from('RIFF....WAVEfmt ....data....'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('calls audio-service /transcribe and maps segments, timestamps, and wordCount', async () => {
    let calledUrl = '';
    const service = new WhisperService({
      audioServiceUrl: 'http://127.0.0.1:8000',
      geminiApiKey: '',
      async postMultipart(url) {
        calledUrl = url;
        return {
          full_text: 'Cellular respiration converts glucose into ATP.',
          segments: [
            { start: 0.0, end: 2.5, text: 'Cellular respiration' },
            { start: 65.0, end: 69.2, text: 'converts glucose into ATP.' },
          ],
          word_count: 6,
        };
      },
    });

    const result = await service.transcribe(sampleWav);
    assert.equal(calledUrl, 'http://127.0.0.1:8000/transcribe');
    assert.equal(result.fullText, 'Cellular respiration converts glucose into ATP.');
    assert.equal(result.wordCount, 6);
    assert.equal(result.segments.length, 2);
    assert.deepEqual(result.segments[0], {
      id: 'seg-1',
      start: 0,
      end: 2.5,
      timestamp: '00:00',
      speaker: 'Lecturer',
      text: 'Cellular respiration',
    });
    assert.deepEqual(result.segments[1], {
      id: 'seg-2',
      start: 65,
      end: 69.2,
      timestamp: '01:05',
      speaker: 'Lecturer',
      text: 'converts glucose into ATP.',
    });
  });

  it('throws instead of returning hardcoded transcript when audio-service is unreachable and no Gemini key exists', async () => {
    const service = new WhisperService({
      audioServiceUrl: 'http://127.0.0.1:8000',
      geminiApiKey: '',
      async postMultipart() {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8000');
      },
    });

    await assert.rejects(
      () => service.transcribe(sampleWav),
      /Transcription failed: audio-service at http:\/\/127\.0\.0\.1:8000.*GEMINI_API_KEY is not configured\./
    );
  });

  it('does not fall back to Gemini when audio-service rejects corrupt audio with HTTP 400', async () => {
    const calledUrls: string[] = [];
    let geminiCalls = 0;
    const service = new WhisperService({
      audioServiceUrl: 'http://127.0.0.1:8000',
      geminiApiKey: 'AIza-test-key',
      genAIClient: {
        models: {
          async generateContent() {
            geminiCalls += 1;
            return { text: '{}' };
          },
        },
      },
      async postMultipart(url) {
        calledUrls.push(url);
        const err: any = new Error('Request failed with status code 400');
        err.response = {
          status: 400,
          data: { error: 'CORRUPTED_AUDIO', detail: 'File is not a valid WAV file' },
        };
        throw err;
      },
    });

    await assert.rejects(
      () => service.transcribe(sampleWav),
      /Audio transcription rejected \(400\): File is not a valid WAV file/
    );
    assert.deepEqual(calledUrls, ['http://127.0.0.1:8000/transcribe']);
    assert.equal(geminiCalls, 0);
  });

  it('falls back to Gemini API transcription only when audio-service fails with outage/5xx and key is configured', async () => {
    const calledUrls: string[] = [];
    let geminiParams: any = null;
    const service = new WhisperService({
      audioServiceUrl: 'http://127.0.0.1:8000',
      geminiApiKey: 'AIza-test-key',
      genAIClient: {
        models: {
          async generateContent(params) {
            geminiParams = params;
            return {
              text: JSON.stringify({
                full_text: 'Gemini fallback transcript.',
                segments: [{ start: 0, end: 3.1, text: 'Gemini fallback transcript.' }],
              }),
            };
          },
        },
      },
      async postMultipart(url) {
        calledUrls.push(url);
        throw new Error('connect ECONNREFUSED');
      },
    });

    const result = await service.transcribe(sampleWav);
    assert.deepEqual(calledUrls, ['http://127.0.0.1:8000/transcribe']);
    assert.ok(geminiParams);
    assert.equal(geminiParams.contents[0].inlineData.mimeType, 'audio/wav');
    assert.equal(result.fullText, 'Gemini fallback transcript.');
    assert.equal(result.wordCount, 3);
  });

  it('rejects missing audio file path explicitly', async () => {
    const service = new WhisperService({ geminiApiKey: '' });
    await assert.rejects(
      () => service.transcribe(path.join(tmpDir, 'missing.wav')),
      /Audio file not found for transcription/
    );
  });
});
