/**
 * Host and Origin checks. Pure functions over `Headers`.
 *
 * Trust model: `Host` and `X-Forwarded-Host` are only compared with the configured public host,
 * never used to build URLs. `X-Forwarded-Proto`, `Forwarded` and `X-Real-IP` are never read: the
 * scheme of the public origin comes from `PUBLIC_BASE_URL`, so a client cannot talk the
 * application into believing a connection was (or was not) secure.
 */

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

const HOST_PATTERN = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::([0-9]{1,5}))?$/;
const ORIGIN_PATTERN = /^https?:\/\/(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?$/i;

/**
 * Canonical `host[:port]`: lowercase, no trailing dot, port dropped when it is the default of the
 * given scheme. Returns `null` for anything that is not a plain host (userinfo, paths, spaces,
 * backslashes and so on).
 */
function canonicalHost(value: string, defaultPort: string): string | null {
  const match = HOST_PATTERN.exec(value.trim().toLowerCase());
  if (!match) return null;
  let name = match[1]!;
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (name === '') return null;
  if (match[2] === undefined) return name;
  const port = Number(match[2]);
  if (port > 65535) return null;
  return String(port) === defaultPort ? name : `${name}:${port}`;
}

/**
 * Canonical origin (`scheme://host[:port]`, lowercase, default port dropped) of an `Origin`
 * header value or a configured origin, or `null` if it is not a plain origin. `null` (the string
 * a browser sends for opaque origins), paths, queries, userinfo and other schemes are all `null`.
 */
export function normalizeOrigin(value: string): string | null {
  const text = value.trim();
  if (!ORIGIN_PATTERN.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = canonicalHost(url.host, DEFAULT_PORTS[url.protocol] ?? '');
  return host ? `${url.protocol}//${host}` : null;
}

function publicParts(publicBaseUrl: string | URL): { origin: string; host: string } | null {
  let url: URL;
  try {
    url = new URL(publicBaseUrl);
  } catch {
    return null;
  }
  const host = canonicalHost(url.host, DEFAULT_PORTS[url.protocol] ?? '');
  return host ? { origin: `${url.protocol}//${host}`, host } : null;
}

/**
 * Is this request addressed to the public host?
 *
 * `Host` must equal the host of `PUBLIC_BASE_URL` (the reverse proxy has to forward the public
 * Host, see docs/deployment.md). If `X-Forwarded-Host` is present, every entry in it must equal it
 * too: a proxy that appends to a client-supplied value instead of overwriting it is a
 * misconfiguration, and refusing the request makes that visible. Ports are compared; the default
 * port of the public scheme may be omitted.
 */
export function hostAllowed(headers: Headers, publicBaseUrl: string | URL): boolean {
  const pub = publicParts(publicBaseUrl);
  if (!pub) return false;
  const defaultPort = DEFAULT_PORTS[new URL(publicBaseUrl).protocol] ?? '';

  const host = headers.get('host');
  if (host === null || canonicalHost(host, defaultPort) !== pub.host) return false;

  const forwarded = headers.get('x-forwarded-host');
  if (forwarded !== null) {
    for (const entry of forwarded.split(',')) {
      if (canonicalHost(entry, defaultPort) !== pub.host) return false;
    }
  }
  return true;
}

/**
 * CORS-style check for MCP requests. A request without `Origin` (every non-browser client) is
 * fine. A request with one must carry an origin from the allow-list: an empty list therefore
 * rejects all browser callers. Malformed or opaque (`null`) origins never match.
 */
export function originAllowed(headers: Headers, allowedOrigins: readonly string[]): boolean {
  const origin = headers.get('origin');
  if (origin === null) return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  return allowedOrigins.some((allowed) => normalizeOrigin(allowed) === normalized);
}

/**
 * CSRF check for dashboard mutations: `Origin` must be present and equal the public origin
 * (scheme, host and port from `PUBLIC_BASE_URL`). An absent `Origin` is a failure here, unlike in
 * `originAllowed`: browsers always send it on cross-site and same-site POSTs.
 */
export function sameOrigin(headers: Headers, publicBaseUrl: string | URL): boolean {
  const origin = headers.get('origin');
  if (origin === null) return false;
  const pub = publicParts(publicBaseUrl);
  if (!pub) return false;
  return normalizeOrigin(origin) === pub.origin;
}
