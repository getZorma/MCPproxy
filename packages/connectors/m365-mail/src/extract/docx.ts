import { ExtractError, finishText, LIMITS } from './types.ts';
import type { ExtractResult } from './types.ts';
import { readDirectory, readEntry } from './zip.ts';

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Only the five predefined XML entities and character references; DTDs are never processed. */
function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * Text of a WordprocessingML part: `w:t` runs, tabs, breaks, paragraphs, table cells (` | `) and
 * rows. A small tokenizer, no XML parser: no DTD, no external entities, no entity expansion.
 */
export function wordXmlToText(xml: string): string {
  const out: string[] = [];
  let inText = false;
  let cellOpen = false;
  const re =
    /<(\/?)([A-Za-z][\w.-]*:)?([A-Za-z][\w.-]*)\b([^>]*?)(\/?)>|<!\[CDATA\[([\s\S]*?)\]\]>|<[!?][^>]*>|([^<]+)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const [, close, ns, local, , selfClose, cdata, text] = m;
    if (text !== undefined) {
      if (inText) out.push(decodeXml(text));
      continue;
    }
    if (cdata !== undefined) {
      if (inText) out.push(cdata);
      continue;
    }
    if (!local || (ns && ns !== 'w:')) continue;
    if (local === 't' || local === 'delText') {
      inText = !close && !selfClose && local === 't';
      continue;
    }
    if (close) {
      if (local === 'p') out.push(cellOpen ? ' ' : '\n');
      else if (local === 'tc') {
        while (out.at(-1) === ' ') out.pop();
        out.push(' | ');
        cellOpen = false;
      } else if (local === 'tr') {
        if (out.at(-1) === ' | ') out.pop();
        out.push('\n');
      }
      continue;
    }
    if (local === 'tab') out.push('\t');
    else if (local === 'br' || local === 'cr') out.push('\n');
    else if (local === 'tc') cellOpen = true;
  }
  return out.join('').replace(/ \| \n/g, '\n');
}

const decoder = new TextDecoder('utf-8', { fatal: false });

export function extractDocx(bytes: Uint8Array, maxChars: number): ExtractResult {
  const entries = readDirectory(bytes);
  const byName = new Map(entries.map((e) => [e.name, e]));
  if (byName.has('EncryptedPackage') || byName.has('EncryptionInfo')) {
    throw new ExtractError('encrypted', 'The document is encrypted');
  }
  const main = byName.get('word/document.xml');
  if (!main)
    throw new ExtractError('unsupported_format', 'Not a Word document (no word/document.xml)');
  let budget = LIMITS.maxPartBytes;
  const read = (name: string): string | undefined => {
    const entry = byName.get(name);
    if (!entry) return undefined;
    const data = readEntry(bytes, entry, budget);
    budget -= data.length;
    return decoder.decode(data);
  };
  const parts = [wordXmlToText(read('word/document.xml') ?? '')];
  for (const [name, title] of [
    ['word/footnotes.xml', 'Footnotes'],
    ['word/endnotes.xml', 'Endnotes'],
  ] as const) {
    if (budget <= 0) break;
    const xml = read(name);
    if (!xml) continue;
    const text = wordXmlToText(xml).trim();
    if (text) parts.push(`\n--- ${title} ---\n${text}`);
  }
  return finishText('docx', parts.join('\n'), maxChars);
}
