import type { CallCounts } from '@/lib/ui/audit-counts';
import { cn } from '../ui/cn';

const TILES: { key: keyof CallCounts; label: string; hint: string; tone: string }[] = [
  { key: 'allowed', label: 'Allowed', hint: 'calls that ran', tone: 'text-success' },
  { key: 'denied', label: 'Denied', hint: 'blocked by policy', tone: 'text-danger' },
  { key: 'errors', label: 'Errors', hint: 'allowed, but failed', tone: 'text-warning' },
];

/** Three numbers for one window, e.g. the last 24 hours of a server. */
export function CountTiles({ counts, windowLabel }: { counts: CallCounts; windowLabel: string }) {
  return (
    <dl className="grid gap-3 sm:grid-cols-3">
      {TILES.map((tile) => (
        <div
          key={tile.key}
          className="rounded-xl border border-border bg-surface px-4 py-3 shadow-surface"
        >
          <dt className="text-xs font-medium text-muted">
            {tile.label} <span className="font-normal">· {windowLabel}</span>
          </dt>
          <dd className={cn('mt-1 text-2xl font-semibold tabular-nums', tile.tone)}>
            {counts[tile.key].toLocaleString('en-US')}
            <span className="ml-2 text-xs font-normal text-muted">{tile.hint}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}
