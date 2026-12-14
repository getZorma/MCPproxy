import { getDocumentProxy } from 'unpdf';
import { ExtractError, finishText, LIMITS } from './types.ts';
import type { ExtractResult } from './types.ts';

export function isPdf(bytes: Uint8Array): boolean {
  // `%PDF-` within the first 1024 bytes, as readers accept
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

interface TextItem {
  str?: string;
  hasEOL?: boolean;
}

/**
 * Text layer of a PDF with Mozilla pdf.js (through unpdf): no font faces or system fonts loaded,
 * nothing rendered, at most `LIMITS.maxPdfPages` pages.
 */
export async function extractPdf(bytes: Uint8Array, maxChars: number): Promise<ExtractResult> {
  let doc;
  try {
    doc = await getDocumentProxy(new Uint8Array(bytes), {
      disableFontFace: true,
      useSystemFonts: false,
      stopAtErrors: false,
      verbosity: 0,
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'PasswordException')
      throw new ExtractError('encrypted', 'The PDF is password-protected');
    throw new ExtractError('corrupt', 'The PDF could not be read');
  }
  try {
    const pages = doc.numPages;
    const toRead = Math.min(pages, LIMITS.maxPdfPages);
    const out: string[] = [];
    let chars = 0;
    let read = 0;
    for (let n = 1; n <= toRead; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const text = (content.items as TextItem[])
        .map((i) => `${i.str ?? ''}${i.hasEOL ? '\n' : ''}`)
        .join('')
        .trim();
      page.cleanup();
      read = n;
      if (text) {
        out.push(pages > 1 ? `--- page ${n} ---\n${text}` : text);
        chars += text.length;
      }
      // enough text for the answer; the rest would be cut anyway
      if (chars > maxChars * 1.2) break;
    }
    if (out.length === 0) {
      return {
        extracted: false,
        format: 'pdf',
        reason: 'no_text_layer',
        message: 'The PDF has no text layer (probably scanned); OCR is not supported.',
      };
    }
    const result = finishText('pdf', out.join('\n\n'), maxChars, { pages, pages_read: read });
    if (result.extracted && read < pages) result.truncated = true;
    return result;
  } finally {
    await doc.loadingTask.destroy();
  }
}
