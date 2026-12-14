import {
  type CallToolResult,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  type McpRequestContext,
  ProtocolError,
  Server,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { decideFullAccess, parseBearer, type Principal, type ToolPolicy } from '@zorma/auth';
import {
  type AnyConnectorDefinition,
  classifyFailureCode,
  type ClientRuntime,
  type FailureClass,
  noopLogger,
  type ToolProgress,
  type ToolResult,
  type UpstreamTokenBinding,
  withUpstreamTargets,
} from '@zorma/connector-sdk';
import type { ToolCallEvent } from '@zorma/core';
import {
  type DenyReason,
  ErrorCode,
  isAppError,
  newId,
  slugSchema,
  type ToolCallOutcome,
} from '@zorma/shared';
import { isJsonContentType, readBodyCapped } from './body.ts';
import { type ClientCache, errorName, sharedClientCache, targetsOf } from './client-cache.ts';
import { MAX_JSON_DEPTH, scanJson } from './json-scan.ts';
import {
  createPassthrough,
  DEFAULT_PASSTHROUGH_HEADERS_TIMEOUT_MS,
  DEFAULT_PASSTHROUGH_MAX_STREAM_MS,
  DEFAULT_PASSTHROUGH_MAX_STREAMS,
  DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_INSTANCE,
  DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_TOKEN,
  DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_USER,
  DEFAULT_PASSTHROUGH_REVALIDATE_MS,
} from './passthrough.ts';
import { canonicalJson, redactArgs, sha256 } from './redact.ts';
import {
  forbiddenResponse,
  internalErrorResponse,
  invalidRequestResponse,
  invalidTokenResponse,
  methodNotAllowedResponse,
  notFoundResponse,
  parseErrorResponse,
  payloadTooLargeResponse,
  tooManyRequestsResponse,
  unsupportedMediaTypeResponse,
  withMcpHeaders,
} from './responses.ts';
import { type AnyTool, compareToolNames, toMcpTool, toolRisk } from './tools.ts';
import type { Gateway, GatewayDeps, GatewayInstance } from './types.ts';

export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** JSON-RPC error for a tool that is unknown or not permitted; identical in both cases. */
/** After the drain window, how long cancelled tool calls get to write their audit rows. */
export const CANCELLED_CALL_GRACE_MS = 2_000;

export const UNKNOWN_TOOL_CODE = -32602;
export const UNKNOWN_TOOL_MESSAGE = 'Unknown tool';

const SERVER_INFO = { name: 'zorma-mcp-gateway', version: '0.1.0' } as const;
/** Key under `AuthInfo.extra` that carries the per-request context into the server factory. */
const CONTEXT_KEY = 'zorma';
const MAX_TOOL_NAME_LENGTH = 128;

/** Everything a per-request MCP server needs; built after authentication and authorization. */
interface RequestContext {
  requestId: string;
  req: Request;
  ip: string | null;
  principal: Principal;
  instance: GatewayInstance;
  connector: AnyConnectorDefinition;
  policy: ToolPolicy;
}

interface ToolCallInfo {
  name: string | null;
  args: unknown;
}

/** Outcome of the instance-level checks for one request. */
type Access =
  | { kind: 'denied'; reason: DenyReason; instance: GatewayInstance | null }
  | {
      kind: 'tools';
      instance: GatewayInstance;
      connector: AnyConnectorDefinition;
      policy: ToolPolicy;
    }
  | {
      kind: 'passthrough';
      instance: GatewayInstance;
      connector: AnyConnectorDefinition;
      decision: ReturnType<typeof decideFullAccess>;
    };

/**
 * Creates the framework-free `/mcp/<slug>` handler. See docs/architecture.md, "HTTP behaviour of
 * /mcp/<slug>", for the contract implemented here.
 */
export function createGateway(deps: GatewayDeps): Gateway {
  const log = deps.log ?? noopLogger;
  const toolTimeoutMs = deps.config?.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const maxBodyBytes = deps.config?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const cache: ClientCache =
    deps.clientCache ??
    sharedClientCache({
      log,
      ...(deps.config?.clientDrainMs !== undefined && { drainMs: deps.config.clientDrainMs }),
      ...(deps.config?.clientIdleMs !== undefined && { idleMs: deps.config.clientIdleMs }),
    });

  /**
   * Running tool calls by token, instance and JSON-RPC id. A 2025-era client cancels with a
   * separate `notifications/cancelled` POST, which stateless serving hands to a fresh server
   * instance; this map lets that request reach the call it refers to (same token only).
   */
  const running = new Map<string, AbortController>();
  const callKey = (tokenId: string, instanceId: string, id: unknown) =>
    `${tokenId}\u0000${instanceId}\u0000${JSON.stringify(id)}`;

  /**
   * Work that `close()` lets finish before it tears anything down: requests being handled and
   * tool calls up to and including their audit row (a tool call can outlive the `Response` that
   * `handle()` returned, because the result is streamed).
   */
  const inFlight = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>): Promise<T> {
    inFlight.add(work);
    const done = () => inFlight.delete(work);
    work.then(done, done);
    return work;
  }

  /** Resolves once nothing is in flight or `ms` has passed, whichever comes first. */
  async function drain(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (inFlight.size > 0 && Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        }),
      ]);
      clearTimeout(timer);
    }
  }

  const runtimeOf = (instance: GatewayInstance): ClientRuntime =>
    deps.accessTokens
      ? { accessTokens: deps.accessTokens(instance.id, bindingOf(instance.config)) }
      : {};

  const passthrough = createPassthrough({
    cache,
    secretBox: deps.secretBox,
    rateLimiter: deps.rateLimiter,
    log,
    record: (event) => record(event),
    track: (work) => void track(work),
    runtime: runtimeOf,
    headersTimeoutMs:
      deps.config?.passthroughHeadersTimeoutMs ?? DEFAULT_PASSTHROUGH_HEADERS_TIMEOUT_MS,
    maxStreamMs: deps.config?.passthroughMaxStreamMs ?? DEFAULT_PASSTHROUGH_MAX_STREAM_MS,
    maxStreamsPerToken:
      deps.config?.passthroughMaxStreamsPerToken ?? DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_TOKEN,
    maxStreamsPerUser:
      deps.config?.passthroughMaxStreamsPerUser ?? DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_USER,
    maxStreamsPerInstance:
      deps.config?.passthroughMaxStreamsPerInstance ?? DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_INSTANCE,
    maxStreams: deps.config?.passthroughMaxStreams ?? DEFAULT_PASSTHROUGH_MAX_STREAMS,
    revalidateMs: deps.config?.passthroughRevalidateMs ?? DEFAULT_PASSTHROUGH_REVALIDATE_MS,
  });

  const mcp = createMcpHandler((ctx) => buildServer(contextOf(ctx)), {
    // Stateless 2025-era serving next to the 2026-07-28 per-request path; no sessions.
    legacy: 'stateless',
    onerror: (error) =>
      log.debug('mcp transport rejected or failed a message', { error: errorName(error) }),
    logger: {
      debug: (...args) => log.debug('mcp sdk', { detail: String(args[0]) }),
      warn: (...args) => log.warn('mcp sdk', { detail: String(args[0]) }),
    },
  });

  function contextOf(ctx: McpRequestContext): RequestContext {
    const rc = ctx.authInfo?.extra?.[CONTEXT_KEY] as RequestContext | undefined;
    // Only reachable if the MCP handler is invoked without going through handle().
    if (!rc) throw new Error('missing gateway request context');
    return rc;
  }

  async function record(event: ToolCallEvent): Promise<void> {
    try {
      await deps.audit.recordToolCall(event);
    } catch (error) {
      log.error('audit write failed', { requestId: event.requestId, error: errorName(error) });
    }
  }

  function auditArgs(
    args: unknown,
    tool?: AnyTool,
  ): Pick<ToolCallEvent, 'argsRedacted' | 'argsSha256'> {
    return {
      argsRedacted: redactArgs(tool?.redactForAudit ? auditView(tool, args) : args),
      argsSha256: sha256(canonicalJson(args)),
    };
  }

  /**
   * The tool's own audit view of the arguments (`ToolDefinition.redactForAudit`). Arguments that
   * do not pass the tool's schema, or a hook that throws, never fall back to the raw arguments:
   * only their top-level keys are kept.
   */
  function auditView(tool: AnyTool, args: unknown): unknown {
    const parsed = tool.input.safeParse(args);
    const keys =
      args && typeof args === 'object' && !Array.isArray(args)
        ? Object.keys(args).slice(0, 50)
        : [];
    if (!parsed.success) return { redactForAudit: 'unvalidated', keys };
    try {
      return tool.redactForAudit!(parsed.data);
    } catch {
      return { redactForAudit: 'failed', keys };
    }
  }

  /** A tool of the instance's connector, for its audit view on paths that refuse a call early. */
  function toolOf(
    instance: Pick<GatewayInstance, 'connectorType'>,
    name: string,
  ): AnyTool | undefined {
    return deps.connectors.get(instance.connectorType)?.tools.find((t) => t.name === name);
  }

  /** Audits a `tools/call` refused before it reached the MCP server (401/404/429 paths). */
  async function recordEarlyDenial(
    call: ToolCallInfo,
    requestId: string,
    ip: string | null,
    denyReason: DenyReason,
    principal: Principal | null,
    instance: Pick<GatewayInstance, 'id' | 'slug' | 'ownerUserId' | 'connectorType'> | null,
    requestedSlug: string | null,
  ): Promise<void> {
    await record({
      requestId,
      userId: principal?.userId ?? null,
      username: principal?.username ?? '',
      tokenId: principal?.tokenId ?? null,
      sourceIp: ip,
      clientName: null,
      instanceId: instance?.id ?? null,
      instanceSlug: instance?.slug ?? requestedSlug,
      instanceOwnerId: instance?.ownerUserId ?? null,
      toolName: call.name,
      risk: null,
      decision: 'deny',
      denyReason,
      matchedGrantIds: [],
      ...auditArgs(call.args, instance && call.name ? toolOf(instance, call.name) : undefined),
      outcome: 'not_executed',
      upstreamStatus: null,
      durationMs: null,
      resultBytes: null,
    });
  }

  function buildServer(rc: RequestContext): Server {
    const server = new Server(
      { ...SERVER_INFO, title: rc.instance.slug },
      {
        capabilities: { tools: {} },
        // The tool list is filtered per caller: never cacheable by shared caches, and revocation
        // must take effect on the next request.
        cacheHints: {
          'tools/list': { ttlMs: 0, cacheScope: 'private' },
          'server/discover': { ttlMs: 0, cacheScope: 'private' },
        },
      },
    );

    server.setRequestHandler('tools/list', () => {
      // The policy applies the tool switches and the instance cap, so this is the whole filter.
      const tools = rc.connector.tools
        .filter((t) => rc.policy.allows({ name: t.name, risk: toolRisk(t) }))
        .sort(compareToolNames)
        .map(toMcpTool);
      return { tools };
    });

    server.setRequestHandler('tools/call', (request, ctx) =>
      track(callTool(rc, request.params.name, request.params.arguments ?? {}, ctx)),
    );

    return server;
  }

  async function callTool(
    rc: RequestContext,
    name: string,
    args: Record<string, unknown>,
    ctx: ServerContext,
  ): Promise<CallToolResult> {
    const started = performance.now();
    // The published envelope type is empty; the 2026-07-28 envelope carries clientInfo here.
    const envelope = ctx.mcpReq.envelope as
      Record<string, { name?: unknown } | undefined> | undefined;
    const clientInfo = envelope?.[CLIENT_INFO_META_KEY];
    const base = {
      requestId: rc.requestId,
      userId: rc.principal.userId,
      username: rc.principal.username,
      tokenId: rc.principal.tokenId,
      sourceIp: rc.ip,
      clientName: typeof clientInfo?.name === 'string' ? clientInfo.name.slice(0, 255) : null,
      instanceId: rc.instance.id,
      instanceSlug: rc.instance.slug,
      instanceOwnerId: rc.instance.ownerUserId,
      toolName: name.slice(0, MAX_TOOL_NAME_LENGTH),
      ...auditArgs(args),
      upstreamStatus: null,
    } satisfies Partial<ToolCallEvent>;

    const deny = async (denyReason: DenyReason, risk: ToolCallEvent['risk']): Promise<never> => {
      await record({
        ...base,
        risk,
        decision: 'deny',
        denyReason,
        matchedGrantIds: [],
        outcome: 'not_executed',
        durationMs: null,
        resultBytes: null,
      });
      throw new ProtocolError(UNKNOWN_TOOL_CODE, UNKNOWN_TOOL_MESSAGE);
    };

    // Authorization order: tool exists (here) → tool enabled → instance max_risk → token
    // max_risk → grant (all in the policy, which is the single authority for them).
    const tool: AnyTool | undefined = rc.connector.tools.find((t) => t.name === name);
    if (!tool) return deny('unknown_tool', null);
    // From here on the tool is known: its own audit view replaces the generic one.
    if (tool.redactForAudit) Object.assign(base, auditArgs(args, tool));
    const risk = toolRisk(tool);
    const decision = rc.policy.decide({ name: tool.name, risk });
    if (!decision.allowed) return deny(decision.denyReason ?? 'no_grant', risk);

    const finish = async (
      result: CallToolResult,
      outcome: ToolCallOutcome,
      extra: { denyReason?: DenyReason; upstreamStatus?: number | null } = {},
    ): Promise<CallToolResult> => {
      await record({
        ...base,
        risk,
        decision: extra.denyReason ? 'deny' : 'allow',
        denyReason: extra.denyReason ?? null,
        matchedGrantIds: extra.denyReason ? [] : decision.matchedGrantIds,
        outcome,
        upstreamStatus: extra.upstreamStatus ?? null,
        durationMs: Math.round(performance.now() - started),
        resultBytes: Buffer.byteLength(JSON.stringify(result)),
      });
      return result;
    };

    if (deps.rateLimiter && !(await deps.rateLimiter.takeCall(rc.principal.tokenId, risk))) {
      return finish(errorResult('Rate limit exceeded. Try again later.'), 'not_executed', {
        denyReason: 'rate_limited',
      });
    }

    const parsed = tool.input.safeParse(args);
    if (!parsed.success) {
      return finish(errorResult(`Invalid arguments:\n${formatIssues(parsed.error)}`), 'tool_error');
    }

    let lease;
    try {
      lease = await cache.acquire(rc.instance, rc.connector, deps.secretBox, () =>
        runtimeOf(rc.instance),
      );
    } catch (error) {
      log.error('connector client could not be created', {
        requestId: rc.requestId,
        instanceId: rc.instance.id,
        revision: rc.instance.revision,
        error: errorName(error),
      });
      return finish(errorResult('The instance is currently unavailable.'), 'upstream_error');
    }

    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new DOMException('tool timeout', 'TimeoutError')),
      toolTimeoutMs,
    );
    const cancel = new AbortController();
    const key = callKey(rc.principal.tokenId, rc.instance.id, ctx.mcpReq.id);
    if (!running.has(key)) running.set(key, cancel);
    const signal = AbortSignal.any([
      ctx.mcpReq.signal,
      rc.req.signal,
      cancel.signal,
      timeout.signal,
    ]);
    const progressToken = ctx.mcpReq._meta?.progressToken;
    let lastProgress = -Infinity;
    let done = false;
    const progress = (p: ToolProgress): void => {
      // Only when the client asked for it; progress must increase (MCP requirement).
      if (progressToken === undefined || done || signal.aborted) return;
      if (!(typeof p.progress === 'number' && p.progress > lastProgress)) return;
      lastProgress = p.progress;
      ctx.mcpReq
        .notify({
          method: 'notifications/progress',
          params: {
            progressToken,
            progress: p.progress,
            ...(p.total !== undefined && { total: p.total }),
            ...(p.message !== undefined && { message: p.message }),
          },
        })
        .catch(() => {});
    };

    let aborted: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      aborted = () => reject(signal.reason);
      if (signal.aborted) aborted();
      else signal.addEventListener('abort', aborted, { once: true });
    });
    try {
      // The handler runs under the instance's target-address policy: the client's dispatcher
      // enforces it already, this covers anything a connector opens next to it.
      const pending = withUpstreamTargets(targetsOf(rc.instance), () =>
        tool.handler(parsed.data, {
          client: lease.client,
          instance: { id: rc.instance.id, slug: rc.instance.slug },
          principal: { id: rc.principal.userId, label: rc.principal.username },
          signal,
          progress,
          log: log.child({ requestId: rc.requestId, instanceId: rc.instance.id, tool: tool.name }),
        }),
      );
      pending.catch(() => {}); // the abort race may settle first
      const result = await Promise.race([pending, abortPromise]);
      if (!isToolResult(result)) {
        log.error('tool returned a malformed result', { requestId: rc.requestId, tool: tool.name });
        return await finish(errorResult('The tool returned an invalid result.'), 'tool_error');
      }
      if (!result.isError) return await finish(toCallToolResult(result), 'ok');
      const failure = failureOf(result);
      return await finish(toCallToolResult(result), failure.outcome, {
        upstreamStatus: failure.upstreamStatus,
      });
    } catch (error) {
      if (timeout.signal.aborted) {
        return await finish(
          errorResult(
            `The tool did not finish within ${Math.round(toolTimeoutMs / 1000)} seconds.`,
          ),
          'timeout',
        );
      }
      if (signal.aborted) {
        return await finish(errorResult('The request was cancelled.'), 'cancelled');
      }
      return await finish(...mapThrown(error, rc, tool.name));
    } finally {
      done = true;
      clearTimeout(timer);
      if (running.get(key) === cancel) running.delete(key);
      if (aborted) signal.removeEventListener('abort', aborted);
      lease.release();
    }
  }

  function mapThrown(
    error: unknown,
    rc: RequestContext,
    toolName: string,
  ): [CallToolResult, ToolCallOutcome, { upstreamStatus: number | null }] {
    const upstreamStatus =
      isAppError(error) && typeof error.details?.upstreamStatus === 'number'
        ? error.details.upstreamStatus
        : null;
    log.warn('tool handler threw', {
      requestId: rc.requestId,
      instanceId: rc.instance.id,
      tool: toolName,
      error: errorName(error),
      ...(isAppError(error) && { code: error.code }),
    });
    if (isAppError(error)) {
      switch (error.code) {
        case ErrorCode.UpstreamTimeout:
          return [
            errorResult('The upstream system did not respond in time.'),
            'timeout',
            { upstreamStatus },
          ];
        case ErrorCode.ValidationFailed:
          return [errorResult('The arguments were rejected.'), 'tool_error', { upstreamStatus }];
        case ErrorCode.NotFound:
          return [
            errorResult('The requested object was not found.'),
            'tool_error',
            { upstreamStatus },
          ];
        case ErrorCode.Forbidden:
        case ErrorCode.Unauthenticated:
          return [
            errorResult('The upstream system refused the request.'),
            'upstream_error',
            { upstreamStatus },
          ];
        default:
          break;
      }
    }
    return [
      errorResult('The upstream system returned an error.'),
      'upstream_error',
      { upstreamStatus },
    ];
  }

  /**
   * Instance-level checks in the documented order: slug valid → instance exists for this caller
   * (a user-owned instance of somebody else is dropped right after the lookup) → enabled and not
   * deleted → token allow-list → known connector → any access at all (policy) → for a passthrough
   * instance, full access. Every denial maps to the same 404.
   */
  async function resolveAccess(
    principal: Principal,
    requestedSlug: string | null,
  ): Promise<Access> {
    if (requestedSlug === null) {
      return { kind: 'denied', reason: 'instance_unavailable', instance: null };
    }
    const found = await deps.instances.getBySlug(requestedSlug);
    // A user-owned instance exists for its owner only. For anybody else (administrators
    // included, whatever their token or grants) it is dropped here, before any other check, so
    // the response and the audit row are those of a slug that was never issued.
    const instance =
      found && found.ownerUserId !== null && found.ownerUserId !== principal.userId ? null : found;
    if (!instance || !instance.enabled || instance.deleted) {
      return { kind: 'denied', reason: 'instance_unavailable', instance };
    }
    if (principal.tokenInstanceIds !== null && !principal.tokenInstanceIds.includes(instance.id)) {
      return { kind: 'denied', reason: 'token_instance_not_allowed', instance };
    }
    const connector = deps.connectors.get(instance.connectorType);
    if (!connector) {
      log.error('instance references an unknown connector type', {
        instanceId: instance.id,
        connectorType: instance.connectorType,
      });
      return { kind: 'denied', reason: 'instance_unavailable', instance };
    }
    const policy = await deps.policyEngine.forInstance(principal, instance.id);
    if (!policy) return { kind: 'denied', reason: 'no_grant', instance };
    if (connector.passthrough !== true) return { kind: 'tools', instance, connector, policy };
    // The gateway cannot see or classify the tools of a proxied server: all or nothing.
    const decision = decideFullAccess(policy);
    if (!decision.allowed) {
      return { kind: 'denied', reason: decision.denyReason ?? 'no_grant', instance };
    }
    return { kind: 'passthrough', instance, connector, decision };
  }

  async function handleRequest(req: Request, slug: string, requestId: string): Promise<Response> {
    const method = req.method;
    // GET (event stream) and DELETE (session end) exist for passthrough instances only; whether
    // the instance is one is known after authentication, so they go through the same checks.
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return methodNotAllowedResponse();
    }

    // 1. Edge checks.
    if (!deps.http.hostAllowed(req)) return forbiddenResponse();
    if (req.headers.get('origin') !== null && !deps.http.originAllowed(req)) {
      return forbiddenResponse();
    }
    let bytes: Uint8Array | null = null;
    let message: unknown;
    /** Ambiguities in the body that only matter if it is forwarded unchanged (passthrough). */
    let ambiguous: 'duplicate_keys' | 'byte_order_mark' | null = null;
    if (method === 'POST') {
      if (!isJsonContentType(req.headers.get('content-type'))) {
        return unsupportedMediaTypeResponse();
      }
      const body = await readBodyCapped(req, maxBodyBytes);
      if (!body.ok)
        return body.reason === 'too_large' ? payloadTooLargeResponse() : parseErrorResponse();
      bytes = body.bytes;
      // Looked at before anything else is done with the body, for every connector type: a body
      // nested beyond the limit is refused outright (later hashing and redaction recurse into
      // it); a body that is not JSON is left for the parse error after authentication.
      const scan = scanJson(body.text, { maxDepth: MAX_JSON_DEPTH });
      if (!scan.ok && scan.reason === 'too_deep') {
        return invalidRequestResponse(`The request is nested deeper than ${MAX_JSON_DEPTH} levels`);
      }
      message = scan.ok ? parseJson(body.text) : undefined;
      if (scan.ok && scan.duplicateKeys) ambiguous = 'duplicate_keys';
      else if (body.bom) ambiguous = 'byte_order_mark';
    }
    const call = toolCallInfo(message);
    const ip = deps.http.clientIp(req);
    const requestedSlug = slugSchema.safeParse(slug).success ? slug : null;

    // 2. Authenticate before looking at the slug.
    const token = parseBearer(req.headers.get('authorization'));
    const auth = token === null ? null : await deps.authenticator.authenticate(token, { ip });
    if (!auth?.ok) {
      // Over the failure budget the request is refused like an edge rejection, without an audit
      // row, so a flood of bad tokens cannot flood the audit log.
      if (deps.rateLimiter && !(await deps.rateLimiter.takeAuthFailure(ip)))
        return tooManyRequestsResponse();
      if (call)
        await recordEarlyDenial(call, requestId, ip, 'token_invalid', null, null, requestedSlug);
      return invalidTokenResponse();
    }
    const { principal } = auth;

    if (method === 'POST' && message === undefined) return parseErrorResponse();

    // 3. Unknown, somebody else's, disabled, deleted, not allowed for this token, no grant, or a
    // passthrough instance without full access: the same 404.
    const access = await resolveAccess(principal, requestedSlug);
    if (access.kind === 'passthrough') {
      // The body goes upstream byte for byte but is read here through `JSON.parse`; where the
      // two could read it differently (the last of two equal keys wins here, an upstream may
      // keep the first; a byte order mark is dropped here), a `tools/call` could hide from the
      // audit log and the call budget. Such a body is not forwarded.
      if (ambiguous === 'duplicate_keys') {
        return invalidRequestResponse('The request contains an object with a duplicate key');
      }
      if (ambiguous === 'byte_order_mark') {
        return invalidRequestResponse('The request must not start with a byte order mark');
      }
      return passthrough.forward({
        requestId,
        req,
        method,
        ip,
        principal,
        instance: access.instance,
        connector: access.connector,
        decision: access.decision,
        body: method === 'POST' ? bytes : null,
        message,
        // Same token, same slug: what a new request would be told. `authenticate` is the only way
        // to validate the token; it refreshes the token's last-used mark like the request that
        // opened the exchange did, but a failure here is never counted against the caller's IP
        // (`takeAuthFailure` belongs to the request path only).
        revalidate: async () => {
          const again = await deps.authenticator.authenticate(token!, { ip });
          if (!again.ok) return false;
          if (
            again.principal.tokenId !== principal.tokenId ||
            again.principal.userId !== principal.userId
          ) {
            return false;
          }
          const now = await resolveAccess(again.principal, requestedSlug);
          return now.kind === 'passthrough' && now.instance.id === access.instance.id;
        },
      });
    }

    // From here on the rules of a tools connector apply. A passthrough instance the caller may
    // not use takes this path as well, so it cannot be told apart from an unknown slug.
    const denyEarly = async (reason: DenyReason, instance: GatewayInstance | null) => {
      if (call)
        await recordEarlyDenial(call, requestId, ip, reason, principal, instance, requestedSlug);
      return notFoundResponse();
    };
    if (method !== 'POST') {
      if (access.kind === 'denied') return denyEarly(access.reason, access.instance);
      // Stateless tools transport: no event stream on GET, no session to DELETE.
      return methodNotAllowedResponse();
    }
    if (Array.isArray(message)) return invalidRequestResponse('Batch requests are not supported');
    if (message === null || typeof message !== 'object') return invalidRequestResponse();
    if (access.kind === 'denied') return denyEarly(access.reason, access.instance);
    const { instance, connector, policy } = access;

    const cancelled = cancelledRequestId(message);
    if (cancelled !== undefined) {
      running
        .get(callKey(principal.tokenId, instance.id, cancelled))
        ?.abort(new DOMException('cancelled by client', 'AbortError'));
    }

    const rc: RequestContext = { requestId, req, ip, principal, instance, connector, policy };
    return mcp.fetch(req, {
      authInfo: {
        token: principal.tokenId,
        clientId: principal.tokenId,
        scopes: [],
        extra: { [CONTEXT_KEY]: rc },
      },
      parsedBody: message,
    });
  }

  return {
    handle(req, slug) {
      const requestId = newId();
      return track(
        (async () => {
          try {
            const res = await handleRequest(req, slug, requestId);
            return withMcpHeaders(res, { 'x-request-id': requestId });
          } catch (error) {
            log.error('mcp request failed', { requestId, error: errorName(error) });
            return withMcpHeaders(internalErrorResponse(), { 'x-request-id': requestId });
          }
        })(),
      );
    },
    async close(options = {}) {
      // Standing event streams carry no calls and would only hold the drain window open; their
      // clients reconnect.
      passthrough.stop();
      passthrough.abort('streams');
      await drain(options.drainMs ?? 0);
      if (running.size > 0 || passthrough.openCount > 0) {
        log.warn('cancelling tool calls still running at shutdown', {
          count: running.size,
          passthrough: passthrough.openCount,
        });
        for (const controller of running.values()) {
          controller.abort(new DOMException('gateway shutting down', 'AbortError'));
        }
        passthrough.abort('all');
        // Cancelled calls still write their audit row; give them a moment before the caller
        // closes the database pool.
        await drain(CANCELLED_CALL_GRACE_MS);
      }
      await mcp.close();
      await cache.close();
    },
  };
}

/** The base URL in an instance's stored configuration, for binding its access tokens to it. */
function bindingOf(config: unknown): UpstreamTokenBinding {
  const baseUrl =
    config !== null && typeof config === 'object'
      ? (config as { baseUrl?: unknown }).baseUrl
      : undefined;
  return typeof baseUrl === 'string' ? { baseUrl } : {};
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The tool name and arguments if `message` is a single `tools/call` request. */
function toolCallInfo(message: unknown): ToolCallInfo | null {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return null;
  const m = message as { method?: unknown; params?: unknown };
  if (m.method !== 'tools/call') return null;
  const params = (m.params ?? {}) as { name?: unknown; arguments?: unknown };
  return {
    name: typeof params.name === 'string' ? params.name.slice(0, MAX_TOOL_NAME_LENGTH) : null,
    args: params.arguments ?? {},
  };
}

/** `params.requestId` of a `notifications/cancelled` message. */
function cancelledRequestId(message: object): unknown {
  const m = message as { method?: unknown; params?: { requestId?: unknown } };
  if (m.method !== 'notifications/cancelled') return undefined;
  const id = m.params?.requestId;
  return typeof id === 'string' || typeof id === 'number' ? id : undefined;
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function isToolResult(value: unknown): value is ToolResult {
  return (
    value !== null &&
    typeof value === 'object' &&
    Array.isArray((value as { content?: unknown }).content)
  );
}

const FAILURE_OUTCOMES: Record<FailureClass, ToolCallOutcome> = {
  upstream: 'upstream_error',
  timeout: 'timeout',
  tool: 'tool_error',
};

/**
 * Audit outcome and upstream status of an error result. The connector says what happened through
 * `failure.code` (set by `toolFailure`), or at least through `structuredContent.code`; anything
 * else stays a `tool_error`. `failure` itself never reaches the client.
 */
function failureOf(result: ToolResult): {
  outcome: ToolCallOutcome;
  upstreamStatus: number | null;
} {
  const structured = result.structuredContent?.code;
  const code =
    typeof result.failure?.code === 'string'
      ? result.failure.code
      : typeof structured === 'string'
        ? structured
        : undefined;
  const status = result.failure?.upstreamStatus;
  return {
    outcome: FAILURE_OUTCOMES[classifyFailureCode(code)],
    upstreamStatus:
      typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
        ? status
        : null,
  };
}

function toCallToolResult(result: ToolResult): CallToolResult {
  return {
    content: result.content,
    ...(result.structuredContent !== undefined && { structuredContent: result.structuredContent }),
    ...(result.isError === true && { isError: true }),
  };
}

function formatIssues(error: {
  issues: readonly { path: PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .slice(0, 20)
    .map((i) => `- ${i.path.length > 0 ? i.path.map(String).join('.') : '(root)'}: ${i.message}`)
    .join('\n');
}
