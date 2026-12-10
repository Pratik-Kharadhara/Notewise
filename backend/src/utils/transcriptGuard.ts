export const MAX_TRANSCRIPT_WORDS = 10000;

export interface TranscriptGuardResult {
  text: string;
  wordCount: number;
  truncated: boolean;
  warning: string | null;
}

export function buildTranscriptTruncationWarning(
  wordCount: number,
  maxWords: number = MAX_TRANSCRIPT_WORDS
): string | null {
  if (wordCount <= maxWords) {
    return null;
  }
  return `Transcript has ${wordCount.toLocaleString()} words and was truncated to ${maxWords.toLocaleString()} words; generated notes may be less complete.`;
}

/**
 * Enforces the ~10,000-word transcript guard before sending text to an LLM.
 * Truncates cleanly at a word boundary and returns a user-facing warning when exceeded.
 */
export function applyTranscriptLengthGuard(
  transcript: string,
  maxWords: number = MAX_TRANSCRIPT_WORDS
): TranscriptGuardResult {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  const warning = buildTranscriptTruncationWarning(words.length, maxWords);

  if (!warning) {
    return {
      text: transcript,
      wordCount: words.length,
      truncated: false,
      warning: null,
    };
  }

  return {
    text: words.slice(0, maxWords).join(' '),
    wordCount: words.length,
    truncated: true,
    warning,
  };
}
