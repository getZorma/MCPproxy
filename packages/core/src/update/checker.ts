import { compareVersions, parseVersion, releaseApiUrl } from './version.ts';

export interface UpdateInfo {
  /** Version of the running image ("dev" outside a release, null when the image does not say). */
  current: string | null;
  /** Newest published version; null as long as it could not be determined. */
  latest: string | null;
  /** A version newer than the running one is available. */
  available: boolean;
  notes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string | null;
  /** Why the check was not possible (the last known version is kept in that case). */
  error: string | null;
}

export interface UpdateChecker {
  /** The newest known result. Never waits; refreshes in the background when it has gone stale. */
  peek(): UpdateInfo;
  /** The result, refreshed when stale. `force` asks GitHub again (at most once per 30 seconds). */
  get(force?: boolean): Promise<UpdateInfo>;
}

type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface UpdateCheckerOptions {
  current: string | null;
  /** The release address the installer was built with (`ZORMA_RELEASE_URL`). */
  releaseUrl: string | undefined;
  fetch?: FetchLike;
  now?: () => number;
}

const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_ERROR_MS = 10 * 60 * 1000;
/** A forced check inside this window returns the last result: GitHub limits unauthenticated calls. */
const MIN_FORCE_INTERVAL_MS = 30 * 1000;
const NOTES_LIMIT = 4000;

/** Looks for new releases on GitHub; the result is kept for six hours. */
export function createUpdateChecker(opts: UpdateCheckerOptions): UpdateChecker {
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;
  const api = opts.releaseUrl ? releaseApiUrl(opts.releaseUrl) : null;
  let info: UpdateInfo = {
    current: opts.current,
    latest: null,
    available: false,
    notes: null,
    releaseUrl: null,
    publishedAt: null,
    checkedAt: null,
    error: null,
  };
  let validUntil = 0;
  let lastFetchAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<UpdateInfo> | undefined;

  const refresh = async (): Promise<UpdateInfo> => {
    if (!api) {
      info = {
        ...info,
        error: opts.releaseUrl
          ? 'The update address of this installation is not supported.'
          : 'This installation has no update address (development or self-built installation).',
      };
      validUntil = Number.POSITIVE_INFINITY;
      return info;
    }
    lastFetchAt = now();
    try {
      const res = await doFetch(api, {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'zorma-mcptools-update-check',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(
          res.status === 404
            ? 'There is no published release yet.'
            : `GitHub answered with status ${res.status}`,
        );
      }
      const data = (await res.json()) as {
        tag_name?: unknown;
        body?: unknown;
        html_url?: unknown;
        published_at?: unknown;
      };
      const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
      const latest = parseVersion(tag) ? tag.replace(/^v/, '') : null;
      if (!latest) throw new Error(`Unexpected release name: ${tag || 'empty'}`);
      const cmp = opts.current === null ? null : compareVersions(opts.current, latest);
      info = {
        current: opts.current,
        latest,
        available: cmp !== null && cmp < 0,
        notes:
          typeof data.body === 'string' && data.body.trim()
            ? data.body.trim().slice(0, NOTES_LIMIT)
            : null,
        // Only links to GitHub are kept: the dashboard shows the value as a link.
        releaseUrl:
          typeof data.html_url === 'string' && data.html_url.startsWith('https://github.com/')
            ? data.html_url
            : null,
        publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
        checkedAt: new Date(now()).toISOString(),
        error: null,
      };
      validUntil = now() + CHECK_TTL_MS;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      info = {
        ...info,
        checkedAt: new Date(now()).toISOString(),
        error: `Check failed: ${reason}`,
      };
      validUntil = now() + RETRY_AFTER_ERROR_MS;
    }
    return info;
  };

  const start = (): Promise<UpdateInfo> =>
    (inflight ??= refresh().finally(() => (inflight = undefined)));

  return {
    peek() {
      if (now() >= validUntil) void start();
      return info;
    },
    get(force = false) {
      const stale = now() >= validUntil;
      const mayForce = force && now() - lastFetchAt >= MIN_FORCE_INTERVAL_MS;
      if (!stale && !mayForce) return Promise.resolve(info);
      return start();
    },
  };
}
