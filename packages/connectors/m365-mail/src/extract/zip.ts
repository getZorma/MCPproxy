import { Inflate } from 'fflate';
import { ExtractError, LIMITS } from './types.ts';

/**
 * Minimal ZIP reader for DOCX: reads the central directory, checks the limits for every entry
 * before anything is inflated, and inflates only the entries asked for, stopping as soon as the
 * output exceeds the size the directory declared. No ZIP64, no encryption, no multi-disk.
 */

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  flags: number;
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

export function isZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

export function readDirectory(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ExtractError('corrupt', 'Not a ZIP archive');
  const count = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff)
    throw new ExtractError('unsupported_format', 'ZIP64 is not supported');
  if (count > LIMITS.maxZipEntries) throw new ExtractError('too_complex', 'Too many entries');
  if (cdOffset + cdSize > bytes.length) throw new ExtractError('corrupt', 'Bad central directory');

  const entries: ZipEntry[] = [];
  let total = 0;
  let p = cdOffset;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== CEN_SIG) {
      throw new ExtractError('corrupt', 'Bad central directory entry');
    }
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (compressedSize === 0xffffffff || size === 0xffffffff) {
      throw new ExtractError('unsupported_format', 'ZIP64 is not supported');
    }
    total += size;
    if (total > LIMITS.maxZipTotalBytes)
      throw new ExtractError('too_complex', 'Archive too large when unpacked');
    if (size > 1024 * 1024 && size > Math.max(1, compressedSize) * LIMITS.maxRatio) {
      throw new ExtractError('too_complex', 'Suspicious compression ratio');
    }
    entries.push({ name, method, compressedSize, size, localOffset, flags });
  }
  return entries;
}

/** Inflates one entry; refuses more output than declared (and than `maxBytes`). */
export function readEntry(bytes: Uint8Array, entry: ZipEntry, maxBytes: number): Uint8Array {
  if (entry.flags & 0x1) throw new ExtractError('encrypted', 'The document is encrypted');
  if (entry.size > maxBytes) throw new ExtractError('too_complex', `${entry.name} is too large`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lo = entry.localOffset;
  if (lo + 30 > bytes.length || view.getUint32(lo, true) !== LOC_SIG) {
    throw new ExtractError('corrupt', 'Bad local header');
  }
  const start = lo + 30 + view.getUint16(lo + 26, true) + view.getUint16(lo + 28, true);
  const end = start + entry.compressedSize;
  if (end > bytes.length) throw new ExtractError('corrupt', 'Entry beyond end of archive');
  const data = bytes.subarray(start, end);
  if (entry.method === 0) {
    if (data.length !== entry.size) throw new ExtractError('corrupt', 'Bad stored entry');
    return data;
  }
  if (entry.method !== 8) throw new ExtractError('unsupported_format', 'Unsupported compression');
  const out = new Uint8Array(entry.size);
  let written = 0;
  const inflater = new Inflate((chunk) => {
    if (written + chunk.length > entry.size) {
      throw new ExtractError('too_complex', `${entry.name} unpacks to more than declared`);
    }
    out.set(chunk, written);
    written += chunk.length;
  });
  // feed in slices so an over-long output is noticed early
  const SLICE = 64 * 1024;
  for (let i = 0; i < data.length; i += SLICE) {
    inflater.push(data.subarray(i, Math.min(data.length, i + SLICE)), i + SLICE >= data.length);
  }
  if (data.length === 0) inflater.push(new Uint8Array(0), true);
  if (written !== entry.size) throw new ExtractError('corrupt', `${entry.name} is truncated`);
  return out;
}
