import { buttonVariants } from '@heroui/styles';
import { ChevronLeft, ChevronRight, SearchX } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { hrefWithParams, type SearchParams } from '@/lib/ui/search-params';
import { cn } from '../ui/cn';
import { EmptyState } from '../ui/empty-state';
import { FilterBar, type FilterDef } from './filter-bar';

export type { FilterDef } from './filter-bar';

export interface Column<Row> {
  /** Stable id, also used as React key. */
  id: string;
  header: ReactNode;
  cell: (row: Row) => ReactNode;
  align?: 'left' | 'right';
  /** Hide the column below this breakpoint to keep narrow screens readable. */
  hideBelow?: 'sm' | 'md' | 'lg';
  className?: string;
}

export interface PageLinks {
  /** Cursor for "Newer", `null` when there is nothing newer. See `sliceKeysetPage`. */
  newer: string | null;
  /** Cursor for "Older", `null` when there is nothing older. */
  older: string | null;
}

export interface DataTableProps<Row> {
  /** Accessible name of the table, e.g. "Audit log". */
  caption: string;
  columns: Column<Row>[];
  rows: Row[];
  getRowId: (row: Row) => string;
  /** Route path the filters and cursors are written to, e.g. `/audit`. */
  pathname: string;
  /** The awaited `searchParams` of the page. */
  searchParams: SearchParams;
  filters?: FilterDef[];
  page?: PageLinks;
  /** Render skeleton rows instead of data. */
  isLoading?: boolean;
  /** Shown when there are no rows and no filter is active. */
  empty?: ReactNode;
  className?: string;
}

const HIDE: Record<NonNullable<Column<unknown>['hideBelow']>, string> = {
  sm: 'hidden sm:table-cell',
  md: 'hidden md:table-cell',
  lg: 'hidden lg:table-cell',
};

function cellClass<Row>(column: Column<Row>, extra?: string): string {
  return cn(
    'px-3 py-2 align-middle',
    column.align === 'right' && 'text-right',
    column.hideBelow && HIDE[column.hideBelow],
    column.className,
    extra,
  );
}

/**
 * Server-driven table. State lives in the URL: filters are a plain GET form, pagination links carry
 * an opaque keyset cursor (`?cursor=…`). The page runs the query; this component only renders.
 */
export function DataTable<Row>({
  caption,
  columns,
  rows,
  getRowId,
  pathname,
  searchParams,
  filters = [],
  page,
  isLoading = false,
  empty,
  className,
}: DataTableProps<Row>) {
  const filterNames = filters.map((f) => f.name);
  const filtersActive = filterNames.some((name) => {
    const value = searchParams[name];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
  const showEmpty = !isLoading && rows.length === 0;

  return (
    <div className={cn('space-y-3', className)}>
      {filters.length > 0 ? (
        <FilterBar
          filters={filters}
          pathname={pathname}
          searchParams={searchParams}
          clearHref={hrefWithParams(
            pathname,
            searchParams,
            Object.fromEntries([...filterNames, 'cursor'].map((n) => [n, null])),
          )}
          canClear={filtersActive}
        />
      ) : null}

      <div className="overflow-hidden rounded-xl border border-border bg-surface shadow-surface">
        {showEmpty ? (
          <div className="p-4">
            {filtersActive ? (
              <EmptyState
                icon={SearchX}
                title="Nothing matches these filters"
                description="Try a different search or clear the filters."
              />
            ) : (
              (empty ?? <EmptyState title="Nothing here yet" />)
            )}
          </div>
        ) : (
          <div
            className="overflow-x-auto"
            tabIndex={0}
            role="region"
            aria-label={`${caption}, scrollable`}
          >
            <table className="w-full border-collapse text-sm" aria-busy={isLoading}>
              <caption className="sr-only">{caption}</caption>
              <thead>
                <tr className="border-b border-separator bg-background-secondary text-left text-xs font-medium text-muted">
                  {columns.map((column) => (
                    <th
                      key={column.id}
                      scope="col"
                      className={cellClass(column, 'py-2.5 font-medium')}
                    >
                      {column.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-separator">
                {isLoading
                  ? Array.from({ length: 5 }, (_, i) => (
                      <tr key={i} aria-hidden>
                        {columns.map((column) => (
                          <td key={column.id} className={cellClass(column)}>
                            <span className="block h-4 w-3/4 max-w-40 animate-pulse rounded bg-default motion-reduce:animate-none" />
                          </td>
                        ))}
                      </tr>
                    ))
                  : rows.map((row) => (
                      <tr key={getRowId(row)} className="hover:bg-surface-hover">
                        {columns.map((column) => (
                          <td key={column.id} className={cellClass(column)}>
                            {column.cell(row)}
                          </td>
                        ))}
                      </tr>
                    ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {page ? (
        <nav aria-label={`${caption} pagination`} className="flex items-center justify-end gap-2">
          <PageLink
            direction="newer"
            href={
              page.newer ? hrefWithParams(pathname, searchParams, { cursor: page.newer }) : null
            }
          />
          <PageLink
            direction="older"
            href={
              page.older ? hrefWithParams(pathname, searchParams, { cursor: page.older }) : null
            }
          />
        </nav>
      ) : null}
    </div>
  );
}

function PageLink({ direction, href }: { direction: 'newer' | 'older'; href: string | null }) {
  const label = direction === 'newer' ? 'Newer' : 'Older';
  const classes = buttonVariants({ variant: 'secondary', size: 'sm' });
  const content =
    direction === 'newer' ? (
      <>
        <ChevronLeft className="size-4" aria-hidden />
        {label}
      </>
    ) : (
      <>
        {label}
        <ChevronRight className="size-4" aria-hidden />
      </>
    );
  if (!href) {
    return (
      <span aria-disabled="true" className={cn(classes, 'pointer-events-none opacity-50')}>
        {content}
      </span>
    );
  }
  return (
    <Link href={href} className={classes} rel={direction === 'newer' ? 'prev' : 'next'}>
      {content}
    </Link>
  );
}
