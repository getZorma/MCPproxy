import type { UserDto } from '@zorma/core';
import { Check, Minus, Users } from 'lucide-react';
import Link from 'next/link';
import { DataTable, type Column, type FilterDef } from '@/components/data-table/data-table';
import { NewUserDialog } from '@/components/identity/new-user-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { StatusDot } from '@/components/ui/status-dot';
import { getServices } from '@/lib/server/container';
import { pageValue } from '@/lib/server/identity-admin';
import { requireAdmin } from '@/lib/server/session';
import { filterUsers, formatTimestamp, parseUserFilter } from '@/lib/ui/identity';
import type { SearchParams } from '@/lib/ui/search-params';

export const metadata = { title: 'Users' };

const FILTERS: FilterDef[] = [
  { kind: 'search', name: 'q', label: 'Search', placeholder: 'Username or email' },
  {
    kind: 'select',
    name: 'role',
    label: 'Role',
    options: [
      { value: 'admin', label: 'Administrator' },
      { value: 'user', label: 'User' },
    ],
  },
  {
    kind: 'select',
    name: 'status',
    label: 'Status',
    options: [
      { value: 'active', label: 'Active' },
      { value: 'disabled', label: 'Disabled' },
    ],
  },
  {
    kind: 'select',
    name: 'kind',
    label: 'Kind',
    options: [
      { value: 'human', label: 'Person' },
      { value: 'service', label: 'Service account' },
    ],
  },
];

const COLUMNS: Column<UserDto>[] = [
  {
    id: 'username',
    header: 'Username',
    cell: (user) => (
      <div className="min-w-0">
        <Link
          href={`/users/${user.id}`}
          className="font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
        >
          {user.username}
        </Link>
        {user.email ? <div className="truncate text-xs text-muted">{user.email}</div> : null}
      </div>
    ),
  },
  {
    id: 'role',
    header: 'Role',
    cell: (user) => (user.role === 'admin' ? 'Administrator' : 'User'),
  },
  {
    id: 'status',
    header: 'Status',
    cell: (user) => (
      <StatusDot
        status={user.status === 'active' ? 'healthy' : 'disabled'}
        label={user.status === 'active' ? 'Active' : 'Disabled'}
      />
    ),
  },
  {
    id: 'kind',
    header: 'Kind',
    hideBelow: 'md',
    cell: (user) => (user.kind === 'service' ? 'Service account' : 'Person'),
  },
  {
    id: 'groups',
    header: 'Groups',
    hideBelow: 'lg',
    cell: (user) =>
      user.groupNames.length > 0 ? (
        <span className="text-foreground/80">{user.groupNames.join(', ')}</span>
      ) : (
        <span className="text-muted">None</span>
      ),
  },
  {
    id: 'totp',
    header: 'Two-factor',
    hideBelow: 'md',
    cell: (user) =>
      user.kind === 'service' ? (
        <span className="text-muted">Not used</span>
      ) : user.totpEnrolled ? (
        <span className="inline-flex items-center gap-1">
          <Check className="size-4 text-success" aria-hidden />
          Enrolled
        </span>
      ) : (
        <span className="inline-flex items-center gap-1 text-muted">
          <Minus className="size-4" aria-hidden />
          Not enrolled
        </span>
      ),
  },
  {
    id: 'tokens',
    header: 'Tokens',
    align: 'right',
    hideBelow: 'sm',
    cell: (user) => user.tokenCount,
  },
  {
    id: 'lastLogin',
    header: 'Last sign-in',
    hideBelow: 'lg',
    cell: (user) => (
      <span className="whitespace-nowrap text-foreground/80">
        {user.kind === 'service' ? '—' : formatTimestamp(user.lastLoginAt)}
      </span>
    ),
  },
];

export default async function UsersPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireAdmin();
  const params = await searchParams;
  const services = await getServices();
  const all = pageValue(await services.users.listUsers(actor));
  const users = filterUsers(all, parseUserFilter(params));

  return (
    <>
      <PageHeader
        title="Users"
        description="People and service accounts. The administrator role manages this dashboard and gives no access to MCP servers by itself."
        badge={<span className="text-sm text-muted">{all.length}</span>}
        actions={<NewUserDialog />}
      />
      <DataTable
        caption="Users"
        columns={COLUMNS}
        rows={users}
        getRowId={(user) => user.id}
        pathname="/users"
        searchParams={params}
        filters={FILTERS}
        empty={
          <EmptyState
            icon={Users}
            title="No users yet"
            description="Create the first user; people get an invite link to set their password."
          />
        }
      />
    </>
  );
}
