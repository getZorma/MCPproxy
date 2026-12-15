import {
  ADDRESS_NOT_ALLOWED_CODE,
  formatFingerprint,
  inspectPeerCertificate,
  isUpstreamAuthorizationRequired,
  isNotTlsErrorCode,
  isUpstreamError,
} from '@zorma/connector-sdk';
import type {
  ObservedCertificate,
  PassthroughResponse,
  ProbeFailureKind,
  ProbeResult,
  ProbeStep,
  ProbeWarning,
} from '@zorma/connector-sdk';
import type { RemoteMcpClient } from './client.ts';

/** Protocol version the probe offers; 2025-era servers answer with the newest one they support. */
export const PROBE_PROTOCOL_VERSION = '2025-11-25';
const CLIENT_INFO = { name: 'zorma-mcp-gateway', version: '0.1.0' } as const;
/** Deadline of each probe exchange, headers and body together. */
const EXCHANGE_TIMEOUT_MS = 15_000;
/** Largest answer the probe reads; an `initialize` or `tools/list` result is far smaller. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
/** `tools/list` pages the probe follows before it stops counting. */
const MAX_TOOL_PAGES = 10;

type Facts = Record<string, string | number | boolean | null>;

/** A failure of one probe step, already in dashboard terms. */
class ProbeFailure extends Error {
  readonly kind: ProbeFailureKind;
  readonly certificate: ObservedCertificate | undefined;

  constructor(kind: ProbeFailureKind, message: string, certificate?: ObservedCertificate) {
    super(message);
    this.name = 'ProbeFailure';
    this.kind = kind;
    this.certificate = certificate;
  }
}

interface Exchange {
  status: number;
  headers: Record<string, string>;
  /** The JSON-RPC response with the request's id, if the body carried one. */
  message: { result?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
}

/**
 * Connection test: MCP `initialize` with the instance's credential (server name, version and
 * protocol version), then `notifications/initialized` and `tools/list` to count the tools, and
 * finally `DELETE` of a session the server opened. Speaks plain JSON-RPC over the passthrough
 * client and copes with a JSON or an event-stream answer. Only `initialize` must succeed.
 *
 * OAuth without an access-token source (a test before the instance exists) can only check that
 * the endpoint is there: a `401` or a normal answer counts as reachable.
 */
export async function probe(client: RemoteMcpClient, signal: AbortSignal): Promise<ProbeResult> {
  const steps: ProbeStep[] = [];
  const warnings: ProbeWarning[] = [];
  const facts: Facts = { auth: client.authMode };
  const anonymous = !client.canAuthenticate;

  const started = Date.now();
  let init: Exchange;
  try {
    init = await exchange(client, signal, 'POST', initializeMessage(), {}, anonymous);
  } catch (err) {
    const failure = await toProbeFailure(err, client, signal);
    steps.push({
      name: 'initialize',
      status: 'failed',
      durationMs: Date.now() - started,
      message: failure.message,
    });
    steps.push({ name: 'tools', status: 'skipped' });
    return failed(failure, steps);
  }

  if (anonymous) {
    const reachable =
      init.status === 401 || (init.status >= 200 && init.status < 300 && init.message?.result);
    if (!reachable) {
      const message = `The server answered with HTTP ${init.status}; check the endpoint URL.`;
      steps.push({
        name: 'reachability',
        status: 'failed',
        durationMs: Date.now() - started,
        message,
      });
      return failed(new ProbeFailure('unexpected', message), steps);
    }
    steps.push({
      name: 'reachability',
      status: 'ok',
      durationMs: Date.now() - started,
      message:
        init.status === 401
          ? `The server asks for authorization${init.headers['www-authenticate'] ? ' (WWW-Authenticate)' : ''}.`
          : 'The server answered without authorization.',
    });
    steps.push({ name: 'tools', status: 'skipped' });
    facts.authorization = init.status === 401 ? 'required' : 'not_required';
    warnings.push({
      code: 'authorization_pending',
      message:
        'The server is reachable. Authorize the gateway at the server after creating it; until then, requests to it fail.',
    });
    tlsWarning(client, warnings);
    const certificate = client.observedCertificate();
    return {
      ok: true,
      message: 'The MCP endpoint is reachable; authorize after creating the server.',
      steps,
      warnings,
      facts,
      ...(certificate ? { certificate } : {}),
    };
  }

  const initFailure = initializeFailure(init);
  if (initFailure) {
    steps.push({
      name: 'initialize',
      status: 'failed',
      durationMs: Date.now() - started,
      message: initFailure.message,
    });
    steps.push({ name: 'tools', status: 'skipped' });
    await endSession(client, signal, init.headers['mcp-session-id'], undefined);
    return failed(initFailure, steps);
  }
  steps.push({ name: 'initialize', status: 'ok', durationMs: Date.now() - started });

  const result = (init.message?.result ?? {}) as {
    protocolVersion?: unknown;
    serverInfo?: { name?: unknown; version?: unknown };
  };
  const serverName = shortText(result.serverInfo?.name);
  const serverVersion = shortText(result.serverInfo?.version);
  const protocolVersion = shortText(result.protocolVersion);
  facts.server_name = serverName;
  facts.server_version = serverVersion;
  facts.protocol_version = protocolVersion;

  const sessionId = init.headers['mcp-session-id'];
  const session: Record<string, string> = {
    ...(sessionId && { 'mcp-session-id': sessionId }),
    ...(protocolVersion && { 'mcp-protocol-version': protocolVersion }),
  };

  const toolsStarted = Date.now();
  let toolCount: number | null = null;
  try {
    await exchange(
      client,
      signal,
      'POST',
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      session,
      false,
    );
    toolCount = await countTools(client, signal, session);
    steps.push({ name: 'tools', status: 'ok', durationMs: Date.now() - toolsStarted });
  } catch (err) {
    const message =
      err instanceof ProbeFailure
        ? err.message
        : (await toProbeFailure(err, client, signal)).message;
    steps.push({ name: 'tools', status: 'failed', durationMs: Date.now() - toolsStarted, message });
    warnings.push({
      code: 'tools_unavailable',
      message: `The tool list could not be read (${message}).`,
    });
  }
  facts.tools = toolCount;
  await endSession(client, signal, sessionId, protocolVersion);

  tlsWarning(client, warnings);
  const certificate = client.observedCertificate();
  const name = serverName ?? 'the MCP server';
  return {
    ok: true,
    ...(serverVersion ? { version: serverVersion } : {}),
    message: `Connected to ${name}${serverVersion ? ` ${serverVersion}` : ''}${protocolVersion ? ` (MCP ${protocolVersion})` : ''}${toolCount !== null ? `; it offers ${toolCount} tool${toolCount === 1 ? '' : 's'}` : ''}.`,
    steps,
    warnings,
    facts,
    ...(certificate ? { certificate } : {}),
  };
}

function initializeMessage() {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROBE_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
  };
}

function initializeFailure(init: Exchange): ProbeFailure | undefined {
  if (init.status === 401 || init.status === 403) {
    return new ProbeFailure(
      'auth',
      `The server rejected the credential (HTTP ${init.status}). Check the token and the header settings.`,
    );
  }
  if (init.status === 404 || init.status === 405) {
    return new ProbeFailure(
      'unexpected',
      `There is no MCP endpoint at this URL (HTTP ${init.status}). Check the path.`,
    );
  }
  if (init.status < 200 || init.status >= 300) {
    return new ProbeFailure('unexpected', `The server answered with HTTP ${init.status}.`);
  }
  if (init.message?.error) {
    const detail = shortText(init.message.error.message);
    return new ProbeFailure(
      'unexpected',
      `The server refused the MCP handshake${detail ? `: ${detail}` : ''}.`,
    );
  }
  if (!init.message || typeof init.message.result !== 'object' || init.message.result === null) {
    return new ProbeFailure('unexpected', 'The server did not answer like an MCP server.');
  }
  return undefined;
}

async function countTools(
  client: RemoteMcpClient,
  signal: AbortSignal,
  session: Record<string, string>,
): Promise<number | null> {
  let count = 0;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const res = await exchange(
      client,
      signal,
      'POST',
      {
        jsonrpc: '2.0',
        id: 2 + page,
        method: 'tools/list',
        ...(cursor !== undefined && { params: { cursor } }),
      },
      session,
      false,
    );
    const result = res.message?.result as { tools?: unknown; nextCursor?: unknown } | undefined;
    if (res.status < 200 || res.status >= 300 || !Array.isArray(result?.tools)) {
      throw new ProbeFailure(
        'unexpected',
        res.status >= 200 && res.status < 300 ? 'no tool list in the answer' : `HTTP ${res.status}`,
      );
    }
    count += result.tools.length;
    if (typeof result.nextCursor !== 'string' || result.nextCursor === '') return count;
    cursor = result.nextCursor;
  }
  // More pages than the probe follows: report a lower bound rather than nothing.
  return count;
}

/** Ends a session the probe opened; failures do not matter (the server expires it anyway). */
async function endSession(
  client: RemoteMcpClient,
  signal: AbortSignal,
  sessionId: string | undefined,
  protocolVersion: string | null | undefined,
): Promise<void> {
  if (!sessionId) return;
  await exchange(
    client,
    signal,
    'DELETE',
    undefined,
    {
      'mcp-session-id': sessionId,
      ...(protocolVersion && { 'mcp-protocol-version': protocolVersion }),
    },
    false,
  ).catch(() => undefined);
}

/** One request with its own deadline; reads the JSON-RPC answer from a JSON or SSE body. */
async function exchange(
  client: RemoteMcpClient,
  outer: AbortSignal,
  method: 'POST' | 'DELETE',
  message: Record<string, unknown> | undefined,
  extraHeaders: Record<string, string>,
  anonymous: boolean,
): Promise<Exchange> {
  const deadline = AbortSignal.timeout(EXCHANGE_TIMEOUT_MS);
  const signal = AbortSignal.any([outer, deadline]);
  try {
    const res = await client.forward(
      {
        method,
        headers: {
          accept: 'application/json, text/event-stream',
          ...(message && { 'content-type': 'application/json' }),
          ...extraHeaders,
        },
        ...(message && { body: new TextEncoder().encode(JSON.stringify(message)) }),
        signal,
        headersTimeoutMs: EXCHANGE_TIMEOUT_MS,
      },
      { anonymous },
    );
    const id = message && 'id' in message ? message.id : undefined;
    const answer = id === undefined ? undefined : await readAnswer(res, id);
    if (id === undefined) await res.body?.cancel().catch(() => {});
    return { status: res.status, headers: res.headers, message: answer };
  } catch (err) {
    if (deadline.aborted && !outer.aborted) {
      throw new ProbeFailure('timeout', 'The server did not answer in time.');
    }
    throw err;
  }
}

/** The JSON-RPC response with `id` from a JSON or event-stream body; stops reading once found. */
async function readAnswer(res: PassthroughResponse, id: unknown): Promise<Exchange['message']> {
  if (!res.body) return undefined;
  const type = (res.headers['content-type'] ?? '').split(';', 1)[0]!.trim().toLowerCase();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    if (type === 'text/event-stream') {
      for (;;) {
        const { done, value } = await reader.read();
        if (value) {
          size += value.byteLength;
          text += decoder.decode(value, { stream: true });
        }
        // Events end with a blank line; look at the complete ones.
        const events = text.replace(/\r\n?/g, '\n').split('\n\n');
        text = done ? '' : (events.pop() ?? '');
        for (const event of events) {
          const data = event
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).replace(/^ /, ''))
            .join('\n');
          const found = data ? pickResponse(parse(data), id) : undefined;
          if (found) return found;
        }
        if (done || size > MAX_ANSWER_BYTES) return undefined;
      }
    }
    if (type !== 'application/json') return undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ANSWER_BYTES) return undefined;
      text += decoder.decode(value, { stream: true });
    }
    return pickResponse(parse(text + decoder.decode()), id);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function pickResponse(value: unknown, id: unknown): Exchange['message'] {
  const candidates = Array.isArray(value) ? value : [value];
  for (const c of candidates) {
    if (c && typeof c === 'object' && (c as { id?: unknown }).id === id) {
      const m = c as Record<string, unknown>;
      if ('result' in m || 'error' in m) return m as Exchange['message'];
    }
  }
  return undefined;
}

function shortText(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  // Shown in the dashboard: one line, bounded.
  return value.replace(/\p{Cc}+/gu, ' ').slice(0, 200);
}

function certText(c: ObservedCertificate): string {
  return `issuer "${c.issuer}", subject "${c.subject}", SHA-256 ${formatFingerprint(c.fingerprintSha256)}`;
}

function tlsWarning(client: RemoteMcpClient, warnings: ProbeWarning[]): void {
  if (client.plainHttp) {
    warnings.push({
      code: 'plain_http',
      message:
        'The server is reached over plain http://: requests, answers and the token travel unencrypted. Use https:// unless the network path is trusted.',
    });
    return;
  }
  if (client.tls.mode !== 'insecure') return;
  const certificate = client.observedCertificate();
  warnings.push({
    code: 'tls_insecure',
    message: `TLS verification is disabled for this server. Consider "pinned" mode with the presented certificate: ${certificate ? certText(certificate) : 'unknown'}.`,
  });
}

async function toProbeFailure(
  err: unknown,
  client: RemoteMcpClient,
  signal: AbortSignal,
): Promise<ProbeFailure> {
  if (err instanceof ProbeFailure) return err;
  if (isUpstreamAuthorizationRequired(err)) return new ProbeFailure('auth', err.message);
  if (!isUpstreamError(err)) {
    return new ProbeFailure('unexpected', 'Unexpected error while testing the connection.');
  }
  switch (err.kind) {
    case 'tls':
    case 'pin_mismatch': {
      if (isNotTlsErrorCode(err.code)) {
        // No certificate involved: the TLS settings cannot help, so this is no `tls` failure.
        return new ProbeFailure(
          'network',
          `The server does not speak TLS on this port (${err.code}). Check the address and port; if the server only offers plain HTTP, enter the URL with http://.`,
        );
      }
      const certificate =
        err.certificate ??
        (
          await inspectPeerCertificate(client.origin, { signal, timeoutMs: 5_000 }).catch(
            () => undefined,
          )
        )?.certificate;
      const reason =
        err.kind === 'pin_mismatch'
          ? 'The server certificate does not match the pinned fingerprint.'
          : `The server certificate is not trusted (${err.code ?? 'verification failed'}).`;
      return new ProbeFailure(
        'tls',
        certificate ? `${reason} Presented certificate: ${certText(certificate)}.` : reason,
        certificate,
      );
    }
    case 'timeout':
      return new ProbeFailure('timeout', 'The server did not answer in time.');
    case 'aborted':
      return new ProbeFailure('timeout', 'The connection test was cancelled.');
    case 'redirect':
      return new ProbeFailure(
        'unexpected',
        `${err.message}. Enter the final address of the MCP endpoint.`,
      );
    case 'invalid_url':
    case 'tls_config':
      return new ProbeFailure('unexpected', `Configuration error: ${err.message}`);
    default:
      // `network`, including a target address the policy refuses (uniform message from the SDK).
      return new ProbeFailure(
        'network',
        err.code === ADDRESS_NOT_ALLOWED_CODE
          ? err.message
          : `Could not reach the server${err.code ? ` (${err.code})` : ''}.`,
      );
  }
}

function failed(failure: ProbeFailure, steps: ProbeStep[]): ProbeResult {
  return {
    ok: false,
    kind: failure.kind,
    message: failure.message,
    ...(failure.certificate
      ? {
          observedFingerprintSha256: failure.certificate.fingerprintSha256,
          certificate: failure.certificate,
        }
      : {}),
    steps,
  };
}
