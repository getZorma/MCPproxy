import type {
  ProbeCapability,
  ProbeFailureKind,
  ProbeResult,
  ProbeStep,
  ProbeWarning,
} from '@zorma/connector-sdk';
import type { M365MailClient } from './client.ts';
import type { MailboxEntry } from './config.ts';
import { toM365Error } from './errors.ts';
import type { M365Error } from './errors.ts';
import { roleFor, TENANT_WIDE_MAIL_ROLES, TOOL_RIGHTS } from './permissions.ts';
import { tokenRoles } from './token.ts';

const DAY = 86_400_000;

function kindOf(err: M365Error): ProbeFailureKind {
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

interface MailboxCheck {
  mailbox: MailboxEntry;
  ok: boolean;
  error?: M365Error;
  unread?: number;
}

async function checkMailbox(
  client: M365MailClient,
  mailbox: MailboxEntry,
  signal: AbortSignal,
): Promise<MailboxCheck> {
  try {
    const res = await client.mailboxRequest<{ totalItemCount?: number; unreadItemCount?: number }>(
      'GET',
      mailbox,
      ['mailFolders', 'inbox'],
      { query: { $select: 'id,totalItemCount,unreadItemCount' }, signal },
    );
    return {
      mailbox,
      ok: true,
      ...(typeof res.data.unreadItemCount === 'number' ? { unread: res.data.unreadItemCount } : {}),
    };
  } catch (err) {
    return { mailbox, ok: false, error: toM365Error(err) };
  }
}

/** Runs `fn` over `items` with at most `limit` in flight. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (t: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/**
 * Connection test: obtain a token (credentials), look at its `roles` claim (tenant-wide Entra
 * permissions are a warning), then read the inbox of every configured mailbox. Write and send
 * rights in Exchange cannot be tested without side effects; they are reported as not verifiable.
 * Nothing is created, changed or sent.
 */
export async function probe(
  client: M365MailClient,
  signal: AbortSignal,
  toolNames: string[],
): Promise<ProbeResult> {
  const steps: ProbeStep[] = [];
  const warnings: ProbeWarning[] = [];
  const facts: Record<string, string | number | boolean | null> = {};

  const cred = client.credentialInfo;
  facts.credential = cred.kind;
  if (cred.kind === 'certificate' && cred.validTo) {
    facts.certificate_valid_to = cred.validTo;
    facts.certificate_thumbprint_sha256 = cred.thumbprint ?? null;
    const left = new Date(cred.validTo).getTime() - Date.now();
    if (left <= 0) {
      steps.push({
        name: 'token',
        status: 'failed',
        message: `The certificate expired on ${cred.validTo.slice(0, 10)}.`,
      });
      steps.push({ name: 'mailboxes', status: 'skipped' });
      return {
        ok: false,
        kind: 'auth',
        message: `The certificate expired on ${cred.validTo.slice(0, 10)}. Create a new one, upload it to the app registration and replace it here.`,
        steps,
        facts,
      };
    }
    if (left < 30 * DAY) {
      warnings.push({
        code: 'certificate_expiring',
        message: `The certificate expires on ${cred.validTo.slice(0, 10)} (in ${Math.ceil(left / DAY)} days). Upload a new one to the app registration and replace it here in time.`,
      });
    }
  } else {
    warnings.push({
      code: 'secret_expiry_unknown',
      message:
        'Client secrets expire (at most after 24 months) and the gateway cannot see when. Note the expiry date shown in Microsoft Entra ID, or use a certificate.',
    });
  }

  let started = Date.now();
  let token: string;
  try {
    token = await client.tokens.accessToken({ signal });
    steps.push({ name: 'token', status: 'ok', durationMs: Date.now() - started });
  } catch (err) {
    const e = toM365Error(err, 'Microsoft Entra ID');
    steps.push({
      name: 'token',
      status: 'failed',
      durationMs: Date.now() - started,
      message: e.message,
    });
    steps.push({ name: 'mailboxes', status: 'skipped' });
    return { ok: false, kind: kindOf(e), message: e.message, steps, warnings, facts };
  }

  const roles = tokenRoles(token);
  facts.app_roles = roles.length > 0 ? roles.join(', ') : null;
  const tenantWide = roles.filter((r) => TENANT_WIDE_MAIL_ROLES.includes(r));
  if (tenantWide.length > 0) {
    warnings.push({
      code: 'tenant_wide_mail_access',
      message: `The app has the Microsoft Entra application permission ${tenantWide.join(', ')}, which reaches every mailbox in the tenant, not only the ones configured here. Remove it from the app registration ("API permissions") and grant access with Exchange Online RBAC for Applications instead, scoped to these mailboxes.`,
    });
  }

  started = Date.now();
  const checks = await mapLimited(client.mailboxes, 5, (m) => checkMailbox(client, m, signal));
  const reachable = checks.filter((c) => c.ok);
  const failedChecks = checks.filter((c) => !c.ok);
  facts.mailboxes = checks.length;
  facts.mailboxes_reachable = reachable.length;
  steps.push({
    name: 'mailboxes',
    status: reachable.length > 0 ? 'ok' : 'failed',
    durationMs: Date.now() - started,
    ...(failedChecks.length > 0
      ? {
          message: failedChecks
            .map((c) => `${c.mailbox.address}: ${c.error?.message ?? 'failed'}`)
            .join(' '),
        }
      : {}),
  });
  facts.unread_total = reachable.reduce((n, c) => n + (c.unread ?? 0), 0);

  if (reachable.length === 0) {
    const first = failedChecks[0]?.error;
    return {
      ok: false,
      kind: first ? kindOf(first) : 'unexpected',
      message:
        `Signed in to Microsoft 365, but none of the ${checks.length} mailboxes can be read. ${first?.message ?? ''} Check the management scope and the "Application Mail.Read" role assignment in Exchange Online.`.trim(),
      steps,
      warnings,
      facts,
    };
  }
  if (failedChecks.length > 0) {
    warnings.push({
      code: 'mailboxes_unreachable',
      message: `${failedChecks.length} of ${checks.length} mailboxes cannot be read: ${failedChecks.map((c) => c.mailbox.address).join(', ')}. Add them to the Exchange Online management scope of the app, or remove them here.`,
    });
  }

  const capabilities: ProbeCapability[] = toolNames.map((tool) => {
    const right = TOOL_RIGHTS.get(tool) ?? null;
    if (tool === 'm365_mail_mailbox_list') return { tool, status: 'allowed' };
    const withRight = right
      ? client.mailboxes.filter((m) => m.rights.has(right))
      : client.mailboxes;
    const usable = reachable.filter((c) => withRight.includes(c.mailbox));
    if (usable.length === 0) {
      return {
        tool,
        status: 'denied',
        missing:
          right && withRight.length === 0
            ? [`mailbox right "${right}" (server configuration)`]
            : ['readable mailbox'],
      };
    }
    return usable.length === client.mailboxes.length
      ? { tool, status: 'allowed' }
      : { tool, status: 'partial' };
  });

  const unusable = toolNames.filter((t) => {
    const right = TOOL_RIGHTS.get(t);
    return right && !client.mailboxes.some((m) => m.rights.has(right));
  });
  if (unusable.length > 0) {
    warnings.push({
      code: 'tool_unusable',
      message: `No mailbox has the right these tools need, so they always fail: ${unusable.join(', ')}. Switch them off under Tools, or add the right to a mailbox.`,
    });
  }

  const neededRoles = [
    ...new Set(client.mailboxes.flatMap((m) => [roleFor(null), ...[...m.rights].map(roleFor)])),
  ];
  const unverifiable = neededRoles.filter((r) => r !== 'Mail.Read' && !roles.includes(r));
  if (unverifiable.length > 0) {
    warnings.push({
      code: 'roles_not_verifiable',
      message: `Reading works. Whether the app may also ${unverifiable.includes('Mail.Send') ? 'send' : ''}${unverifiable.length > 1 ? ' and ' : ''}${unverifiable.includes('Mail.ReadWrite') ? 'change or delete' : ''} mail cannot be tested without side effects. Check the role assignments "Application ${unverifiable.join('" and "Application ')}" in Exchange Online, e.g. with Test-ServicePrincipalAuthorization.`,
    });
  }

  const usableTools = capabilities.filter((c) => c.status !== 'denied').length;
  return {
    ok: true,
    message: `Signed in to Microsoft 365; ${reachable.length} of ${checks.length} mailboxes readable; ${usableTools} of ${capabilities.length} tools usable.`,
    steps,
    warnings,
    capabilities,
    facts,
  };
}
