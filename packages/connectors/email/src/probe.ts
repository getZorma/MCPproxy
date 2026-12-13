import { inspectPeerCertificate } from '@zorma/connector-sdk';
import type {
  ObservedCertificate,
  ProbeFailureKind,
  ProbeResult,
  ProbeStep,
  ProbeWarning,
} from '@zorma/connector-sdk';
import { capabilityMatrix } from './capabilities.ts';
import type { EmailClient, ImapInfo, SpecialUse } from './client.ts';
import { ADDRESS_RE } from './config.ts';
import { toEmailError } from './errors.ts';
import type { EmailError } from './errors.ts';
import type { SmtpVerifyResult } from './smtp.ts';
import { certificateText } from './tls.ts';

function kindOf(err: EmailError): ProbeFailureKind {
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

/** Codes that mean the connection (TCP, TLS, greeting) failed, before any login attempt. */
const CONNECT_FAILURES = new Set(['tls_error', 'unavailable', 'timeout', 'cancelled']);

/**
 * Connection test: `imap_connect` (TCP + TLS) → `imap_login` → `imap_folders` (list; INBOX must
 * exist), then with SMTP configured `smtp_connect` (TCP + TLS + EHLO) → `smtp_login` (AUTH, then
 * QUIT: no mail is sent). Nothing in the mailbox is changed.
 */
export async function probe(
  client: EmailClient,
  signal: AbortSignal,
  toolNames: string[],
): Promise<ProbeResult> {
  const steps: ProbeStep[] = [];
  const warnings: ProbeWarning[] = [];
  const facts: Record<string, string | number | boolean | null> = {};
  const skip = (...names: string[]) => {
    for (const name of names) steps.push({ name, status: 'skipped' });
  };
  const config = client.config;

  async function tlsCertificate(
    err: EmailError,
    host: string,
    port: number,
    security: string,
  ): Promise<ObservedCertificate | undefined> {
    if (err.code !== 'tls_error') return undefined;
    if (err.certificate) return err.certificate;
    // A handshake that failed before a certificate was judged (protocol error): read it from a
    // separate connection where that is possible without protocol code (implicit TLS only).
    if (security !== 'tls') return undefined;
    const target = `https://${host.includes(':') ? `[${host}]` : host}:${port}/`;
    return (
      await inspectPeerCertificate(target, { signal, timeoutMs: 5_000 }).catch(() => undefined)
    )?.certificate;
  }

  function failure(
    err: EmailError,
    certificate: ObservedCertificate | undefined,
    prefix = '',
  ): ProbeResult {
    const message =
      err.code === 'tls_error' && certificate
        ? `${prefix}${err.message} Presented certificate: ${certificateText(certificate)}.`
        : `${prefix}${err.message}`;
    return {
      ok: false,
      kind: kindOf(err),
      message,
      ...(certificate
        ? { observedFingerprintSha256: certificate.fingerprintSha256, certificate }
        : {}),
      steps,
      ...(Object.keys(facts).length ? { facts } : {}),
    };
  }

  // IMAP connect + login run as one imapflow connect(); the error tells which part failed.
  const started = Date.now();
  let info: ImapInfo;
  try {
    info = await client.imapInfo({ signal });
    const ms = Date.now() - started;
    steps.push({ name: 'imap_connect', status: 'ok', durationMs: ms });
    steps.push({ name: 'imap_login', status: 'ok', message: `Logged in as ${config.username}` });
  } catch (raw) {
    const err = toEmailError(raw);
    const ms = Date.now() - started;
    if (CONNECT_FAILURES.has(err.code)) {
      steps.push({ name: 'imap_connect', status: 'failed', durationMs: ms, message: err.message });
      skip('imap_login');
    } else {
      steps.push({ name: 'imap_connect', status: 'ok' });
      steps.push({ name: 'imap_login', status: 'failed', durationMs: ms, message: err.message });
    }
    skip('imap_folders', 'smtp_connect', 'smtp_login');
    const cert = await tlsCertificate(err, config.imapHost, config.imapPort, config.imapSecurity);
    return failure(err, cert);
  }
  facts.imap_host = config.imapHost;
  facts.imap_move = info.move;
  facts.imap_uidplus = info.uidplus;
  facts.imap_special_use = info.special_use;

  // Folders
  const foldersStarted = Date.now();
  let folderCount: number;
  const special: Partial<Record<SpecialUse, string>> = {};
  try {
    const folders = await client.listFolders({ signal });
    folderCount = folders.length;
    facts.folders = folderCount;
    const inbox = folders.find((f) => f.path.toUpperCase() === 'INBOX');
    if (!inbox) {
      steps.push({
        name: 'imap_folders',
        status: 'failed',
        durationMs: Date.now() - foldersStarted,
        message: 'The mailbox has no INBOX.',
      });
      skip('smtp_connect', 'smtp_login');
      return {
        ok: false,
        kind: 'unexpected',
        message: `Logged in to ${config.imapHost}, but the mailbox has no INBOX.`,
        steps,
        facts,
      };
    }
    const status = await client.folderStatus(inbox.path, { signal });
    facts.inbox_messages = status.messages;
    for (const use of ['sent', 'drafts', 'trash'] as const) {
      try {
        const path = await client.specialFolder(use, { signal });
        if (path !== undefined) special[use] = path;
      } catch (raw) {
        const err = toEmailError(raw);
        if (err.code !== 'failed_precondition') throw err;
        warnings.push({ code: `${use}_folder_missing`, message: err.message });
      }
    }
    facts.sent_folder = special.sent ?? null;
    facts.drafts_folder = special.drafts ?? null;
    facts.trash_folder = special.trash ?? null;
    steps.push({
      name: 'imap_folders',
      status: 'ok',
      durationMs: Date.now() - foldersStarted,
      message: `${folderCount} folders`,
    });
  } catch (raw) {
    const err = toEmailError(raw);
    steps.push({
      name: 'imap_folders',
      status: 'failed',
      durationMs: Date.now() - foldersStarted,
      message: err.message,
    });
    skip('smtp_connect', 'smtp_login');
    return failure(err, undefined);
  }

  // SMTP
  facts.smtp_configured = client.sendingConfigured;
  let smtp: SmtpVerifyResult | undefined;
  if (!client.sendingConfigured) {
    skip('smtp_connect', 'smtp_login');
    warnings.push({
      code: 'smtp_not_configured',
      message:
        'No SMTP server is configured: the send, reply and forward tools are not available. Drafts can still be saved.',
    });
  } else {
    const smtpStarted = Date.now();
    try {
      smtp = await client.verifySmtp({ signal });
      steps.push({ name: 'smtp_connect', status: 'ok', durationMs: Date.now() - smtpStarted });
      steps.push({ name: 'smtp_login', status: 'ok', message: `Logged in as ${config.username}` });
      facts.smtp_size_limit = smtp.size_limit ?? null;
    } catch (raw) {
      const err = toEmailError(raw);
      const ms = Date.now() - smtpStarted;
      if (err.code === 'unauthenticated') {
        steps.push({ name: 'smtp_connect', status: 'ok' });
        steps.push({ name: 'smtp_login', status: 'failed', durationMs: ms, message: err.message });
      } else {
        steps.push({
          name: 'smtp_connect',
          status: 'failed',
          durationMs: ms,
          message: err.message,
        });
        skip('smtp_login');
      }
      const smtpHost = config.smtpHost!;
      const cert = await tlsCertificate(err, smtpHost, config.smtpPort, config.smtpSecurity);
      if (
        client.tls.mode === 'pinned' &&
        err.code === 'tls_error' &&
        (err.details?.reason === 'PIN_MISMATCH' ||
          (cert && cert.fingerprintSha256 !== client.tls.fingerprintSha256))
      ) {
        return {
          ok: false,
          kind: 'tls',
          message: `SMTP: The SMTP server ${smtpHost} presents a different certificate than the pinned one (${cert ? certificateText(cert) : 'certificate unknown'}). One pin covers both servers; when IMAP and SMTP use different certificates, use "custom CA" or system trust instead of pinning.`,
          ...(cert ? { observedFingerprintSha256: cert.fingerprintSha256, certificate: cert } : {}),
          steps,
          facts,
        };
      }
      return failure(err, cert, 'SMTP: ');
    }
  }

  // Warnings
  const certificate = client.observedCertificate('imap');
  if (client.tls.mode === 'insecure') {
    warnings.push({
      code: 'tls_insecure',
      message: `TLS verification is disabled for this instance. Consider "pinned" mode with the presented certificate: ${certificate ? certificateText(certificate) : 'unknown'}.`,
    });
  }
  if (config.saveSentCopy && client.sendingConfigured && !special.sent) {
    warnings.push({
      code: 'no_sent_folder',
      message:
        'No Sent folder was found, so copies of sent messages cannot be stored. Set "Sent folder" or switch off "Save sent messages".',
    });
  }
  if (!special.drafts) {
    warnings.push({
      code: 'no_drafts_folder',
      message: 'No Drafts folder was found: email_draft_save cannot run. Set "Drafts folder".',
    });
  }
  if (!info.uidplus) {
    warnings.push({
      code: 'no_uidplus',
      message:
        'The IMAP server does not support UIDPLUS: deleting (and moving without MOVE) is refused in folders that hold other messages already marked as deleted.',
    });
  }
  // Sending is irreversible and reaches third parties; an admin should consciously decide that an
  // assistant may write to anyone.
  if (client.sendingConfigured && !client.allowedRecipients) {
    warnings.push({
      code: 'recipients_unrestricted',
      message:
        'Messages can be sent to any recipient. Set "Allowed recipients" to restrict sending to known domains or addresses.',
    });
  }
  if (
    ADDRESS_RE.test(config.username) &&
    config.username.toLowerCase() !== config.fromAddress.toLowerCase()
  ) {
    warnings.push({
      code: 'from_differs_from_username',
      message: `The from address ${config.fromAddress} differs from the login ${config.username}; some servers rewrite or refuse such messages.`,
    });
  }

  const capabilities = capabilityMatrix(
    {
      imap: true,
      smtp: smtp !== undefined,
      draftsFolder: special.drafts !== undefined,
      uidplus: info.uidplus,
      move: info.move,
    },
    toolNames,
  );
  const usable = capabilities.filter((c) => c.status !== 'denied').length;
  const version =
    info.server_name !== undefined
      ? `${info.server_name}${info.server_version ? ` ${info.server_version}` : ''}`
      : undefined;
  return {
    ok: true,
    ...(version ? { version } : {}),
    message: `Connected to ${config.imapHost} as ${config.username} (${folderCount} folders); ${
      smtp ? 'SMTP submission ready' : 'sending disabled (no SMTP server)'
    }; ${usable} of ${capabilities.length} tools usable.`,
    steps,
    warnings,
    capabilities,
    facts,
    ...(certificate ? { certificate } : {}),
  };
}
