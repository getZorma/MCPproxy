import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  assertSingleLine,
  attachmentsArg,
  bodyArg,
  checkAllowedRecipients,
  contentTypeFor,
  formatAddress,
  parseRecipient,
  parseRecipientList,
  recipientsArgs,
  resolveAttachments,
  sameAddress,
  subjectArg,
} from './addresses.ts';
import { parseAllowedRecipients } from './config.ts';
import { EmailError } from './errors.ts';
import { MAX_COMPOSE_ATTACHMENT_BYTES, MAX_RECIPIENTS } from './limits.ts';

function errorOf(fn: () => unknown): EmailError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EmailError);
    return err as EmailError;
  }
  throw new Error('expected an error');
}

describe('parseRecipient', () => {
  it.each([
    ['a@b.example', { address: 'a@b.example' }],
    ['  a@b.example  ', { address: 'a@b.example' }],
    ['First.Last+tag@Example.COM', { address: 'First.Last+tag@example.com' }],
    ['Jane Doe <jane@example.com>', { address: 'jane@example.com', name: 'Jane Doe' }],
    ['"Doe, Jane" <jane@example.com>', { address: 'jane@example.com', name: 'Doe, Jane' }],
    ['"Say \\"hi\\"" <jane@example.com>', { address: 'jane@example.com', name: 'Say "hi"' }],
    ['<jane@example.com>', { address: 'jane@example.com' }],
    ['Jürgen <j@bücher.example>', { address: 'j@xn--bcher-kva.example', name: 'Jürgen' }],
    ['a@sub.domain.example.org', { address: 'a@sub.domain.example.org' }],
    ['"A\u200Bdmin\u202E" <a@example.com>', { address: 'a@example.com', name: 'Admin' }],
    ["o'brien@example.com", { address: "o'brien@example.com" }],
  ])('accepts %j', (input, expected) => {
    expect(parseRecipient(input)).toEqual(expected);
  });

  it.each([
    ['a@example.com\r\nBcc: evil@example.org', 'control character'],
    ['a@example.com\n', 'control character'],
    ['a@exa\u0000mple.com', 'control character'],
    ['Name\u2028 <a@example.com>', 'control character'],
    ['a@example.com\u0085', 'control character'],
    ['a@example.com, b@example.com', 'more than one'],
    ['a@example.com b@example.com', 'more than one'],
    ['<a@example.com>, <b@example.com>', 'more than one address'],
    ['team: a@example.com, b@example.com;', 'group syntax'],
    ['Team: <a@example.com>', 'group syntax'],
    ['a@example.com (comment)', 'comments'],
    ['Name (x) <a@example.com>', 'comments'],
    ['<@relay.example:a@example.com>', 'route'],
    ['@relay.example:a@example.com', 'route'],
    ['example.com', 'no @'],
    ['a@b@example.com', 'more than one @'],
    [`${'a'.repeat(65)}@example.com`, 'longer than 64'],
    ['jürgen@example.com', 'ASCII'],
    ['"quoted local"@example.com', 'quoted local'],
    ['a..b@example.com', 'not accepted'],
    ['.a@example.com', 'not accepted'],
    ['a@localhost', 'at least one dot'],
    ['a@[192.0.2.1]', 'IP address'],
    ['a@192.0.2.1', 'IP addresses'],
    ['a@-bad.example', 'label'],
    ['a@bad_.example', 'label'],
    ['a@example.com.', 'end with a dot'],
    [`a@${'b'.repeat(64)}.example`, 'not a valid host name'],
    [
      `${'a'.repeat(64)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example`,
      'longer than 254',
    ],
    ['a@exa\u200Bmple.com', 'invisible'],
    ['Name <>', 'empty'],
    ['', 'empty'],
    [`${'N'.repeat(101)} <a@example.com>`, 'longer than 100'],
    ['Jane@Home <a@example.com>', 'double quotes'],
    ['"unterminated <a@example.com>', 'malformed'],
  ])('rejects %j', (input, reason) => {
    const err = errorOf(() => parseRecipient(input, 'to[0]'));
    expect(err.code).toBe('invalid_argument');
    expect(err.message).toContain(reason);
    expect(err.details).toEqual({ fields: { 'to[0]': expect.stringContaining(reason) } });
    expect(err.message).not.toMatch(/[\r\n\u2028]/);
  });
});

describe('parseRecipientList', () => {
  it('dedupes case-insensitively, to before cc before bcc', () => {
    const set = parseRecipientList(
      {
        to: ['a@example.com'],
        cc: ['A@EXAMPLE.com', 'b@example.com'],
        bcc: ['B@example.com', 'c@example.com'],
      },
      { requireOne: true },
    );
    expect(set).toEqual({
      to: [{ address: 'a@example.com' }],
      cc: [{ address: 'b@example.com' }],
      bcc: [{ address: 'c@example.com' }],
    });
  });

  it('names every invalid entry by field and index', () => {
    const err = errorOf(() =>
      parseRecipientList(
        { to: ['ok@example.com', 'bad'], bcc: ['x@[1.2.3.4]'] },
        { requireOne: true },
      ),
    );
    expect(err.code).toBe('invalid_argument');
    expect(Object.keys((err.details as { fields: object }).fields)).toEqual(['to[1]', 'bcc[0]']);
  });

  it('enforces MAX_RECIPIENTS after dedupe', () => {
    const many = Array.from({ length: MAX_RECIPIENTS }, (_, i) => `u${i}@example.com`);
    expect(() =>
      parseRecipientList({ to: many, cc: [many[0]!] }, { requireOne: true }),
    ).not.toThrow();
    const err = errorOf(() =>
      parseRecipientList({ to: many, cc: ['extra@example.com'] }, { requireOne: true }),
    );
    expect(err.message).toContain('Too many recipients');
  });

  it('requires one recipient only when asked', () => {
    expect(parseRecipientList({}, { requireOne: false })).toEqual({ to: [], cc: [], bcc: [] });
    expect(errorOf(() => parseRecipientList({ to: [] }, { requireOne: true })).message).toContain(
      'At least one recipient',
    );
  });
});

describe('checkAllowedRecipients', () => {
  const allowed = parseAllowedRecipients('example.com, partner@example.org');

  it('allows everything without a list', () => {
    expect(() => checkAllowedRecipients([{ address: 'x@any.example' }], undefined)).not.toThrow();
  });

  it('matches exact domains and addresses case-insensitively', () => {
    expect(() =>
      checkAllowedRecipients(
        [{ address: 'Someone@Example.COM' }, { address: 'PARTNER@example.org' }],
        allowed,
      ),
    ).not.toThrow();
  });

  it('refuses subdomains, other addresses of an allowed address domain and look-alikes', () => {
    const err = errorOf(() =>
      checkAllowedRecipients(
        [
          { address: 'a@sub.example.com' },
          { address: 'other@example.org' },
          { address: 'a@example.com.evil.example' },
          { address: 'ok@example.com' },
        ],
        allowed,
      ),
    );
    expect(err.code).toBe('recipient_not_allowed');
    expect(err.message).toContain('administrator');
    expect(err.details).toEqual({
      refused: ['a@sub.example.com', 'other@example.org', 'a@example.com.evil.example'],
    });
  });
});

describe('helpers', () => {
  it('formatAddress quotes names with specials', () => {
    expect(formatAddress({ address: 'a@example.com' })).toBe('a@example.com');
    expect(formatAddress({ address: 'a@example.com', name: 'Jane Doe' })).toBe(
      'Jane Doe <a@example.com>',
    );
    expect(formatAddress({ address: 'a@example.com', name: 'Doe, "J"' })).toBe(
      '"Doe, \\"J\\"" <a@example.com>',
    );
  });

  it('sameAddress ignores case and IDN spelling', () => {
    expect(sameAddress('A@Example.com', { address: 'a@example.COM' })).toBe(true);
    expect(sameAddress('a@bücher.example', 'a@xn--bcher-kva.example')).toBe(true);
    expect(sameAddress('a@example.com', 'b@example.com')).toBe(false);
  });

  it('assertSingleLine rejects line breaks and controls', () => {
    expect(assertSingleLine('Hello ü', 'subject')).toBe('Hello ü');
    for (const bad of ['a\r\nb', 'a\nb', 'a\u2028b', 'a\u0085b', 'a\u0000b', 'a\tb']) {
      expect(errorOf(() => assertSingleLine(bad, 'subject')).code).toBe('invalid_argument');
    }
  });
});

describe('zod arguments', () => {
  const schema = z.object({
    ...recipientsArgs,
    subject: subjectArg,
    body: bodyArg,
    attachments: attachmentsArg,
  });

  it('describes every property', () => {
    const json = z.toJSONSchema(schema) as {
      properties: Record<string, { description?: string }>;
    };
    for (const [key, prop] of Object.entries(json.properties)) {
      expect(prop.description, key).toBeTruthy();
    }
    const item = (
      json.properties.attachments as unknown as {
        items: { properties: Record<string, { description?: string }> };
      }
    ).items;
    for (const [key, prop] of Object.entries(item.properties)) {
      expect(prop.description, key).toBeTruthy();
    }
  });

  it('rejects multi-line subjects and recipients at validation', () => {
    expect(schema.safeParse({ subject: 'a\r\nBcc: x@example.org', body: '' }).success).toBe(false);
    expect(
      schema.safeParse({ subject: 'ok', body: '', to: ['a@example.com\r\nX: y'] }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ subject: 'ok', body: 'line1\nline2', to: ['a@example.com'] }).success,
    ).toBe(true);
  });

  it.each([
    [{ filename: 'a.txt', content_text: 'x' }, true],
    [{ filename: 'a.bin', content_base64: 'AAEC' }, true],
    [{ filename: 'a.bin', content_base64: 'AAE=' }, true],
    [{ filename: 'a.bin', content_base64: 'AAE' }, false],
    [{ filename: 'a.bin', content_base64: 'AA\nEC' }, false],
    [{ filename: 'a.bin', content_base64: 'AA-_' }, false],
    [{ filename: 'a.txt' }, false],
    [{ filename: 'a.txt', content_text: 'x', content_base64: 'AAEC' }, false],
    [{ filename: '../a.txt', content_text: 'x' }, false],
    [{ filename: 'a\\b.txt', content_text: 'x' }, false],
    [{ filename: '..', content_text: 'x' }, false],
    [{ filename: 'a"\r\nContent-Type: text/html', content_text: 'x' }, false],
    [{ filename: 'a.txt', content_type: 'text/plain', content_text: 'x' }, true],
    [{ filename: 'a.txt', content_type: 'text/plain; charset=utf-8', content_text: 'x' }, false],
    [{ filename: 'a.txt', content_type: 'text', content_text: 'x' }, false],
  ])('attachment %j valid=%s', (attachment, valid) => {
    expect(attachmentsArg.safeParse([attachment]).success).toBe(valid);
  });

  it('caps the total decoded attachment size', () => {
    const half = 'x'.repeat(MAX_COMPOSE_ATTACHMENT_BYTES / 2);
    expect(
      attachmentsArg.safeParse([
        { filename: 'a', content_text: half },
        { filename: 'b', content_text: half },
      ]).success,
    ).toBe(true);
    expect(
      attachmentsArg.safeParse([
        { filename: 'a', content_text: half },
        { filename: 'b', content_text: `${half}x` },
      ]).success,
    ).toBe(false);
  });
});

describe('resolveAttachments', () => {
  it('decodes content and derives content types', () => {
    const out = resolveAttachments([
      { filename: 'notes.txt', content_text: 'hé' },
      { filename: 'pic.png', content_base64: Buffer.from([1, 2, 3]).toString('base64') },
      { filename: 'blob', content_base64: 'AAEC' },
    ]);
    expect(out.map((a) => [a.filename, a.content_type, a.content.length])).toEqual([
      ['notes.txt', 'text/plain', 3],
      ['pic.png', 'image/png', 3],
      ['blob', 'application/octet-stream', 3],
    ]);
    expect(contentTypeFor('report.PDF')).toBe('application/pdf');
  });

  it('repeats the schema checks for unvalidated input', () => {
    expect(() => resolveAttachments([{ filename: 'a/b', content_text: 'x' }])).toThrow(EmailError);
    expect(() =>
      resolveAttachments([
        { filename: 'a', content_text: 'x'.repeat(MAX_COMPOSE_ATTACHMENT_BYTES + 1) },
      ]),
    ).toThrow(/at most/);
  });
});
