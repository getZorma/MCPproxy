import { formatFingerprint, inspectPeerCertificate } from '@zorma/connector-sdk';
import type {
  ObservedCertificate,
  ProbeFailureKind,
  ProbeResult,
  ProbeStep,
  ProbeWarning,
} from '@zorma/connector-sdk';
import { API_VERSION } from './client.ts';
import type { PaperlessClient } from './client.ts';
import { toPaperlessError } from './errors.ts';
import type { PaperlessError } from './errors.ts';
import { capabilityMatrix, permissionSet } from './permissions.ts';

interface UiSettings {
  user?: {
    id?: number;
    username?: string;
    is_staff?: boolean;
    is_superuser?: boolean;
  };
  permissions?: unknown[];
}

interface Statistics {
  documents_total?: number;
  documents_inbox?: number;
}

/**
 * Authentication check. `/api/ui_settings/` names the user and lists the permissions, but needs
 * the `view_uisettings` permission; users without it are still valid, so fall back to
 * `/api/statistics/` (open to every authenticated user) and report the permissions as unknown.
 */
async function authenticate(client: PaperlessClient, signal: AbortSignal) {
  try {
    const r = await client.callFull<UiSettings>('GET', { resource: 'ui_settings' }, { signal });
    return { settings: r.data as UiSettings | undefined, headers: r.headers, stats: undefined };
  } catch (err) {
    const e = toPaperlessError(err);
    if (e.code !== 'permission_denied') throw e;
    const r = await client.callFull<Statistics>('GET', { resource: 'statistics' }, { signal });
    return { settings: undefined, headers: r.headers, stats: r.data as Statistics | undefined };
  }
}

function kindOf(err: PaperlessError): ProbeFailureKind {
  switch (err.code) {
    case 'tls_error':
      return 'tls';
    case 'unauthenticated':
    case 'permission_denied':
      return 'auth';
    case 'timeout':
      return 'timeout';
    case 'unavailable':
      return 'network';
    default:
      return 'unexpected';
  }
}

function certText(c: ObservedCertificate): string {
  return `issuer "${c.issuer}", subject "${c.subject}", SHA-256 ${formatFingerprint(c.fingerprintSha256)}`;
}

/**
 * Connection test: `GET /api/ui_settings/` (authentication, user, permissions; the response
 * headers carry the server version) → `GET /api/statistics/` (adds facts). Authentication must
 * succeed; the statistics step only adds facts and a warning.
 */
export async function probe(
  client: PaperlessClient,
  signal: AbortSignal,
  toolNames: string[],
): Promise<ProbeResult> {
  const steps: ProbeStep[] = [];
  const warnings: ProbeWarning[] = [];
  const facts: Record<string, string | number | boolean | null> = {};

  async function step<T>(name: string, fn: () => Promise<T>): Promise<T | PaperlessError> {
    const started = Date.now();
    try {
      const value = await fn();
      steps.push({ name, status: 'ok', durationMs: Date.now() - started });
      return value;
    } catch (err) {
      const e = toPaperlessError(err);
      steps.push({ name, status: 'failed', durationMs: Date.now() - started, message: e.message });
      return e;
    }
  }
  const failed = (v: unknown): v is PaperlessError => v instanceof Error;

  const auth = await step('authentication', () => authenticate(client, signal));
  if (failed(auth)) {
    steps.push({ name: 'statistics', status: 'skipped' });
    let certificate = auth.certificate;
    if (auth.code === 'tls_error' && !certificate) {
      certificate = (
        await inspectPeerCertificate(client.origin, { signal, timeoutMs: 5_000 }).catch(
          () => undefined,
        )
      )?.certificate;
    }
    return {
      ok: false,
      kind: kindOf(auth),
      message:
        auth.code === 'tls_error' && certificate
          ? `${auth.message} Presented certificate: ${certText(certificate)}.`
          : auth.message,
      ...(certificate
        ? { observedFingerprintSha256: certificate.fingerprintSha256, certificate }
        : {}),
      steps,
    };
  }

  const settings = auth.settings;
  const version = auth.headers['x-version'];
  const user = settings?.user ?? {};
  const superuser = user.is_superuser === true;
  facts.paperless_version = version ?? null;
  facts.api_version = auth.headers['x-api-version'] ?? String(API_VERSION);
  facts.user = user.username ?? null;
  facts.superuser = settings ? superuser : null;

  const stats = auth.stats
    ? auth.stats
    : await step('statistics', () =>
        client.get<Statistics>({ resource: 'statistics' }, { signal }),
      );
  if (auth.stats) steps.push({ name: 'statistics', status: 'ok', durationMs: 0 });
  if (!failed(stats)) {
    facts.documents_total = stats.documents_total ?? null;
    facts.documents_inbox = stats.documents_inbox ?? null;
  } else {
    warnings.push({
      code: 'statistics_unavailable',
      message: `Statistics could not be read (${stats.message}). paperless_statistics may not work.`,
    });
  }

  if (!settings) {
    warnings.push({
      code: 'permissions_unreadable',
      message:
        'The token is valid, but its user may not read the user settings, so the permissions cannot be listed and the tool overview is incomplete. Grant the Paperless-ngx permission "view_uisettings" (UISettings: View) to see what the token may do.',
    });
  }

  if (superuser) {
    warnings.push({
      code: 'superuser_token',
      message: `The token belongs to "${user.username ?? 'a superuser'}", a superuser: it can see and change every user's documents, and the gateway's risk limits are the only thing holding it back. Create a dedicated Paperless-ngx user with only the permissions and document sharing you need.`,
    });
  } else if (user.is_staff) {
    warnings.push({
      code: 'staff_token',
      message: `The token's user "${user.username ?? ''}" is a staff user (access to the Django admin). A dedicated user without staff status is safer.`,
    });
  }

  const capabilities = settings
    ? capabilityMatrix(permissionSet(settings.permissions), superuser, toolNames)
    : undefined;
  if (capabilities && capabilities.length > 0 && capabilities.every((c) => c.status === 'denied')) {
    warnings.push({
      code: 'no_capabilities',
      message: "The token's user cannot run any tool of this connector.",
    });
  }

  const certificate = client.observedCertificate();
  if (client.tls.mode === 'insecure') {
    warnings.push({
      code: 'tls_insecure',
      message: `TLS verification is disabled for this instance. Consider "pinned" mode with the presented certificate: ${certificate ? certText(certificate) : 'unknown'}.`,
    });
  }

  const usable = capabilities?.filter((c) => c.status !== 'denied').length;
  return {
    ok: true,
    ...(version ? { version } : {}),
    message: `Connected to Paperless-ngx${version ? ` ${version}` : ''}${user.username ? ` as "${user.username}"` : ''}${typeof facts.documents_total === 'number' ? ` (${facts.documents_total} documents)` : ''}; ${capabilities ? `the user can use ${usable} of ${capabilities.length} tools.` : 'the permissions of the user could not be read.'}`,
    steps,
    warnings,
    ...(capabilities ? { capabilities } : {}),
    facts,
    ...(certificate ? { certificate } : {}),
  };
}
