import type { PassthroughClient } from './types.ts';

/**
 * Header rules for passthrough connectors (`ConnectorDefinition.passthrough`): what of a caller's
 * MCP request may reach the upstream MCP server, and what of the upstream's answer may reach the
 * caller. Both are allow-lists, so a header nobody thought of is dropped rather than forwarded.
 * The gateway applies them, and the connector client applies the request rule again before it
 * adds its own credential.
 */

/** Request headers forwarded besides every `mcp-*` header (`Mcp-Session-Id`, `MCP-Protocol-Version`, …). */
export const PASSTHROUGH_REQUEST_HEADERS: readonly string[] = Object.freeze([
  'accept',
  'accept-language',
  'content-type',
  'last-event-id',
  'user-agent',
]);

/**
 * Response headers forwarded besides every `mcp-*` header. Not `cache-control`: what a shared
 * cache may keep of an answer is the gateway's decision (`no-store`), never the upstream's, so a
 * hostile server cannot make the dashboard's origin cacheable.
 */
export const PASSTHROUGH_RESPONSE_HEADERS: readonly string[] = Object.freeze([
  'allow',
  'content-type',
  'retry-after',
]);

const requestSet = new Set(PASSTHROUGH_REQUEST_HEADERS);
const responseSet = new Set(PASSTHROUGH_RESPONSE_HEADERS);

/** Header entries from a `Headers` object or a plain record. */
export type HeaderSource = Iterable<[string, string]> | Readonly<Record<string, string>>;

function entries(source: HeaderSource): Iterable<[string, string]> {
  return Symbol.iterator in source
    ? (source as Iterable<[string, string]>)
    : Object.entries(source as Record<string, string>);
}

function pick(source: HeaderSource, allowed: (name: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawName, value] of entries(source)) {
    const name = rawName.toLowerCase();
    if (allowed(name)) out[name] = value;
  }
  return out;
}

/** True if a caller's request header may be forwarded upstream. */
export function isPassthroughRequestHeader(name: string): boolean {
  const n = name.toLowerCase();
  return requestSet.has(n) || n.startsWith('mcp-');
}

/** True if an upstream response header may be forwarded to the caller. */
export function isPassthroughResponseHeader(name: string): boolean {
  const n = name.toLowerCase();
  return responseSet.has(n) || n.startsWith('mcp-');
}

/** The caller's request headers that may reach the upstream, lower-case names. */
export function passthroughRequestHeaders(source: HeaderSource): Record<string, string> {
  return pick(source, isPassthroughRequestHeader);
}

/** The upstream's response headers that may reach the caller, lower-case names. */
export function passthroughResponseHeaders(source: HeaderSource): Record<string, string> {
  return pick(source, isPassthroughResponseHeader);
}

/** True if `client` implements {@link PassthroughClient} (a `forward` method). */
export function isPassthroughClient(client: unknown): client is PassthroughClient {
  return (
    typeof client === 'object' &&
    client !== null &&
    typeof (client as { forward?: unknown }).forward === 'function'
  );
}
