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
      openAiApiKey: '',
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

  it('throws instead of returning hardcoded transcript when audio-service is unreachable and no OpenAI key exists', async () => {
    const service = new WhisperService({
      audioServiceUrl: 'http://127.0.0.1:8000',
      openAiApiKey: '',
      async postMultipart() {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8000');
      },
    });

    await assert.rejects(
      () => service.transcribe(sampleWav),
      /Transcription failed: audio-service at http:\/\/127\.0\.0\.1:8000/
    );
  });

  it('does not fall back to OpenAI when audio-service rejects corrupt audio with HTTP 400', async () => {
    const calledUrls: string[] = [];
    const service = new WhisperService({
      audioServiceUrl: 'http://127.0.0.1:8000',
      openAiApiKey: 'sk-test-key',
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
  });

  it('falls back to OpenAI Whisper API only when audio-service fails with outage/5xx and key is configured', async () => {
    const calledUrls: string[] = [];
    const service = new WhisperService({
      audioServiceUrl: 'http://127.0.0.1:8000',
      openAiApiKey: 'sk-test-key',
      async postMultipart(url) {
        calledUrls.push(url);
        if (url.endsWith('/transcribe')) {
          throw new Error('connect ECONNREFUSED');
        }
        return {
          text: 'OpenAI fallback transcript.',
          segments: [{ start: 0, end: 3.1, text: 'OpenAI fallback transcript.' }],
        };
      },
    });

    const result = await service.transcribe(sampleWav);
    assert.deepEqual(calledUrls, [
      'http://127.0.0.1:8000/transcribe',
      'https://api.openai.com/v1/audio/transcriptions',
    ]);
    assert.equal(result.fullText, 'OpenAI fallback transcript.');
    assert.equal(result.wordCount, 3);
  });

  it('rejects missing audio file path explicitly', async () => {
    const service = new WhisperService({ openAiApiKey: '' });
    await assert.rejects(
      () => service.transcribe(path.join(tmpDir, 'missing.wav')),
      /Audio file not found for transcription/
    );
  });
});
