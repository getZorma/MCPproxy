import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { PageHeader } from '@/components/ui/page-header';
import { DescriptionList, Section } from '@/components/ui/section';
import { cn } from '@/components/ui/cn';
import { getDeploymentInfo } from '@/lib/server/deployment';
import { getServices } from '@/lib/server/container';
import { requireAdmin } from '@/lib/server/session';
import { peekUpdateOverview } from '@/lib/server/updates';
import { diagnoseProxy, type CheckStatus } from '@/lib/ui/proxy-diagnostics';
import { settingsToForm } from '@/lib/ui/settings-fields';
import { SettingsForm } from './settings-form';
import { UserInstancesForm } from './user-instances-form';
import { perUserRange, userInstancesToForm } from './user-instances-parse';
import { UpdatesSection } from './updates-section';

export const metadata: Metadata = { title: 'Settings' };

const STATUS: Record<CheckStatus, { label: string; icon: typeof Info; tone: string }> = {
  ok: { label: 'OK', icon: CircleCheck, tone: 'text-success' },
  warning: { label: 'Check', icon: TriangleAlert, tone: 'text-warning' },
  problem: { label: 'Problem', icon: CircleAlert, tone: 'text-danger' },
  info: { label: 'Info', icon: Info, tone: 'text-muted' },
};

export default async function SettingsPage() {
  await requireAdmin();
  const services = await getServices();
  const [settings, deployment, requestHeaders, updates] = await Promise.all([
    services.settings.getAll(),
    getDeploymentInfo(),
    headers(),
    peekUpdateOverview(),
  ]);
  const checks = diagnoseProxy({
    headers: requestHeaders,
    publicBaseUrl: services.config.publicBaseUrl,
    trustedProxyHops: services.config.trustedProxyHops,
  });
  const attention = checks.filter((c) => c.status === 'problem' || c.status === 'warning').length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Limits that apply to the whole gateway. Every change is recorded in the audit log."
      />

      <Section
        title="Sessions, tokens and retention"
        description="Stored in the database; changes apply without a restart."
      >
        <SettingsForm initial={settingsToForm(settings)} />
      </Section>

      <UpdatesSection initial={updates} />

      <Section
        title="User-owned servers"
        description="Whether people may add MCP servers of their own. Those servers belong to their owner alone: they never show up here or anywhere else in the administration."
      >
        <UserInstancesForm initial={userInstancesToForm(settings)} range={perUserRange()} />
      </Section>

      <Section
        title="Deployment"
        description="Read-only. These come from the server’s environment and are changed there."
      >
        <DescriptionList
          items={[
            {
              term: 'Public base URL',
              description: <span className="font-mono text-xs">{deployment.publicBaseUrl}</span>,
            },
            {
              term: 'Version',
              description: deployment.version ?? <span className="text-muted">not provided</span>,
            },
            {
              term: 'Commit',
              description: deployment.commit ? (
                <span className="font-mono text-xs">{deployment.commit}</span>
              ) : (
                <span className="text-muted">not provided</span>
              ),
            },
            {
              term: 'Database schema',
              description: (
                <span className="inline-flex flex-wrap items-center gap-x-2">
                  <span className={deployment.schema.current ? 'text-success' : 'text-danger'}>
                    {deployment.schema.current ? 'Up to date' : 'Migrations pending'}
                  </span>
                  <span className="font-mono text-xs text-muted">
                    {deployment.schema.latestMigration}
                  </span>
                </span>
              ),
            },
          ]}
        />
      </Section>

      <Section
        title="Proxy diagnostics"
        description="What this app derives from the request that loaded this page. Open the page through your normal public address to check your reverse proxy."
        actions={
          <span
            className={cn('text-sm font-medium', attention > 0 ? 'text-warning' : 'text-success')}
          >
            {attention > 0
              ? `${attention} thing${attention === 1 ? '' : 's'} to check`
              : 'Nothing to flag'}
          </span>
        }
      >
        <ul className="divide-y divide-separator">
          {checks.map((check) => {
            const status = STATUS[check.status];
            const Icon = status.icon;
            return (
              <li
                key={check.id}
                className="grid gap-1 py-3 first:pt-0 last:pb-0 sm:grid-cols-[14rem_1fr]"
              >
                <div className="text-sm text-muted">{check.label}</div>
                <div className="min-w-0 space-y-1">
                  <div className="flex items-start gap-2">
                    <Icon className={cn('mt-0.5 size-4 shrink-0', status.tone)} aria-hidden />
                    <span className="sr-only">{status.label}: </span>
                    <span className="min-w-0 font-mono text-xs break-words text-foreground">
                      {check.value}
                    </span>
                  </div>
                  {check.hint ? <p className="text-sm text-muted">{check.hint}</p> : null}
                </div>
              </li>
            );
          })}
        </ul>
      </Section>
    </div>
  );
}
