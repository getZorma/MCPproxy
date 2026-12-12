import type { ProbeResult } from '@zorma/connector-sdk';
import type { ProbeCertificate, ProbeStep, ProbeStepId } from '@/components/probe-checklist';

/** Serializable outcome of a connection test, ready for `ProbeChecklist` and the result panels. */
export interface ProbeView {
  ok: boolean;
  /** One-sentence summary (success) or failure reason. Never contains secrets. */
  message: string;
  version?: string;
  steps: ProbeStep[];
  /** Certificate the server presented; set when the TLS step failed. */
  certificate?: ProbeCertificate;
  /** Lowercase hex SHA-256 of that certificate, when known. */
  observedFingerprintSha256?: string;
  /** True when the failure is a certificate problem. */
  tlsFailure: boolean;
  warnings: { code: string; message: string }[];
  facts: { label: string; value: string }[];
  capabilities: {
    tool: string;
    status: 'allowed' | 'partial' | 'denied';
    missing: string[];
  }[];
}

type Cell = 'ok' | 'failed' | 'skipped';
const ORDER: ProbeStepId[] = ['dns_tcp', 'tls', 'auth', 'privileges', 'version'];

/** Row statuses (dns_tcp, tls, auth, privileges, version) for each way a test can end. */
function failureRows(result: Extract<ProbeResult, { ok: false }>): Cell[] {
  const failedStep = result.steps?.find((s) => s.status === 'failed')?.name;
  switch (result.kind) {
    case 'network':
    case 'timeout':
      return ['failed', 'skipped', 'skipped', 'skipped', 'skipped'];
    case 'tls':
      return ['ok', 'failed', 'skipped', 'skipped', 'skipped'];
    case 'auth':
      return failedStep === 'permissions'
        ? ['ok', 'ok', 'ok', 'failed', 'skipped']
        : ['ok', 'ok', 'failed', 'skipped', 'skipped'];
    default:
      return failedStep === 'permissions'
        ? ['ok', 'ok', 'ok', 'failed', 'skipped']
        : ['ok', 'ok', 'skipped', 'skipped', 'failed'];
  }
}

function humanizeKey(key: string): string {
  const text = key.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Turns a connector's `ProbeResult` into the rows and panels the dashboard shows. */
export function toProbeView(result: ProbeResult): ProbeView {
  const cells: Cell[] = result.ok ? ['ok', 'ok', 'ok', 'ok', 'ok'] : failureRows(result);
  // The version step runs first; when it passed, the row shows it even if a later step failed.
  const versionKnown = result.steps?.some((s) => s.name === 'version' && s.status === 'ok');
  if (versionKnown) cells[4] = 'ok';

  const warnings = (result.warnings ?? []).map(({ code, message }) => ({ code, message }));
  const capabilities = (result.capabilities ?? []).map((c) => ({
    tool: c.tool,
    status: c.status,
    missing: c.missing ?? [],
  }));
  const insecure = warnings.some((w) => w.code === 'tls_insecure');
  const usable = capabilities.filter((c) => c.status !== 'denied').length;

  const okMessage: Record<ProbeStepId, string> = {
    dns_tcp: 'Connected',
    tls: insecure
      ? 'Not verified (insecure mode)'
      : result.certificate
        ? `Certificate accepted, valid until ${result.certificate.validTo.slice(0, 10)}`
        : 'Certificate accepted',
    auth: 'Credentials accepted',
    privileges:
      capabilities.length > 0
        ? `The token can use ${usable} of ${capabilities.length} tools`
        : 'Privileges checked',
    version: result.ok && result.version ? `Version ${result.version}` : 'Version read',
  };

  // The certificate details get their own panel; do not repeat them in the row.
  const failureMessage = result.ok
    ? undefined
    : result.message.replace(/\s*Presented certificate:[\s\S]*$/, '');
  const steps: ProbeStep[] = ORDER.map((id, index) => {
    const status = cells[index]!;
    const message =
      status === 'ok' ? okMessage[id] : status === 'failed' ? failureMessage : undefined;
    return message === undefined ? { id, status } : { id, status, message };
  });

  const facts = Object.entries(result.facts ?? {})
    .filter(([, value]) => value !== null)
    .map(([key, value]) => ({
      label: humanizeKey(key),
      value: typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value),
    }));

  const view: ProbeView = {
    ok: result.ok,
    message: failureMessage ?? result.message ?? 'Connection test passed',
    steps,
    tlsFailure: !result.ok && result.kind === 'tls',
    warnings,
    facts,
    capabilities,
  };
  if (result.ok && result.version) view.version = result.version;
  if (!result.ok && result.observedFingerprintSha256) {
    view.observedFingerprintSha256 = result.observedFingerprintSha256;
  }
  if (!result.ok && result.kind === 'tls' && result.certificate) {
    view.certificate = {
      issuer: result.certificate.issuer,
      subject: result.certificate.subject,
      fingerprintSha256: result.certificate.fingerprintSha256,
      validTo: result.certificate.validTo.slice(0, 10),
    };
    view.observedFingerprintSha256 ??= result.certificate.fingerprintSha256;
  }
  return view;
}
