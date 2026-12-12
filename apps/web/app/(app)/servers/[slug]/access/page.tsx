import { Alert } from '@heroui/react';
import { ShieldCheck, User, UsersRound } from 'lucide-react';
import { notFound } from 'next/navigation';
import { DataTable, type Column } from '@/components/data-table/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { RiskBadge } from '@/components/ui/risk-badge';
import { getServices } from '@/lib/server/container';
import { requireAdmin } from '@/lib/server/session';
import { coverage, scopeText, toDateInput, type StoredScope } from '@/lib/ui/access';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import type { GrantSubject, GrantTool } from '@/lib/ui/grants';
import { AccessEditor, AddGrantButton, GrantRowActions, type GrantRow } from './access-editor';

export const metadata = { title: 'Access' };

interface TableRow extends GrantRow {
  scopeLabel: string;
  tools: { count: number; total: number };
  highest: ReturnType<typeof coverage>['highest'];
  expired: boolean;
  detail: string | null;
  disabledUser: boolean;
}

export default async function AccessPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor, user } = await requireAdmin();
  const { slug } = await params;
  const query = await searchParams;
  const services = await getServices();

  const instance = await services.instances.getInstance(actor, slug);
  if (!instance.ok || instance.value.deletedAt !== null) notFound();
  const server = instance.value;

  const [catalogue, grants, users, groups] = await Promise.all([
    services.instances.listInstanceTools(actor, server.id),
    services.grants.listGrantsForInstance(actor, server.id),
    services.users.listUsers(actor),
    services.groups.listGroups(actor),
  ]);
  if (!catalogue.ok || !grants.ok || !users.ok || !groups.ok) notFound();

  const tools: GrantTool[] = catalogue.value.map((t) => ({
    name: t.name,
    title: t.title,
    risk: t.risk,
    ...(t.description !== null && { description: t.description }),
    disabled: !t.enabled,
  }));

  const subjects: GrantSubject[] = [
    ...users.value
      .filter((u) => u.status === 'active')
      .map((u): GrantSubject => ({
        kind: 'user',
        id: u.id,
        label: u.username,
        detail: [
          u.kind === 'service' ? 'Service account' : u.role === 'admin' ? 'Admin' : 'User',
          u.id === user.id ? 'you' : null,
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    ...groups.value.map((g): GrantSubject => ({
      kind: 'group',
      id: g.id,
      label: g.name,
      detail: `${g.memberCount} ${g.memberCount === 1 ? 'member' : 'members'}`,
    })),
  ];
  const self = subjects.find((s) => s.kind === 'user' && s.id === user.id) ?? null;

  const rows: TableRow[] = grants.value.map((grant) => {
    const scope: StoredScope = grant.scope;
    const covered = coverage(tools, server.maxRisk, scope);
    const subject: GrantSubject =
      grant.subject.kind === 'user'
        ? { kind: 'user', id: grant.subject.userId, label: grant.subject.username }
        : { kind: 'group', id: grant.subject.groupId, label: grant.subject.name };
    return {
      id: grant.id,
      subject,
      scope,
      expiresOn: grant.expiresAt ? toDateInput(grant.expiresAt) : null,
      scopeLabel: scopeText(scope),
      tools: { count: covered.count, total: covered.total },
      highest: covered.highest,
      expired: grant.expired,
      detail:
        grant.subject.kind === 'group'
          ? `${grant.subject.memberCount} ${grant.subject.memberCount === 1 ? 'member' : 'members'}`
          : null,
      disabledUser: grant.subject.kind === 'user' && grant.subject.status === 'disabled',
    };
  });

  const columns: Column<TableRow>[] = [
    {
      id: 'subject',
      header: 'User or group',
      cell: (row) => {
        const Icon = row.subject.kind === 'user' ? User : UsersRound;
        return (
          <div className="flex items-center gap-2">
            <Icon className="size-4 shrink-0 text-muted" aria-hidden />
            <div className="min-w-0">
              <p className="truncate font-medium text-foreground">{row.subject.label}</p>
              {row.detail ? <p className="text-xs text-muted">{row.detail}</p> : null}
              {row.disabledUser ? <p className="text-xs text-warning">Account disabled</p> : null}
            </div>
          </div>
        );
      },
    },
    {
      id: 'scope',
      header: 'Scope',
      cell: (row) =>
        row.scope.kind === 'tool' ? (
          <span>
            Tool <code className="font-mono text-xs">{row.scope.toolName}</code>
          </span>
        ) : (
          row.scopeLabel
        ),
    },
    {
      id: 'tools',
      header: 'Tools',
      hideBelow: 'sm',
      cell: (row) => (
        <span className="tabular-nums">
          {row.tools.count} <span className="text-muted">of {row.tools.total}</span>
        </span>
      ),
    },
    {
      id: 'risk',
      header: 'Highest risk',
      hideBelow: 'sm',
      cell: (row) =>
        row.highest ? <RiskBadge risk={row.highest} /> : <span className="text-muted">None</span>,
    },
    {
      id: 'expires',
      header: 'Expires',
      hideBelow: 'md',
      cell: (row) =>
        row.expiresOn === null ? (
          <span className="text-muted">Never</span>
        ) : (
          <span className={row.expired ? 'text-danger' : undefined}>
            <span className="tabular-nums">{row.expiresOn}</span>
            {row.expired ? ' · expired' : ''}
          </span>
        ),
    },
    {
      id: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      cell: (row) => (
        <GrantRowActions
          grantId={row.id}
          label={`${row.subject.label}, ${row.scopeLabel.toLowerCase()}`}
        />
      ),
    },
  ];

  const selfOnly = firstParam(query, 'self') === '1';

  return (
    <AccessEditor
      instanceId={server.id}
      serverSlug={server.slug}
      serverName={server.displayName}
      subjects={subjects}
      tools={tools}
      grants={rows.map(({ id, subject, scope, expiresOn }) => ({ id, subject, scope, expiresOn }))}
      self={self}
      startOpen={firstParam(query, 'new') === '1'}
      startWithSelf={selfOnly}
    >
      <div className="space-y-4">
        <PageHeader
          as="h2"
          className="pb-0"
          title="Access"
          description="Who may use this server and which of its tools. Grants add up; a user gets everything their own grants and their groups' grants allow."
          actions={<AddGrantButton />}
        />

        {rows.length === 0 ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>Nobody can use this server yet</Alert.Title>
              <Alert.Description>
                Access is denied by default. Add a grant for a user or a group to let them connect.
                Admin rights cover the dashboard only; to use this server yourself, grant it to
                yourself.
              </Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}

        <DataTable
          caption={`Grants on ${server.displayName}`}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          pathname={`/servers/${server.slug}/access`}
          searchParams={{}}
          empty={
            <EmptyState
              icon={ShieldCheck}
              title="No grants"
              description="Use “Add grant” to give a user or group access to this server."
            />
          }
        />
      </div>
    </AccessEditor>
  );
}
