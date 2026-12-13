import { LATEST_MIGRATION, isSchemaCurrent } from '@zorma/db';
import { getServices } from './container';

export interface DeploymentInfo {
  publicBaseUrl: string;
  /** Build version, when the image sets `ZORMA_VERSION`. */
  version: string | null;
  /** Source commit, when the image sets `ZORMA_COMMIT`. */
  commit: string | null;
  schema: { current: boolean; latestMigration: string };
  secureCookies: boolean;
}

const SAFE = /^[A-Za-z0-9._+-]{1,64}$/;

function fromEnv(name: string): string | null {
  const value = process.env[name]?.trim();
  return value && SAFE.test(value) ? value : null;
}

/** The version of the running image (`ZORMA_VERSION`), when it looks like a plain identifier. */
export function readBuildVersion(): string | null {
  return fromEnv('ZORMA_VERSION');
}

/**
 * Read-only facts about this deployment. Never includes secrets, the database URL or file paths;
 * version and commit are shown only if they look like plain identifiers.
 */
export async function getDeploymentInfo(): Promise<DeploymentInfo> {
  const { config, db } = await getServices();
  const current = await isSchemaCurrent(db).catch(() => false);
  return {
    publicBaseUrl: config.publicBaseUrl,
    version: readBuildVersion(),
    commit: fromEnv('ZORMA_COMMIT'),
    schema: { current, latestMigration: LATEST_MIGRATION },
    secureCookies: config.secureCookies,
  };
}
