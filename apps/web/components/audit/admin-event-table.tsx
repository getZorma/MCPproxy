import type { AdminEventView } from '@/lib/ui/audit-rows';
import { cn } from '../ui/cn';
import { ExpandableTable, type ExpandableColumn, type ExpandableRow } from './expandable-table';

const COLUMNS: ExpandableColumn[] = [
  { id: 'time', header: 'Time (UTC)', className: 'whitespace-nowrap' },
  { id: 'actor', header: 'Actor' },
  { id: 'action', header: 'Action' },
  { id: 'target', header: 'Target' },
  { id: 'change', header: 'Change', hideBelow: 'md' },
];

const mono = 'font-mono text-xs';

function summary(view: AdminEventView): string {
  if (view.diff.length === 0) return '—';
  const fields = view.diff.slice(0, 3).map((row) => row.field);
  const more = view.diff.length - fields.length;
  return `${fields.join(', ')}${more > 0 ? ` +${more}` : ''}`;
}

function toRow(view: AdminEventView): ExpandableRow {
  return {
    id: view.id,
    label: `Details of event ${view.id}`,
    cells: {
      time: <span className="tabular-nums text-muted">{view.time}</span>,
      actor: <span className="break-words">{view.actor}</span>,
      action: <span className={cn('break-words', mono)}>{view.action}</span>,
      target: (
        <span className="break-words">
          <span className="text-muted">{view.targetType}</span>
          {view.target ? <> {view.target}</> : null}
        </span>
      ),
      change: <span className="text-muted">{summary(view)}</span>,
    },
    detail: <AdminEventDetail view={view} />,
  };
}

function AdminEventDetail({ view }: { view: AdminEventView }) {
  const d = view.detail;
  return (
    <div className="space-y-3">
      <div>
        <h3 className="mb-1 text-xs font-medium text-muted">Change</h3>
        {view.diff.length === 0 ? (
          <p className="text-sm text-muted">No field changes recorded.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border bg-surface">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-separator text-muted">
                  <th scope="col" className="px-3 py-1.5 font-medium">
                    Field
                  </th>
                  <th scope="col" className="px-3 py-1.5 font-medium">
                    Before
                  </th>
                  <th scope="col" className="px-3 py-1.5 font-medium">
                    After
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-separator">
                {view.diff.map((row) => (
                  <tr key={row.field}>
                    <th scope="row" className={cn('px-3 py-1.5 align-top font-medium', mono)}>
                      {row.field}
                    </th>
                    <td
                      className={cn(
                        'px-3 py-1.5 align-top break-words',
                        mono,
                        row.before === undefined ? 'text-muted' : 'bg-danger-soft/50',
                      )}
                    >
                      {row.before ?? 'not set'}
                    </td>
                    <td
                      className={cn(
                        'px-3 py-1.5 align-top break-words',
                        mono,
                        row.after === undefined ? 'text-muted' : 'bg-success-soft/50',
                      )}
                    >
                      {row.after ?? 'removed'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-4">
        {(
          [
            ['Request id', d.requestId],
            ['Source IP', d.sourceIp],
            ['Actor id', d.actorUserId],
            ['Target id', d.targetId],
          ] as const
        ).map(([term, value]) => (
          <div key={term} className="min-w-0">
            <dt className="text-xs text-muted">{term}</dt>
            <dd className={cn('break-words', mono, value === null && 'text-muted')}>
              {value ?? '—'}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function AdminEventTable({ views, caption }: { views: AdminEventView[]; caption: string }) {
  return <ExpandableTable caption={caption} columns={COLUMNS} rows={views.map(toRow)} />;
}
