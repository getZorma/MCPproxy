'use client';

import { cn } from './cn';
import { CopyButton } from './copy-button';

export interface PlainCodeProps {
  code: string;
  /** Caption above the code: a file name or "Terminal". */
  title: string;
  className?: string;
}

/**
 * Code block rendered in the browser, for content that only exists there (a token that was just
 * created). Server-side highlighting is not possible for it, so there is none.
 */
export function PlainCode({ code, title, className }: PlainCodeProps) {
  return (
    <figure
      className={cn(
        'overflow-hidden rounded-lg border border-border bg-background-secondary',
        className,
      )}
    >
      <figcaption className="flex items-center justify-between gap-2 border-b border-separator px-3 py-1.5">
        <span className="truncate text-xs text-muted">{title}</span>
        <CopyButton value={code} label={`Copy ${title}`} />
      </figcaption>
      <pre
        className="overflow-x-auto p-3 font-mono text-[13px] leading-relaxed text-foreground"
        tabIndex={0}
        aria-label={`${title} code`}
      >
        <code>{code}</code>
      </pre>
    </figure>
  );
}
