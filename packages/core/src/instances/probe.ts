import {
  withUpstreamTargets,
  type AnyConnectorDefinition,
  type ClientRuntime,
  type ProbeResult,
  type UpstreamTls,
} from '@zorma/connector-sdk';

export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
/** How long to wait for a timed-out connector to stop (so its client gets disposed). */
const SETTLE_GRACE_MS = 1_000;
const MAX_MESSAGE_CHARS = 500;
const MIN_REDACTED_SECRET_CHARS = 4;

/** Removes known secret values from a message and shortens it. */
export function redactMessage(message: string, secrets: Record<string, unknown>): string {
  let out = message;
  for (const value of Object.values(secrets)) {
    if (typeof value === 'string' && value.length >= MIN_REDACTED_SECRET_CHARS) {
      out = out.split(value).join('***');
    }
  }
  return out.length > MAX_MESSAGE_CHARS ? `${out.slice(0, MAX_MESSAGE_CHARS)}…` : out;
}

function redactResult(result: ProbeResult, secrets: Record<string, unknown>): ProbeResult {
  if (result.ok) {
    return result.message === undefined
      ? result
      : { ...result, message: redactMessage(result.message, secrets) };
  }
  return { ...result, message: redactMessage(result.message, secrets) };
}

/**
 * Builds a client, tests the connection and always disposes the client. Never throws: every
 * failure, including a thrown error or a timeout, becomes a failed `ProbeResult`. `tls.targets`
 * carries the target-address policy of the instance; `runtime` what a stored instance has beyond
 * config and secrets (gateway-managed access tokens).
 */
export async function runProbe(
  def: AnyConnectorDefinition,
  config: Record<string, unknown>,
  secrets: Record<string, unknown>,
  tls: UpstreamTls,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
  runtime?: ClientRuntime,
): Promise<ProbeResult> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;

  const timeout = new Promise<ProbeResult>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve({
        ok: false,
        kind: 'timeout',
        message: `No answer within ${Math.round(timeoutMs / 1000)} seconds`,
      });
      controller.abort();
    }, timeoutMs);
  });

  const probe = async (): Promise<ProbeResult> => {
    let client: unknown;
    let created = false;
    try {
      client = await (runtime
        ? def.createClient(config, secrets, tls, runtime)
        : def.createClient(config, secrets, tls));
      created = true;
      return await def.testConnection(client, controller.signal);
    } finally {
      if (created && def.disposeClient) {
        try {
          await def.disposeClient(client);
        } catch {
          // A failing dispose must not mask the probe result.
        }
      }
    }
  };
  // A restricted instance (`targets = 'public'`) runs the whole probe under that policy, so
  // connections the connector opens without the TLS object (certificate inspection) obey it too.
  const work = tls.targets === 'public' ? withUpstreamTargets('public', probe) : probe();
  // Avoid an unhandled rejection when the timeout wins the race.
  const settled = work.then(
    () => undefined,
    () => undefined,
  );

  try {
    const result = await Promise.race([work, timeout]);
    if (timedOut) {
      let grace: NodeJS.Timeout | undefined;
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          grace = setTimeout(resolve, SETTLE_GRACE_MS);
        }),
      ]);
      clearTimeout(grace);
    }
    return redactResult(result, secrets);
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : 'Unexpected error';
    return { ok: false, kind: 'unexpected', message: redactMessage(message, secrets) };
  } finally {
    clearTimeout(timer);
  }
}
