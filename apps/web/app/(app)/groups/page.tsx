import type { GroupDto } from '@zorma/core';
import { UsersRound } from 'lucide-react';
import Link from 'next/link';
import { DataTable, type Column, type FilterDef } from '@/components/data-table/data-table';
import { NewGroupDialog } from '@/components/identity/group-forms';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { getServices } from '@/lib/server/container';
import { pageValue } from '@/lib/server/identity-admin';
import { requireAdmin } from '@/lib/server/session';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';

export const metadata = { title: 'Groups' };

const FILTERS: FilterDef[] = [
  { kind: 'search', name: 'q', label: 'Search', placeholder: 'Name or description' },
];

const COLUMNS: Column<GroupDto>[] = [
  {
    id: 'name',
    header: 'Name',
    cell: (group) => (
      <div className="min-w-0">
        <Link
          href={`/groups/${group.id}`}
          className="font-medium underline-offset-2 hover:underline focus-visible:underline"
        >
          {group.name}
        </Link>
        {group.description ? (
          <div className="truncate text-xs text-muted">{group.description}</div>
        ) : null}
      </div>
    ),
  },
  { id: 'members', header: 'Members', align: 'right', cell: (group) => group.memberCount },
  { id: 'grants', header: 'Grants', align: 'right', cell: (group) => group.grantCount },
];

export default async function GroupsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireAdmin();
  const params = await searchParams;
  const services = await getServices();
  const all = pageValue(await services.groups.listGroups(actor));
  const needle = firstParam(params, 'q')?.trim().toLowerCase();
  const groups = needle
    ? all.filter(
        (g) =>
          g.name.toLowerCase().includes(needle) ||
          (g.description?.toLowerCase().includes(needle) ?? false),
      )
    : all;

  return (
    <>
      <PageHeader
        title="Groups"
        description="Give a set of people the same access: grant the group on a server, then add members."
        badge={<span className="text-sm text-muted">{all.length}</span>}
        actions={<NewGroupDialog />}
      />
      <DataTable
        caption="Groups"
        columns={COLUMNS}
        rows={groups}
        getRowId={(group) => group.id}
        pathname="/groups"
        searchParams={params}
        filters={FILTERS}
        empty={
          <EmptyState
            icon={UsersRound}
            title="No groups yet"
            description="Create a group to manage access for several people at once."
          />
        }
      />
    </>
  );
}
