/**
 * Worker thread entry for attachment text extraction. Receives one job, posts one result, exits.
 * Runs with a capped heap; the parent terminates it on timeout.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { extractDocx } from './docx.ts';
import { extractPdf } from './pdf.ts';
import { ExtractError } from './types.ts';
import type { ExtractResult } from './types.ts';

interface Job {
  kind: 'pdf' | 'docx';
  bytes: Uint8Array;
  maxChars: number;
}

async function run(job: Job): Promise<ExtractResult> {
  try {
    return job.kind === 'pdf'
      ? await extractPdf(job.bytes, job.maxChars)
      : extractDocx(job.bytes, job.maxChars);
  } catch (err) {
    if (err instanceof ExtractError) {
      return { extracted: false, format: job.kind, reason: err.reason, message: err.message };
    }
    return {
      extracted: false,
      format: job.kind,
      reason: 'corrupt',
      message: 'The file could not be read',
    };
  }
}

const job = workerData as Job;
void run(job).then((result) => {
  parentPort?.postMessage(result);
});
