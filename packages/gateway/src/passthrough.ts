import { CLIENT_INFO_META_KEY } from '@modelcontextprotocol/server';
import type { PolicyDecision, Principal, SecretBox } from '@zorma/auth';
import {
  type AnyConnectorDefinition,
  type ClientRuntime,
  isPassthroughClient,
  isUpstreamAuthorizationRequired,
  isUpstreamError,
  type Logger,
  type PassthroughMethod,
  type PassthroughResponse,
  passthroughRequestHeaders,
  passthroughResponseHeaders,
  withUpstreamTargets,
} from '@zorma/connector-sdk';
import type { ToolCallEvent } from '@zorma/core';
import type { DenyReason, ToolCallOutcome } from '@zorma/shared';
import { type ClientCache, type ClientLease, errorName, targetsOf } from './client-cache.ts';
import { canonicalJson, redactArgs, sha256 } from './redact.ts';
import {
  invalidRequestResponse,
  rateLimitedResponse,
  tooManyStreamsResponse,
  upstreamAuthorizationResponse,
  upstreamInvalidResponse,
  upstreamRedirectResponse,
  upstreamRejectedResponse,
  upstreamTimeoutResponse,
  upstreamUnreachableResponse,
} from './responses.ts';
import type { GatewayInstance, GatewayRateLimiter } from './types.ts';

export const DEFAULT_PASSTHROUGH_HEADERS_TIMEOUT_MS = 120_000;
/** Lifetime of every passthrough exchange: a `GET` event stream and a `POST` response alike. */
export const DEFAULT_PASSTHROUGH_MAX_STREAM_MS = 30 * 60_000;
export const DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_TOKEN = 32;
export const DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_USER = 64;
/**
 * Open exchanges per instance. Every open exchange holds one connection of the instance's client
 * for as long as it lives, and the remote MCP client keeps at most 256 connections per origin
 * (`REMOTE_MCP_MAX_CONNECTIONS`): this limit stays below that, so the caps, not the pool, are
 * what a flood of callers runs into, and a request that is let in always finds a connection.
 */
export const DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_INSTANCE = 192;
/** Open exchanges in the whole process, across all instances. */
export const DEFAULT_PASSTHROUGH_MAX_STREAMS = 1024;
/** How often every open exchange is checked against the current access rules. */
export const DEFAULT_PASSTHROUGH_REVALIDATE_MS = 60_000;
/**
 * `tools/call` messages one forwarded batch may contain. Each is audited and counted against the
 * token's call budget, so an unbounded batch would be a way to flood the audit log; a larger batch
 * is refused (`400`) before anything is forwarded or recorded.
 */
export const MAX_TOOL_CALLS_PER_BATCH = 32;

const MAX_TOOL_NAME_LENGTH = 128;

/** Media types of an answer the gateway passes on; anything else with a body is not. */
const FORWARDED_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'text/event-stream',
]);

/** One authorized request to a passthrough instance, ready to forward. */
export interface PassthroughExchange {
  requestId: string;
  req: Request;
  method: PassthroughMethod;
  ip: string | null;
  principal: Principal;
  instance: GatewayInstance;
  connector: AnyConnectorDefinition;
  /** The allowing full-access decision (`decideFullAccess`); its grants go into the audit rows. */
  decision: PolicyDecision;
  /** POST body exactly as received; `null` for GET and DELETE. */
  body: Uint8Array | null;
  /** The parsed POST body, read only to find `tools/call` messages for the audit log. */
  message: unknown;
  /**
   * The decision a new request with the same token for the same instance would get now: `false`
   * once the token, the user, the instance or the grants no longer allow it. Called by the
   * periodic re-check of open exchanges; it must not count as a failed authentication.
   */
  revalidate(): Promise<boolean>;
}

export interface PassthroughDeps {
  cache: ClientCache;
  secretBox: SecretBox;
  rateLimiter: GatewayRateLimiter | undefined;
  log: Logger;
  record(event: ToolCallEvent): Promise<void>;
  /** Registers work that `Gateway.close()` waits for (here: until the audit rows are written). */
  track(work: Promise<unknown>): void;
  runtime(instance: GatewayInstance): ClientRuntime;
  headersTimeoutMs: number;
  maxStreamMs: number;
  maxStreamsPerToken: number;
  maxStreamsPerUser: number;
  maxStreamsPerInstance: number;
  maxStreams: number;
  /** Interval of the re-check of open exchanges; 0 or less turns it off. */
  revalidateMs: number;
}

export interface Passthrough {
  forward(exchange: PassthroughExchange): Promise<Response>;
  /** Exchanges open right now (waiting for the upstream or streaming). */
  readonly openCount: number;
  /** Ends open exchanges: only `GET` event streams, or all. Each writes its audit rows. */
  abort(which: 'streams' | 'all'): void;
  /** Stops the periodic re-check (shutdown). Open exchanges are not touched. */
  stop(): void;
}

/** A `tools/call` of a forwarded body with everything its audit row needs, computed up front. */
interface ToolCall {
  name: string | null;
  clientName: string | null;
  argsRedacted: unknown;
  argsSha256: Buffer;
}

interface RawToolCall {
  name: string | null;
  args: unknown;
  clientName: string | null;
}

interface OpenExchange {
  tokenId: string;
  userId: string;
  instanceId: string;
  method: PassthroughMethod;
  abort: AbortController;
  /** Exchanges of one token on one instance share one answer to the re-check. */
  group: string;
  revalidate(): Promise<boolean>;
  /** Ends the exchange when its lifetime is over. */
  lifetime: ReturnType<typeof setTimeout> | undefined;
}

/** Why an exchange was ended from the outside. */
type EndReason = 'expired' | 'revoked' | 'other';

/**
 * Forwarding of MCP requests to passthrough instances (`ConnectorDefinition.passthrough`). The
 * caller is already authenticated and holds full access; this module forwards the request through
 * the instance's connector client and streams the answer back unchanged, with allow-listed headers
 * in both directions. The gateway keeps no session state: `Mcp-Session-Id` passes through opaquely.
 *
 * Audit: every `tools/call` in a forwarded POST body (a single message or each one of a batch) is
 * written once the exchange is over (response streamed to the end, failed, or cancelled), with
 * `risk = null` (the gateway does not classify remote tools), the full-access grants, the duration
 * of the whole exchange and the bytes streamed (the same values for every call of a batch). What
 * the rows contain (redacted arguments, hash, tool and client name) is computed from the request
 * before anything is forwarded; if that fails the request is refused, so nothing runs without a
 * row. The gateway does not parse answers, so a tool result with `isError: true` is recorded as
 * `ok`; an upstream status other than 2xx is `upstream_error`.
 *
 * Limits: every exchange has a lifetime (`maxStreamMs`; POST exchanges with `tools/call`s are
 * recorded as `timeout` when it ends them) and counts against caps per token, per user, per
 * instance and for the process; a periodic re-check ends exchanges whose access has been
 * withdrawn. An answer with a body must be JSON or an event stream to be passed on.
 */
export function createPassthrough(deps: PassthroughDeps): Passthrough {
  const open = new Set<OpenExchange>();
  const perToken = new Map<string, number>();
  const perUser = new Map<string, number>();
  const perInstance = new Map<string, number>();
  let recheckTimer: ReturnType<typeof setInterval> | undefined;
  let rechecking = false;
  let stopped = false;

  const count = (map: Map<string, number>, key: string) => map.get(key) ?? 0;
  function adjust(map: Map<string, number>, key: string, delta: 1 | -1): void {
    const next = count(map, key) + delta;
    if (next > 0) map.set(key, next);
    else map.delete(key);
  }

  function reserve(entry: OpenExchange): boolean {
    if (
      open.size >= deps.maxStreams ||
      count(perToken, entry.tokenId) >= deps.maxStreamsPerToken ||
      count(perUser, entry.userId) >= deps.maxStreamsPerUser ||
      count(perInstance, entry.instanceId) >= deps.maxStreamsPerInstance
    ) {
      return false;
    }
    adjust(perToken, entry.tokenId, 1);
    adjust(perUser, entry.userId, 1);
    adjust(perInstance, entry.instanceId, 1);
    open.add(entry);
    entry.lifetime = setTimeout(
      () => entry.abort.abort(new DOMException('exchange lifetime reached', 'TimeoutError')),
      deps.maxStreamMs,
    );
    entry.lifetime.unref?.();
    startRechecks();
    return true;
  }

  /** Releases the counters and the lifetime timer; exactly once, whatever the path. */
  function release(entry: OpenExchange): void {
    if (!open.delete(entry)) return;
    clearTimeout(entry.lifetime);
    adjust(perToken, entry.tokenId, -1);
    adjust(perUser, entry.userId, -1);
    adjust(perInstance, entry.instanceId, -1);
    if (open.size === 0) stopRechecks();
  }

  // One timer for all open exchanges (none per stream), running only while something is open.
  function startRechecks(): void {
    if (recheckTimer || stopped || deps.revalidateMs <= 0) return;
    recheckTimer = setInterval(() => void recheck(), deps.revalidateMs);
    recheckTimer.unref?.();
  }

  function stopRechecks(): void {
    clearInterval(recheckTimer);
    recheckTimer = undefined;
  }

  /**
   * Asks, once per token and instance, whether a new request would still be let in, and ends the
   * exchanges of those for which it would not. A failing check (database trouble) leaves the
   * exchanges alone until the next round.
   */
  async function recheck(): Promise<void> {
    if (rechecking) return;
    rechecking = true;
    try {
      const groups = new Map<string, OpenExchange[]>();
      for (const entry of open) {
        if (entry.abort.signal.aborted) continue;
        const group = groups.get(entry.group);
        if (group) group.push(entry);
        else groups.set(entry.group, [entry]);
      }
      for (const group of groups.values()) {
        if (stopped) return;
        let allowed: boolean;
        try {
          allowed = await group[0]!.revalidate();
        } catch (error) {
          deps.log.warn('re-check of open passthrough exchanges failed', {
            error: errorName(error),
          });
          continue;
        }
        if (allowed) continue;
        for (const entry of group) {
          if (open.has(entry)) {
            entry.abort.abort(new DOMException('access is no longer allowed', 'NotAllowedError'));
          }
        }
      }
    } finally {
      rechecking = false;
    }
  }

  async function forward(x: PassthroughExchange): Promise<Response> {
    const started = performance.now();
    const rpcId = singleRequestId(x.message);

    // What the audit rows need is worked out before anything is forwarded: a request whose
    // `tools/call`s cannot be recorded is refused, never executed without a row.
    let calls: ToolCall[];
    try {
      const found = x.method === 'POST' ? toolCallsOf(x.message) : [];
      if (found.length > MAX_TOOL_CALLS_PER_BATCH) {
        deps.log.debug('passthrough batch with too many tool calls refused', {
          requestId: x.requestId,
          calls: found.length,
        });
        return invalidRequestResponse(
          `A batch may contain at most ${MAX_TOOL_CALLS_PER_BATCH} tools/call messages`,
        );
      }
      calls = found.map(prepareToolCall);
    } catch (error) {
      deps.log.warn('passthrough request refused: its tool calls cannot be recorded', {
        requestId: x.requestId,
        error: errorName(error),
      });
      return invalidRequestResponse('The request cannot be processed');
    }

    /**
     * Writes the audit rows of `only` (default: every `tools/call` of the request). Never
     * rejects: a failed write is logged (like in the tools path) and the others still go out.
     */
    const audit = async (
      outcome: ToolCallOutcome,
      extra: {
        denyReason?: DenyReason;
        upstreamStatus?: number | null;
        resultBytes?: number | null;
      } = {},
      only: readonly ToolCall[] = calls,
    ): Promise<void> => {
      const results = await Promise.allSettled(
        only.map(async (call) =>
          deps.record({
            requestId: x.requestId,
            userId: x.principal.userId,
            username: x.principal.username,
            tokenId: x.principal.tokenId,
            sourceIp: x.ip,
            clientName: call.clientName,
            instanceId: x.instance.id,
            instanceSlug: x.instance.slug,
            instanceOwnerId: x.instance.ownerUserId,
            toolName: call.name,
            // The gateway cannot classify a remote tool.
            risk: null,
            decision: extra.denyReason ? 'deny' : 'allow',
            denyReason: extra.denyReason ?? null,
            matchedGrantIds: extra.denyReason ? [] : x.decision.matchedGrantIds,
            argsRedacted: call.argsRedacted,
            argsSha256: call.argsSha256,
            outcome,
            upstreamStatus: extra.upstreamStatus ?? null,
            durationMs: outcome === 'not_executed' ? null : Math.round(performance.now() - started),
            resultBytes: extra.resultBytes ?? null,
          }),
        ),
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          deps.log.error('audit write failed', {
            requestId: x.requestId,
            error: errorName(result.reason),
          });
        }
      }
    };

    // Records the audit rows of an exchange that ended before a body was streamed and keeps
    // `close()` waiting until they are written.
    const settle = async (
      response: Response,
      outcome: ToolCallOutcome,
      extra: Parameters<typeof audit>[1] = {},
      only?: readonly ToolCall[],
    ): Promise<Response> => {
      const written = audit(outcome, extra, only);
      deps.track(written);
      await written;
      return response;
    };

    // A request the limiter refuses is one refusal, one audit row: the first call it refused.
    const refused = (response: Response, call: ToolCall | undefined) =>
      settle(
        response,
        'not_executed',
        { denyReason: 'rate_limited' },
        call === undefined ? [] : [call],
      );

    // 1. Request budget: every forwarded request, whatever its method or content.
    const limiter = deps.rateLimiter;
    if (limiter?.takeRequest && !(await limiter.takeRequest(x.principal.tokenId))) {
      return refused(rateLimitedResponse(rpcId), calls[0]);
    }

    // 2. Caps on exchanges open at the same time.
    const entry: OpenExchange = {
      tokenId: x.principal.tokenId,
      userId: x.principal.userId,
      instanceId: x.instance.id,
      method: x.method,
      abort: new AbortController(),
      group: `${x.principal.tokenId}\u0000${x.instance.id}`,
      revalidate: () => x.revalidate(),
      lifetime: undefined,
    };
    if (!reserve(entry)) return refused(tooManyStreamsResponse(rpcId), calls[0]);
    let lease: ClientLease | undefined;
    const done = () => {
      release(entry);
      lease?.release();
      lease = undefined;
    };

    try {
      // 3. Call budget: the general per-token budget, one unit per `tools/call`. The write budget
      // exists to slow down tools the gateway knows to be writing; here it knows nothing about
      // the tool, and the access rule has already required full access, so the destructive rate
      // would only make remote servers unusable for agents.
      if (limiter && calls.length > 0) {
        for (const call of calls) {
          if (!(await limiter.takeCall(x.principal.tokenId, 'read'))) {
            done();
            return await refused(rateLimitedResponse(rpcId), call);
          }
        }
      }

      try {
        lease = await deps.cache.acquire(x.instance, x.connector, deps.secretBox, () =>
          deps.runtime(x.instance),
        );
      } catch (error) {
        deps.log.error('connector client could not be created', {
          requestId: x.requestId,
          instanceId: x.instance.id,
          revision: x.instance.revision,
          error: errorName(error),
        });
        done();
        return await settle(upstreamUnreachableResponse(rpcId), 'upstream_error');
      }
      const client = lease.client;
      if (!isPassthroughClient(client)) {
        deps.log.error('passthrough connector client cannot forward', {
          requestId: x.requestId,
          connectorType: x.connector.type,
        });
        done();
        return await settle(upstreamUnreachableResponse(rpcId), 'upstream_error');
      }

      const signal = AbortSignal.any([x.req.signal, entry.abort.signal]);

      /** The answer to a request that got no (usable) upstream answer. */
      const failed = async (error: unknown): Promise<Response> => {
        done();
        const failure = classifyFailure(error, signal.aborted, endReason(entry));
        deps.log.warn('passthrough request failed', {
          requestId: x.requestId,
          instanceId: x.instance.id,
          error: errorName(error),
          ...(isUpstreamError(error) && { kind: error.kind, code: error.code }),
        });
        return settle(failure.response(rpcId), failure.outcome);
      };

      let upstream: PassthroughResponse;
      try {
        // The client's dispatcher enforces the target policy already; this covers anything
        // else the connector might open.
        upstream = await withUpstreamTargets(targetsOf(x.instance), () =>
          client.forward({
            method: x.method,
            headers: passthroughRequestHeaders(x.req.headers),
            ...(x.body !== null && { body: x.body }),
            signal,
            headersTimeoutMs: deps.headersTimeoutMs,
          }),
        );
      } catch (error) {
        return await failed(error);
      }

      if (upstream.status === 401) {
        // Passing a 401 on would make the client drop its gateway token or start an OAuth flow
        // against the upstream; the credential that failed is the gateway's own.
        await upstream.body?.cancel().catch(() => {});
        done();
        deps.log.warn('upstream rejected the instance credential', {
          requestId: x.requestId,
          instanceId: x.instance.id,
        });
        return await settle(upstreamRejectedResponse(rpcId), 'upstream_error', {
          upstreamStatus: 401,
        });
      }
      const encoding = upstream.headers['content-encoding'];
      if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') {
        // Asked for identity; a compressed body cannot be passed on without its header.
        await upstream.body?.cancel().catch(() => {});
        done();
        return await settle(upstreamInvalidResponse(rpcId), 'upstream_error', {
          upstreamStatus: upstream.status,
        });
      }

      // What of the upstream's content type may reach a browser on this origin. A successful
      // answer with a body is JSON or an event stream, nothing else; an error answer keeps its
      // status and body but never a type a browser would act on.
      const success = upstream.status >= 200 && upstream.status < 300;
      let body = upstream.body;
      let contentType: 'keep' | 'drop' | 'octet-stream' = 'keep';
      if (!FORWARDED_MEDIA_TYPES.has(mediaTypeOf(upstream.headers['content-type']))) {
        if (!success) {
          contentType = body === null ? 'drop' : 'octet-stream';
        } else {
          // 202, 204 and an empty 200 (the end of a session) carry no type and no body. Whether
          // a body follows is known from the headers or, failing that, from its first chunk.
          contentType = 'drop';
          if (
            body !== null &&
            upstream.status !== 205 &&
            upstream.headers['content-length'] !== '0'
          ) {
            const reader = body.getReader();
            let first: Awaited<ReturnType<typeof reader.read>>;
            try {
              first = await reader.read();
            } catch (error) {
              return await failed(error);
            }
            if (!first.done) {
              await reader.cancel().catch(() => {});
              done();
              deps.log.warn('upstream answer with a content type that is not passed on', {
                requestId: x.requestId,
                instanceId: x.instance.id,
                status: upstream.status,
              });
              return await settle(upstreamInvalidResponse(rpcId), 'upstream_error', {
                upstreamStatus: upstream.status,
              });
            }
            body = null;
          }
        }
      }
      const headers = new Headers(passthroughResponseHeaders(upstream.headers));
      if (contentType === 'drop') headers.delete('content-type');
      else if (contentType === 'octet-stream')
        headers.set('content-type', 'application/octet-stream');

      return stream({
        x,
        entry,
        rpcId,
        signal,
        status: upstream.status,
        headers,
        body,
        done,
        audit,
      });
    } catch (error) {
      done();
      throw error;
    }
  }

  /**
   * Wraps the upstream body in a stream that is pulled only as fast as the caller reads (nothing is
   * buffered beyond the chunk in hand), counts the bytes and finishes the exchange exactly once:
   * at the end of the body, when the caller goes away, on an upstream failure, at shutdown, when
   * access is withdrawn or when the exchange reaches its lifetime. An expired or revoked `GET`
   * stream ends cleanly (the client reconnects, and is let in or turned away like any new
   * request); a `POST` answer is cut off, because a clean end would look like a complete answer.
   */
  function stream(s: {
    x: PassthroughExchange;
    entry: OpenExchange;
    rpcId: string | number | null;
    signal: AbortSignal;
    status: number;
    headers: Headers;
    body: ReadableStream<Uint8Array> | null;
    done: () => void;
    audit: (
      outcome: ToolCallOutcome,
      extra: { upstreamStatus?: number | null; resultBytes?: number | null },
    ) => Promise<void>;
  }): Response {
    const { x, entry, signal, status } = s;
    const success = status >= 200 && status < 300;
    let bytes = 0;
    let finished = false;
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const reader = s.body?.getReader();

    let written: () => void = () => {};
    deps.track(
      new Promise<void>((resolve) => {
        written = resolve;
      }),
    );

    const finish = (how: 'end' | 'cancelled' | 'failed' | 'timeout') => {
      if (finished) return;
      finished = true;
      // Whatever goes wrong while finishing, `close()` must not wait for a row that never comes.
      let pending: Promise<void> = Promise.resolve();
      try {
        signal.removeEventListener('abort', onAbort);
        s.done();
        const outcome: ToolCallOutcome =
          how === 'cancelled'
            ? 'cancelled'
            : how === 'timeout'
              ? 'timeout'
              : how === 'end' && success
                ? 'ok'
                : 'upstream_error';
        pending = s.audit(outcome, {
          // A status is recorded for a non-2xx answer; a broken stream has no meaningful one.
          upstreamStatus: how === 'end' && !success ? status : null,
          resultBytes: bytes,
        });
      } catch (error) {
        deps.log.error('passthrough exchange could not be finished cleanly', {
          requestId: x.requestId,
          error: errorName(error),
        });
      }
      // `audit` never rejects.
      void pending.then(written, written);
    };

    function onAbort(): void {
      if (finished) return;
      const reason = endReason(entry);
      // A GET stream that reached its lifetime or lost its access ends cleanly.
      const clean = x.method === 'GET' && reason !== 'other';
      try {
        if (clean) controller?.close();
        else controller?.error(new DOMException('exchange aborted', 'AbortError'));
      } catch {
        // Already closed or errored.
      }
      reader?.cancel().catch(() => {});
      finish(reason === 'expired' ? (x.method === 'GET' ? 'end' : 'timeout') : 'cancelled');
    }

    const body = reader
      ? new ReadableStream<Uint8Array>(
          {
            start(c) {
              controller = c;
            },
            async pull(c) {
              let chunk: Awaited<ReturnType<typeof reader.read>>;
              try {
                chunk = await reader.read();
              } catch (error) {
                if (finished) return;
                if (signal.aborted) return onAbort();
                c.error(error);
                finish('failed');
                return;
              }
              if (finished) return;
              if (chunk.done) {
                c.close();
                finish('end');
                return;
              }
              bytes += chunk.value.byteLength;
              c.enqueue(chunk.value);
            },
            cancel() {
              // The caller went away (client disconnect or the runtime cancelling the response).
              reader.cancel().catch(() => {});
              finish('cancelled');
            },
          },
          { highWaterMark: 0 },
        )
      : null;

    let response: Response;
    try {
      response = new Response(body, { status, headers: s.headers });
    } catch (error) {
      // A status the `Response` constructor refuses.
      deps.log.warn('upstream answer cannot be passed on', {
        requestId: x.requestId,
        instanceId: x.instance.id,
        status,
        error: errorName(error),
      });
      reader?.cancel().catch(() => {});
      finish('failed');
      return upstreamInvalidResponse(s.rpcId);
    }

    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    if (!body) finish('end');
    return response;
  }

  return {
    forward,
    get openCount() {
      return open.size;
    },
    abort(which) {
      for (const entry of open) {
        if (which === 'all' || entry.method === 'GET') {
          entry.abort.abort(new DOMException('gateway shutting down', 'AbortError'));
        }
      }
    },
    stop() {
      stopped = true;
      stopRechecks();
    },
  };
}

/** Why the gateway ended an exchange itself; `other` for a client that went away or a shutdown. */
function endReason(entry: Pick<OpenExchange, 'abort'>): EndReason {
  const signal = entry.abort.signal;
  if (!signal.aborted) return 'other';
  const reason: unknown = signal.reason;
  if (reason instanceof DOMException) {
    if (reason.name === 'TimeoutError') return 'expired';
    if (reason.name === 'NotAllowedError') return 'revoked';
  }
  return 'other';
}

/** Lower-case media type of a `Content-Type` value, without parameters; `''` when there is none. */
function mediaTypeOf(value: string | undefined): string {
  return value === undefined ? '' : value.split(';', 1)[0]!.trim().toLowerCase();
}

interface Failure {
  response: (id: string | number | null) => Response;
  outcome: ToolCallOutcome;
}

/** Status and audit outcome of a request that got no upstream answer. */
function classifyFailure(error: unknown, aborted: boolean, reason: EndReason): Failure {
  // The gateway's own lifetime limit ended it: that is a timeout, not a client that left.
  if (aborted && reason === 'expired') {
    return { response: upstreamTimeoutResponse, outcome: 'timeout' };
  }
  if (isUpstreamAuthorizationRequired(error)) {
    return { response: upstreamAuthorizationResponse, outcome: 'upstream_error' };
  }
  if (isUpstreamError(error)) {
    switch (error.kind) {
      case 'timeout':
        return { response: upstreamTimeoutResponse, outcome: 'timeout' };
      case 'aborted':
        return { response: upstreamUnreachableResponse, outcome: 'cancelled' };
      case 'redirect':
        return { response: upstreamRedirectResponse, outcome: 'upstream_error' };
      default:
        return { response: upstreamUnreachableResponse, outcome: 'upstream_error' };
    }
  }
  return {
    response: upstreamUnreachableResponse,
    outcome: aborted ? 'cancelled' : 'upstream_error',
  };
}

/** Every `tools/call` message of a single message or a batch (requests and stray notifications). */
function toolCallsOf(message: unknown): RawToolCall[] {
  const messages = Array.isArray(message) ? message : [message];
  const calls: RawToolCall[] = [];
  for (const m of messages) {
    if (m === null || typeof m !== 'object' || Array.isArray(m)) continue;
    const rpc = m as { method?: unknown; params?: unknown };
    if (rpc.method !== 'tools/call') continue;
    const params = (rpc.params !== null && typeof rpc.params === 'object' ? rpc.params : {}) as {
      name?: unknown;
      arguments?: unknown;
      _meta?: unknown;
    };
    const meta = (
      params._meta !== null && typeof params._meta === 'object' ? params._meta : {}
    ) as Record<string, { name?: unknown } | undefined>;
    const clientName = meta[CLIENT_INFO_META_KEY]?.name;
    calls.push({
      name: typeof params.name === 'string' ? params.name.slice(0, MAX_TOOL_NAME_LENGTH) : null,
      args: params.arguments ?? {},
      clientName: typeof clientName === 'string' ? clientName.slice(0, 255) : null,
    });
  }
  return calls;
}

/** Redaction and hash of one call's arguments; throws for a value that cannot be hashed. */
function prepareToolCall(call: RawToolCall): ToolCall {
  return {
    name: call.name,
    clientName: call.clientName,
    argsRedacted: redactArgs(call.args),
    argsSha256: sha256(canonicalJson(call.args)),
  };
}

/** The id of a single JSON-RPC request, for gateway error answers; `null` otherwise. */
function singleRequestId(message: unknown): string | number | null {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return null;
  const id = (message as { id?: unknown }).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}
