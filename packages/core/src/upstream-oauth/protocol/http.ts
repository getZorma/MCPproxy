import {
  createUpstreamDispatcher,
  upstreamFetch,
  type HostResolver,
  type UpstreamDispatcher,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamTls,
} from '@zorma/connector-sdk';

/** Discovery, registration and token requests are small and must be quick. */
export const OAUTH_REQUEST_TIMEOUT_MS = 10_000;
/** Metadata documents and token responses are a few KiB; anything far bigger is not one. */
export const OAUTH_MAX_RESPONSE_BYTES = 256 * 1024;

export interface OAuthHttpOptions {
  /**
   * TLS settings of the instance, including its target-address policy (`targets`). Every URL the
   * protocol client follows comes from documents the upstream controls, so each request goes
   * through a dispatcher built from these settings: https only, no redirects, the address guard.
   */
  tls: UpstreamTls;
  /** Origin of the MCP server itself (`https://host:port`); see {@link createOAuthHttp}. */
  resourceOrigin: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Replaces the system resolver of the address guard; for tests. */
  resolveHost?: HostResolver;
}

export type OAuthRequest = Pick<UpstreamRequest, 'url' | 'method' | 'headers' | 'body' | 'signal'>;

/** HTTP for one OAuth operation; {@link OAuthHttp.close} releases its connections. */
export interface OAuthHttp {
  request(req: OAuthRequest): Promise<UpstreamResponse>;
  close(): Promise<void>;
}

/**
 * HTTP client for the OAuth requests of one instance. The instance's TLS settings apply to every
 * host it talks to (the MCP server and its authorization server are often the same system behind
 * the same private CA), with one exception: a pinned certificate identifies the MCP server only,
 * so requests to any other origin use the system trust store. The target-address policy applies
 * to every host without exception.
 */
export function createOAuthHttp(options: OAuthHttpOptions): OAuthHttp {
  const dispatchers = new Map<'instance' | 'system', UpstreamDispatcher>();
  const targets = options.tls.targets === 'public' ? { targets: 'public' as const } : {};
  const dispatcherFor = (url: URL): UpstreamDispatcher => {
    const key =
      options.tls.mode === 'pinned' && url.origin !== options.resourceOrigin
        ? 'system'
        : 'instance';
    let found = dispatchers.get(key);
    if (!found) {
      const tls: UpstreamTls = key === 'system' ? { mode: 'system', ...targets } : options.tls;
      found = createUpstreamDispatcher(tls, {
        connectTimeoutMs: options.timeoutMs ?? OAUTH_REQUEST_TIMEOUT_MS,
        connections: 2,
        ...(options.resolveHost && { resolveHost: options.resolveHost }),
      });
      dispatchers.set(key, found);
    }
    return found;
  };
  return {
    request(req) {
      const url = new URL(req.url);
      return upstreamFetch(dispatcherFor(url), {
        ...req,
        url,
        timeoutMs: options.timeoutMs ?? OAUTH_REQUEST_TIMEOUT_MS,
        maxResponseBytes: options.maxResponseBytes ?? OAUTH_MAX_RESPONSE_BYTES,
      });
    },
    async close() {
      const all = [...dispatchers.values()];
      dispatchers.clear();
      await Promise.allSettled(all.map((d) => d.close()));
    },
  };
}

/** Runs `fn` with a fresh {@link OAuthHttp} and always closes it. */
export async function withOAuthHttp<T>(
  options: OAuthHttpOptions,
  fn: (http: OAuthHttp) => Promise<T>,
): Promise<T> {
  const http = createOAuthHttp(options);
  try {
    return await fn(http);
  } finally {
    await http.close();
  }
}

/** The body as a JSON object, or undefined when it is not one. */
export function jsonObject(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Parses an absolute `https:` URL without credentials or fragment; undefined otherwise. */
export function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return undefined;
  return url;
}

export function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
    ? (value as string[])
    : undefined;
}
