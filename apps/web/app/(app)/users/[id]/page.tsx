import type { TokenInfo } from '@zorma/auth';
import type { UserId } from '@zorma/shared';
import { ChevronLeft } from 'lucide-react';
import Link from 'next/link';
import { DataTable, type Column } from '@/components/data-table/data-table';
import { AccountActions, DeleteUser, EmailForm } from '@/components/identity/account-actions';
import { EffectiveAccess } from '@/components/identity/effective-access';
import { MembershipDialog } from '@/components/identity/membership-dialog';
import { RemoveMemberButton } from '@/components/identity/remove-member-button';
import { ServiceTokenButton } from '@/components/identity/service-token-button';
import { TokenRevokeButton } from '@/components/identity/token-revoke-button';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { DescriptionList, Section } from '@/components/ui/section';
import { StatusDot } from '@/components/ui/status-dot';
import { getServices } from '@/lib/server/container';
import { groupIdsOfUser, pageValue } from '@/lib/server/identity-admin';
import { loadPassthroughTypes } from '@/lib/server/server-pages';
import { requireAdmin } from '@/lib/server/session';
import { formatTimestamp } from '@/lib/ui/identity';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { blockedPassthroughNames } from '@/lib/ui/token-reach';
import { expiryChoice } from '@/lib/ui/token-time';

export const metadata = { title: 'User' };

export default async function UserPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor, user: me } = await requireAdmin();
  const { id } = await params;
  const query = await searchParams;
  const services = await getServices();

  const user = pageValue(await services.users.getUser(actor, id));
  const [
    groupList,
    memberOf,
    tokenResult,
    instanceResult,
    explainedAll,
    expirySettings,
    passthroughTypes,
  ] = await Promise.all([
    services.groups.listGroups(actor),
    groupIdsOfUser(services, user.id),
    services.tokens.list(actor, { userId: user.id as UserId, includeRevoked: true }),
    services.instances.listInstances(actor),
    services.explainAccess(user.id),
    services.tokens.expirySettings(),
    loadPassthroughTypes(),
  ]);
  const isService = user.kind === 'service';
  const groups = pageValue(groupList);
  const tokens = tokenResult.ok ? tokenResult.value : [];
  // Only servers administrators may see: user-owned servers are left out of the admin instance
  // list, and are filtered from the effective access too, whatever `explainAccess` returns.
  const visibleInstances = instanceResult.ok ? instanceResult.value : [];
  const slugById = new Map(visibleInstances.map((i) => [i.id as string, i.slug]));
  const explained = explainedAll.filter((e) => slugById.has(e.instanceId));
  // Servers the user holds grants on, for what a token's risk limit shuts out.
  const reachServers = visibleInstances
    .filter((i) => explained.some((e) => e.instanceId === i.id))
    .map((i) => ({
      id: i.id as string,
      name: i.displayName,
      passthrough: passthroughTypes.has(i.connectorType),
    }));
  const joined = groups.filter((g) => memberOf.has(g.id));
  const available = groups.filter((g) => !memberOf.has(g.id));
  const isSelf = user.id === me.id;
  const pathname = `/users/${user.id}`;

  const account = {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    status: user.status,
    kind: user.kind,
    totpEnrolled: user.totpEnrolled,
  };

  const tokenColumns: Column<TokenInfo>[] = [
    {
      id: 'name',
      header: 'Name',
      cell: (token) => (
        <div className="min-w-0">
          <span className="font-medium">{token.name ?? 'Unnamed'}</span>
          <code className="block font-mono text-xs text-muted">{token.publicId}</code>
        </div>
      ),
    },
    {
      id: 'created',
      header: 'Created',
      hideBelow: 'md',
      cell: (token) => (
        <span className="whitespace-nowrap">{formatTimestamp(token.createdAt)}</span>
      ),
    },
    {
      id: 'expires',
      header: 'Expires',
      cell: (token) => (
        <span className="whitespace-nowrap">{formatTimestamp(token.expiresAt, 'Never')}</span>
      ),
    },
    {
      id: 'lastUsed',
      header: 'Last used',
      hideBelow: 'sm',
      cell: (token) =>
        token.lastUsedAt ? (
          <span className="whitespace-nowrap">
            {formatTimestamp(token.lastUsedAt)}
            {token.lastUsedIp ? <span className="text-muted"> from {token.lastUsedIp}</span> : null}
          </span>
        ) : (
          <span className="text-muted">Never</span>
        ),
    },
    {
      id: 'restrictions',
      header: 'Restrictions',
      hideBelow: 'lg',
      cell: (token) => {
        // A server not in the admin list (deleted, or owned by the user) is only counted, never named.
        const known = (token.instanceIds ?? []).flatMap((i) => slugById.get(i) ?? []);
        const others =
          (token.instanceIds?.length ?? 0) - known.length + (token.hiddenInstanceCount ?? 0);
        const blocked = blockedPassthroughNames(
          { maxRisk: token.maxRisk, instanceIds: token.instanceIds },
          reachServers,
        );
        const parts = [
          token.maxRisk ? `up to ${token.maxRisk}` : null,
          token.instanceIds
            ? `servers: ${[...known, ...(others > 0 ? [`${others} other`] : [])].join(', ')}`
            : null,
          blocked.length > 0 ? `cannot use ${blocked.join(', ')} (passed through)` : null,
        ].filter(Boolean);
        return parts.length > 0 ? parts.join(' · ') : <span className="text-muted">None</span>;
      },
    },
    {
      id: 'status',
      header: 'Status',
      cell: (token) => (
        <StatusDot
          status={
            token.status === 'active'
              ? 'healthy'
              : token.status === 'expired'
                ? 'unknown'
                : 'disabled'
          }
          label={
            token.status === 'active'
              ? 'Active'
              : token.status === 'expired'
                ? 'Expired'
                : 'Revoked'
          }
        />
      ),
    },
    {
      id: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      cell: (token) =>
        token.status === 'revoked' ? null : (
          <TokenRevokeButton
            userId={user.id}
            tokenId={token.id}
            tokenName={token.name ?? token.publicId}
            username={user.username}
          />
        ),
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        className="pb-0"
        eyebrow={
          <Link href="/users" className="inline-flex items-center gap-1 hover:underline">
            <ChevronLeft className="size-4" aria-hidden />
            Users
          </Link>
        }
        title={user.username}
        badge={
          <span className="flex flex-wrap items-center gap-3 text-sm text-muted">
            <span>{user.role === 'admin' ? 'Administrator' : 'User'}</span>
            <StatusDot
              status={user.status === 'active' ? 'healthy' : 'disabled'}
              label={user.status === 'active' ? 'Active' : 'Disabled'}
            />
          </span>
        }
      />

      <Section title="Profile">
        <div className="space-y-5">
          <DescriptionList
            items={[
              { term: 'Kind', description: user.kind === 'service' ? 'Service account' : 'Person' },
              {
                term: 'Password',
                description:
                  user.kind === 'service'
                    ? 'Not used'
                    : user.passwordSet
                      ? 'Set'
                      : 'Not set yet: waiting for the invite link to be used',
              },
              {
                term: 'Two-factor',
                description:
                  user.kind === 'service'
                    ? 'Not used'
                    : user.totpEnrolled
                      ? 'Enrolled'
                      : 'Not enrolled',
              },
              { term: 'Created', description: formatTimestamp(user.createdAt) },
              {
                term: 'Last sign-in',
                description: user.kind === 'service' ? '—' : formatTimestamp(user.lastLoginAt),
              },
            ]}
          />
          <EmailForm user={account} />
        </div>
      </Section>

      <Section title="Account" description="Role, status, password and two-factor.">
        <AccountActions user={account} isSelf={isSelf} />
      </Section>

      <Section
        title="Groups"
        description="Access from the grants of every group the user belongs to."
        actions={
          <MembershipDialog
            userId={user.id}
            username={user.username}
            options={available.map((g) => ({
              id: g.id,
              label: g.name,
              detail: `${g.memberCount} member${g.memberCount === 1 ? '' : 's'}, ${g.grantCount} grant${g.grantCount === 1 ? '' : 's'}`,
            }))}
          />
        }
      >
        {joined.length === 0 ? (
          <EmptyState title="Not in any group" description="Group memberships appear here." />
        ) : (
          <ul className="divide-y divide-separator">
            {joined.map((group) => (
              <li
                key={group.id}
                className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
              >
                <div className="min-w-0">
                  <Link
                    href={`/groups/${group.id}`}
                    className="font-medium underline-offset-2 hover:underline focus-visible:underline"
                  >
                    {group.name}
                  </Link>
                  <p className="text-xs text-muted">
                    {group.grantCount} grant{group.grantCount === 1 ? '' : 's'}
                    {group.description ? ` · ${group.description}` : ''}
                  </p>
                </div>
                <RemoveMemberButton
                  groupId={group.id}
                  userId={user.id}
                  groupName={group.name}
                  username={user.username}
                />
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        title="Tokens"
        description={
          isService
            ? 'Tokens of this service account. Create one here; the secret is shown once. Revoking stops a token immediately.'
            : 'Personal access tokens of this user. Secrets are never shown; revoking stops a token immediately.'
        }
        actions={
          isService && user.status === 'active' ? (
            <ServiceTokenButton
              userId={user.id}
              username={user.username}
              servers={visibleInstances
                .filter((i) => explained.some((e) => e.instanceId === i.id))
                .map((i) => ({
                  id: i.id,
                  name: i.displayName,
                  slug: i.slug,
                  ...(passthroughTypes.has(i.connectorType) && { passthrough: true }),
                }))}
              expiry={expiryChoice(expirySettings, new Date())}
              maxLifetimeDays={expirySettings.maxLifetimeDays}
              allowNoExpiry={expirySettings.serviceAccountNoExpiry}
            />
          ) : null
        }
      >
        <DataTable
          caption={`Tokens of ${user.username}`}
          columns={tokenColumns}
          rows={tokens}
          getRowId={(token) => token.id}
          pathname={pathname}
          searchParams={query}
          empty={
            <EmptyState
              title="No tokens"
              description={
                isService
                  ? 'Create a token for the client that runs as this service account.'
                  : 'This user has not created a token.'
              }
            />
          }
        />
      </Section>

      <Section
        title="Effective access"
        description="Which tools this user may use on each MCP server, and where the access comes from."
      >
        <EffectiveAccess
          username={user.username}
          isAdmin={user.role === 'admin'}
          instances={explained}
          pathname={pathname}
          searchParams={query}
          destructiveOnly={firstParam(query, 'access') === 'destructive'}
          passthroughTypes={passthroughTypes}
        />
      </Section>

      <Section title="Delete user" tone="danger">
        <DeleteUser user={account} isSelf={isSelf} />
      </Section>
    </div>
  );
}
