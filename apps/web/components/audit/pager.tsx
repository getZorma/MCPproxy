import { buttonVariants } from '@heroui/styles';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { pageHref, pagerLinks, type PageState } from '@/lib/ui/audit-paging';
import type { SearchParams } from '@/lib/ui/search-params';
import { cn } from '../ui/cn';

/** "Newer" / "Older" links for the audit lists (see `lib/ui/audit-paging.ts`). */
export function AuditPager({
  label,
  pathname,
  searchParams,
  current,
  nextCursor,
}: {
  label: string;
  pathname: string;
  searchParams: SearchParams;
  current: PageState;
  nextCursor: string | null;
}) {
  const links = pagerLinks(current, nextCursor);
  const classes = buttonVariants({ variant: 'secondary', size: 'sm' });
  const item = (state: PageState | null, rel: 'prev' | 'next', children: ReactNode) =>
    state ? (
      <Link href={pageHref(pathname, searchParams, state)} className={classes} rel={rel}>
        {children}
      </Link>
    ) : (
      <span aria-disabled="true" className={cn(classes, 'pointer-events-none opacity-50')}>
        {children}
      </span>
    );
  return (
    <nav aria-label={`${label} pagination`} className="flex items-center justify-end gap-2">
      {item(
        links.newer,
        'prev',
        <>
          <ChevronLeft className="size-4" aria-hidden />
          Newer
        </>,
      )}
      {item(
        links.older,
        'next',
        <>
          Older
          <ChevronRight className="size-4" aria-hidden />
        </>,
      )}
    </nav>
  );
}
