import { createHighlighterCore, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

export type CodeLanguage = 'bash' | 'json' | 'text';

const KEY = Symbol.for('zorma.ui.shiki');
type Holder = { [KEY]?: Promise<HighlighterCore> };

/** One highlighter per process, with only the languages and themes the dashboard needs. */
function getHighlighter(): Promise<HighlighterCore> {
  const holder = globalThis as Holder;
  holder[KEY] ??= createHighlighterCore({
    themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
    langs: [import('shiki/langs/bash.mjs'), import('shiki/langs/json.mjs')],
    engine: createJavaScriptRegexEngine(),
  });
  return holder[KEY];
}

/**
 * Highlights `code` on the server. Both themes are emitted as CSS variables (`--shiki-light`,
 * `--shiki-dark`); the wrapper picks one through the `dark` class. Output is safe to inject: shiki
 * escapes the source text.
 */
export async function highlightToHtml(code: string, lang: CodeLanguage): Promise<string> {
  const highlighter = await getHighlighter();
  return highlighter.codeToHtml(code, {
    lang,
    themes: { light: 'github-light', dark: 'github-dark' },
    defaultColor: false,
  });
}
