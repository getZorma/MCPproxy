'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/components/ui/cn';
import { isTabActive, scopeView, type ServerScope } from '@/lib/ui/server-scope';

/** Tab navigation of one server. Plain links, so every tab is a real page. */
export function ServerTabs({ slug, scope = 'admin' }: { slug: string; scope?: ServerScope }) {
  const pathname = usePathname();
  const view = scopeView(scope);
  return (
    <nav aria-label="Server sections" className="border-b border-separator">
      <ul className="-mb-px flex gap-1 overflow-x-auto">
        {view.tabs.map((tab) => {
          const href = `${view.serverPath(slug)}/${tab.segment}`;
          const active = isTabActive(pathname, href);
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
