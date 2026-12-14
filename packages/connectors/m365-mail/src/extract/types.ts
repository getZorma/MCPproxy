export type ExtractFormat = 'text' | 'html' | 'pdf' | 'docx';

export type ExtractFailure =
  'unsupported_format' | 'encrypted' | 'no_text_layer' | 'too_complex' | 'too_large' | 'corrupt';

export type ExtractResult =
  | {
      extracted: true;
      format: ExtractFormat;
      text: string;
      chars_total: number;
      truncated: boolean;
      pages?: number;
      pages_read?: number;
    }
  | { extracted: false; format?: ExtractFormat; reason: ExtractFailure; message?: string };

/** Limits for parsing attachment contents (attacker-controlled input). */
export const LIMITS = {
  /** PDF pages read at most. */
  maxPdfPages: 300,
  /** ZIP entries in a DOCX at most. */
  maxZipEntries: 2_000,
  /** Sum of the declared uncompressed sizes of all entries. */
  maxZipTotalBytes: 50 * 1024 * 1024,
  /** Uncompressed size of one XML part that is read. */
  maxPartBytes: 20 * 1024 * 1024,
  /** Compression ratio of one entry at most. */
  maxRatio: 100,
  /** Worker heap and wall clock. */
  workerHeapMb: 256,
  workerTimeoutMs: 15_000,
  /** Extractions running at the same time per process. */
  maxConcurrent: 2,
} as const;

/** Error with an extraction failure reason, thrown inside the extractors. */
export class ExtractError extends Error {
  readonly reason: ExtractFailure;
  constructor(reason: ExtractFailure, message?: string) {
    super(message ?? reason);
    this.name = 'ExtractError';
    this.reason = reason;
  }
}

export function finishText(
  format: ExtractFormat,
  raw: string,
  maxChars: number,
  extra: { pages?: number; pages_read?: number } = {},
): ExtractResult {
  const text = raw
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t\u00a0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const truncated = text.length > maxChars;
  return {
    extracted: true,
    format,
    text: truncated ? `${text.slice(0, maxChars)}…` : text,
    chars_total: text.length,
    truncated,
    ...extra,
  };
}
