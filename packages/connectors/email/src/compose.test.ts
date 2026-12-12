import { simpleParser } from 'mailparser';
import type { AddressObject, ParsedMail } from 'mailparser';
import { describe, expect, it } from 'vitest';
import type { Recipient, RecipientSet } from './addresses.ts';
import {
  buildReferences,
  composeForward,
  composeMessage,
  composeReply,
  forwardSubject,
  FORWARD_SEPARATOR,
  QUOTE_TRUNCATED_MARKER,
  replyRecipients,
  replySubject,
  sanitizeFilename,
  verifyHeaderBlock,
} from './compose.ts';
import type { ComposeInput, ComposedMessage } from './compose.ts';
import type { ParsedOriginal } from './content.ts';
import { EmailError } from './errors.ts';
import {
  MAX_OUTGOING_MESSAGE_BYTES,
  MAX_QUOTE_CHARS,
  MAX_RECIPIENTS,
  MAX_SUBJECT_CHARS,
} from './limits.ts';

const FROM = { address: 'assistant@example.com', name: 'Assistant' };
const DATE = new Date('2026-03-04T05:06:07Z');

function set(to: Recipient[] = [], cc: Recipient[] = [], bcc: Recipient[] = []): RecipientSet {
  return { to, cc, bcc };
}

function input(overrides: Partial<ComposeInput> = {}): ComposeInput {
  return {
    from: FROM,
    recipients: set([{ address: 'bob@example.org', name: 'Bob' }]),
    subject: 'Hello',
    text: 'Hi Bob,\nsee you.',
    date: DATE,
    ...overrides,
  };
}

function headerNames(mail: ParsedMail): string[] {
  return [...new Set(mail.headerLines.map((h) => h.key))].sort();
}

function addresses(value: AddressObject | AddressObject[] | undefined): string[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.flatMap((o) => o.value.map((v) => v.address ?? ''));
}

async function expectInvalid(
  promise: Promise<unknown>,
  code = 'invalid_argument',
): Promise<EmailError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(EmailError);
    expect((err as EmailError).code).toBe(code);
    return err as EmailError;
  }
  throw new Error('expected a rejection');
}

/** Either rejected with invalid_argument, or composed with exactly the expected headers and recipients. */
async function expectHarmless(
  result: Promise<ComposedMessage>,
  expected: { to: string[]; cc?: string[] },
): Promise<void> {
  let message: ComposedMessage;
  try {
    message = await result;
  } catch (err) {
    expect(err).toBeInstanceOf(EmailError);
    expect((err as EmailError).code).toBe('invalid_argument');
    return;
  }
  const mail = await simpleParser(message.raw);
  expect(headerNames(mail)).toEqual(
    [
      'content-type',
      'date',
      'from',
      'message-id',
      'mime-version',
      'subject',
      ...(expected.cc?.length ? ['cc'] : []),
      'to',
    ]
      .concat(
        mail.headerLines.some((h) => h.key === 'content-transfer-encoding')
          ? ['content-transfer-encoding']
          : [],
      )
      .sort(),
  );
  expect(addresses(mail.to)).toEqual(expected.to);
  expect(addresses(mail.cc)).toEqual(expected.cc ?? []);
  expect(mail.bcc).toBeUndefined();
  expect(message.envelope.to).toEqual([...expected.to, ...(expected.cc ?? [])]);
  expect(mail.headerLines.some((h) => /x-injected/i.test(h.key))).toBe(false);
}

describe('composeMessage', () => {
  it('builds a plain-text message with exactly the expected headers', async () => {
    const message = await composeMessage(input());
    const mail = await simpleParser(message.raw);
    expect(headerNames(mail)).toEqual([
      'content-transfer-encoding',
      'content-type',
      'date',
      'from',
      'message-id',
      'mime-version',
      'subject',
      'to',
    ]);
    expect(mail.from?.value).toEqual([{ address: 'assistant@example.com', name: 'Assistant' }]);
    expect(mail.subject).toBe('Hello');
    expect(mail.text).toBe('Hi Bob,\nsee you.\n');
    expect(mail.date?.toISOString()).toBe(DATE.toISOString());
    expect(mail.messageId).toBe(message.messageId);
    expect(message.messageId).toMatch(/^<[0-9a-f-]{36}@example\.com>$/);
    expect(message.envelope).toEqual({ from: 'assistant@example.com', to: ['bob@example.org'] });
    expect(message.raw.toString()).not.toMatch(/X-Mailer/i);
    expect(message.raw.toString()).toMatch(/\r\n\r\nHi Bob,\r\nsee you\./);
    expect(message.summary).toEqual({
      from: 'Assistant <assistant@example.com>',
      to: ['Bob <bob@example.org>'],
      cc: [],
      bcc: [],
      subject: 'Hello',
      body_chars: 16,
      body_preview: 'Hi Bob,\nsee you.',
      attachments: [],
      size_bytes: message.raw.length,
    });
  });

  it('keeps Bcc out of the transmitted bytes but in the stored copy', async () => {
    const message = await composeMessage(
      input({
        recipients: set(
          [{ address: 'to@example.org' }],
          [{ address: 'cc@example.org' }],
          [{ address: 'hidden@example.org', name: 'Hidden' }],
        ),
      }),
    );
    expect(message.raw.toString()).not.toMatch(/hidden@example\.org/);
    expect(message.envelope.to).toEqual(['to@example.org', 'cc@example.org', 'hidden@example.org']);
    const stored = await simpleParser(message.rawWithBcc);
    expect(addresses(stored.bcc)).toEqual(['hidden@example.org']);
    expect(stored.messageId).toBe(message.messageId);
    expect(message.summary.bcc).toEqual(['Hidden <hidden@example.org>']);
  });

  it('allows drafts without recipients', async () => {
    const message = await composeMessage(input({ recipients: set() }));
    expect(message.envelope.to).toEqual([]);
    expect((await simpleParser(message.raw)).to).toBeUndefined();
  });

  it('attaches files and normalises line endings', async () => {
    const message = await composeMessage(
      input({
        text: 'a\rb\nc\r\nd',
        attachments: [
          { filename: 'notes.txt', content_type: 'text/plain', content: Buffer.from('hello') },
        ],
      }),
    );
    const mail = await simpleParser(message.raw);
    expect(mail.text).toBe('a\nb\nc\nd');
    expect(mail.attachments.map((a) => [a.filename, a.contentType, a.content.toString()])).toEqual([
      ['notes.txt', 'text/plain', 'hello'],
    ]);
    expect(message.summary.attachments).toEqual([
      { filename: 'notes.txt', content_type: 'text/plain', size: 5 },
    ]);
  });

  it('rejects NUL in the body and over-long bodies', async () => {
    await expectInvalid(composeMessage(input({ text: 'a\0b' })));
    await expectInvalid(composeMessage(input({ text: 'x'.repeat(100_001) })));
  });

  it('enforces the outgoing size limit', async () => {
    const big = Buffer.alloc(Math.ceil(MAX_OUTGOING_MESSAGE_BYTES * 0.8), 1);
    const err = await expectInvalid(
      composeMessage(
        input({
          attachments: [
            { filename: 'big.bin', content_type: 'application/octet-stream', content: big },
          ],
        }),
      ),
      'too_large',
    );
    expect(err.details).toMatchObject({ max_bytes: MAX_OUTGOING_MESSAGE_BYTES });
  });
});

describe('blank subject and empty body', () => {
  it('writes no Subject header for a blank subject', async () => {
    for (const subject of ['', '   ']) {
      const message = await composeMessage(input({ subject }));
      const mail = await simpleParser(message.raw);
      expect(headerNames(mail)).not.toContain('subject');
      expect(message.summary.subject).toBe('');
    }
  });

  it('composes an empty body', async () => {
    const message = await composeMessage(input({ text: '' }));
    const mail = await simpleParser(message.raw);
    expect((mail.text ?? '').trim()).toBe('');
    expect(message.summary.body_chars).toBe(0);
    expect(mail.subject).toBe(input().subject);
  });
});

describe('hostile input passed straight to compose', () => {
  it.each([
    'a@example.com\r\nBcc: evil@example.org',
    'a@example.com\nBcc: evil@example.org',
    'a@example.com, evil@example.org',
    'a@example.com\u2028Bcc: evil@example.org',
    'a@example.com\u0085Bcc: evil@example.org',
    'evil@example.org>, <a@example.com',
  ])('recipient address %j', async (address) => {
    await expectInvalid(composeMessage(input({ recipients: set([{ address }]) })));
  });

  it.each([
    'Hello\r\nX-Injected: 1',
    'Hello\nX-Injected: 1',
    'Hello\rX-Injected: 1',
    'Hello\u2028X-Injected: 1',
    'Hello\u2029X-Injected: 1',
    'Hello\u0085X-Injected: 1',
    'Hello\u0000',
  ])('subject %j', async (subject) => {
    await expectHarmless(composeMessage(input({ subject })), { to: ['bob@example.org'] });
  });

  it.each([
    'Bob\r\nBcc: evil@example.org',
    'Bob"\r\nX-Injected: 1',
    'Bob\u2028X-Injected: 1',
    '"Bob" <evil@example.org>',
    'Bob <evil@example.org>, x',
    'Bob\\" <evil@example.org>',
    'Evil, Inc.; <x@y>',
    '=?UTF-8?B?ZXZpbEBleGFtcGxlLm9yZw==?=',
  ])('display name %j', async (name) => {
    await expectHarmless(
      composeMessage(input({ recipients: set([{ address: 'bob@example.org', name }]) })),
      {
        to: ['bob@example.org'],
      },
    );
  });

  it('a hostile from name (bypassing config validation)', async () => {
    await expectHarmless(
      composeMessage(input({ from: { address: FROM.address, name: 'A\r\nBcc: e@example.org' } })),
      {
        to: ['bob@example.org'],
      },
    );
    await expectInvalid(
      composeMessage(input({ from: { address: 'a@example.com\r\nBcc: e@example.org' } })),
    );
  });

  it.each([
    'a"\r\nContent-Type: text/html',
    'a"\nX-Injected: 1.txt',
    '../../etc/passwd',
    'a\u2028b.txt',
    '..',
  ])('attachment filename %j', async (filename) => {
    await expectInvalid(
      composeMessage(
        input({
          attachments: [{ filename, content_type: 'text/plain', content: Buffer.from('x') }],
        }),
      ),
    );
  });

  it('a filename with quotes and specials ends up encoded in the part header', async () => {
    const filename = 're"port; name=evil.html (1).txt';
    const message = await composeMessage(
      input({ attachments: [{ filename, content_type: 'text/plain', content: Buffer.from('x') }] }),
    );
    const mail = await simpleParser(message.raw);
    expect(mail.attachments.map((a) => a.filename)).toEqual([filename]);
  });

  it.each(['text/html\r\nX-Injected: 1', 'text/plain; charset=utf-8', 'text'])(
    'attachment content type %j',
    async (contentType) => {
      await expectInvalid(
        composeMessage(
          input({
            attachments: [
              { filename: 'a.txt', content_type: contentType, content: Buffer.from('x') },
            ],
          }),
        ),
      );
    },
  );

  it('references and ids containing CRLF are dropped from a reply', async () => {
    const original: ParsedOriginal = {
      ...baseOriginal(),
      message_id: '<orig@example.org>\r\nBcc: evil@example.org',
      references: ['<r1@example.org>\r\nX-Injected: 1', '<r2@example.org>', '<a b@x>'],
    };
    const message = await composeReply({
      ...input({
        recipients: replyRecipients(original, { replyAll: false, self: [FROM.address] }),
      }),
      original,
      quote: false,
    });
    const mail = await simpleParser(message.raw);
    expect(mail.inReplyTo).toBeUndefined();
    expect(mail.references).toBe('<r2@example.org>');
    expect(mail.headerLines.some((h) => /x-injected|bcc/i.test(h.key))).toBe(false);
    expect(addresses(mail.to)).toEqual(['alice@example.org']);
  });
});

describe('verifyHeaderBlock', () => {
  const expected = {
    from: 'a@example.com',
    messageId: '<id@example.com>',
    to: ['b@example.org'],
    cc: [],
    bcc: undefined,
  };
  const block = (lines: string[]) => Buffer.from(`${lines.join('\r\n')}\r\n\r\nbody`);
  const good = [
    'From: a@example.com',
    'To: b@example.org',
    'Subject: x',
    'Message-ID: <id@example.com>',
    'Date: Wed, 04 Mar 2026 05:06:07 +0000',
    'MIME-Version: 1.0',
  ];

  it('accepts a well-formed header block', () => {
    expect(() => verifyHeaderBlock(block(good), expected)).not.toThrow();
  });

  it.each([
    [[...good, 'X-Injected: 1'], 'unexpected header'],
    [[...good, 'Bcc: evil@example.org'], 'bcc'],
    [[...good, 'Subject: second'], 'duplicate'],
    [good.filter((l) => !l.startsWith('Date')), 'missing date'],
    [
      good.map((l) => (l.startsWith('To') ? 'To: b@example.org, evil@example.org' : l)),
      'to mismatch',
    ],
    [good.map((l) => (l.startsWith('Subject') ? 'Subject: x\nX-Injected: 1' : l)), 'bare CR or LF'],
    [good.map((l) => (l.startsWith('Subject') ? 'Subject: x\rY' : l)), 'bare CR or LF'],
    [[...good, 'Cc: evil@example.org'], 'cc mismatch'],
  ])('refuses %j', (lines, reason) => {
    try {
      verifyHeaderBlock(block(lines), expected);
    } catch (err) {
      expect((err as EmailError).code).toBe('internal');
      expect((err as EmailError).message).toContain(reason);
      return;
    }
    throw new Error('expected the guard to trip');
  });
});

function baseOriginal(overrides: Partial<ParsedOriginal> = {}): ParsedOriginal {
  return {
    subject: 'Project update',
    from: [{ address: 'alice@example.org', name: 'Alice' }],
    reply_to: [],
    to: [{ address: 'assistant@example.com' }, { address: 'carol@example.org', name: 'Carol' }],
    cc: [{ address: 'dave@example.org' }, { address: 'ASSISTANT@example.com' }],
    message_id: '<orig@example.org>',
    references: ['<root@example.org>', '<mid@example.org>'],
    date: '2026-03-01T10:00:00.000Z',
    text: 'Line one\n\nLine three',
    ...overrides,
  };
}

describe('replyRecipients', () => {
  const self = ['assistant@example.com', 'login@example.com'];

  it('replies to From by default', () => {
    expect(replyRecipients(baseOriginal(), { replyAll: false, self })).toEqual(
      set([{ address: 'alice@example.org', name: 'Alice' }]),
    );
  });

  it('prefers Reply-To', () => {
    const original = baseOriginal({ reply_to: [{ address: 'list@example.org' }] });
    expect(replyRecipients(original, { replyAll: false, self }).to).toEqual([
      { address: 'list@example.org' },
    ]);
  });

  it('reply-all adds To and Cc minus self and duplicates', () => {
    const original = baseOriginal({ to: [...baseOriginal().to, { address: 'Alice@Example.org' }] });
    expect(replyRecipients(original, { replyAll: true, self })).toEqual(
      set(
        [
          { address: 'alice@example.org', name: 'Alice' },
          { address: 'carol@example.org', name: 'Carol' },
        ],
        [{ address: 'dave@example.org' }],
      ),
    );
  });

  it('replying to an own message goes to its recipients', () => {
    const original = baseOriginal({ from: [{ address: 'assistant@example.com' }], cc: [] });
    expect(replyRecipients(original, { replyAll: false, self }).to).toEqual([
      { address: 'carol@example.org', name: 'Carol' },
    ]);
  });

  it('replies to self only when nobody else is left', () => {
    const original = baseOriginal({ from: [{ address: 'assistant@example.com' }], to: [], cc: [] });
    expect(replyRecipients(original, { replyAll: true, self }).to).toEqual([
      { address: 'assistant@example.com' },
    ]);
  });

  it('merges caller extras and dedupes', () => {
    const r = replyRecipients(baseOriginal(), {
      replyAll: false,
      self,
      extra: set(
        [{ address: 'ALICE@example.org' }],
        [{ address: 'eve@example.org' }],
        [{ address: 'bcc@example.org' }],
      ),
    });
    expect(r).toEqual(
      set(
        [{ address: 'alice@example.org', name: 'Alice' }],
        [{ address: 'eve@example.org' }],
        [{ address: 'bcc@example.org' }],
      ),
    );
  });

  it.each([
    'evil@example.org\r\nBcc: x@example.org',
    'evil@example.org, other@example.org',
    'evil@[192.0.2.1]',
    '',
  ])('rejects a hostile Reply-To %j', (address) => {
    try {
      replyRecipients(baseOriginal({ reply_to: [{ address }] }), { replyAll: false, self });
    } catch (err) {
      expect((err as EmailError).code).toBe('invalid_argument');
      expect((err as EmailError).message).toContain(
        'original message has an unusable reply-to address',
      );
      return;
    }
    throw new Error('expected an error');
  });

  it('cleans hostile names from the original', async () => {
    const original = baseOriginal({
      reply_to: [{ address: 'list@example.org', name: 'List\u202E' }],
    });
    expect(replyRecipients(original, { replyAll: false, self }).to).toEqual([
      { address: 'list@example.org', name: 'List' },
    ]);
  });

  it('enforces MAX_RECIPIENTS for reply-all', () => {
    const to = Array.from({ length: MAX_RECIPIENTS + 5 }, (_, i) => ({
      address: `u${i}@example.org`,
    }));
    expect(() => replyRecipients(baseOriginal({ to }), { replyAll: true, self })).toThrow(
      /reply_all/,
    );
  });
});

describe('subjects', () => {
  it.each([
    ['Hello', 'Re: Hello'],
    ['Re: Hello', 'Re: Hello'],
    ['RE:Hello', 'RE:Hello'],
    ['re : Hello', 're : Hello'],
    ['AW: Hallo', 'Re: AW: Hallo'],
    ['', 'Re:'],
    ['Hi\u202E\u0007 there', 'Re: Hi there'],
  ])('reply %j → %j', (subject, expected) => {
    expect(replySubject(subject)).toBe(expected);
  });

  it.each([
    ['Hello', 'Fwd: Hello'],
    ['Fwd: Hello', 'Fwd: Hello'],
    ['FW: Hello', 'FW: Hello'],
    ['Re: Hello', 'Fwd: Re: Hello'],
  ])('forward %j → %j', (subject, expected) => {
    expect(forwardSubject(subject)).toBe(expected);
  });

  it('caps long subjects', () => {
    expect(replySubject('x'.repeat(MAX_SUBJECT_CHARS))).toHaveLength(MAX_SUBJECT_CHARS);
  });
});

describe('buildReferences', () => {
  it('appends the message id without duplicates', () => {
    expect(buildReferences(baseOriginal())).toEqual([
      '<root@example.org>',
      '<mid@example.org>',
      '<orig@example.org>',
    ]);
    expect(buildReferences(baseOriginal({ references: ['<orig@example.org>'] }))).toEqual([
      '<orig@example.org>',
    ]);
    expect(buildReferences(baseOriginal({ references: [], message_id: undefined }))).toEqual([]);
  });

  it('drops from the middle when too long, keeping the first and last', () => {
    const refs = Array.from({ length: 60 }, (_, i) => `<ref-${i}-${'x'.repeat(20)}@example.org>`);
    const out = buildReferences(baseOriginal({ references: refs }));
    expect(out.join(' ').length).toBeLessThanOrEqual(995);
    expect(out[0]).toBe(refs[0]);
    expect(out[out.length - 1]).toBe('<orig@example.org>');
    expect(out[out.length - 2]).toBe(refs[59]);
  });
});

describe('composeReply', () => {
  it('threads and quotes', async () => {
    const original = baseOriginal();
    const message = await composeReply({
      ...input({
        recipients: replyRecipients(original, { replyAll: true, self: [FROM.address] }),
        text: 'Thanks!',
        subject: undefined,
      }),
      original,
      quote: true,
    });
    const mail = await simpleParser(message.raw);
    expect(mail.subject).toBe('Re: Project update');
    expect(mail.inReplyTo).toBe('<orig@example.org>');
    expect(mail.references).toEqual([
      '<root@example.org>',
      '<mid@example.org>',
      '<orig@example.org>',
    ]);
    expect(addresses(mail.to)).toEqual(['alice@example.org', 'carol@example.org']);
    expect(addresses(mail.cc)).toEqual(['dave@example.org']);
    expect(mail.text).toBe(
      'Thanks!\n\nOn Sun, 01 Mar 2026 10:00:00 GMT, Alice wrote:\n> Line one\n>\n> Line three\n',
    );
    expect(message.summary.in_reply_to).toBe('<orig@example.org>');
  });

  it('truncates long quotes with a marker', async () => {
    const original = baseOriginal({ text: 'y'.repeat(MAX_QUOTE_CHARS + 500) });
    const message = await composeReply({ ...input({ text: 'ok' }), original, quote: true });
    const mail = await simpleParser(message.raw);
    expect(mail.text).toContain(QUOTE_TRUNCATED_MARKER);
    expect(mail.text!.match(/y/g)).toHaveLength(MAX_QUOTE_CHARS);
  });

  it('omits the quote when not asked', async () => {
    const message = await composeReply({
      ...input({ text: 'ok' }),
      original: baseOriginal(),
      quote: false,
    });
    expect((await simpleParser(message.raw)).text).toBe('ok\n');
  });
});

describe('composeForward', () => {
  it('builds the forwarded block, no threading headers', async () => {
    const original = baseOriginal({ from: [{ address: 'alice@example.org', name: 'Alice "A"' }] });
    const message = await composeForward({
      ...input({ text: 'FYI', subject: undefined }),
      original,
      includeAttachments: false,
      originalAttachments: [
        { filename: 'x.txt', content_type: 'text/plain', content: Buffer.from('x') },
      ],
    });
    const mail = await simpleParser(message.raw);
    expect(mail.subject).toBe('Fwd: Project update');
    expect(mail.inReplyTo).toBeUndefined();
    expect(mail.references).toBeUndefined();
    expect(mail.attachments).toHaveLength(0);
    expect(mail.text).toBe(
      [
        'FYI',
        '',
        FORWARD_SEPARATOR,
        'From: "Alice \\"A\\"" <alice@example.org>',
        'Date: Sun, 01 Mar 2026 10:00:00 GMT',
        'Subject: Project update',
        'To: assistant@example.com, Carol <carol@example.org>',
        'Cc: dave@example.org, ASSISTANT@example.com',
        '',
        'Line one',
        '',
        'Line three',
        '',
      ].join('\n'),
    );
  });

  it('re-attaches original attachments with sanitised names', async () => {
    const originalAttachments = [
      { filename: 'report.pdf', content_type: 'application/pdf', content: Buffer.from('%PDF') },
      { filename: '../../etc/passwd', content_type: 'text/plain', content: Buffer.from('a') },
      {
        filename: 'a"\r\nContent-Type: text/html',
        content_type: 'text/plain',
        content: Buffer.from('b'),
      },
      { filename: '..', content_type: 'text/plain; charset=utf-8', content: Buffer.from('c') },
      { filename: undefined, content_type: 'image/png', content: Buffer.from('d') },
      { filename: 'inv\u202Efdp.exe', content_type: 'bad type\r\nX: y', content: Buffer.from('e') },
    ];
    const message = await composeForward({
      ...input({ text: '' }),
      original: baseOriginal(),
      includeAttachments: true,
      originalAttachments,
      attachments: [
        { filename: 'mine.txt', content_type: 'text/plain', content: Buffer.from('m') },
      ],
    });
    const mail = await simpleParser(message.raw);
    expect(mail.attachments.map((a) => [a.filename, a.contentType])).toEqual([
      ['mine.txt', 'text/plain'],
      ['report.pdf', 'application/pdf'],
      ['.._.._etc_passwd', 'text/plain'],
      ['a"__Content-Type: text_html', 'text/plain'],
      ['attachment-4', 'application/octet-stream'],
      ['attachment-5', 'image/png'],
      ['invfdp.exe', 'application/octet-stream'],
    ]);
    expect(headerNames(mail)).not.toContain('x');
  });

  it('sanitizeFilename handles edge cases', () => {
    expect(sanitizeFilename('', 1)).toBe('attachment-1');
    expect(sanitizeFilename('///', 2)).toBe('attachment-2');
    expect(sanitizeFilename('a'.repeat(300), 3)).toHaveLength(200);
  });
});
