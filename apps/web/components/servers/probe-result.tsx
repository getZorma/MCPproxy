import { Alert } from '@heroui/react';
import { ProbeChecklist } from '@/components/probe-checklist';
import type { ProbeView } from '@/lib/ui/probe';
import { cn } from '@/components/ui/cn';

export interface ProbeResultProps {
  view: ProbeView;
  /** Show the per-tool capability list (the tools tab shows its own, per row). */
  showCapabilities?: boolean;
  className?: string;
}

/** The outcome of a connection test: checklist, certificate details, facts and warnings. */
export function ProbeResult({ view, showCapabilities = true, className }: ProbeResultProps) {
  const denied = view.capabilities.filter((c) => c.status !== 'allowed');
  return (
    <div className={cn('space-y-4', className)}>
      <ProbeChecklist
        steps={view.steps}
        {...(view.certificate ? { certificate: view.certificate } : {})}
      />

      <p
        role="status"
        className={cn('text-sm', view.ok ? 'text-success' : 'text-danger')}
        data-testid="probe-summary"
      >
        {view.ok ? view.message : 'The connection test failed.'}
      </p>

      {view.facts.length > 0 ? (
        <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
          {view.facts.map((fact) => (
            <div key={fact.label} className="contents">
              <dt className="text-muted">{fact.label}</dt>
              <dd className="text-foreground">{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {view.warnings.map((warning) =>
        warning.code === 'authorization_pending' ? (
          // Not a problem: an OAuth server can only be signed in to once it exists.
          <Alert key={warning.code} status="accent">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>Authorization comes next</Alert.Title>
              <Alert.Description>{warning.message}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : (
          <Alert key={warning.code} status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{warning.message}</Alert.Description>
            </Alert.Content>
          </Alert>
        ),
      )}

      {showCapabilities && denied.length > 0 ? (
        <details className="rounded-lg border border-border px-3 py-2 text-sm">
          <summary className="cursor-pointer font-medium">
            {denied.length} of {view.capabilities.length} tools are limited by the token&apos;s
            privileges
          </summary>
          <ul className="mt-2 space-y-1">
            {denied.map((capability) => (
              <li key={capability.tool}>
                <code className="font-mono text-xs">{capability.tool}</code>{' '}
                <span className="text-muted">
                  {capability.status === 'partial' ? 'partly allowed' : 'not allowed'}
                  {capability.missing.length > 0
                    ? `, missing ${capability.missing.join(', ')}`
                    : ''}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
