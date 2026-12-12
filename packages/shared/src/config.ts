import { z } from 'zod';
import { normalizeOrigin } from './http/origin.ts';
import { parseCidr } from './http/ip.ts';
import { getRuntime } from './runtime.ts';

/** Validated, immutable process configuration. See docs/deployment.md for the variables. */
export interface AppConfig {
  /** `mysql://user:pass@host:port/db`. Contains a secret: never log it. */
  readonly databaseUrl: string;
  /** Public origin without trailing slash, e.g. `https://mcp.example.com`. */
  readonly publicBaseUrl: string;
  /** Host (and non-default port) of the public origin, lowercase. */
  readonly publicHost: string;
  /**
   * Whether cookies get the `Secure` flag. Derived from the `PUBLIC_BASE_URL` scheme, never from
   * a request header: a client must not be able to downgrade it.
   */
  readonly secureCookies: boolean;
  readonly masterKeyFile: string;
  /** Number of trusted reverse proxies; see `clientIp`. */
  readonly trustedProxyHops: number;
  /** Normalised browser origins allowed to call `/mcp/*`. */
  readonly mcpAllowedOrigins: readonly string[];
  /** Dashboard IP allow-list; `null` means no restriction. */
  readonly adminAllowedCidrs: readonly string[] | null;
  readonly production: boolean;
}

declare module './runtime.ts' {
  interface ZormaRuntime {
    config?: AppConfig;
  }
}

/** Thrown for invalid configuration. The message is meant to be shown to the operator as is. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      `Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}\n` +
        'See docs/deployment.md for the environment variables.',
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** Empty strings (as produced by `VAR=` in compose files) count as unset. */
const read = (env: Record<string, string | undefined>, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === '' ? undefined : value;
};

const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');

const RequiredSchema = z.object({
  DATABASE_URL: z
    .string({ error: 'is required' })
    .trim()
    .min(1, 'is required')
    // The value contains a password, so it must never appear in an error message.
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'mysql:' && url.hostname !== '' && url.pathname.length > 1;
      } catch {
        return false;
      }
    }, 'must be a mysql:// URL with host and database name (value not shown)'),
  PUBLIC_BASE_URL: z.string({ error: 'is required' }).trim().min(1, 'is required'),
  MASTER_KEY_FILE: z
    .string({ error: 'is required' })
    .trim()
    .min(1, 'is required')
    // The standalone server changes its working directory at start, so a relative path would
    // silently point somewhere else (and a missing key file is created there).
    .refine(isAbsolutePath, {
      error: (issue) =>
        `must be an absolute path, got "${String(issue.input)}" (the server changes its working directory, so a relative path would point elsewhere)`,
    }),
});

/** POSIX `/…`, Windows `C:\…` / `C:/…` or a UNC path; no `node:path`, this module also runs in browsers. */
function isAbsolutePath(value: string): boolean {
  return /^\//.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

/**
 * Parses and validates configuration from `env`. Pure; use `getConfig()` in application code.
 * Collects every problem so the operator can fix them in one go.
 */
export function parseConfig(env: Record<string, string | undefined>): AppConfig {
  const problems: string[] = [];
  const required = RequiredSchema.safeParse(env);
  if (!required.success) {
    for (const issue of required.error.issues) {
      problems.push(`${issue.path.join('.')}: ${issue.message}`);
    }
  }
  const production = read(env, 'NODE_ENV') === 'production';

  let publicBaseUrl = '';
  let publicHost = '';
  let secureCookies = false;
  const baseText = read(env, 'PUBLIC_BASE_URL');
  if (baseText !== undefined) {
    try {
      const url = new URL(baseText);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        problems.push('PUBLIC_BASE_URL: must start with https:// (or http:// outside production)');
      } else if (url.protocol === 'http:' && production) {
        problems.push(
          [
            `PUBLIC_BASE_URL: must be https:// when NODE_ENV=production (got ${url.origin}).`,
            'The production server (pnpm start, the container) only runs behind a TLS reverse proxy:',
            'set PUBLIC_BASE_URL to the https:// origin the proxy serves, e.g. https://mcp.example.com.',
            'For local development use `pnpm dev` instead, which accepts http://localhost:3000.',
          ].join('\n    '),
        );
      } else if (url.username || url.password) {
        problems.push('PUBLIC_BASE_URL: must not contain credentials');
      } else if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
        problems.push('PUBLIC_BASE_URL: must be an origin only (scheme, host, optional port)');
      } else {
        publicBaseUrl = url.origin;
        publicHost = url.host;
        secureCookies = url.protocol === 'https:';
      }
    } catch {
      problems.push('PUBLIC_BASE_URL: is not a valid URL, e.g. https://mcp.example.com');
    }
  }

  let trustedProxyHops = 1;
  const hopsText = read(env, 'TRUSTED_PROXY_HOPS');
  if (hopsText !== undefined) {
    const hops = Number(hopsText);
    if (!/^[0-9]+$/.test(hopsText) || hops > 10) {
      problems.push('TRUSTED_PROXY_HOPS: must be an integer between 0 and 10');
    } else {
      trustedProxyHops = hops;
    }
  }

  const mcpAllowedOrigins: string[] = [];
  for (const entry of list(read(env, 'MCP_ALLOWED_ORIGINS'))) {
    const origin = normalizeOrigin(entry.replace(/\/$/, ''));
    if (origin) mcpAllowedOrigins.push(origin);
    else
      problems.push(
        `MCP_ALLOWED_ORIGINS: "${entry}" is not an origin like https://app.example.com (no wildcards, paths or "null")`,
      );
  }

  const cidrs = list(read(env, 'ADMIN_ALLOWED_CIDRS'));
  for (const entry of cidrs) {
    if (!parseCidr(entry)) {
      problems.push(`ADMIN_ALLOWED_CIDRS: "${entry}" is not an IPv4/IPv6 address or CIDR range`);
    }
  }

  if (problems.length > 0 || !required.success) throw new ConfigError(problems);

  return Object.freeze({
    databaseUrl: required.data.DATABASE_URL,
    publicBaseUrl,
    publicHost,
    secureCookies,
    masterKeyFile: required.data.MASTER_KEY_FILE,
    trustedProxyHops,
    mcpAllowedOrigins: Object.freeze([...new Set(mcpAllowedOrigins)]),
    adminAllowedCidrs: cidrs.length > 0 ? Object.freeze(cidrs) : null,
    production,
  });
}

/**
 * The process configuration, parsed from `process.env` on first use and cached on the shared
 * runtime object. Throws `ConfigError` (with a readable message) when it is invalid, so the first
 * caller at boot fails fast.
 */
export function getConfig(): AppConfig {
  const runtime = getRuntime();
  return (runtime.config ??= parseConfig(process.env));
}
