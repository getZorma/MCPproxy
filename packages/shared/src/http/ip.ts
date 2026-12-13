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

/**
 * Address ranges a connection to "the public internet" must never end up in: this host, the
 * local link, private and carrier networks, transition prefixes that embed an IPv4 address,
 * documentation, benchmarking, multicast and reserved space.
 */
const NON_PUBLIC_V4: readonly string[] = [
  '0.0.0.0/8', // "this network", unspecified
  '10.0.0.0/8', // RFC 1918
  '100.64.0.0/10', // CGNAT (RFC 6598)
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local, cloud metadata (169.254.169.254)
  '172.16.0.0/12', // RFC 1918
  '192.0.0.0/24', // IETF protocol assignments
  '192.0.2.0/24', // documentation
  '192.88.99.0/24', // 6to4 relay anycast (deprecated)
  '192.168.0.0/16', // RFC 1918
  '198.18.0.0/15', // benchmarking
  '198.51.100.0/24', // documentation
  '203.0.113.0/24', // documentation
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved, limited broadcast
];

/**
 * IPv6 is checked the other way round: only global unicast (`2000::/3`) can be public, minus the
 * special prefixes inside it. Everything outside (`::`, `::1`, `::/96`, NAT64 `64:ff9b::/96`,
 * unique-local `fc00::/7`, link-local `fe80::/10`, site-local, multicast `ff00::/8`) is refused
 * without being listed. IPv4-mapped addresses are folded to IPv4 by `parseIp` first.
 */
const GLOBAL_UNICAST_V6 = '2000::/3';
const NON_PUBLIC_V6: readonly string[] = [
  '2001::/23', // IETF protocol assignments, Teredo (2001::/32), ORCHID
  '2001:db8::/32', // documentation
  '2002::/16', // 6to4: embeds an IPv4 address
  '3fff::/20', // documentation (RFC 9637)
];

const PARSED_NON_PUBLIC_V4 = NON_PUBLIC_V4.map((c) => parseCidr(c)!);
const PARSED_GLOBAL_UNICAST_V6 = parseCidr(GLOBAL_UNICAST_V6)!;
const PARSED_NON_PUBLIC_V6 = NON_PUBLIC_V6.map((c) => parseCidr(c)!);

/**
 * True only for an address on the public internet. Loopback, link-local (including the cloud
 * metadata address), RFC 1918, CGNAT, unique-local, unspecified, multicast, documentation and
 * reserved addresses are not public; neither is anything that does not parse as a bare IP address
 * (zone ids, brackets, host names), so the check fails closed. Used to keep user-supplied upstream
 * URLs away from the gateway's own network.
 */
export function isPublicIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  const parsed = parseIp(ip.trim());
  if (!parsed) return false;
  if (parsed.family === 4) return !PARSED_NON_PUBLIC_V4.some((cidr) => matches(parsed, cidr));
  if (!matches(parsed, PARSED_GLOBAL_UNICAST_V6)) return false;
  return !PARSED_NON_PUBLIC_V6.some((cidr) => matches(parsed, cidr));
}
