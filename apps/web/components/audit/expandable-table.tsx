'use client';

import { ChevronRight } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';

export interface ExpandableColumn {
  id: string;
  header: ReactNode;
  className?: string;
  hideBelow?: 'sm' | 'md' | 'lg';
}

export interface ExpandableRow {
  id: string;
  /** Accessible name of the row's toggle, e.g. "Details of call 12". */
  label: string;
  cells: Record<string, ReactNode>;
  detail: ReactNode;
}

const HIDE = {
  sm: 'hidden sm:table-cell',
  md: 'hidden md:table-cell',
  lg: 'hidden lg:table-cell',
} as const;

/**
 * Table whose rows open a detail row. Cells and details are rendered on the server and passed in
 * as elements; only the open/closed state lives here. Each toggle is a real button
 * (`aria-expanded`, `aria-controls`), so the table works with the keyboard and screen readers.
 */
export function ExpandableTable({
  caption,
  columns,
  rows,
}: {
  caption: string;
  columns: ExpandableColumn[];
  rows: ExpandableRow[];
}) {
  const baseId = useId();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  function toggle(id: string) {
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  const cell = (column: ExpandableColumn, extra?: string) =>
    cn(
      'px-3 py-2 align-middle',
      column.hideBelow && HIDE[column.hideBelow],
      column.className,
      extra,
    );

  return (
    <div
      className="overflow-x-auto"
      tabIndex={0}
      role="region"
      aria-label={`${caption}, scrollable`}
    >
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-separator bg-background-secondary text-left text-xs font-medium text-muted">
            <th scope="col" className="w-9 px-2 py-2.5">
              <span className="sr-only">Details</span>
            </th>
            {columns.map((column) => (
              <th key={column.id} scope="col" className={cell(column, 'py-2.5 font-medium')}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-separator">
          {rows.map((row) => {
            const expanded = open.has(row.id);
            const detailId = `${baseId}-detail-${row.id}`;
            return (
              <RowPair key={row.id}>
                <tr className={cn('hover:bg-surface-hover', expanded && 'bg-surface-hover')}>
                  <td className="px-2 py-2 align-middle">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-controls={expanded ? detailId : undefined}
                      aria-label={row.label}
                      onClick={() => toggle(row.id)}
                      className="flex size-6 items-center justify-center rounded-md text-muted outline-none hover:bg-default hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      <ChevronRight
                        className={cn(
                          'size-4 transition-transform motion-reduce:transition-none',
                          expanded && 'rotate-90',
                        )}
                        aria-hidden
                      />
                    </button>
                  </td>
                  {columns.map((column) => (
                    <td key={column.id} className={cell(column)}>
                      {row.cells[column.id]}
                    </td>
                  ))}
                </tr>
                {expanded ? (
                  <tr id={detailId} className="bg-background-secondary">
                    <td colSpan={columns.length + 1} className="px-4 py-3">
                      {row.detail}
                    </td>
                  </tr>
                ) : null}
              </RowPair>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RowPair({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
