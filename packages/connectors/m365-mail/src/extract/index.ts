import { Worker } from 'node:worker_threads';
import { htmlToText } from '../shape.ts';
import { isPdf } from './pdf.ts';
import { finishText, LIMITS } from './types.ts';
import type { ExtractResult } from './types.ts';
import { isZip } from './zip.ts';

export type { ExtractResult } from './types.ts';

const TEXT_TYPES =
  /^(text\/[a-z0-9.+-]+|application\/(json|xml|csv|x-ndjson|ld\+json|javascript|x-yaml|yaml|[a-z0-9.+-]+\+(json|xml)))$/;
const TEXT_EXT =
  /\.(txt|csv|tsv|json|xml|md|log|ya?ml|ini|cfg|conf|ics|vcf|eml|html?|css|js|ts|sql|sh)$/i;
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Detects what an attachment is from its bytes first, then name and declared type. */
export function detectFormat(
  bytes: Uint8Array,
  name: string,
  contentType: string,
): 'pdf' | 'docx' | 'html' | 'text' | undefined {
  if (isPdf(bytes)) return 'pdf';
  if (isZip(bytes)) {
    return /\.docx$/i.test(name) || contentType === DOCX_TYPE ? 'docx' : undefined;
  }
  const isHtml = contentType === 'text/html' || /\.html?$/i.test(name);
  if (TEXT_TYPES.test(contentType) || TEXT_EXT.test(name)) {
    // refuse binary content that claims to be text
    const utf16 =
      (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
    if (!utf16 && bytes.subarray(0, 4096).includes(0)) return undefined;
    return isHtml ? 'html' : 'text';
  }
  return undefined;
}

function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  try {
    return utf8.decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

// --- worker pool ------------------------------------------------------------------------------

let running = 0;
const waiting: (() => void)[] = [];

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= LIMITS.maxConcurrent) await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/** Runs one extraction in a fresh worker with heap and time limits. */
function inWorker(
  kind: 'pdf' | 'docx',
  bytes: Uint8Array,
  maxChars: number,
  signal?: AbortSignal,
): Promise<ExtractResult> {
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(new URL('./worker.ts', import.meta.url), {
      workerData: { kind, bytes, maxChars },
      resourceLimits: {
        maxOldGenerationSizeMb: LIMITS.workerHeapMb,
        maxYoungGenerationSizeMb: 32,
        stackSizeMb: 4,
      },
    });
    const done = (result: ExtractResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      resolve(result);
    };
    const tooComplex = (): ExtractResult => ({
      extracted: false,
      format: kind,
      reason: 'too_complex',
      message: 'The document is too large or complex to read here.',
    });
    const timer = setTimeout(() => done(tooComplex()), LIMITS.workerTimeoutMs);
    const onAbort = () =>
      done({ extracted: false, format: kind, reason: 'too_complex', message: 'Cancelled.' });
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (msg: ExtractResult) => done(msg));
    worker.once('error', (err: Error & { code?: string }) =>
      done(
        err.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? tooComplex()
          : {
              extracted: false,
              format: kind,
              reason: 'corrupt',
              message: 'The file could not be read',
            },
      ),
    );
    worker.once('exit', () => done(tooComplex()));
  });
}

/**
 * Text of an attachment. Plain-text formats are decoded here; PDF and DOCX are parsed in a worker
 * thread (see `LIMITS`), at most `LIMITS.maxConcurrent` at a time.
 */
export async function extractAttachmentText(
  bytes: Uint8Array,
  options: { name: string; contentType: string; maxChars: number; signal?: AbortSignal },
): Promise<ExtractResult> {
  const format = detectFormat(bytes, options.name, options.contentType);
  if (!format) return { extracted: false, reason: 'unsupported_format' };
  if (format === 'text') return finishText('text', decodeText(bytes), options.maxChars);
  if (format === 'html') return finishText('html', htmlToText(decodeText(bytes)), options.maxChars);
  return slot(() => inWorker(format, bytes, options.maxChars, options.signal));
}
