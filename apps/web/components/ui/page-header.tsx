import type { ReactNode } from 'react';
import { cn } from './cn';

export interface PageHeaderProps {
  title: string;
  description?: ReactNode;
  /** Small element next to the title: a status chip, a count. */
  badge?: ReactNode;
  /** Breadcrumb or "back" link rendered above the title. */
  eyebrow?: ReactNode;
  /** Primary and secondary actions, right-aligned on wide screens. */
  actions?: ReactNode;
  /** Heading element. Use `h2` when the page already has its own `h1`. */
  as?: 'h1' | 'h2';
  className?: string;
}

/** Title block at the top of every page. Renders the page's single `<h1>`. */
export function PageHeader({
  title,
  description,
  badge,
  eyebrow,
  actions,
  as: Heading = 'h1',
  className,
}: PageHeaderProps) {
  return (
    <header
      className={cn(
        'flex flex-col gap-3 pb-5 sm:flex-row sm:items-start sm:justify-between',
        className,
      )}
    >
      <div className="min-w-0 space-y-1">
        {eyebrow ? <div className="text-sm text-muted">{eyebrow}</div> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Heading className="text-xl font-semibold tracking-tight text-foreground">
            {title}
          </Heading>
          {badge}
        </div>
        {description ? <p className="max-w-prose text-sm text-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}
