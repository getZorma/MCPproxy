import { CopyButton } from './copy-button';
import { cn } from './cn';
import { highlightToHtml, type CodeLanguage } from './highlight';

export interface CodeSnippetProps {
  code: string;
  language?: CodeLanguage;
  /** Caption above the code: a file name or "Terminal". */
  title?: string;
  /** Text copied instead of `code`, e.g. the command without a prompt. */
  copyValue?: string;
  className?: string;
}

/**
 * Server Component: highlights with shiki at render time and ships no highlighter to the browser.
 * Only the copy button is a client island.
 */
export async function CodeSnippet({
  code,
  language = 'text',
  title,
  copyValue,
  className,
}: CodeSnippetProps) {
  const html = await highlightToHtml(code, language);
  return (
    <figure
      className={cn(
        'overflow-hidden rounded-lg border border-border bg-background-secondary',
        className,
      )}
    >
      <figcaption className="flex items-center justify-between gap-2 border-b border-separator px-3 py-1.5">
        <span className="truncate text-xs text-muted">{title ?? language}</span>
        <CopyButton value={copyValue ?? code} label={`Copy ${title ?? 'code'}`} />
      </figcaption>
      <div
        // Shiki output is generated from escaped source text.
        dangerouslySetInnerHTML={{ __html: html }}
        className="overflow-x-auto p-3 text-[13px] leading-relaxed [&_pre]:!bg-transparent [&_pre]:m-0 [&_pre]:font-mono [&_span]:text-(--shiki-light) dark:[&_span]:text-(--shiki-dark)"
        tabIndex={0}
        role="region"
        aria-label={title ? `${title} code` : 'Code'}
      />
    </figure>
  );
}
