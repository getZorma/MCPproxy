/**
 * IP address parsing, normalisation and CIDR matching. Pure functions, no I/O.
 *
 * Normal form: IPv4 as dotted decimal, IPv6 as RFC 5952 (lowercase, longest zero run compressed).
 * IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) are folded to plain IPv4 so that one client has one
 * identity and an IPv4 CIDR also matches clients that arrive through a dual-stack listener.
 */

export interface ParsedIp {
  family: 4 | 6;
  /** 4 or 16 bytes, network order. */
  bytes: Uint8Array;
}

export interface ParsedCidr extends ParsedIp {
  prefix: number;
}

function parseV4(text: string): Uint8Array | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    // Strict decimal: no empty parts, no signs, no hex/octal forms, no leading zeros.
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

function parseV6(text: string): Uint8Array | null {
  if (text.length < 2 || text.length > 45 || !/^[0-9a-fA-F:.]+$/.test(text)) return null;
  const doubleColon = text.indexOf('::');
  if (doubleColon !== text.lastIndexOf('::')) return null;
  if (text.includes(':::')) return null;

  const splitGroups = (part: string): string[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    return groups.some((g) => g === '') ? null : groups;
  };

  let head: string[] | null;
  let tail: string[] | null;
  if (doubleColon === -1) {
    head = splitGroups(text);
    tail = [];
  } else {
    head = splitGroups(text.slice(0, doubleColon));
    tail = splitGroups(text.slice(doubleColon + 2));
  }
  if (!head || !tail) return null;

  // An embedded IPv4 address is only valid as the last element and counts as two groups.
  const all = [...head, ...tail];
  const words: string[] = [];
  for (let i = 0; i < all.length; i++) {
    const group = all[i]!;
    if (group.includes('.')) {
      if (i !== all.length - 1) return null;
      const v4 = parseV4(group);
      if (!v4) return null;
      words.push(((v4[0]! << 8) | v4[1]!).toString(16), ((v4[2]! << 8) | v4[3]!).toString(16));
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      words.push(group);
    }
  }
  const headWordCount = head.length + (head.at(-1)?.includes('.') ? 1 : 0);
  const total = words.length;
  if (doubleColon === -1 ? total !== 8 : total > 7) return null;

  const full: string[] = [
    ...words.slice(0, headWordCount),
    ...Array<string>(8 - total).fill('0'),
    ...words.slice(headWordCount),
  ];
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const value = parseInt(full[i]!, 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function isV4Mapped(bytes: Uint8Array): boolean {
  for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

/** Parses a bare address (no port, no brackets, no zone id). Returns `null` if it is not one. */
export function parseIp(text: string): ParsedIp | null {
  if (text.includes(':')) {
    const bytes = parseV6(text);
    if (!bytes) return null;
    if (isV4Mapped(bytes)) return { family: 4, bytes: bytes.slice(12) };
    return { family: 6, bytes };
  }
  const bytes = parseV4(text);
  return bytes ? { family: 4, bytes } : null;
}

export function formatIp(ip: ParsedIp): string {
  if (ip.family === 4) return Array.from(ip.bytes).join('.');
  const words: number[] = [];
  for (let i = 0; i < 8; i++) words.push((ip.bytes[i * 2]! << 8) | ip.bytes[i * 2 + 1]!);

  // Longest run of zero words (at least two), first one wins a tie.
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8;) {
    if (words[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && words[j] === 0) j++;
    if (j - i > bestLength) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  if (bestLength < 2) return words.map((w) => w.toString(16)).join(':');
  const left = words.slice(0, bestStart).map((w) => w.toString(16));
  const right = words.slice(bestStart + bestLength).map((w) => w.toString(16));
  return `${left.join(':')}::${right.join(':')}`;
}

/** Normalised textual form of a bare address, or `null` if the input is not an IP address. */
export function normalizeIp(text: string): string | null {
  const ip = parseIp(text.trim());
  return ip ? formatIp(ip) : null;
}

/**
 * Parses one address token as found in `X-Forwarded-For`: a bare address, an IPv6 address in
 * brackets, or either with a trailing port. Zone identifiers (`fe80::1%eth0`) are rejected.
 */
export function parseForwardedAddress(token: string): ParsedIp | null {
  const text = token.trim();
  if (text === '') return null;
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close === -1) return null;
    const rest = text.slice(close + 1);
    if (rest !== '' && !/^:[0-9]{1,5}$/.test(rest)) return null;
    return parseIp(text.slice(1, close));
  }
  const firstColon = text.indexOf(':');
  if (firstColon !== -1 && firstColon === text.lastIndexOf(':')) {
    // `a.b.c.d:port`
    if (!/^[0-9.]+:[0-9]{1,5}$/.test(text)) return null;
    return parseIp(text.slice(0, firstColon));
  }
  return parseIp(text);
}

/**
 * Parses `address/prefix`. A bare address means a single host. Host bits may be set; they are
 * ignored when matching. Returns `null` for anything malformed.
 */
export function parseCidr(text: string): ParsedCidr | null {
  const value = text.trim();
  const slash = value.indexOf('/');
  const addressPart = slash === -1 ? value : value.slice(0, slash);
  const prefixPart = slash === -1 ? null : value.slice(slash + 1);
  const ip = parseIp(addressPart);
  if (!ip) return null;

  const mappedInput = addressPart.includes(':') && ip.family === 4;
  const max = ip.family === 4 ? 32 : 128;
  let prefix = max;
  if (prefixPart !== null) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(prefixPart)) return null;
    prefix = Number(prefixPart);
    // `::ffff:10.0.0.0/104` is a 4-in-6 notation for `10.0.0.0/8`.
    if (mappedInput) {
      if (prefix < 96 || prefix > 128) return null;
      prefix -= 96;
    }
  }
  if (prefix > max) return null;
  return { ...ip, prefix };
}

function matches(ip: ParsedIp, cidr: ParsedCidr): boolean {
  if (ip.family !== cidr.family) return false;
  const fullBytes = cidr.prefix >> 3;
  for (let i = 0; i < fullBytes; i++) if (ip.bytes[i] !== cidr.bytes[i]) return false;
  const remainder = cidr.prefix & 7;
  if (remainder === 0) return true;
  const mask = (0xff << (8 - remainder)) & 0xff;
  return (ip.bytes[fullBytes]! & mask) === (cidr.bytes[fullBytes]! & mask);
}

/**
 * True if `ip` lies inside at least one of the CIDR ranges (IPv4 and IPv6). Fails closed: an
 * unparsable address or an unparsable range never matches.
 */
export function ipInCidrs(ip: string | null | undefined, cidrs: readonly string[]): boolean {
  if (!ip) return false;
  const parsed = parseIp(ip.trim());
  if (!parsed) return false;
  for (const entry of cidrs) {
    const cidr = parseCidr(entry);
    if (cidr && matches(parsed, cidr)) return true;
  }
  return false;
}

/**
 * Key for per-client rate limiting. IPv4 addresses are used as they are; IPv6 clients are grouped
 * by their /64 prefix, because one subscriber typically owns a whole /64 and could otherwise
 * rotate through 2^64 addresses to dodge a limit. A missing or invalid address maps to one shared
 * `unknown` bucket, which is deliberately the strictest choice.
 */
export function rateLimitKey(ip: string | null | undefined): string {
  const parsed = ip ? parseIp(ip.trim()) : null;
  if (!parsed) return 'unknown';
  if (parsed.family === 4) return formatIp(parsed);
  const prefix = new Uint8Array(16);
  prefix.set(parsed.bytes.subarray(0, 8));
  return `${formatIp({ family: 6, bytes: prefix })}/64`;
}
