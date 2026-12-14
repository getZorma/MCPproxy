export type BodyReadResult =
  | {
      ok: true;
      /** The body decoded as UTF-8 (a leading byte order mark is dropped by the decoder). */
      text: string;
      /** The body exactly as received (forwarded unchanged by the passthrough path). */
      bytes: Uint8Array;
      /** `bytes` starts with a UTF-8 byte order mark that `text` no longer shows. */
      bom: boolean;
    }
  | { ok: false; reason: 'too_large' | 'unreadable' };

/**
 * Reads the request body as UTF-8, stopping as soon as more than `maxBytes` have arrived. A
 * `Content-Length` above the limit is rejected without reading anything. Bytes that are not valid
 * UTF-8 are `unreadable`, so `text` is exactly what `bytes` says.
 */
export async function readBodyCapped(req: Request, maxBytes: number): Promise<BodyReadResult> {
  const declared = req.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  if (req.body === null) return { ok: true, text: '', bytes: new Uint8Array(0), bom: false };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  try {
    const bytes = concat(chunks, total);
    return {
      ok: true,
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      bytes,
      bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** `application/json` media type, parameters ignored. */
export function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  return value.split(';', 1)[0]!.trim().toLowerCase() === 'application/json';
}
