import type { ClientCache, GatewayConfig, GatewayDeps } from '@zorma/gateway';
import type { Logger } from '@zorma/connector-sdk';
import { clientIp, hostAllowed, originAllowed } from '@zorma/shared';
import type { Services } from './services';

export interface GatewayWiringOptions {
  log: Logger;
  config?: GatewayConfig;
  /** Tests pass their own; production uses the process-wide cache. */
  clientCache?: ClientCache;
}

/**
 * The real gateway dependencies: DB authenticator and policy engine, the master-key SecretBox,
 * the DB audit sink, the instance service's gateway view, the compiled-in connectors, the
 * `@zorma/shared` HTTP trust helpers (from the validated config) and both rate limiters.
 */
export function createGatewayDeps(services: Services, options: GatewayWiringOptions): GatewayDeps {
  const { config, rateLimits } = services;
  return {
    authenticator: services.authenticator,
    policyEngine: services.policyEngine,
    secretBox: services.secretBox,
    audit: services.audit,
    instances: { getBySlug: (slug) => services.instances.getGatewayView(slug) },
    connectors: services.connectors,
    http: {
      clientIp: (req) => clientIp(req.headers, config.trustedProxyHops),
      hostAllowed: (req) => hostAllowed(req.headers, config.publicBaseUrl),
      originAllowed: (req) => originAllowed(req.headers, config.mcpAllowedOrigins),
    },
    rateLimiter: {
      takeAuthFailure: async (ip) => (await rateLimits.authFailures.takeAuthFailure(ip)).allowed,
      takeCall: (tokenId, risk) => rateLimits.calls.takeCall(tokenId, risk).allowed,
    },
    log: options.log,
    ...(options.config && { config: options.config }),
    ...(options.clientCache && { clientCache: options.clientCache }),
  };
}
