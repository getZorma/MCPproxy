import { formatIp, parseForwardedAddress } from './ip.ts';

/** More than this many bytes of `X-Forwarded-For` is never produced by a sane proxy chain. */
const MAX_HEADER_LENGTH = 2048;

/**
 * The address of the client as seen by the outermost trusted reverse proxy.
 *
 * Each proxy appends the address it received the connection from to `X-Forwarded-For`. Entries to
 * the left of those were supplied by the client (or by untrusted hops) and can be forged, so the
 * answer is the `hops`-th entry counted from the right, never the leftmost one. With one proxy
 * that proxy overwrites the header with the peer address (see docs/deployment.md), so the header
 * has one entry and `hops = 1` selects it.
 *
 * Returns `null` when no trustworthy answer exists: `hops` is 0 (no proxy, the socket address is
 * the only truth and a `Request` does not carry it), the header is missing, has fewer entries than
 * `hops`, or the selected entry is not an IP address. There is no fallback to other entries or
 * headers, because falling back is how spoofing succeeds.
 *
 * Deliberately ignored, in every case: `X-Real-IP`, `Forwarded`, `X-Client-IP`, `CF-Connecting-IP`
 * and friends. They are not covered by the reverse-proxy contract, so a client can set them
 * freely.
 */
export function clientIp(headers: Headers, hops: number): string | null {
  if (!Number.isInteger(hops) || hops < 1) return null;
  const header = headers.get('x-forwarded-for');
  if (!header || header.length > MAX_HEADER_LENGTH) return null;
  const entries = header.split(',');
  const index = entries.length - hops;
  if (index < 0) return null;
  const ip = parseForwardedAddress(entries[index]!);
  return ip ? formatIp(ip) : null;
}
