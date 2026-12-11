/**
 * Composition root: the one place that turns the environment into services. Page, action and
 * route code calls `getServices()` and never constructs anything itself.
 */
import { getSecretBox } from '@zorma/auth';
import { getDb, getPool } from '@zorma/db';
import { getConfig, getRuntime } from '@zorma/shared';
import { jsonLogger } from './logger';
import { createServices, type Services } from './services';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    services?: Promise<Services>;
  }
}

async function build(): Promise<Services> {
  // Throws ConfigError with a readable message when the environment is invalid.
  const config = getConfig();
  const secretBox = await getSecretBox({ ...process.env, MASTER_KEY_FILE: config.masterKeyFile });
  return createServices({
    config,
    db: getDb(),
    pool: getPool(),
    secretBox,
    log: jsonLogger({ component: 'services' }),
  });
}

/**
 * Every service, built once per process on first use and kept on the `zorma.runtime` object
 * (Next.js may evaluate this module more than once). A failed build is not cached, so fixing the
 * master key file does not need a restart.
 */
export function getServices(): Promise<Services> {
  const runtime = getRuntime();
  if (!runtime.services) {
    const pending = build();
    pending.catch(() => {
      if (runtime.services === pending) runtime.services = undefined;
    });
    runtime.services = pending;
  }
  return runtime.services;
}

export type { Services } from './services';
