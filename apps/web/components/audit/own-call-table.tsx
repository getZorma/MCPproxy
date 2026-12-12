import type { OwnCallView, OwnResultTone } from '@/lib/ui/audit-rows';
import { cn } from '../ui/cn';

const TONE: Record<OwnResultTone, string> = {
  ok: 'bg-success-soft text-success-soft-foreground',
  denied: 'bg-danger-soft text-danger-soft-foreground',
  failed: 'bg-warning-soft text-warning-soft-foreground',
  neutral: 'bg-default text-default-foreground',
};

/** A user's own calls: when, which server and tool, and how it ended. No internals. */
export function OwnCallTable({ views, caption }: { views: OwnCallView[]; caption: string }) {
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
            <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">
              Time (UTC)
            </th>
            <th scope="col" className="px-3 py-2.5 font-medium">
              Server
            </th>
            <th scope="col" className="px-3 py-2.5 font-medium">
              Tool
            </th>
            <th scope="col" className="px-3 py-2.5 font-medium">
              Result
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-separator">
          {views.map((view) => (
            <tr key={view.id} className="hover:bg-surface-hover">
              <td className="px-3 py-2 whitespace-nowrap tabular-nums text-muted">{view.time}</td>
              <td className="px-3 py-2 break-words">{view.server}</td>
              <td className="px-3 py-2 font-mono text-xs break-words">{view.tool}</td>
              <td className="px-3 py-2">
                <span
                  className={cn(
                    'inline-flex rounded-full px-2 py-0.5 text-xs font-medium',
                    TONE[view.result.tone],
                  )}
                >
                  {view.result.label}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
