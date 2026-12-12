import { Button } from '@heroui/react';
import { Server } from 'lucide-react';
import { notFound } from 'next/navigation';
import { ClientSnippets } from '@/components/client-snippets';
import { DataTable, type Column } from '@/components/data-table/data-table';
import { ProbeChecklist } from '@/components/probe-checklist';
import { WizardStepper } from '@/components/wizard-stepper';
import { AccessChip } from '@/components/ui/access-chip';
import { CodeSnippet } from '@/components/ui/code-snippet';
import { CopyButton } from '@/components/ui/copy-button';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { RiskBadge } from '@/components/ui/risk-badge';
import { DescriptionList, Panel, Section } from '@/components/ui/section';
import { StatusDot } from '@/components/ui/status-dot';
import { TlsBadge } from '@/components/ui/tls-badge';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { ConfirmDemo, GrantDemo, ReauthDemo, SchemaFormDemo, SecretDemo } from './demos';
import {
  PROBE_OK,
  PROBE_RUNNING,
  PROBE_TLS_FAILED,
  SAMPLE_CERTIFICATE,
  queryAudit,
  type AuditRow,
} from './sample-data';

export const metadata = { title: 'UI kit' };

const AUDIT_COLUMNS: Column<AuditRow>[] = [
  { id: 'time', header: 'Time (UTC)', cell: (r) => <span className="tabular-nums">{r.time}</span> },
  { id: 'user', header: 'User', cell: (r) => r.user },
  {
    id: 'tool',
    header: 'Tool',
    cell: (r) => <code className="font-mono text-xs">{r.tool}</code>,
    hideBelow: 'md',
  },
  {
    id: 'outcome',
    header: 'Outcome',
    cell: (r) => (
      <span
        className={
          r.outcome === 'ok'
            ? 'text-success'
            : r.outcome === 'denied'
              ? 'text-warning'
              : 'text-danger'
        }
      >
        {r.outcome}
      </span>
    ),
  },
  {
    id: 'id',
    header: 'ID',
    align: 'right',
    cell: (r) => <span className="text-muted tabular-nums">{r.id}</span>,
    hideBelow: 'sm',
  },
];

export default async function KitPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  // The showcase is a development tool and must not exist in production builds.
  if (process.env.NODE_ENV === 'production') notFound();

  const params = await searchParams;
  const page = queryAudit({
    q: firstParam(params, 'q'),
    outcome: firstParam(params, 'outcome'),
    cursor: firstParam(params, 'cursor'),
    limit: 6,
  });

  return (
    <div className="space-y-8">
      <PageHeader
        title="UI kit"
        description="Every reusable component with sample data. Development only; returns 404 in production."
      />

      <Section title="Page header, empty state, panels">
        <div className="space-y-5">
          <Panel>
            <PageHeader
              title="proxmox-lab"
              badge={<StatusDot status="healthy" />}
              eyebrow="Servers /"
              description="Proxmox VE · https://pve.example.test:8006"
              actions={
                <>
                  <Button variant="secondary" size="sm">
                    Edit
                  </Button>
                  <Button size="sm">Add grant</Button>
                </>
              }
              as="h2"
              className="pb-0"
            />
          </Panel>
          <EmptyState
            icon={Server}
            title="No servers yet"
            description="Create a server to expose a connector to your users."
          >
            <Button size="sm">Create server</Button>
          </EmptyState>
          <DescriptionList
            items={[
              {
                term: 'Endpoint',
                description: (
                  <code className="font-mono text-xs">
                    https://mcp.example.test/mcp/proxmox-lab
                  </code>
                ),
              },
              { term: 'Connector', description: 'Proxmox VE 9' },
              { term: 'Risk cap', description: <RiskBadge risk="write" /> },
            ]}
          />
        </div>
      </Section>

      <Section title="Badges and status">
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <RiskBadge risk="read" />
            <RiskBadge risk="write" />
            <RiskBadge risk="destructive" />
            <span className="text-sm text-muted">compact:</span>
            <RiskBadge risk="read" compact />
            <RiskBadge risk="write" compact />
            <RiskBadge risk="destructive" compact />
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <StatusDot status="healthy" />
            <StatusDot status="degraded" />
            <StatusDot status="down" label="Down since 12:04" />
            <StatusDot status="unknown" />
            <StatusDot status="disabled" />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <TlsBadge mode="insecure" />
            <AccessChip access={{ read: 0, write: 0, destructive: 0 }} />
            <AccessChip access={{ read: 19, write: 0, destructive: 0 }} />
            <AccessChip access={{ read: 19, write: 9, destructive: 0 }} />
            <AccessChip access={{ read: 19, write: 0, destructive: 1 }} />
          </div>
        </div>
      </Section>

      <Section
        title="DataTable"
        description="Server-driven: filters and the keyset cursor live in the URL. Try filtering, then Older / Newer."
      >
        <DataTable
          caption="Audit log sample"
          columns={AUDIT_COLUMNS}
          rows={page.rows}
          getRowId={(r) => r.id}
          pathname="/dev/kit"
          searchParams={params}
          filters={[
            { kind: 'search', name: 'q', label: 'User or tool', placeholder: 'alice, pve_guest…' },
            {
              kind: 'select',
              name: 'outcome',
              label: 'Outcome',
              options: [
                { value: 'ok', label: 'ok' },
                { value: 'denied', label: 'denied' },
                { value: 'error', label: 'error' },
              ],
            },
          ]}
          page={{ newer: page.newer, older: page.older }}
        />
        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-medium">Loading</p>
            <DataTable
              caption="Loading sample"
              columns={AUDIT_COLUMNS}
              rows={[]}
              getRowId={(r) => r.id}
              pathname="/dev/kit"
              searchParams={{}}
              isLoading
            />
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">Empty</p>
            <DataTable
              caption="Empty sample"
              columns={AUDIT_COLUMNS}
              rows={[]}
              getRowId={(r) => r.id}
              pathname="/dev/kit"
              searchParams={{}}
              empty={
                <EmptyState
                  title="No audit entries yet"
                  description="Tool calls appear here as soon as someone uses a server."
                />
              }
            />
          </div>
        </div>
      </Section>

      <Section
        title="Dialogs"
        description="Confirm (plain, danger with type-to-confirm) and re-authentication."
      >
        <div className="space-y-4">
          <ConfirmDemo />
          <ReauthDemo />
        </div>
      </Section>

      <Section title="Copy, code and one-time secrets">
        <div className="space-y-4">
          <div className="flex items-center gap-2 text-sm">
            <code className="font-mono">https://mcp.example.test/mcp/proxmox-lab</code>
            <CopyButton
              value="https://mcp.example.test/mcp/proxmox-lab"
              label="Copy endpoint URL"
            />
          </div>
          <CodeSnippet
            title="Terminal"
            language="bash"
            code={
              'claude mcp add --transport http demo https://mcp.example.test/mcp/demo \\\n  --header "Authorization: Bearer <YOUR_TOKEN>"'
            }
          />
          <SecretDemo />
        </div>
      </Section>

      <Section title="Client snippets" description="Copy-paste configuration per MCP client.">
        <ClientSnippets name="proxmox-lab" url="https://mcp.example.test/mcp/proxmox-lab" />
      </Section>

      <Section
        title="SchemaForm: create"
        description="Fields come from a serialisable list. TLS settings are a separate fieldset. Try Create server with empty fields."
      >
        <SchemaFormDemo mode="create" />
      </Section>

      <Section
        title="SchemaForm: edit"
        description="The stored secret shows “Set · Replace” and is never sent to the browser."
      >
        <SchemaFormDemo mode="edit" />
      </Section>

      <Section title="Connection test">
        <div className="grid gap-6 lg:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-medium">Running</p>
            <ProbeChecklist steps={PROBE_RUNNING} />
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">Certificate not trusted</p>
            <ProbeChecklist steps={PROBE_TLS_FAILED} certificate={SAMPLE_CERTIFICATE} />
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">All checks passed</p>
            <ProbeChecklist steps={PROBE_OK} />
          </div>
        </div>
      </Section>

      <Section title="Grant drawer">
        <GrantDemo />
      </Section>

      <Section title="Wizard stepper">
        <div className="space-y-6">
          <WizardStepper current="connector" />
          <WizardStepper current="configure" />
          <WizardStepper current="test" />
          <WizardStepper current="done" />
        </div>
      </Section>
    </div>
  );
}
