import { createGateway, type Gateway, type GatewayDeps, type HttpGuards } from '@zorma/gateway';
import { getRuntime } from '@zorma/shared';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    gateway?: Promise<Gateway>;
  }
}

type Logger = NonNullable<GatewayDeps['log']>;
type LogFields = Record<string, unknown>;

const DEBUG = process.env.LOG_LEVEL === 'debug';

/** JSON lines on stdout/stderr. Callers never pass secrets, tokens or Authorization headers. */
function jsonLogger(base: LogFields = {}): Logger {
  const write = (level: string, message: string, fields?: LogFields) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg: message,
      ...base,
      ...fields,
    });
    (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(`${line}\n`);
  };
  return {
    debug: (m, f) => DEBUG && write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (fields) => jsonLogger({ ...base, ...fields }),
  };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function publicBaseUrl(): URL | null {
  try {
    return process.env.PUBLIC_BASE_URL ? new URL(process.env.PUBLIC_BASE_URL) : null;
  } catch {
    return null;
  }
}

/**
 * Edge helpers from the environment. Placeholder until the shared helpers in `@zorma/shared`
 * land; the semantics follow docs/architecture.md (Configuration).
 */
function envHttpGuards(): HttpGuards {
  const base = publicBaseUrl();
  const origins = new Set(
    (process.env.MCP_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
  const hops = Math.max(1, Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? '1', 10) || 1);
  return {
    hostAllowed: (req) => base !== null && req.headers.get('host') === base.host,
    originAllowed: (req) => origins.has(req.headers.get('origin') ?? ''),
    clientIp: (req) => {
      const chain = (req.headers.get('x-forwarded-for') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return chain.length >= hops ? (chain[chain.length - hops] ?? null) : null;
    },
  };
}

/**
 * Fail-closed stand-ins until the real authenticator, policy engine, secret box, audit sink and
 * instance source are wired in: every token is rejected, so every request gets the uniform 401.
 */
function placeholderDeps(log: Logger): Omit<GatewayDeps, 'http' | 'log'> {
  return {
    authenticator: { authenticate: async () => ({ ok: false, error: 'invalid_token' }) },
    policyEngine: { forInstance: async () => null },
    secretBox: {
      seal: async () => {
        throw new Error('secret box not configured');
      },
      open: async () => {
        throw new Error('secret box not configured');
      },
    },
    audit: {
      recordToolCall: async (event) =>
        log.info('tool call', {
          requestId: event.requestId,
          decision: event.decision,
          denyReason: event.denyReason,
          tool: event.toolName,
          slug: event.instanceSlug,
        }),
      recordAdminEvent: async () => {},
    },
    instances: { getBySlug: async () => null },
    connectors: { get: () => undefined },
  };
}

/**
 * Development-only gateway backed by in-memory fakes and the demo connector, for the streaming
 * spike (packages/gateway/spike). Requires `ZORMA_DEV_FAKE_GATEWAY=1` and a loopback
 * `PUBLIC_BASE_URL`, so it can never be active on an internet-facing deployment.
 */
async function devFakeGateway(log: Logger): Promise<Gateway | null> {
  if (process.env.ZORMA_DEV_FAKE_GATEWAY !== '1') return null;
  const base = publicBaseUrl();
  if (!base || !LOOPBACK_HOSTS.has(base.hostname)) {
    log.error('ZORMA_DEV_FAKE_GATEWAY ignored: PUBLIC_BASE_URL is not a loopback address');
    return null;
  }
  const { createTestGateway } = await import('@zorma/gateway/testing');
  const harness = await createTestGateway({ http: envHttpGuards(), log });
  const token = process.env.ZORMA_DEV_FAKE_GATEWAY_TOKEN || 'zt_dev_fake_gateway';
  harness.authenticator.add(token, harness.alice);
  log.warn('development fake gateway active', { slug: harness.instance.slug });
  return harness.gateway;
}

async function buildGateway(): Promise<Gateway> {
  const log = jsonLogger({ component: 'gateway' });
  const fake = await devFakeGateway(log);
  if (fake) return fake;
  return createGateway({ ...placeholderDeps(log), http: envHttpGuards(), log });
}

/** The process-wide gateway (stored on the runtime object; Next.js may load modules twice). */
export function getGateway(): Promise<Gateway> {
  const runtime = getRuntime();
  runtime.gateway ??= buildGateway().catch((error: unknown) => {
    runtime.gateway = undefined;
    throw error;
  });
  return runtime.gateway;
}
