import Link from 'next/link';
import { AUDIT_TABS, type AuditTab } from '@/lib/ui/audit-filters';
import { cn } from '../ui/cn';

/** Tool calls / Admin events. The tab is a search parameter, so every view is linkable. */
export function AuditTabs({ active, pathname }: { active: AuditTab; pathname: string }) {
  return (
    <nav aria-label="Audit log views" className="border-b border-separator">
      <ul className="-mb-px flex gap-1">
        {AUDIT_TABS.map((tab) => {
          const current = tab.id === active;
          return (
            <li key={tab.id}>
              <Link
                href={tab.id === 'tool-calls' ? pathname : `${pathname}?tab=${tab.id}`}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  'inline-block border-b-2 px-3 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-focus',
                  current
                    ? 'border-accent text-foreground'
                    : 'border-transparent text-muted hover:text-foreground',
                )}
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
