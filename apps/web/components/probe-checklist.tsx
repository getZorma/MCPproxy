import { CircleCheck, CircleDashed, CircleX, LoaderCircle, MinusCircle } from 'lucide-react';
import { formatFingerprint } from '@/lib/ui/tls';
import { CopyButton } from './ui/copy-button';
import { cn } from './ui/cn';

export type ProbeStepId = 'dns_tcp' | 'tls' | 'auth' | 'privileges' | 'version';
export type ProbeStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped';

export interface ProbeStep {
  id: ProbeStepId;
  status: ProbeStatus;
  /** Result text, e.g. "Resolved to 10.0.0.5, connected in 12 ms" or the failure reason. */
  message?: string;
}

export interface ProbeCertificate {
  issuer: string;
  subject?: string;
  fingerprintSha256: string;
  validTo?: string;
}

export interface ProbeChecklistProps {
  steps: ProbeStep[];
  /** Present when the TLS step failed on a certificate problem. */
  certificate?: ProbeCertificate;
  className?: string;
}

const LABEL: Record<ProbeStepId, string> = {
  dns_tcp: 'DNS and TCP connection',
  tls: 'TLS certificate',
  auth: 'Authentication',
  privileges: 'Privileges',
  version: 'Server version',
};

const STATUS_TEXT: Record<ProbeStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  ok: 'Passed',
  failed: 'Failed',
  skipped: 'Skipped',
};

function StatusIcon({ status }: { status: ProbeStatus }) {
  const common = 'size-5 shrink-0';
  switch (status) {
    case 'ok':
      return <CircleCheck className={cn(common, 'text-success')} aria-hidden />;
    case 'failed':
      return <CircleX className={cn(common, 'text-danger')} aria-hidden />;
    case 'running':
      return (
        <LoaderCircle
          className={cn(common, 'animate-spin text-accent motion-reduce:animate-none')}
          aria-hidden
        />
      );
    case 'skipped':
      return <MinusCircle className={cn(common, 'text-muted')} aria-hidden />;
    default:
      return <CircleDashed className={cn(common, 'text-muted')} aria-hidden />;
  }
}

/** Connection-test progress: one row per step, plus the certificate details on a TLS failure. */
export function ProbeChecklist({ steps, certificate, className }: ProbeChecklistProps) {
  const tlsFailed = steps.some((s) => s.id === 'tls' && s.status === 'failed');
  return (
    <div className={cn('space-y-3', className)}>
      <ol
        aria-label="Connection test"
        className="divide-y divide-separator rounded-xl border border-border bg-surface"
      >
        {steps.map((step) => (
          <li key={step.id} className="flex items-start gap-3 px-4 py-3">
            <StatusIcon status={step.status} />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {LABEL[step.id]}
                <span className="sr-only">: {STATUS_TEXT[step.status]}</span>
              </p>
              {step.message ? (
                <p
                  className={cn(
                    'text-sm break-words',
                    step.status === 'failed' ? 'text-danger' : 'text-muted',
                  )}
                >
                  {step.message}
                </p>
              ) : null}
            </div>
            <span
              aria-hidden
              className={cn(
                'text-xs',
                step.status === 'failed'
                  ? 'text-danger'
                  : step.status === 'ok'
                    ? 'text-success'
                    : 'text-muted',
              )}
            >
              {STATUS_TEXT[step.status]}
            </span>
          </li>
        ))}
      </ol>

      {tlsFailed && certificate ? (
        <div className="rounded-xl border border-warning/40 bg-warning-soft p-4 text-sm text-warning-soft-foreground">
          <p className="font-medium">
            The server presented a certificate the gateway does not trust.
          </p>
          <p className="mt-1">
            Compare the fingerprint with the one shown on the server itself. If it matches, choose a
            custom CA or pin this certificate.
          </p>
          <dl className="mt-3 grid gap-x-4 gap-y-2 sm:grid-cols-[max-content_1fr]">
            <dt className="font-medium">Issuer</dt>
            <dd className="break-words">{certificate.issuer}</dd>
            {certificate.subject ? (
              <>
                <dt className="font-medium">Subject</dt>
                <dd className="break-words">{certificate.subject}</dd>
              </>
            ) : null}
            {certificate.validTo ? (
              <>
                <dt className="font-medium">Valid until</dt>
                <dd>{certificate.validTo}</dd>
              </>
            ) : null}
            <dt className="font-medium">SHA-256</dt>
            <dd className="flex items-start gap-1">
              <code className="min-w-0 flex-1 font-mono text-xs break-all">
                {formatFingerprint(certificate.fingerprintSha256)}
              </code>
              <CopyButton
                value={formatFingerprint(certificate.fingerprintSha256)}
                label="Copy fingerprint"
              />
            </dd>
          </dl>
        </div>
      ) : null}
    </div>
  );
}
