'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { isActivePath, type NavSection } from '@/lib/ui/nav';
import { cn } from '../ui/cn';
import { NavIconView } from './nav-icon';

export interface SidebarNavProps {
  sections: NavSection[];
  /** Called after a link is followed, e.g. to close the mobile drawer. */
  onNavigate?: () => void;
}

export function SidebarNav({ sections, onNavigate }: SidebarNavProps) {
  const pathname = usePathname();
  return (
    <nav aria-label="Main" className="flex flex-col gap-5">
      {sections.map((section) => (
        <div key={section.id}>
          <h2 className="px-3 pb-1.5 text-xs font-semibold tracking-wide text-muted uppercase">
            {section.label}
          </h2>
          <ul className="flex flex-col gap-0.5">
            {section.items.map((item) => {
              const active = isActivePath(pathname, item.href);
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus',
                      active
                        ? 'bg-accent-soft font-medium text-accent-soft-foreground'
                        : 'text-foreground/80 hover:bg-default hover:text-foreground',
                    )}
                  >
                    <NavIconView name={item.icon} className="size-4 shrink-0" />
                    {item.label}
                    {item.attention ? (
                      <>
                        <span aria-hidden className="ml-auto size-2 rounded-full bg-warning" />
                        <span className="sr-only">({item.attention})</span>
                      </>
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}
