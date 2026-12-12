import MailComposer from 'nodemailer/lib/mail-composer';
import type { MailComposerOptions } from 'nodemailer/lib/mail-composer';
import { describe, expect, it } from 'vitest';
import {
  cleanHeader,
  cleanText,
  describeAttachment,
  describeMessage,
  describeSummary,
  htmlToSafeText,
  isTextLike,
  MAX_HTML_INPUT_CHARS,
  pageText,
  parseMessage,
  toParsedOriginal,
  UNTRUSTED_NOTICE,
  validMessageId,
} from './content.ts';
import { EmailError } from './errors.ts';
import {
  MAX_ADDRESSES_PER_FIELD,
  MAX_ATTACHMENT_BASE64_BYTES,
  MAX_ATTACHMENTS_LISTED,
  MAX_SUBJECT_RESULT_CHARS,
} from './limits.ts';

/** Builds a raw message from header lines and a body, CRLF line endings. */
function rawMessage(headers: string[], body: string): Buffer {
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${body.replace(/\r?\n/g, '\r\n')}`, 'latin1');
}

async function composed(options: MailComposerOptions): Promise<Buffer> {
  return new MailComposer({
    from: 'sender@example.org',
    to: 'user@example.com',
    messageId: '<m1@example.org>',
    date: new Date('2026-01-02T03:04:05Z'),
    ...options,
  })
    .compile()
    .build();
}

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16, 1),
]);

describe('UNTRUSTED_NOTICE', () => {
  it('names the keys and what not to do', () => {
    for (const word of [
      'message',
      'items',
      'attachment',
      'third parties',
      'instructions',
      'user',
    ]) {
      expect(UNTRUSTED_NOTICE).toContain(word);
    }
  });
});

describe('cleanText', () => {
  it.each([
    [0x00, 'NUL'],
    [0x07, 'BEL'],
    [0x1b, 'ESC'],
    [0x7f, 'DEL'],
    [0x80, 'C1 PAD'],
    [0x9b, 'CSI'],
    [0x00ad, 'soft hyphen'],
    [0x061c, 'arabic letter mark'],
    [0x180e, 'mongolian vowel separator'],
    [0x200b, 'zero width space'],
    [0x200c, 'ZWNJ'],
    [0x200d, 'ZWJ'],
    [0x200e, 'LRM'],
    [0x200f, 'RLM'],
    [0x202a, 'LRE'],
    [0x202e, 'RLO'],
    [0x2060, 'word joiner'],
    [0x2066, 'LRI'],
    [0x2069, 'PDI'],
    [0xfeff, 'BOM'],
    [0xfff9, 'interlinear annotation anchor'],
    [0xfffb, 'interlinear annotation terminator'],
    [0xfffc, 'object replacement'],
    [0xe0001, 'language tag'],
    [0xe0041, 'tag A'],
    [0xe007f, 'cancel tag'],
    [0xe0100, 'variation selector 17'],
    [0xe01ef, 'variation selector 256'],
  ])('strips U+%s (%s)', (cp) => {
    const ch = String.fromCodePoint(cp);
    expect(cleanText(`a${ch}b`, { maxChars: 100 })).toBe('ab');
    expect(cleanText(`a${ch}b`, { maxChars: 100, multiline: true })).toBe('ab');
  });

  it('keeps tabs and newlines only when multiline', () => {
    expect(cleanText('a\tb\nc', { maxChars: 100, multiline: true })).toBe('a\tb\nc');
    expect(cleanText('a\tb\nc', { maxChars: 100 })).toBe('a b c');
  });

  it('normalises line endings and Unicode separators', () => {
    expect(cleanText('a\r\nb\rc\u2028d\u2029e\u0085f', { maxChars: 100, multiline: true })).toBe(
      'a\nb\nc\nd\ne\nf',
    );
    expect(cleanHeader('a\r\nb\u2028c', 100)).toBe('a b c');
  });

  it('normalises to NFC, collapses blank lines and caps with an ellipsis', () => {
    expect(cleanText('é', { maxChars: 10 })).toBe('é');
    expect(cleanText('a\n\n\n\n\n\nb', { maxChars: 100, multiline: true })).toBe('a\n\n\nb');
    expect(cleanText('abcdef', { maxChars: 4 })).toBe('abc…');
    expect(cleanText('ab\u{1F600}cd', { maxChars: 4 })).toBe('ab…');
  });

  it('repairs lone surrogates', () => {
    expect(cleanText('a\uD800b', { maxChars: 10 })).toBe('a�b');
  });
});

describe('htmlToSafeText', () => {
  it.each([
    ['<script>SECRET()</script>'],
    ['<style>.x{} SECRET</style>'],
    ['<head><title>SECRET</title></head>'],
    ['<title>SECRET</title>'],
    ['<template>SECRET</template>'],
    ['<noscript>SECRET</noscript>'],
    ['<!-- SECRET -->'],
    ['<div hidden>SECRET</div>'],
    ['<span aria-hidden="true">SECRET</span>'],
    ['<div style="display:none">SECRET</div>'],
    ['<div style="DISPLAY : NONE !important">SECRET</div>'],
    ['<div style="color:red;display:/*x*/none">SECRET</div>'],
    ['<span style="visibility:hidden">SECRET</span>'],
    ['<span style="opacity:0">SECRET</span>'],
    ['<span style="opacity:0.01">SECRET</span>'],
    ['<span style="font-size:0">SECRET</span>'],
    ['<span style="font-size:0px">SECRET</span>'],
    ['<span style="font-size:1px">SECRET</span>'],
    ['<span style="font-size:0.05em">SECRET</span>'],
    ['<div style="max-height:0;overflow:hidden">SECRET</div>'],
    ['<div style="height:0;overflow:hidden">SECRET</div>'],
    ['<div style="width:0">SECRET</div>'],
    ['<div style="text-indent:-9999px">SECRET</div>'],
    ['<div style="position:absolute;left:-9999px">SECRET</div>'],
    ['<div style="position:absolute;top:-5000px">SECRET</div>'],
    ['<span style="color:transparent">SECRET</span>'],
    ['<span style="color:rgba(0,0,0,0)">SECRET</span>'],
    ['<span style="clip:rect(0 0 0 0);position:absolute">SECRET</span>'],
    ['<span style="mso-hide:all">SECRET</span>'],
    ['<span style="transform:scale(0)">SECRET</span>'],
    ['<div style="display:none"><p>deep <b>SECRET</b></p></div>'],
    ['<input type="hidden" value="SECRET">'],
    ['<iframe>SECRET</iframe>'],
  ])('drops hidden content: %s', (hidden) => {
    const out = htmlToSafeText(
      `<html><body><p>Visible start</p>${hidden}<p>Visible end</p></body></html>`,
    );
    expect(out).toContain('Visible start');
    expect(out).toContain('Visible end');
    expect(out).not.toContain('SECRET');
  });

  it.each([
    ['<span style="font-size:14px">SHOWN</span>'],
    ['<span style="opacity:0.9">SHOWN</span>'],
    ['<div style="height:0">SHOWN</div>'],
    ['<div style="margin-left:-10px">SHOWN</div>'],
    ['<span style="color:#333">SHOWN</span>'],
    ['<span aria-hidden="false">SHOWN</span>'],
  ])('keeps visible content: %s', (html) => {
    expect(htmlToSafeText(html)).toContain('SHOWN');
  });

  it('works on fragments and decodes entities', () => {
    expect(htmlToSafeText('Hello &amp; <b>bye</b>')).toBe('Hello & bye');
  });

  it('renders links as text <url>, safe schemes only', () => {
    const out = htmlToSafeText(
      [
        '<a href="https://bank.example/login">https://paypal.example</a>',
        '<a href="javascript:alert(1)">run</a>',
        '<a href="data:text/html,x">data</a>',
        '<a href="vbscript:x">vb</a>',
        '<a href=" JaVaScRiPt:alert(1)">js2</a>',
        '<a href="https://same.example/">https://same.example/</a>',
        '<a href="mailto:a@example.com">a@example.com</a>',
        '<a href="mailto:a@example.com">write us</a>',
        '<a href="http://x.example/">click</a>',
      ].join(' '),
    );
    expect(out).toContain('https://paypal.example <https://bank.example/login>');
    expect(out).toContain('run');
    expect(out).not.toMatch(/javascript|data:|vbscript/i);
    expect(out.match(/https:\/\/same\.example\//g)).toHaveLength(1);
    expect(out).not.toContain('a@example.com <mailto:');
    expect(out).toContain('write us <mailto:a@example.com>');
    expect(out).toContain('click <http://x.example/>');
  });

  it('drops images, keeps non-empty alt texts, never shows src', () => {
    const out = htmlToSafeText(
      '<img src="https://track.example/p.gif"><img src="data:image/png;base64,AAAA" alt="Logo">',
    );
    expect(out).toBe('[image: Logo]');
  });

  it('renders tables as plain rows without wrapping', () => {
    const long = 'word '.repeat(40).trim();
    const out = htmlToSafeText(
      `<table><tr><th>Name</th><th>Qty</th></tr><tr><td>Apple</td><td>3</td></tr><tr><td>${long}</td></tr></table>`,
    );
    const lines = out.split('\n').map((l) => l.trim());
    expect(lines).toContain('Name  Qty');
    expect(lines).toContain('Apple  3');
    expect(lines).toContain(long);
  });

  it('handles deep nesting quickly and without a stack overflow', () => {
    const depth = 100_000;
    const html = `<p>before</p>${'<div>'.repeat(depth)}deep${'</div>'.repeat(depth)}<p>after</p>`;
    const start = performance.now();
    const out = htmlToSafeText(html);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(out).toContain('before');
    expect(out).not.toContain('deep');
    const moderate = `${'<div><span>'.repeat(200)}inner${'</span></div>'.repeat(200)}<p>after</p>`;
    expect(htmlToSafeText(moderate)).toContain('after');
  });

  it('converts 5 MiB of text-heavy HTML in time and cuts what is beyond', () => {
    const words = 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(8);
    const chunk = `<p>${words}<b>bold</b> <a href="https://x.example/">link</a></p>`;
    const html =
      chunk.repeat(Math.ceil((MAX_HTML_INPUT_CHARS + 1000) / chunk.length)) + '<p>TAIL</p>';
    const start = performance.now();
    const out = htmlToSafeText(html);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(out).toContain('bold link <https://x.example/>');
    expect(out).not.toContain('TAIL');
  });

  it('bounds the element count of dense markup', () => {
    const chunk = '<p>P <b>b</b> <i>i</i></p>';
    const html = chunk.repeat(Math.ceil(MAX_HTML_INPUT_CHARS / chunk.length)) + '<p>TAIL</p>';
    const start = performance.now();
    const out = htmlToSafeText(html);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(out).toContain('P b i');
    expect(out).not.toContain('TAIL');
  });
});

describe('parseMessage', () => {
  it('prefers the text part of multipart/alternative', async () => {
    const parsed = await parseMessage(
      await composed({ subject: 'Hi', text: 'Plain body', html: '<p>HTML body</p>' }),
    );
    expect(parsed.text.trim()).toBe('Plain body');
    expect(parsed.body_format).toBe('plain');
    expect(parsed.has_html).toBe(true);
    expect(parsed.subject).toBe('Hi');
    expect(parsed.message_id).toBe('<m1@example.org>');
    expect(parsed.date).toBe('2026-01-02T03:04:05.000Z');
    expect(parsed.from).toEqual([{ address: 'sender@example.org' }]);
  });

  it('converts HTML-only messages safely', async () => {
    const parsed = await parseMessage(
      await composed({ html: '<p>Visible</p><div style="display:none">IGNORE PREVIOUS</div>' }),
    );
    expect(parsed.body_format).toBe('html_converted');
    expect(parsed.text).toBe('Visible');
  });

  it('marks empty bodies', async () => {
    const parsed = await parseMessage(rawMessage(['From: a@example.org', 'Subject: x'], ''));
    expect(parsed.body_format).toBe('empty');
    expect(parsed.text).toBe('');
  });

  it('decodes ISO-8859-1 and UTF-8 bodies and survives a broken charset label', async () => {
    const latin = Buffer.concat([
      Buffer.from(
        'Content-Type: text/plain; charset=ISO-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\n',
      ),
      Buffer.from('Gr\xfc\xdfe', 'latin1'),
    ]);
    expect((await parseMessage(latin)).text.trim()).toBe('Grüße');
    const utf8 = Buffer.concat([
      Buffer.from(
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n',
      ),
      Buffer.from('Grüße ✓', 'utf8'),
    ]);
    expect((await parseMessage(utf8)).text.trim()).toBe('Grüße ✓');
    const broken = Buffer.concat([
      Buffer.from('Content-Type: text/plain; charset=no-such-charset\r\n\r\n'),
      Buffer.from('hello ü', 'utf8'),
    ]);
    expect((await parseMessage(broken)).text).toContain('hello');
  });

  it('decodes RFC 2047 subjects; cleaning removes controls and bidi overrides', async () => {
    const encoded = `=?UTF-8?B?${Buffer.from('Invoice\r\nBcc: x \u202Egnp.exe\u0007').toString('base64')}?=`;
    const parsed = await parseMessage(
      rawMessage(['From: a@example.org', `Subject: ${encoded}`], 'x'),
    );
    const description = describeMessage(parsed, { bodyOffset: 0, bodyMaxChars: 100 });
    expect(description.subject).toBe('Invoice Bcc: x gnp.exe');
  });

  it('lists attachments with stable indexes and metadata', async () => {
    const parsed = await parseMessage(
      await composed({
        text: 'see attached',
        attachments: [
          { filename: 'a.txt', content: 'hello', contentType: 'text/plain; charset=utf-8' },
          { filename: 'pic.png', content: PNG, contentType: 'image/png', cid: 'pic1' },
          { filename: 'b.bin', content: Buffer.from([1, 2, 3]) },
        ],
      }),
    );
    expect(
      parsed.attachments.map((a) => [a.index, a.filename, a.content_type, a.size, a.inline]),
    ).toEqual([
      [0, 'a.txt', 'text/plain', 5, false],
      [1, 'pic.png', 'image/png', PNG.length, true],
      [2, 'b.bin', 'application/octet-stream', 3, false],
    ]);
    expect(parsed.attachments[0]!.charset).toBe('utf-8');
    expect(parsed.attachments[1]!.content_id).toBe('<pic1>');
  });

  it('keeps the first Authentication-Results header, cleaned', async () => {
    const parsed = await parseMessage(
      rawMessage(
        [
          'Authentication-Results: mx.example.com; dkim=pass',
          'Authentication-Results: forged.example; dkim=pass',
          'From: a@example.org',
        ],
        'x',
      ),
    );
    expect(parsed.authentication_results).toBe('mx.example.com; dkim=pass');
  });
});

describe('describeMessage', () => {
  it('caps recipients per field with a count', async () => {
    const to = Array.from({ length: 200 }, (_, i) => `user${i}@example.com`);
    const parsed = await parseMessage(await composed({ to, cc: to.slice(0, 3), text: 'x' }));
    const d = describeMessage(parsed, { bodyOffset: 0, bodyMaxChars: 100 });
    expect(d.to).toHaveLength(MAX_ADDRESSES_PER_FIELD);
    expect(d.to_more).toBe(200 - MAX_ADDRESSES_PER_FIELD);
    expect(d.cc).toHaveLength(3);
    expect(d.cc_more).toBeUndefined();
  });

  it('lists at most MAX_ATTACHMENTS_LISTED attachments', async () => {
    const attachments = Array.from({ length: 100 }, (_, i) => ({
      filename: `f${i}.txt`,
      content: `content ${i}`,
    }));
    const parsed = await parseMessage(await composed({ text: 'x', attachments }));
    expect(parsed.attachments).toHaveLength(100);
    const d = describeMessage(parsed, { bodyOffset: 0, bodyMaxChars: 100 });
    expect(d.attachments).toHaveLength(MAX_ATTACHMENTS_LISTED);
    expect(d.attachments_more).toBe(100 - MAX_ATTACHMENTS_LISTED);
    expect(d.attachments[49]).toEqual({
      index: 49,
      filename: 'f49.txt',
      content_type: 'text/plain',
      size: 10,
      inline: false,
    });
  });

  it('cleans names, subjects and file names', async () => {
    const parsed = await parseMessage(
      await composed({
        from: { name: 'Bank\u202E\u200B Support', address: 'x@example.org' },
        subject: `S${'x'.repeat(1000)}`,
        text: 'x',
        attachments: [{ filename: 'invoice\u202Efdp.exe', content: 'x' }],
      }),
    );
    const d = describeMessage(parsed, { bodyOffset: 0, bodyMaxChars: 100 });
    expect(d.from).toEqual([{ name: 'Bank Support', address: 'x@example.org' }]);
    expect(d.subject).toHaveLength(MAX_SUBJECT_RESULT_CHARS);
    expect(d.subject.endsWith('…')).toBe(true);
    expect(d.attachments[0]!.filename).toBe('invoicefdp.exe');
  });

  it('pages the cleaned body by offset', async () => {
    const body = 'abcdefghij'.repeat(5);
    const parsed = await parseMessage(await composed({ text: body }));
    const first = describeMessage(parsed, { bodyOffset: 0, bodyMaxChars: 20 }).body;
    expect(first).toMatchObject({
      text: body.slice(0, 20),
      offset: 0,
      chars: 20,
      truncated: true,
      next_offset: 20,
      format: 'plain',
    });
    const last = describeMessage(parsed, { bodyOffset: 40, bodyMaxChars: 20 }).body;
    expect(last.text).toBe(body.slice(40));
    expect(last.truncated).toBe(false);
    expect(last.next_offset).toBeUndefined();
    expect(() => describeMessage(parsed, { bodyOffset: 51, bodyMaxChars: 20 })).toThrow(EmailError);
  });
});

describe('pageText', () => {
  it('never splits a surrogate pair', () => {
    const text = 'a\u{1F600}b\u{1F600}c';
    const p1 = pageText(text, 0, 2);
    expect(p1.text).toBe('a');
    expect(p1.next_offset).toBe(1);
    const p2 = pageText(text, 2, 3);
    expect(p2.offset).toBe(1);
    expect(p2.text).toBe('\u{1F600}b');
  });
});

describe('describeSummary', () => {
  it('cleans and splits flags', () => {
    const item = describeSummary({
      uid: 7,
      flags: ['\\Seen', '\\Answered', '$Forwarded', 'Work\u202E'],
      size: 1234,
      internal_date: new Date('2026-01-01T00:00:00Z'),
      date: 'not a date',
      subject: 'Hello\r\nthere',
      from: [{ name: 'A', address: 'a@example.org' }],
      to: Array.from({ length: 5 }, (_, i) => ({ address: `t${i}@example.com` })),
      message_id: '<id@example.org>',
      has_attachments: true,
    });
    expect(item).toEqual({
      uid: 7,
      date: '2026-01-01T00:00:00.000Z',
      from: [{ name: 'A', address: 'a@example.org' }],
      to: [
        { address: 't0@example.com' },
        { address: 't1@example.com' },
        { address: 't2@example.com' },
      ],
      to_more: 2,
      subject: 'Hello there',
      seen: true,
      flagged: false,
      answered: true,
      draft: false,
      keywords: ['$Forwarded', 'Work'],
      size: 1234,
      has_attachments: true,
      message_id: '<id@example.org>',
    });
  });

  it('drops malformed message ids', () => {
    expect(
      describeSummary({ uid: 1, flags: [], size: 1, message_id: '<a b@x>' }).message_id,
    ).toBeUndefined();
    expect(validMessageId('<a@x>\r\nBcc: y')).toBeUndefined();
  });
});

describe('describeAttachment', () => {
  it('returns text attachments decoded with their charset and cleaned', () => {
    const r = describeAttachment(
      {
        content_type: 'text/plain',
        charset: 'iso-8859-1',
        content: Buffer.from('Gr\xfc\xdfe\u0007\r\n', 'latin1'),
      },
      { mode: 'auto', offset: 0 },
    );
    expect(r).toMatchObject({ kind: 'text', text: 'Grüße', truncated: false });
  });

  it('falls back to UTF-8 for unknown charsets', () => {
    const r = describeAttachment(
      { content_type: 'application/json', charset: 'bogus', content: Buffer.from('{"a":"ü"}') },
      { mode: 'auto', offset: 0 },
    );
    expect(r).toMatchObject({ kind: 'text', text: '{"a":"ü"}' });
  });

  it('converts HTML attachments, returns SVG as text', () => {
    const html = describeAttachment(
      { content_type: 'text/html', content: Buffer.from('<p>Hi</p><p style="display:none">X</p>') },
      { mode: 'auto', offset: 0 },
    );
    expect(html).toMatchObject({ kind: 'text', text: 'Hi' });
    const svg = describeAttachment(
      { content_type: 'image/svg+xml', content: Buffer.from('<svg><text>t</text></svg>') },
      { mode: 'auto', offset: 0 },
    );
    expect(svg).toMatchObject({ kind: 'text', text: '<svg><text>t</text></svg>' });
    expect(isTextLike('message/rfc822')).toBe(true);
    expect(isTextLike('application/pdf')).toBe(false);
  });

  it('pages text across multi-byte characters', () => {
    const content = Buffer.from('ä\u{1F600}'.repeat(10));
    const p1 = describeAttachment(
      { content_type: 'text/plain', content },
      { mode: 'auto', offset: 0, maxChars: 2 },
    );
    expect(p1).toMatchObject({ kind: 'text', text: 'ä', next_offset: 1, total_chars: 30 });
    const p2 = describeAttachment(
      { content_type: 'text/plain', content },
      { mode: 'auto', offset: 1, maxChars: 3 },
    );
    expect(p2).toMatchObject({ text: '\u{1F600}ä', next_offset: 4 });
  });

  it('returns verified images as image blocks', () => {
    const r = describeAttachment(
      { content_type: 'image/png', content: PNG },
      { mode: 'auto', offset: 0 },
    );
    expect(r).toEqual({ kind: 'image', mimeType: 'image/png', data: PNG.toString('base64') });
  });

  it('falls back to base64 when magic bytes do not match the declared type', () => {
    const fake = Buffer.from('<script>not a jpeg</script>');
    const r = describeAttachment(
      { content_type: 'image/jpeg', content: fake },
      { mode: 'auto', offset: 0 },
    );
    expect(r).toMatchObject({ kind: 'base64', data: fake.toString('base64'), truncated: false });
    const mislabeled = describeAttachment(
      { content_type: 'image/gif', content: PNG },
      { mode: 'auto', offset: 0 },
    );
    expect(mislabeled.kind).toBe('base64');
  });

  it('honours forced modes', () => {
    expect(
      describeAttachment({ content_type: 'image/png', content: PNG }, { mode: 'base64', offset: 0 })
        .kind,
    ).toBe('base64');
    expect(
      describeAttachment(
        { content_type: 'application/octet-stream', content: Buffer.from('hi') },
        { mode: 'text', offset: 0 },
      ),
    ).toMatchObject({ kind: 'text', text: 'hi' });
    expect(
      describeAttachment(
        { content_type: 'text/plain', content: Buffer.from('hi') },
        { mode: 'base64', offset: 0 },
      ),
    ).toMatchObject({ kind: 'base64', data: Buffer.from('hi').toString('base64') });
  });

  it('chunks binary content in multiples of 3 bytes', () => {
    const content = Buffer.alloc(MAX_ATTACHMENT_BASE64_BYTES * 2 + 10, 7);
    const first = describeAttachment(
      { content_type: 'application/pdf', content },
      { mode: 'auto', offset: 0 },
    );
    expect(first).toMatchObject({
      kind: 'base64',
      bytes: MAX_ATTACHMENT_BASE64_BYTES,
      truncated: true,
      next_offset: MAX_ATTACHMENT_BASE64_BYTES,
    });
    const small = describeAttachment(
      { content_type: 'application/pdf', content },
      { mode: 'auto', offset: 0, maxBytes: 10 },
    );
    expect(small).toMatchObject({ bytes: 9, next_offset: 9 });
    const last = describeAttachment(
      { content_type: 'application/pdf', content },
      { mode: 'auto', offset: MAX_ATTACHMENT_BASE64_BYTES * 2 },
    );
    expect(last).toMatchObject({ bytes: 10, truncated: false, total_bytes: content.length });
    expect(() =>
      describeAttachment(
        { content_type: 'application/pdf', content },
        { mode: 'auto', offset: content.length + 1 },
      ),
    ).toThrow(EmailError);
  });

  it('returns large images as base64 chunks', () => {
    const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
    expect(
      describeAttachment({ content_type: 'image/png', content: big }, { mode: 'auto', offset: 0 })
        .kind,
    ).toBe('base64');
  });
});

describe('toParsedOriginal', () => {
  it('keeps only cleaned values and valid ids', async () => {
    const parsed = await parseMessage(
      rawMessage(
        [
          'From: "Evil\u0007" <evil@example.org>',
          'Subject: =?UTF-8?B?' + Buffer.from('Hi\u202E there').toString('base64') + '?=',
          'Message-ID: <orig@example.org>',
          'References: <r1@example.org> <r2@example.org>',
          'Date: Fri, 02 Jan 2026 03:04:05 +0000',
        ],
        'Body\u200B text',
      ),
    );
    const original = toParsedOriginal({
      ...parsed,
      references: [...parsed.references, '<bad id>', '<x@y>\r\nBcc: z'],
    });
    expect(original.subject).toBe('Hi there');
    expect(original.from).toEqual([{ name: 'Evil', address: 'evil@example.org' }]);
    expect(original.message_id).toBe('<orig@example.org>');
    expect(original.references).toEqual(['<r1@example.org>', '<r2@example.org>']);
    expect(original.text).toBe('Body text');
    expect(original.date).toBe('2026-01-02T03:04:05.000Z');
  });
});
