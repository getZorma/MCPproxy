/**
 * Updates from the dashboard: looking for new releases and asking the `updater` service to install
 * the newest one. The app itself has no access to Docker; the separate `updater` service
 * (deploy/updater) runs `setup.sh update`, and this app can only ask it for exactly that.
 */
import {
  createUpdateChecker,
  createUpdaterClient,
  type UpdateChecker,
  type UpdateInfo,
  type UpdaterClient,
  type UpdaterStatus,
} from '@zorma/core';
import { getRuntime } from '@zorma/shared';
import { readBuildVersion } from './deployment';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    updates?: Updates;
  }
}

export interface Updates {
  checker: UpdateChecker;
  /** Null when the installation has no updater service (no `UPDATER_TOKEN`). */
  updater: UpdaterClient | null;
}

/** What the dashboard shows: the release check plus the state of the updater service. */
export interface UpdateOverview extends UpdateInfo {
  updater: {
    /** The installation has an updater service at all. */
    configured: boolean;
    reachable: boolean;
    error: string | null;
    status: UpdaterStatus | null;
  };
}

const DEFAULT_UPDATER_URL = 'http://updater:8090';

/** Builds the update services from the environment (`ZORMA_RELEASE_URL`, `UPDATER_URL`, `UPDATER_TOKEN`). */
export function createUpdates(env: Record<string, string | undefined>): Updates {
  const token = env.UPDATER_TOKEN?.trim() ?? '';
  return {
    checker: createUpdateChecker({
      current: readBuildVersion(),
      releaseUrl: env.ZORMA_RELEASE_URL?.trim() || undefined,
    }),
    updater:
      token.length >= 16
        ? createUpdaterClient({ url: env.UPDATER_URL?.trim() || DEFAULT_UPDATER_URL, token })
        : null,
  };
}

/** The process-wide update services, built on first use. */
export function getUpdates(): Updates {
  const runtime = getRuntime();
  return (runtime.updates ??= createUpdates(process.env));
}

async function updaterState(updater: UpdaterClient | null): Promise<UpdateOverview['updater']> {
  if (!updater) {
    return {
      configured: false,
      reachable: false,
      error: 'This installation has no updater service.',
      status: null,
    };
  }
  try {
    return { configured: true, reachable: true, error: null, status: await updater.status() };
  } catch (err) {
    return {
      configured: true,
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
      status: null,
    };
  }
}

/** The release check (refreshed when stale, or when `force` is set) and the updater's state. */
export async function getUpdateOverview(force = false): Promise<UpdateOverview> {
  const { checker, updater } = getUpdates();
  const [info, state] = await Promise.all([checker.get(force), updaterState(updater)]);
  return { ...info, updater: state };
}

/**
 * Like {@link getUpdateOverview}, but never waits for GitHub: the newest known result (a stale one
 * is refreshed in the background). For rendering a page; `checkedAt` is null until a check finished.
 */
export async function peekUpdateOverview(): Promise<UpdateOverview> {
  const { checker, updater } = getUpdates();
  return { ...checker.peek(), updater: await updaterState(updater) };
}
