/**
 * Streaming spike against a real `next build` standalone server (not `next dev`).
 *
 * Proves that (1) progress notifications of a running tool reach the client as they happen, not
 * buffered until the result, and (2) a client disconnect aborts the tool's AbortSignal. Uses raw
 * fetch, curl and the official SDK client (both protocol eras).
 *
 *   pnpm build
 *   node packages/gateway/spike/streaming-spike.ts [--port 3101]
 *
 * The script starts apps/web/.next/standalone/apps/web/server.js with ZORMA_DEV_FAKE_GATEWAY=1 and
 * a loopback PUBLIC_BASE_URL, and correlates server log lines with responses via X-Request-Id.
 */
/* eslint-disable no-console -- command-line report */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const port = Number(argValue('--port') ?? 3101);
const base = `http://localhost:${port}`;
const endpoint = `${base}/mcp/demo-main`;
const token = 'zt_spike_local_only';
const serverJs = fileURLToPath(
  new URL('../../../apps/web/.next/standalone/apps/web/server.js', import.meta.url),
);

interface LogLine {
  t: number;
  line: Record<string, unknown>;
}
const serverLog: LogLine[] = [];
const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);
let failures = 0;

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function check(label: string, ok: boolean, detail: unknown = '') {
  if (!ok) failures++;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${label}${detail === '' ? '' : `  ${JSON.stringify(detail)}`}`,
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startServer(): ChildProcess {
  if (!existsSync(serverJs)) throw new Error(`missing ${serverJs}; run pnpm build first`);
  const child = spawn(process.execPath, [serverJs], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      PUBLIC_BASE_URL: base,
      ZORMA_DEV_FAKE_GATEWAY: '1',
      ZORMA_DEV_FAKE_GATEWAY_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout!, child.stderr!]) {
    let buf = '';
    stream.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          serverLog.push({ t: now(), line: JSON.parse(raw) as Record<string, unknown> });
        } catch {
          // Next.js banner lines
        }
      }
    });
  }
  return child;
}

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/health/live`)).ok) return;
    } catch {
      // not up yet
    }
    await sleep(100);
  }
  throw new Error('server did not start');
}

/** Gaps between consecutive arrival times, starting from the request. */
function gaps(times: number[]): number[] {
  return times.map((t, i) => t - (i === 0 ? 0 : times[i - 1]!));
}

/** Every frame arrives roughly one interval after the previous one. */
function evenlySpaced(times: number[], intervalMs: number): boolean {
  return gaps(times).every((g) => Math.abs(g - intervalMs) < 400);
}

function callBody(steps: number, intervalMs: number, id = 1) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'demo_slow',
      arguments: { steps, intervalMs },
      _meta: { progressToken: `p${id}` },
    },
  });
}

const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: `Bearer ${token}`,
};

async function abortLogged(requestId: string | null, timeoutMs = 3000) {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const hit = serverLog.find(
      (l) => l.line.msg === 'demo_slow aborted' && l.line.requestId === requestId,
    );
    if (hit) return hit;
    await sleep(50);
  }
  return undefined;
}

/** (1a) raw fetch: timestamps of SSE frames as they arrive. */
async function rawStreaming() {
  const start = performance.now();
  const res = await fetch(endpoint, { method: 'POST', headers, body: callBody(4, 1000) });
  const frames: { ms: number; kind: string }[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const data = frame.split('\n').find((l) => l.startsWith('data: '));
      if (!data) continue;
      const msg = JSON.parse(data.slice(6)) as { method?: string; params?: { progress?: number } };
      frames.push({
        ms: Math.round(performance.now() - start),
        kind:
          msg.method === 'notifications/progress' ? `progress ${msg.params?.progress}` : 'result',
      });
    }
  }
  console.log('\n[raw fetch] content-type:', res.headers.get('content-type'));
  console.log(
    '[raw fetch] cache-control:',
    res.headers.get('cache-control'),
    '| x-accel-buffering:',
    res.headers.get('x-accel-buffering'),
  );
  console.table(frames);
  const progress = frames.filter((f) => f.kind.startsWith('progress'));
  const result = frames.find((f) => f.kind === 'result');
  check(
    'raw fetch: SSE response',
    (res.headers.get('content-type') ?? '').includes('text/event-stream'),
  );
  check(
    'raw fetch: 4 progress frames then result',
    progress.length === 4 && frames.at(-1)?.kind === 'result',
  );
  check(
    'raw fetch: each progress frame arrives ~1 s after the previous one (not buffered)',
    progress.length === 4 &&
      evenlySpaced(
        progress.map((f) => f.ms),
        1000,
      ),
    gaps(progress.map((f) => f.ms)),
  );
  check(
    'raw fetch: first progress >= 2.5 s before the result',
    !!result && result.ms - progress[0]!.ms >= 2500,
  );
}

/** (1b) curl -N: timestamps of stdout lines as they arrive. */
async function curlStreaming() {
  const start = performance.now();
  const args = [
    '-sN',
    '-X',
    'POST',
    endpoint,
    '-H',
    `authorization: Bearer ${token}`,
    '-H',
    'content-type: application/json',
    '-H',
    'accept: application/json, text/event-stream',
    '--data-binary',
    callBody(4, 1000, 2),
  ];
  const lines: { ms: number; line: string }[] = [];
  await new Promise<void>((resolve, reject) => {
    const curl = spawn('curl', args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    curl.stdout.on('data', (c: Buffer) => {
      buf += c.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.startsWith('data: '))
          lines.push({ ms: Math.round(performance.now() - start), line: line.slice(0, 110) });
      }
    });
    curl.on('error', reject);
    curl.on('close', () => resolve());
  });
  console.log('\n[curl -N]');
  console.table(lines);
  const progress = lines.filter((l) => l.line.includes('notifications/progress'));
  check(
    'curl: progress lines arrive ~1 s apart',
    progress.length === 4 &&
      evenlySpaced(
        progress.map((l) => l.ms),
        1000,
      ),
    gaps(progress.map((l) => l.ms)),
  );
}

/** (2a) raw fetch disconnect after 2.5 s. */
async function rawDisconnect() {
  const ac = new AbortController();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: callBody(10, 1000, 3),
    signal: ac.signal,
  });
  const requestId = res.headers.get('x-request-id');
  const reader = res.body!.getReader();
  const reading = (async () => {
    try {
      for (;;) if ((await reader.read()).done) break;
    } catch {
      // aborted
    }
  })();
  await sleep(2500);
  const abortedAt = now();
  ac.abort();
  await reading;
  const hit = await abortLogged(requestId);
  console.log(
    '\n[raw fetch disconnect] request',
    requestId,
    'client aborted at',
    abortedAt,
    'ms; server log:',
    hit,
  );
  check('raw fetch disconnect: tool signal aborted on the server', !!hit, hit?.line);
  check(
    'raw fetch disconnect: abort observed within 1 s',
    !!hit && hit.t - abortedAt < 1000,
    hit ? hit.t - abortedAt : null,
  );
}

/** (2b) curl --max-time disconnect. */
async function curlDisconnect() {
  const args = [
    '-sN',
    '-D',
    '-',
    '--max-time',
    '2.5',
    '-X',
    'POST',
    endpoint,
    '-H',
    `authorization: Bearer ${token}`,
    '-H',
    'content-type: application/json',
    '-H',
    'accept: application/json, text/event-stream',
    '--data-binary',
    callBody(10, 1000, 4),
  ];
  let out = '';
  await new Promise<void>((resolve) => {
    const curl = spawn('curl', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    curl.stdout.on('data', (c: Buffer) => (out += c.toString()));
    curl.on('close', () => resolve());
  });
  const abortedAt = now();
  const requestId = /x-request-id: (\S+)/i.exec(out)?.[1] ?? null;
  const hit = await abortLogged(requestId);
  console.log('\n[curl --max-time 2.5] request', requestId, '; server log:', hit);
  check('curl disconnect: tool signal aborted on the server', !!hit, hit?.line);
  check(
    'curl disconnect: abort observed within 1 s',
    !!hit && hit.t - abortedAt < 1000,
    hit ? hit.t - abortedAt : null,
  );
}

/** SDK client in one era: progress timing and cancellation. */
async function sdk(mode: 'legacy' | 'auto') {
  const ids: string[] = [];
  const recordingFetch: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const id = res.headers.get('x-request-id');
    if (id) ids.push(id);
    return res;
  };
  const client = new Client(
    { name: 'spike', version: '1.0.0' },
    { versionNegotiation: { mode }, logger: {} },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(endpoint), {
      fetch: recordingFetch,
      authProvider: { token: async () => token },
    }),
  );
  const version = client.getNegotiatedProtocolVersion();
  const start = performance.now();
  const seen: number[] = [];
  const result = await client.callTool(
    { name: 'demo_slow', arguments: { steps: 3, intervalMs: 1000 } },
    { onprogress: () => seen.push(Math.round(performance.now() - start)) },
  );
  const resultAt = Math.round(performance.now() - start);
  console.log(`\n[sdk ${mode} ${version}] progress at`, seen, 'ms; result at', resultAt, 'ms');
  check(
    `sdk ${mode}: progress callbacks ~1 s apart before the result`,
    seen.length === 3 && evenlySpaced(seen, 1000) && !result.isError,
    gaps(seen),
  );

  const ac = new AbortController();
  let n = 0;
  const before = ids.length;
  const pending = client.callTool(
    { name: 'demo_slow', arguments: { steps: 10, intervalMs: 500 } },
    { signal: ac.signal, onprogress: () => ++n === 2 && ac.abort() },
  );
  const err = await pending.then(
    () => null,
    (e: unknown) => e,
  );
  const callId = ids[before] ?? null;
  const hit = await abortLogged(callId);
  console.log(
    `[sdk ${mode}] cancel: client error ${(err as Error | null)?.name}; server log:`,
    hit?.line,
  );
  check(`sdk ${mode}: cancelling the call aborts the tool signal`, !!err && !!hit);
  await client.close();
}

const server = startServer();
try {
  await waitForServer();
  console.log(`standalone server up on ${base} (${serverJs})`);
  // Warm-up: the first request also pays for route compilation and gateway construction.
  const warm = await fetch(endpoint, { method: 'POST', headers, body: callBody(1, 0, 0) });
  await warm.text();
  check('warm-up call', warm.status === 200, warm.status);
  await rawStreaming();
  await curlStreaming();
  await rawDisconnect();
  await curlDisconnect();
  await sdk('auto');
  await sdk('legacy');
} finally {
  server.kill('SIGTERM');
}
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
