import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import type { TestCertificates } from '@zorma/connector-sdk/testing';

/**
 * In-process fake of a remote MCP server (Streamable HTTP) over HTTPS (or plain HTTP with
 * `plainHttp`), for tests only. It speaks
 * just enough of the protocol to exercise a pass-through: `initialize` (opens a session and sends
 * `Mcp-Session-Id`), `tools/list`, `tools/call` (tools `echo`, `slow`, `fail`), `ping`, JSON-RPC
 * batches, notifications (`202`), a `GET` event stream (`push()` writes to it), `DELETE` of a
 * session, `404` for an unknown session and `401` for a wrong credential. Every request is
 * recorded with its headers and raw body, and every answer with the exact bytes written, so
 * tests can assert what reached the upstream and that a proxy changed nothing.
 */

/** The token the fake accepts by default. */
export const FAKE_MCP_TOKEN = 'fake-remote-mcp-token-0123456789';

export interface FakeRemoteMcpOptions {
  /** Accepted credentials (default `[FAKE_MCP_TOKEN]`); see also {@link FakeRemoteMcp.tokens}. */
  tokens?: string[];
  /** Header that must carry the credential (default `authorization`). */
  headerName?: string;
  /** Scheme before the credential (default `Bearer`; empty: the raw token). */
  headerScheme?: string;
  /** Path of the endpoint (default `/mcp`). */
  path?: string;
  /** How requests are answered: one JSON body (default) or an event stream. */
  responseMode?: 'json' | 'sse';
  /**
   * Added to every answer (default: a `set-cookie` and an `x-upstream-internal` header), to check
   * that a proxy does not pass them on.
   */
  extraResponseHeaders?: Record<string, string>;
  serverInfo?: { name: string; version: string };
  /** Protocol version the server answers with (default: the requested one). */
  protocolVersion?: string;
  certificates?: TestCertificates;
  /** Serve plain HTTP instead of HTTPS (the certificates are then unused). */
  plainHttp?: boolean;
}

/** One request the fake received. */
export interface FakeRemoteRequest {
  method: string;
  path: string;
  /** Lower-case names, as Node.js parsed them. */
  headers: Record<string, string | string[] | undefined>;
  /** Raw body exactly as received (UTF-8). */
  body: string;
  /** Parsed body, `undefined` if it was not JSON. */
  message: unknown;
  /** Status the fake answered with. */
  status?: number;
  /** Bytes the fake wrote as the body, as text; grows while a stream is open. */
  responseBody: string;
}

/** Answer replaced for matching requests; see {@link FakeRemoteMcp.inject}. */
export interface FakeInjection {
  /** HTTP method to match (default any). */
  method?: string;
  /** JSON-RPC method of a single-message POST to match (default any). */
  rpcMethod?: string;
  status: number;
  headers?: Record<string, string>;
  body?: string;
  /** Wait this long before sending the headers. */
  delayMs?: number;
  /**
   * Send the headers and `body`, then leave the response open like an event stream (it receives
   * `push()`, counts in `openStreams` and ends with `endStreams()`), instead of ending it.
   */
  keepOpen?: boolean;
  /** How many requests it applies to (default 1, `Infinity` for all). */
  times?: number;
}

const DEFAULT_EXTRA_HEADERS = {
  'set-cookie': 'upstream_session=abc; Path=/; HttpOnly',
  'x-upstream-internal': 'internal-value',
};

export const FAKE_TOOLS = [
  {
    name: 'echo',
    description: 'Returns the text.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
  {
    name: 'slow',
    description: 'Answers after `ms` milliseconds.',
    inputSchema: { type: 'object', properties: { ms: { type: 'number' } } },
  },
  {
    name: 'fail',
    description: 'Returns an error result.',
    inputSchema: { type: 'object', properties: {} },
  },
];

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };

export class FakeRemoteMcp {
  readonly requests: FakeRemoteRequest[] = [];
  /** Accepted credentials; change it to make the fake accept or reject tokens. */
  readonly tokens: Set<string>;
  /** Open sessions (`Mcp-Session-Id` values). */
  readonly sessions = new Set<string>();
  responseMode: 'json' | 'sse';
  readonly certificates: TestCertificates;
  readonly #options: FakeRemoteMcpOptions;
  readonly #server: Server;
  readonly #streams = new Set<{ res: ServerResponse; record: FakeRemoteRequest }>();
  readonly #injections: FakeInjection[] = [];
  #url = '';
  #eventId = 0;

  constructor(options: FakeRemoteMcpOptions = {}) {
    this.#options = options;
    this.tokens = new Set(options.tokens ?? [FAKE_MCP_TOKEN]);
    this.responseMode = options.responseMode ?? 'json';
    this.certificates = options.certificates ?? createTestCertificates();
    const handler = (req: IncomingMessage, res: ServerResponse) => void this.#handle(req, res);
    this.#server = options.plainHttp
      ? createHttpServer(handler)
      : createServer(
          { cert: this.certificates.leaf.certPem, key: this.certificates.leaf.keyPem },
          handler,
        );
  }

  /** Full endpoint URL, `https://127.0.0.1:<port>/mcp` (`http://` with `plainHttp`). */
  get url(): string {
    return `${this.#url}${this.#options.path ?? '/mcp'}`;
  }

  /** `https://127.0.0.1:<port>` */
  get origin(): string {
    return this.#url;
  }

  get caPem(): string {
    return this.certificates.ca.certPem;
  }

  get fingerprintSha256(): string {
    return this.certificates.leaf.fingerprintSha256;
  }

  /** Event streams (`GET`) currently open. */
  get openStreams(): number {
    return this.#streams.size;
  }

  /** `UpstreamTls` that trusts this server in the given mode. */
  tls(mode: UpstreamTls['mode'] = 'custom_ca'): UpstreamTls {
    if (mode === 'custom_ca') return { mode, caPem: this.caPem };
    if (mode === 'pinned') return { mode, fingerprintSha256: this.fingerprintSha256 };
    return { mode };
  }

  /** The header value the fake expects for `token`. */
  credential(token: string = FAKE_MCP_TOKEN): string {
    const scheme = this.#options.headerScheme ?? 'Bearer';
    return scheme === '' ? token : `${scheme} ${token}`;
  }

  /** Requests of one HTTP method, or with one JSON-RPC method (single messages). */
  received(filter: { method?: string; rpcMethod?: string } = {}): FakeRemoteRequest[] {
    return this.requests.filter(
      (r) =>
        (filter.method === undefined || r.method === filter.method) &&
        (filter.rpcMethod === undefined ||
          (r.message as Rpc | undefined)?.method === filter.rpcMethod),
    );
  }

  /** Replaces the answer to the next matching request(s). */
  inject(rule: FakeInjection): void {
    this.#injections.push({ times: 1, ...rule });
  }

  /** Writes a JSON-RPC message as an event to every open `GET` stream. */
  push(message: unknown): void {
    for (const stream of this.#streams) this.#writeEvent(stream.res, stream.record, message);
  }

  /** Ends every open `GET` stream from the server side. */
  endStreams(): void {
    for (const stream of this.#streams) stream.res.end();
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    const scheme = this.#options.plainHttp ? 'http' : 'https';
    this.#url = `${scheme}://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(chunk as Buffer);
    const body = Buffer.concat(parts).toString('utf8');
    const record: FakeRemoteRequest = {
      method: req.method ?? '',
      path: new URL(req.url ?? '/', 'https://fake').pathname,
      headers: { ...req.headers },
      body,
      message: parseJson(body),
      responseBody: '',
    };
    this.requests.push(record);
    const send = (status: number, headers: Record<string, string>, text = '') => {
      record.status = status;
      record.responseBody = text;
      res.writeHead(status, {
        ...(this.#options.extraResponseHeaders ?? DEFAULT_EXTRA_HEADERS),
        ...headers,
      });
      res.end(text);
    };
    const jsonError = (
      status: number,
      code: number,
      message: string,
      extra: Record<string, string> = {},
    ) =>
      send(
        status,
        { 'content-type': 'application/json', ...extra },
        JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }),
      );

    if (record.path !== (this.#options.path ?? '/mcp')) return jsonError(404, -32000, 'Not found');

    const injection = this.#injections.find(
      (i) =>
        (i.method === undefined || i.method === record.method) &&
        (i.rpcMethod === undefined ||
          (record.message as Rpc | undefined)?.method === i.rpcMethod) &&
        (i.times ?? 1) > 0,
    );
    if (injection) {
      injection.times = (injection.times ?? 1) - 1;
      if (injection.delayMs) await sleep(injection.delayMs);
      if (res.destroyed) return;
      if (injection.keepOpen) {
        record.status = injection.status;
        res.writeHead(injection.status, {
          ...(this.#options.extraResponseHeaders ?? DEFAULT_EXTRA_HEADERS),
          ...injection.headers,
        });
        res.flushHeaders();
        const stream = { res, record };
        this.#streams.add(stream);
        res.on('close', () => this.#streams.delete(stream));
        if (injection.body) {
          res.write(injection.body);
          record.responseBody += injection.body;
        }
        return;
      }
      return send(injection.status, injection.headers ?? {}, injection.body ?? '');
    }

    const header = req.headers[(this.#options.headerName ?? 'authorization').toLowerCase()];
    const presented = typeof header === 'string' ? header : undefined;
    const scheme = this.#options.headerScheme ?? 'Bearer';
    const token =
      presented === undefined
        ? undefined
        : scheme === ''
          ? presented
          : presented.startsWith(`${scheme} `)
            ? presented.slice(scheme.length + 1)
            : undefined;
    if (token === undefined || !this.tokens.has(token)) {
      return jsonError(401, -32001, 'Unauthorized', {
        'www-authenticate': `Bearer resource_metadata="${this.#url}/.well-known/oauth-protected-resource"`,
      });
    }

    const sessionId = req.headers['mcp-session-id'];
    const knownSession = typeof sessionId !== 'string' || this.sessions.has(sessionId);

    if (record.method === 'GET') {
      if (!String(req.headers.accept ?? '').includes('text/event-stream')) {
        return jsonError(406, -32000, 'Not Acceptable');
      }
      if (!knownSession) return jsonError(404, -32001, 'Session not found');
      record.status = 200;
      res.writeHead(200, {
        ...(this.#options.extraResponseHeaders ?? DEFAULT_EXTRA_HEADERS),
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      res.flushHeaders();
      const stream = { res, record };
      this.#streams.add(stream);
      res.write(': stream open\n\n');
      record.responseBody += ': stream open\n\n';
      res.on('close', () => this.#streams.delete(stream));
      return;
    }

    if (record.method === 'DELETE') {
      if (typeof sessionId !== 'string' || !this.sessions.delete(sessionId)) {
        return jsonError(404, -32001, 'Session not found');
      }
      return send(200, {});
    }

    if (record.method !== 'POST')
      return jsonError(405, -32000, 'Method not allowed', { allow: 'GET, POST, DELETE' });
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return jsonError(415, -32000, 'Unsupported Media Type');
    }
    if (record.message === undefined) return jsonError(400, -32700, 'Parse error');
    if (!knownSession) return jsonError(404, -32001, 'Session not found');

    const batch = Array.isArray(record.message);
    const messages = (batch ? record.message : [record.message]) as Rpc[];
    const requests = messages.filter(
      (m) => m && typeof m === 'object' && 'method' in m && 'id' in m,
    );
    if (requests.length === 0) return send(202, {});

    const headers: Record<string, string> = {};
    const isInit = requests.some((m) => m.method === 'initialize');
    if (isInit) {
      const id = randomUUID();
      this.sessions.add(id);
      headers['mcp-session-id'] = id;
    }
    let aborted = false;
    res.on('close', () => {
      if (!res.writableFinished) aborted = true;
    });
    const answers: unknown[] = [];
    for (const m of requests) {
      const answer = await this.#answer(m, () => aborted);
      if (aborted) return;
      answers.push(answer);
    }

    if (this.responseMode === 'json') {
      return send(
        200,
        { 'content-type': 'application/json', ...headers },
        JSON.stringify(batch ? answers : answers[0]),
      );
    }
    record.status = 200;
    res.writeHead(200, {
      ...(this.#options.extraResponseHeaders ?? DEFAULT_EXTRA_HEADERS),
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      ...headers,
    });
    if (requests.some((m) => m.method === 'tools/call')) {
      this.#writeEvent(res, record, {
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'info', data: 'working' },
      });
    }
    for (const answer of answers) this.#writeEvent(res, record, answer);
    res.end();
  }

  async #answer(m: Rpc, aborted: () => boolean): Promise<unknown> {
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
    switch (m.method) {
      case 'initialize': {
        const requested = m.params?.protocolVersion;
        return ok({
          protocolVersion:
            this.#options.protocolVersion ??
            (typeof requested === 'string' ? requested : '2025-06-18'),
          capabilities: { tools: {} },
          serverInfo: this.#options.serverInfo ?? { name: 'fake-remote-mcp', version: '1.2.3' },
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: FAKE_TOOLS });
      case 'tools/call': {
        const name = m.params?.name;
        const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
        if (name === 'echo') {
          return ok({ content: [{ type: 'text', text: String(args.text ?? '') }] });
        }
        if (name === 'slow') {
          const until = Date.now() + Number(args.ms ?? 1000);
          while (Date.now() < until && !aborted()) await sleep(10);
          return ok({ content: [{ type: 'text', text: 'done' }] });
        }
        if (name === 'fail') {
          return ok({ content: [{ type: 'text', text: 'it failed' }], isError: true });
        }
        return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown tool' } };
      }
      default:
        return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
    }
  }

  #writeEvent(res: ServerResponse, record: FakeRemoteRequest, message: unknown): void {
    const text = `id: ${++this.#eventId}\nevent: message\ndata: ${JSON.stringify(message)}\n\n`;
    record.responseBody += text;
    res.write(text);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Starts a fake remote MCP server on an ephemeral port on 127.0.0.1. Call `close()` when done. */
export async function startFakeRemoteMcp(
  options: FakeRemoteMcpOptions = {},
): Promise<FakeRemoteMcp> {
  return new FakeRemoteMcp(options).listen();
}
