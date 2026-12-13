export type UpdaterState = 'idle' | 'running' | 'succeeded' | 'failed';

export interface UpdaterStatus {
  state: UpdaterState;
  startedAt: string | null;
  finishedAt: string | null;
  /** Output of the update (last lines). */
  log: string;
}

export class UpdaterError extends Error {
  /** HTTP status of the updater's answer; null when it could not be reached. */
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'UpdaterError';
    this.status = status;
  }
}

/** The two things the app may ask of the `updater` service. */
export interface UpdaterClient {
  status(): Promise<UpdaterStatus>;
  apply(): Promise<void>;
}

export function createUpdaterClient(opts: {
  url: string;
  token: string;
  fetch?: typeof fetch;
}): UpdaterClient {
  const doFetch = opts.fetch ?? fetch;
  const call = async (method: 'GET' | 'POST', path: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await doFetch(new URL(path, opts.url), {
        method,
        headers: { authorization: `Bearer ${opts.token}` },
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new UpdaterError('The updater service cannot be reached.');
    }
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    if (!res.ok) {
      throw new UpdaterError(
        typeof data.error === 'string'
          ? data.error
          : `The updater answered with status ${res.status}`,
        res.status,
      );
    }
    return data;
  };
  return {
    status: async () => (await call('GET', '/status')) as UpdaterStatus,
    apply: async () => void (await call('POST', '/apply')),
  };
}
