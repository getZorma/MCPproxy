import type { GrantDto, GroupMemberDto } from '@zorma/core';
import { ChevronLeft, ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { DataTable, type Column } from '@/components/data-table/data-table';
import { DeleteGroup, EditGroupForm } from '@/components/identity/group-forms';
import { MembershipDialog } from '@/components/identity/membership-dialog';
import { RemoveMemberButton } from '@/components/identity/remove-member-button';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { RiskBadge } from '@/components/ui/risk-badge';
import { Section } from '@/components/ui/section';
import { StatusDot } from '@/components/ui/status-dot';
import { getServices } from '@/lib/server/container';
import { pageValue } from '@/lib/server/identity-admin';
import { requireAdmin } from '@/lib/server/session';
import { formatTimestamp, scopeDescription } from '@/lib/ui/identity';
import type { SearchParams } from '@/lib/ui/search-params';

export const metadata = { title: 'Group' };

export default async function GroupPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireAdmin();
  const { id } = await params;
  const query = await searchParams;
  const services = await getServices();

  const group = pageValue(await services.groups.getGroup(actor, id));
  const [userList, grantList] = await Promise.all([
    services.users.listUsers(actor),
    services.grants.listGrantsForSubject(actor, { kind: 'group', groupId: group.id }),
  ]);
  const memberIds = new Set<string>(group.members.map((m) => m.userId));
  const candidates = pageValue(userList).filter((u) => !memberIds.has(u.id));
  const grants = pageValue(grantList);
  const pathname = `/groups/${group.id}`;

  const memberColumns: Column<GroupMemberDto>[] = [
    {
      id: 'username',
      header: 'User',
      cell: (member) => (
        <Link
          href={`/users/${member.userId}`}
          className="font-medium underline-offset-2 hover:underline focus-visible:underline"
        >
          {member.username}
        </Link>
      ),
    },
    {
      id: 'status',
      header: 'Status',
      cell: (member) => (
        <StatusDot
          status={member.status === 'active' ? 'healthy' : 'disabled'}
          label={member.status === 'active' ? 'Active' : 'Disabled'}
        />
      ),
    },
    {
      id: 'added',
      header: 'Added',
      hideBelow: 'sm',
      cell: (member) => (
        <span className="whitespace-nowrap">{formatTimestamp(member.addedAt)}</span>
      ),
    },
    {
      id: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      cell: (member) => (
        <RemoveMemberButton
          groupId={group.id}
          userId={member.userId}
          groupName={group.name}
          username={member.username}
        />
      ),
    },
  ];

  const grantColumns: Column<GrantDto>[] = [
    {
      id: 'server',
      header: 'Server',
      cell: (grant) => (
        <div className="min-w-0">
          <Link
            href={`/servers/${grant.instanceSlug}/access`}
            className="inline-flex items-center gap-1 font-medium underline-offset-2 hover:underline focus-visible:underline"
          >
            {grant.instanceName}
            <ExternalLink className="size-3.5 text-muted" aria-hidden />
            <span className="sr-only">: manage access</span>
          </Link>
          <code className="block font-mono text-xs text-muted">{grant.instanceSlug}</code>
        </div>
      ),
    },
    {
      id: 'scope',
      header: 'Grant',
      cell: (grant) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          {scopeDescription(grant.scope)}
          {grant.scope.kind === 'risk' ? <RiskBadge risk={grant.scope.maxRisk} compact /> : null}
        </span>
      ),
    },
    {
      id: 'expires',
      header: 'Expires',
      hideBelow: 'sm',
      cell: (grant) =>
        grant.expired ? (
          <span className="text-warning">Expired {formatTimestamp(grant.expiresAt)}</span>
        ) : (
          formatTimestamp(grant.expiresAt, 'Never')
        ),
    },
  ];

  const summary = {
    id: group.id,
    name: group.name,
    description: group.description,
    memberCount: group.memberCount,
    grantCount: group.grantCount,
  };

  return (
    <div className="space-y-6">
      <PageHeader
        className="pb-0"
        eyebrow={
          <Link href="/groups" className="inline-flex items-center gap-1 hover:underline">
            <ChevronLeft className="size-4" aria-hidden />
            Groups
          </Link>
        }
        title={group.name}
        description={group.description ?? undefined}
        badge={
          <span className="text-sm text-muted">
            {group.memberCount} member{group.memberCount === 1 ? '' : 's'} · {group.grantCount}{' '}
            grant
            {group.grantCount === 1 ? '' : 's'}
          </span>
        }
      />

      <Section
        title="Members"
        description="Members get the access of every grant of this group."
        actions={
          <MembershipDialog
            groupId={group.id}
            groupName={group.name}
            options={candidates.map((u) => ({
              id: u.id,
              label: u.username,
              detail: [
                u.kind === 'service' ? 'Service account' : null,
                u.status === 'disabled' ? 'Disabled' : null,
                u.email,
              ]
                .filter(Boolean)
                .join(' · '),
            }))}
          />
        }
      >
        <DataTable
          caption={`Members of ${group.name}`}
          columns={memberColumns}
          rows={group.members}
          getRowId={(member) => member.userId}
          pathname={pathname}
          searchParams={query}
          empty={
            <EmptyState
              title="No members"
              description="Add users to give them this group's access."
            />
          }
        />
      </Section>

      <Section
        title="Grants"
        description="What this group may use, across all servers. Grants are managed on each server's access page."
      >
        <DataTable
          caption={`Grants of ${group.name}`}
          columns={grantColumns}
          rows={grants}
          getRowId={(grant) => grant.id}
          pathname={pathname}
          searchParams={query}
          empty={
            <EmptyState
              title="No grants"
              description="This group gives no access yet. Open a server's access page to grant it."
            />
          }
        />
      </Section>

      <Section title="Details">
        <EditGroupForm group={summary} />
      </Section>

      <Section title="Delete group" tone="danger">
        <DeleteGroup group={summary} />
      </Section>
    </div>
  );
}
