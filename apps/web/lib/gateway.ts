import { createGateway, type Gateway } from '@zorma/gateway';
import type { Logger } from '@zorma/connector-sdk';
import { clientIp, getConfig, getRuntime, hostAllowed, originAllowed } from '@zorma/shared';
import { getServices } from '@/lib/server/container';
import { createGatewayDeps } from '@/lib/server/gateway-deps';
import { jsonLogger } from '@/lib/server/logger';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    gateway?: Promise<Gateway>;
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Development-only gateway backed by in-memory fakes and the demo connector, for the streaming
 * spike (packages/gateway/spike). Requires `ZORMA_DEV_FAKE_GATEWAY=1` and a loopback
 * `PUBLIC_BASE_URL`, so it can never be active on an internet-facing deployment.
 */
async function devFakeGateway(log: Logger): Promise<Gateway | null> {
  if (process.env.ZORMA_DEV_FAKE_GATEWAY !== '1') return null;
  const config = getConfig();
  if (!LOOPBACK_HOSTS.has(new URL(config.publicBaseUrl).hostname)) {
    log.error('ZORMA_DEV_FAKE_GATEWAY ignored: PUBLIC_BASE_URL is not a loopback address');
    return null;
  }
  const { createTestGateway } = await import('@zorma/gateway/testing');
  const harness = await createTestGateway({
    http: {
      clientIp: (req) => clientIp(req.headers, config.trustedProxyHops),
      hostAllowed: (req) => hostAllowed(req.headers, config.publicBaseUrl),
      originAllowed: (req) => originAllowed(req.headers, config.mcpAllowedOrigins),
    },
    log,
  });
  const token = process.env.ZORMA_DEV_FAKE_GATEWAY_TOKEN || 'zt_dev_fake_gateway';
  harness.authenticator.add(token, harness.alice);
  log.warn('development fake gateway active', { slug: harness.instance.slug });
  return harness.gateway;
}

async function buildGateway(): Promise<Gateway> {
  const log = jsonLogger({ component: 'gateway' });
  const fake = await devFakeGateway(log);
  if (fake) return fake;
  const services = await getServices();
  return createGateway(createGatewayDeps(services, { log }));
}

/** The process-wide gateway (stored on the runtime object; Next.js may load modules twice). */
export function getGateway(): Promise<Gateway> {
  const runtime = getRuntime();
  if (!runtime.gateway) {
    const pending = buildGateway();
    pending.catch(() => {
      if (runtime.gateway === pending) runtime.gateway = undefined;
    });
    runtime.gateway = pending;
  }
  return runtime.gateway;
}

/**
 * Closes the gateway if it was built: lets in-flight requests and tool calls finish for up to
 * `drainMs`, cancels the rest and disposes connector clients (see `Gateway.close`).
 */
export async function closeGateway(options: { drainMs?: number } = {}): Promise<void> {
  const runtime = getRuntime();
  const pending = runtime.gateway;
  if (!pending) return;
  try {
    // Stays registered while it drains, so a request that still arrives is served by it (and
    // waited for) instead of building a second gateway nobody closes.
    await (await pending).close(options);
  } catch {
    // A gateway that failed to build has nothing to close.
  } finally {
    if (runtime.gateway === pending) runtime.gateway = undefined;
  }
}
