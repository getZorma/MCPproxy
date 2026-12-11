import { allSnippets, type SnippetInput } from '@/lib/snippets';
import { ClientSnippetTabs } from './client-snippet-tabs';
import { CodeSnippet } from './ui/code-snippet';

export type ClientSnippetsProps = SnippetInput;

/**
 * Tabbed copy-paste configuration for the supported MCP clients. Server Component: the code is
 * highlighted on the server; each tab shows the file it belongs in and a short hint.
 */
export function ClientSnippets(props: ClientSnippetsProps) {
  const tabs = allSnippets(props).map((snippet) => ({
    id: snippet.id,
    label: snippet.label,
    panel: (
      <div className="space-y-3">
        <CodeSnippet code={snippet.code} language={snippet.language} title={snippet.target} />
        <p className="text-sm text-muted">{snippet.hint}</p>
      </div>
    ),
  }));
  return <ClientSnippetTabs tabs={tabs} />;
}
