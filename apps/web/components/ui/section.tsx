import type { ElementType, ReactNode } from 'react';
import { cn } from './cn';

export interface PanelProps {
  children: ReactNode;
  className?: string;
  /** Remove inner padding, e.g. for a table that spans the panel. */
  flush?: boolean;
  as?: ElementType;
}

/** Bordered surface. The basic card primitive. */
export function Panel({ children, className, flush = false, as: Tag = 'div' }: PanelProps) {
  return (
    <Tag
      className={cn(
        'rounded-xl border border-border bg-surface text-surface-foreground shadow-surface',
        !flush && 'p-4 sm:p-5',
        className,
      )}
    >
      {children}
    </Tag>
  );
}

export interface SectionProps {
  /** Used as the accessible name of the section. */
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  /** `danger` tints the border, for "Delete server" style areas. */
  tone?: 'default' | 'danger';
  children: ReactNode;
  className?: string;
  id?: string;
}

/** A titled group of related content on a page, drawn as a panel. */
export function Section({
  title,
  description,
  actions,
  tone = 'default',
  children,
  className,
  id,
}: SectionProps) {
  const headingId = `${id ?? title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-heading`;
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className={cn(
        'rounded-xl border bg-surface text-surface-foreground shadow-surface',
        tone === 'danger' ? 'border-danger/40' : 'border-border',
        className,
      )}
    >
      <div className="flex flex-col gap-2 border-b border-separator px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <div className="min-w-0">
          <h2
            id={headingId}
            className={cn(
              'text-sm font-semibold',
              tone === 'danger' ? 'text-danger' : 'text-foreground',
            )}
          >
            {title}
          </h2>
          {description ? <p className="mt-0.5 text-sm text-muted">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap gap-2">{actions}</div> : null}
      </div>
      <div className="p-4 sm:p-5">{children}</div>
    </section>
  );
}

export interface DescriptionItem {
  term: string;
  description: ReactNode;
}

/** Label/value pairs, e.g. on a server detail page. */
export function DescriptionList({
  items,
  className,
}: {
  items: DescriptionItem[];
  className?: string;
}) {
  return (
    <dl className={cn('grid gap-x-6 gap-y-3 text-sm sm:grid-cols-[max-content_1fr]', className)}>
      {items.map((item) => (
        <div key={item.term} className="contents">
          <dt className="text-muted">{item.term}</dt>
          <dd className="min-w-0 break-words text-foreground">{item.description}</dd>
        </div>
      ))}
    </dl>
  );
}
