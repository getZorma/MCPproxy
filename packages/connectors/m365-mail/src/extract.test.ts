import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { wordXmlToText } from './extract/docx.ts';
import { detectFormat, extractAttachmentText } from './extract/index.ts';
import { readDirectory, readEntry } from './extract/zip.ts';
import { buildDocx, buildPdf } from './testing/fixtures.ts';

const opts = (name: string, contentType = '') => ({ name, contentType, maxChars: 20_000 });

describe('detectFormat', () => {
  it('trusts the bytes over the declared type', () => {
    expect(detectFormat(buildPdf(['x']), 'x.bin', 'application/octet-stream')).toBe('pdf');
    expect(detectFormat(buildDocx(['x']), 'report.docx', '')).toBe('docx');
    expect(detectFormat(buildDocx(['x']), 'archive.zip', 'application/zip')).toBeUndefined();
    expect(detectFormat(strToU8('a,b\n1,2'), 'data.csv', 'text/csv')).toBe('text');
    expect(detectFormat(strToU8('<p>x</p>'), 'page.html', 'text/html')).toBe('html');
    expect(detectFormat(new Uint8Array([1, 0, 2, 3]), 'fake.txt', 'text/plain')).toBeUndefined();
    expect(detectFormat(new Uint8Array([1, 2, 3]), 'image.bmp', 'image/bmp')).toBeUndefined();
  });
});

describe('extractAttachmentText', () => {
  it('decodes plain text, UTF-16 and Windows-1252', async () => {
    const r1 = await extractAttachmentText(
      strToU8('Grüße\r\nZeile 2'),
      opts('a.txt', 'text/plain'),
    );
    expect(r1).toMatchObject({ extracted: true, format: 'text', text: 'Grüße\nZeile 2' });
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hallo', 'utf16le')]);
    expect(await extractAttachmentText(utf16, opts('b.txt', 'text/plain'))).toMatchObject({
      text: 'Hallo',
    });
    const latin = Buffer.from([0x47, 0x72, 0xfc, 0xdf, 0x65]); // "Grüße" in cp1252
    expect(await extractAttachmentText(latin, opts('c.txt', 'text/plain'))).toMatchObject({
      text: 'Grüße',
    });
  });

  it('turns HTML into text', async () => {
    const r = await extractAttachmentText(
      strToU8(
        '<html><head><style>p{}</style></head><body><p>Hi &amp; bye</p><script>x()</script><a href="https://e.com">link</a></body></html>',
      ),
      opts('m.html', 'text/html'),
    );
    expect(r).toMatchObject({ extracted: true, format: 'html' });
    if (r.extracted) {
      expect(r.text).toContain('Hi & bye');
      expect(r.text).toContain('link (https://e.com)');
      expect(r.text).not.toContain('x()');
    }
  });

  it('extracts a DOCX with tables and footnotes in a worker', async () => {
    const docx = buildDocx(['Angebot Nr. 42', 'Preis: 1.000 € & mehr'], {
      table: [
        ['Pos', 'Betrag'],
        ['1', '500'],
      ],
      footnote: 'Gültig 30 Tage',
    });
    const r = await extractAttachmentText(docx, opts('angebot.docx'));
    expect(r).toMatchObject({ extracted: true, format: 'docx', truncated: false });
    if (!r.extracted) return;
    expect(r.text).toContain('Angebot Nr. 42');
    expect(r.text).toContain('Preis: 1.000 € & mehr');
    expect(r.text).toContain('Pos | Betrag');
    expect(r.text).toContain('1 | 500');
    expect(r.text).toContain('--- Footnotes ---\nGültig 30 Tage');
  });

  it('extracts the text layer of a PDF, page by page, and truncates', async () => {
    const pdf = buildPdf(['Rechnung 2026-031', 'Summe 1190 EUR']);
    const r = await extractAttachmentText(pdf, opts('rechnung.pdf', 'application/pdf'));
    expect(r).toMatchObject({ extracted: true, format: 'pdf', pages: 2, pages_read: 2 });
    if (r.extracted) {
      expect(r.text).toContain('--- page 1 ---');
      expect(r.text).toContain('Rechnung 2026-031');
      expect(r.text).toContain('Summe 1190 EUR');
    }
    const short = await extractAttachmentText(pdf, { ...opts('r.pdf'), maxChars: 10 });
    expect(short).toMatchObject({ extracted: true, truncated: true });
    if (short.extracted) expect(short.text.length).toBeLessThanOrEqual(11);
  });

  it('reports a PDF without text layer', async () => {
    const r = await extractAttachmentText(buildPdf(['']), opts('scan.pdf'));
    expect(r).toMatchObject({ extracted: false, reason: 'no_text_layer' });
  });

  it('reports corrupt files instead of throwing', async () => {
    const r = await extractAttachmentText(strToU8('%PDF-1.4 garbage'), opts('bad.pdf'));
    expect(r).toMatchObject({ extracted: false, format: 'pdf' });
    const zip = zipSync({ 'other.xml': strToU8('<x/>') });
    const r2 = await extractAttachmentText(zip, opts('bad.docx'));
    expect(r2).toMatchObject({ extracted: false, reason: 'unsupported_format' });
  });

  it('refuses unsupported formats without parsing', async () => {
    expect(
      await extractAttachmentText(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        opts('x.png', 'image/png'),
      ),
    ).toEqual({
      extracted: false,
      reason: 'unsupported_format',
    });
  });
});

describe('zip limits', () => {
  it('refuses an entry with a suspicious compression ratio before inflating', () => {
    const bomb = zipSync({ 'word/document.xml': new Uint8Array(30 * 1024 * 1024) }, { level: 9 });
    expect(() => readDirectory(bomb)).toThrow(/too large|ratio/);
  });

  it('refuses an entry that inflates to more than its directory declares', () => {
    const zip = zipSync({ 'word/document.xml': strToU8('x'.repeat(5000)) });
    const entries = readDirectory(zip);
    const lying = { ...entries[0]!, size: 100 };
    expect(() => readEntry(zip, lying, 1_000_000)).toThrow(/more than declared/);
  });

  it('reports the bomb as too complex through the public entry point', async () => {
    const bomb = buildDocx(['x'], {
      extra: { 'word/media/big.bin': new Uint8Array(60 * 1024 * 1024) },
    });
    const r = await extractAttachmentText(bomb, opts('bomb.docx'));
    expect(r).toMatchObject({ extracted: false, reason: 'too_complex' });
  });
});

describe('wordXmlToText', () => {
  it('ignores DTDs and does not expand custom entities', () => {
    const xml =
      '<!DOCTYPE x [<!ENTITY a "AAAAAAAAAA">]><w:document xmlns:w="w"><w:p><w:r><w:t>&a;&amp;&#x41;</w:t></w:r></w:p></w:document>';
    expect(wordXmlToText(xml).trim()).toBe('&a;&A');
  });

  it('handles tabs, breaks and deleted text', () => {
    const xml =
      '<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>';
    expect(wordXmlToText(xml)).toBe('a\tb\nc\n');
  });
});
