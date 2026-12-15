import Link from 'next/link';
import type { ToolCallView } from '@/lib/ui/audit-rows';
import { RiskBadge } from '../ui/risk-badge';
import { cn } from '../ui/cn';
import { DecisionBadge } from './decision-badge';
import { ExpandableTable, type ExpandableColumn, type ExpandableRow } from './expandable-table';

const COLUMNS: ExpandableColumn[] = [
  { id: 'time', header: 'Time (UTC)', className: 'whitespace-nowrap' },
  { id: 'user', header: 'User' },
  { id: 'server', header: 'Server', hideBelow: 'md' },
  { id: 'tool', header: 'Tool' },
  { id: 'risk', header: 'Risk', hideBelow: 'sm' },
  { id: 'decision', header: 'Decision' },
  { id: 'outcome', header: 'Outcome', hideBelow: 'lg' },
  { id: 'duration', header: 'Duration', hideBelow: 'lg', className: 'whitespace-nowrap' },
];

const mono = 'font-mono text-xs';

/** Text from the audit log: wrapped, never interpreted, long values cut by the view model. */
function Value({ children, className }: { children: string; className?: string }) {
  return <span className={cn('break-words', className)}>{children}</span>;
}

function toRow(view: ToolCallView): ExpandableRow {
  return {
    id: view.id,
    label: `Details of call ${view.id}`,
    cells: {
      time: <span className="tabular-nums text-muted">{view.time}</span>,
      user: <Value>{view.user}</Value>,
      server: view.server ? (
        <Link
          href={`/servers/${encodeURIComponent(view.server)}/activity`}
          className="text-accent hover:underline"
        >
          {view.server}
        </Link>
      ) : (
        <span className="text-muted">—</span>
      ),
      tool: <Value className={mono}>{view.tool}</Value>,
      risk: view.risk ? (
        <RiskBadge risk={view.risk} />
      ) : (
        <span
          className="text-muted"
          title="No risk is recorded: the call went to a passed-through server or named an unknown tool."
        >
          Unclassified
        </span>
      ),
      decision: (
        <div className="space-y-0.5">
          <DecisionBadge decision={view.decision} />
          {view.reason ? <div className="text-xs text-muted">{view.reason}</div> : null}
        </div>
      ),
      outcome: <span className={view.failed ? 'text-danger' : undefined}>{view.outcome}</span>,
      duration: <span className="tabular-nums text-muted">{view.duration}</span>,
    },
    detail: <ToolCallDetail view={view} />,
  };
}

function Field({ term, value }: { term: string; value: string | null }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{term}</dt>
      <dd className={cn('break-words', mono, value === null && 'text-muted')}>{value ?? '—'}</dd>
    </div>
  );
}

function ToolCallDetail({ view }: { view: ToolCallView }) {
  const d = view.detail;
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        <h3 className="mb-1 text-xs font-medium text-muted">Arguments (secrets redacted)</h3>
        {d.argsHidden ? (
          <p className="text-sm text-muted">
            Not shown: recording of tool arguments is off (Settings).
          </p>
        ) : d.args === null ? (
          <p className="text-sm text-muted">No arguments recorded.</p>
        ) : (
          <pre
            tabIndex={0}
            className="max-h-72 overflow-auto rounded-lg border border-border bg-surface p-3 font-mono text-xs whitespace-pre-wrap break-words"
          >
            {d.args}
          </pre>
        )}
      </div>
      <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
        <Field term="Request id" value={d.requestId} />
        <Field term="Token id" value={d.tokenId} />
        <Field term="Source IP" value={d.sourceIp} />
        <Field term="Client" value={d.clientName} />
        <Field term="User id" value={d.userId} />
        <Field term="Upstream status" value={d.upstreamStatus} />
        <Field term="Result size" value={d.resultSize} />
        <Field term="Arguments SHA-256" value={d.argsSha256} />
        <div className="min-w-0 sm:col-span-2">
          <dt className="text-xs text-muted">Matched grants</dt>
          <dd>
            {d.grants.length === 0 ? (
              <span className="text-muted">none</span>
            ) : (
              <ul className="flex flex-wrap gap-1.5">
                {d.grants.map((id) => (
                  <li key={id} className={cn(mono, 'rounded bg-default px-1.5 py-0.5 break-all')}>
                    {id}
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </div>
      </dl>
    </div>
  );
}

/** Tool calls with expandable detail rows. All values are plain text. */
export function ToolCallTable({ views, caption }: { views: ToolCallView[]; caption: string }) {
  return <ExpandableTable caption={caption} columns={COLUMNS} rows={views.map(toRow)} />;
}
