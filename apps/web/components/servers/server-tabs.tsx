'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/components/ui/cn';

const TABS = [
  { segment: 'overview', label: 'Overview' },
  { segment: 'tools', label: 'Tools' },
  { segment: 'access', label: 'Access' },
  { segment: 'activity', label: 'Activity' },
  { segment: 'settings', label: 'Settings' },
] as const;

/** Tab navigation of one server. Plain links, so every tab is a real page. */
export function ServerTabs({ slug }: { slug: string }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Server sections" className="border-b border-separator">
      <ul className="-mb-px flex gap-1 overflow-x-auto">
        {TABS.map((tab) => {
          const href = `/servers/${slug}/${tab.segment}`;
          const active = pathname === href || pathname.startsWith(`${href}/`);
          return (
            <li key={tab.segment}>
              <Link
                href={href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'inline-block whitespace-nowrap border-b-2 px-3 py-2 text-sm outline-none',
                  'focus-visible:ring-2 focus-visible:ring-focus',
                  active
                    ? 'border-accent font-medium text-foreground'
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
