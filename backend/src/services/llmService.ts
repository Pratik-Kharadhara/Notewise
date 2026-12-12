import { GoogleGenAI } from '@google/genai';
import { env } from '../config/env';
import {
  NotesContent,
  CheatsheetContent,
  MindmapNode,
} from '../types';
import {
  MAX_TRANSCRIPT_WORDS,
  TranscriptGuardResult,
  applyTranscriptLengthGuard,
} from '../utils/transcriptGuard';

export { MAX_TRANSCRIPT_WORDS, TranscriptGuardResult, applyTranscriptLengthGuard };

export interface GenAIClientLike {
  models: {
    generateContent(params: {
      model: string;
      contents: string;
      config?: {
        responseMimeType?: string;
        temperature?: number;
      };
    }): Promise<{
      text?: string;
    }>;
  };
}

export interface LLMServiceOptions {
  rateLimitBackoffMs?: number;
}

function isRateLimitError(err: any): boolean {
  const status = err?.status ?? err?.statusCode ?? err?.code;
  if (status === 429) return true;
  const msg = String(err?.message || '');
  return /\b429\b|rate.?limit|quota|resource_exhausted/i.test(msg);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class LLMService {
  private genAI: GenAIClientLike | null = null;
  private modelName: string;
  private rateLimitBackoffMs: number;

  constructor(
    clientOrApiKey?: GenAIClientLike | string,
    modelName: string = env.LLM_MODEL,
    options: LLMServiceOptions = {}
  ) {
    this.modelName = modelName || 'gemini-3.6-flash';
    this.rateLimitBackoffMs = options.rateLimitBackoffMs ?? 1000;
    if (typeof clientOrApiKey === 'string') {
      if (clientOrApiKey.trim()) {
        this.genAI = new GoogleGenAI({ apiKey: clientOrApiKey.trim() });
      }
    } else if (clientOrApiKey) {
      this.genAI = clientOrApiKey;
    } else if (env.GEMINI_API_KEY) {
      this.genAI = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    }
  }

  /**
   * Cleans code fences and parses raw JSON from LLM responses
   */
  private cleanAndParseJson<T>(rawText: string): T {
    let cleaned = rawText.trim();
    const codeBlockMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (codeBlockMatch) {
      cleaned = codeBlockMatch[1].trim();
    }
    if (!cleaned) {
      throw new Error('LLM returned empty response');
    }
    return JSON.parse(cleaned) as T;
  }

  private validateNotesShape(data: NotesContent): void {
    if (!data || typeof data !== 'object') {
      throw new Error('Notes output must be a JSON object');
    }
    const keyPoints = data.key_points ?? data.keyPoints;
    const revisionSheet = data.quick_revision_sheet ?? data.revisionSheet;
    if (!Array.isArray(keyPoints) || keyPoints.length === 0) {
      throw new Error('Notes output missing non-empty key_points array');
    }
    if (!Array.isArray(data.definitions)) {
      throw new Error('Notes output missing definitions array');
    }
    if (!Array.isArray(data.examples)) {
      throw new Error('Notes output missing examples array');
    }
    if (!Array.isArray(revisionSheet)) {
      throw new Error('Notes output missing quick_revision_sheet array');
    }
  }

  private validateCheatsheetShape(data: CheatsheetContent): void {
    if (!data || typeof data !== 'object' || !Array.isArray(data.sections) || data.sections.length === 0) {
      throw new Error('Cheatsheet output must contain a non-empty sections array');
    }
    for (const section of data.sections) {
      if (!section || typeof section.heading !== 'string' || !section.heading.trim()) {
        throw new Error('Cheatsheet section missing valid heading');
      }
      if (!Array.isArray(section.bullets) || section.bullets.length === 0) {
        throw new Error(`Cheatsheet section "${section.heading}" missing non-empty bullets array`);
      }
    }
  }

  private validateMindmapShape(data: MindmapNode): void {
    if (!data || typeof data !== 'object') {
      throw new Error('Mindmap output must be a JSON object');
    }
    const rootTitle = data.title ?? data.topic;
    if (typeof rootTitle !== 'string' || !rootTitle.trim()) {
      throw new Error('Mindmap root node missing valid title');
    }
    if (data.children !== undefined && !Array.isArray(data.children)) {
      throw new Error('Mindmap children must be an array');
    }
  }

  /**
   * Generic generation runner with single retry on JSON/schema error.
   * Uses offline fallback ONLY when GEMINI_API_KEY is unset; throws on real LLM failures.
   */
  private async generateWithRetry<T>(
    artifactLabel: string,
    prompt: string,
    offlineFallbackGenerator: () => T,
    validator?: (parsed: T) => void
  ): Promise<T> {
    if (!this.genAI) {
      return offlineFallbackGenerator();
    }

    const genAI = this.genAI;
    const parseAndValidate = (rawText: string | undefined): T => {
      const parsed = this.cleanAndParseJson<T>(rawText || '');
      if (validator) {
        validator(parsed);
      }
      return parsed;
    };

    // Attempt 1
    try {
      const result = await genAI.models.generateContent({
        model: this.modelName,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
      });
      return parseAndValidate(result.text);
    } catch (err1: any) {
      const delayMs = isRateLimitError(err1) ? this.rateLimitBackoffMs : 0;
      console.warn(
        `[LLMService] ${artifactLabel} attempt 1 failed (${err1?.message || err1}). Retrying once${delayMs ? ` after ${delayMs}ms backoff` : ''}...`
      );
      if (delayMs > 0) {
        await sleepMs(delayMs);
      }
      // Attempt 2 (single retry per specification, with short backoff on HTTP 429)
      try {
        const retryPrompt = `${prompt}\n\nIMPORTANT: The previous output failed JSON or schema validation. Return ONLY pure, valid JSON matching the exact required schema with no markdown wrapping or extra commentary.`;
        const retryResult = await genAI.models.generateContent({
          model: this.modelName,
          contents: retryPrompt,
          config: {
            responseMimeType: 'application/json',
            temperature: 0.2,
          },
        });
        return parseAndValidate(retryResult.text);
      } catch (err2: any) {
        const message = `LLM ${artifactLabel} generation failed after retry: ${err2?.message || String(err2)}`;
        console.error(`[LLMService] ${message}`);
        throw new Error(message);
      }
    }
  }

  /**
   * 1. Structured Notes Generation
   */
  async generateNotes(transcript: string, lectureTitle?: string): Promise<NotesContent> {
    const guarded = applyTranscriptLengthGuard(transcript);
    if (guarded.warning) {
      console.warn(`[LLMService] [Notes] ${guarded.warning}`);
    }

    const prompt = `
You are an expert academic study-notes assistant.
Analyze the following lecture transcript and generate structured study notes.

Transcript:
"${guarded.text}"

Return strictly valid JSON matching this schema:
{
  "title": "${lectureTitle || 'Lecture Notes'}",
  "summary": "2-3 sentence executive summary of the lecture",
  "key_points": ["Key point 1", "Key point 2", "Key point 3"],
  "definitions": [
    {"term": "Term Name", "definition": "Clear explanation based only on transcript"}
  ],
  "examples": ["Example mentioned in the lecture"],
  "quick_revision_sheet": ["High-priority formula or revision bullet point"]
}
`;

    const raw = await this.generateWithRetry<NotesContent>(
      'notes',
      prompt,
      () => ({
        title: lectureTitle || 'Operating Systems & Memory Management',
        summary: 'An introductory lecture discussing virtual memory architecture, address translation, and the distinction between paging and segmentation.',
        key_points: [
          'Virtual memory allows an OS to decouple logical addresses from physical memory frames.',
          'Paging organizes memory into fixed-size chunks, eliminating external fragmentation.',
          'Address translation uses a page number and offset to lookup physical memory addresses.',
        ],
        definitions: [
          {
            term: 'Virtual Memory',
            definition: 'Memory management capability allowing execution of processes not entirely in physical RAM.',
          },
          {
            term: 'Paging',
            definition: 'A storage mechanism where secondary storage data is retrieved in same-sized page blocks.',
          },
        ],
        examples: [
          'A 32-bit system with 4KB page size allocating 4096-byte frames.',
        ],
        quick_revision_sheet: [
          'Logical Memory = Pages | Physical Memory = Frames.',
          'Paging avoids external fragmentation but has minor internal fragmentation.',
        ],
      }),
      (data) => this.validateNotesShape(data)
    );

    // Harmonize keys for dual-compatibility with both database schema and frontend UI
    return {
      title: raw.title || lectureTitle || 'Lecture Notes',
      summary: raw.summary || '',
      key_points: raw.key_points || raw.keyPoints || [],
      keyPoints: raw.key_points || raw.keyPoints || [],
      definitions: (raw.definitions || []).map((d) => ({
        term: d.term,
        definition: d.definition || d.meaning || '',
        meaning: d.meaning || d.definition || '',
      })),
      examples: raw.examples || [],
      quick_revision_sheet: raw.quick_revision_sheet || raw.revisionSheet || [],
      revisionSheet: raw.quick_revision_sheet || raw.revisionSheet || [],
    };
  }

  /**
   * 2. Exam Cheatsheet Generation
   */
  async generateCheatsheet(transcript: string): Promise<CheatsheetContent> {
    const guarded = applyTranscriptLengthGuard(transcript);
    if (guarded.warning) {
      console.warn(`[LLMService] [Cheatsheet] ${guarded.warning}`);
    }

    const prompt = `
You are an expert exam preparation tutor.
Based strictly on the lecture transcript below, generate an exam-focused cheatsheet.
Prioritize high-yield exam topics, definitions, trade-offs, and critical exam formulas.

Transcript:
"${guarded.text}"

Return strictly valid JSON matching this schema:
{
  "sections": [
    {
      "heading": "Section Topic Heading",
      "bullets": ["High-yield exam bullet 1", "High-yield exam bullet 2"]
    }
  ]
}
`;

    return this.generateWithRetry<CheatsheetContent>(
      'cheatsheet',
      prompt,
      () => ({
        sections: [
          {
            heading: 'High-Yield Exam Concepts',
            bullets: [
              'Virtual memory maps virtual addresses (VPN + offset) to physical frames (PFN + offset).',
              'Page hit ratio determines effective memory access time: EAT = (Hit Time * Rate) + (Miss Penalty * (1 - Rate)).',
            ],
          },
          {
            heading: 'Critical Architecture Trade-offs',
            bullets: [
              'Paging eliminates external fragmentation entirely.',
              'Internal fragmentation can occur in the final allocated page of a process.',
            ],
          },
        ],
      }),
      (data) => this.validateCheatsheetShape(data)
    );
  }

  /**
   * 3. Mindmap Generation
   */
  async generateMindmap(transcript: string, lectureTitle?: string): Promise<MindmapNode> {
    const guarded = applyTranscriptLengthGuard(transcript);
    if (guarded.warning) {
      console.warn(`[LLMService] [Mindmap] ${guarded.warning}`);
    }

    const prompt = `
You are a conceptual mindmap architect.
Extract a hierarchical taxonomy (Main Topic -> Subtopics -> Sub-subtopics) from this lecture transcript.

Transcript:
"${guarded.text}"

Return strictly valid recursive JSON matching this schema:
{
  "title": "${lectureTitle || 'Main Topic'}",
  "children": [
    {
      "title": "Subtopic A",
      "children": [
        {"title": "Detail A.1", "children": []}
      ]
    }
  ]
}
`;

    const raw = await this.generateWithRetry<MindmapNode>(
      'mindmap',
      prompt,
      () => ({
        title: lectureTitle || 'Memory Management Systems',
        children: [
          {
            title: 'Virtual Memory',
            children: [
              { title: 'Logical Address Space', children: [] },
              { title: 'Physical Address Space', children: [] },
            ],
          },
          {
            title: 'Paging Architecture',
            children: [
              { title: 'Page Tables & Translation', children: [] },
              { title: 'Page Fault Handling', children: [] },
            ],
          },
          {
            title: 'Fragmentation Analysis',
            children: [
              { title: 'Zero External Fragmentation', children: [] },
              { title: 'Minor Internal Fragmentation', children: [] },
            ],
          },
        ],
      }),
      (data) => this.validateMindmapShape(data)
    );

    // Recursively add `topic` attribute for frontend markmap compatibility
    const normalizeNode = (node: MindmapNode): MindmapNode => {
      const title = node.title || node.topic || 'Topic';
      return {
        title,
        topic: title,
        children: Array.isArray(node.children) ? node.children.map(normalizeNode) : [],
      };
    };

    return normalizeNode(raw);
  }

  /**
   * 4. Grounded Q&A Chat
   * Grounded strictly in transcript (Context Stuffing).
   * Refusal rule: If the question is outside lecture scope, must respond:
   * "This topic was not covered in the lecture."
   * Throws on real LLM errors so the caller returns HTTP 500 instead of a false refusal.
   */
  async answerLectureQuestion(
    transcript: string,
    question: string
  ): Promise<{ answer: string; grounded: boolean }> {
    const refusalPhrase = 'This topic was not covered in the lecture.';

    const guarded = applyTranscriptLengthGuard(transcript);
    if (guarded.warning) {
      console.warn(`[LLMService] [Q&A] ${guarded.warning}`);
    }

    if (!this.genAI) {
      // Deterministic evaluation check for test suites and offline mode
      const lowerQ = question.toLowerCase();

      // Clean punctuation and filter out common stop words
      const stopWords = new Set(['the', 'what', 'why', 'how', 'when', 'where', 'which', 'who', 'does', 'with', 'from', 'about', 'and', 'for', 'are', 'you', 'can', 'explain', 'tell']);
      const contentWords = lowerQ
        .replace(/[^\w\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 2 && !stopWords.has(w));

      // Find sentence in transcript matching any content word
      const sentences = guarded.text.split(/(?<=[.?!])\s+/);
      const matchedSentence = sentences.find((s) =>
        contentWords.some((w) => s.toLowerCase().includes(w))
      );

      if (matchedSentence) {
        return {
          answer: `According to the lecture, ${matchedSentence.trim()}`,
          grounded: true,
        };
      }
      return {
        answer: refusalPhrase,
        grounded: false,
      };
    }

    const prompt = `
You are a strict, grounded lecture tutor.
You are given the full lecture transcript and a student question.

STRICT GROUNDING RULES:
1. Answer the question using ONLY the provided lecture transcript.
2. Do NOT use outside world knowledge, do not assume facts, and do not extrapolate.
3. If the answer is NOT explicitly present or discussed in the transcript, you MUST respond EXACTLY with this phrase and nothing else:
"${refusalPhrase}"

Lecture Transcript:
"""
${guarded.text}
"""

Student Question:
"${question}"

Your Grounded Answer:
`;

    const genAI = this.genAI;
    let result: { text?: string };
    try {
      result = await genAI.models.generateContent({
        model: this.modelName,
        contents: prompt,
      });
    } catch (err: any) {
      if (!isRateLimitError(err)) {
        throw err;
      }
      console.warn(
        `[LLMService] Q&A hit rate limit (${err?.message || err}). Retrying after ${this.rateLimitBackoffMs}ms backoff...`
      );
      await sleepMs(this.rateLimitBackoffMs);
      result = await genAI.models.generateContent({
        model: this.modelName,
        contents: prompt,
      });
    }
    const answer = (result.text || '').trim();

    if (!answer) {
      throw new Error('LLM Q&A returned an empty response');
    }

    const isRefusal = answer.toLowerCase().includes('not covered in the lecture');
    return {
      answer: isRefusal ? refusalPhrase : answer,
      grounded: !isRefusal,
    };
  }
}

export const llmService = new LLMService();
