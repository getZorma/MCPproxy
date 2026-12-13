import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailClient } from './client.ts';
import { composeForward, composeReply } from './compose.ts';
import { cleanText, htmlToSafeText, parseMessage, toParsedOriginal } from './content.ts';
import { createFakeClient, startFakeMail } from './testing.ts';
import type { FakeMail } from './testing.ts';
import { okTool } from './testing/harness.ts';
import { messageGet } from './tools/messages.ts';

/**
 * Sender-controlled text must be processed in linear time: one message whose body makes a regular
 * expression backtrack quadratically blocks the event loop of the whole gateway, for every user,
 * as soon as a model reads or answers it. Each case below took tens of seconds (or minutes)
 * before the expressions were made linear; the limits leave a wide margin for slow machines.
 */

const LIMIT_MS = 1_500;
const RUN = 100_000;

function timed<T>(fn: () => T): { value: T; ms: number } {
  const started = performance.now();
  const value = fn();
  return { value, ms: performance.now() - started };
}

async function timedAsync<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - started };
}

describe('linear-time text cleaning', () => {
  it('cleans a body with a long run of spaces not followed by a line break', () => {
    const { value, ms } = timed(() =>
      cleanText(`a${' '.repeat(RUN)}b`, { maxChars: 1_000, multiline: true }),
    );
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(value.startsWith('a ')).toBe(true);
  });

  it('still removes trailing blanks before line breaks', () => {
    expect(cleanText('a \t \nb\t\n  c   ', { maxChars: 100, multiline: true })).toBe('a\nb\n  c');
  });

  it('converts preformatted HTML with a long run of spaces', () => {
    const { value, ms } = timed(() => htmlToSafeText(`<pre>a${' '.repeat(RUN)}b</pre>`));
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(value.startsWith('a')).toBe(true);
    expect(value.endsWith('b')).toBe(true);
  });

  it('converts HTML with a long run of non-breaking spaces', () => {
    const { value, ms } = timed(() => htmlToSafeText(`<p>a${'&nbsp;'.repeat(RUN)}b</p>`));
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(value.endsWith('b')).toBe(true);
  });

  it('bounds HTML full of tag openings that are never closed', () => {
    const { value, ms } = timed(() => htmlToSafeText(`<p>hello</p>${'<a '.repeat(RUN)}`));
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(value.startsWith('hello')).toBe(true);
  });

  it('still cuts HTML at the tag limit when every tag is closed', () => {
    const html = `${'<b>x</b>'.repeat(60_000)}<p>tail</p>`;
    const { value, ms } = timed(() => htmlToSafeText(html));
    expect(ms).toBeLessThan(5_000);
    expect(value).not.toContain('tail');
  });
});

describe('linear-time composing', () => {
  const original = toParsedOriginal({
    subject: 'Hello',
    from: [{ address: 'sender@example.org' }],
    sender: [],
    reply_to: [],
    to: [{ address: 'assistant@example.test' }],
    cc: [],
    bcc: [],
    references: [],
    text: 'original text',
    body_format: 'plain',
    has_html: false,
    attachments: [],
  });
  const base = {
    from: { address: 'assistant@example.test' },
    recipients: { to: [{ address: 'friend@example.org' }], cc: [], bcc: [] },
    original,
  };

  it('forwards with a caller note made of spaces and one letter', async () => {
    const { ms } = await timedAsync(() =>
      composeForward({ ...base, text: `${' '.repeat(RUN - 1)}x`, includeAttachments: false }),
    );
    expect(ms).toBeLessThan(LIMIT_MS);
  });

  it('replies with a caller body made of spaces and one letter', async () => {
    const { ms } = await timedAsync(() =>
      composeReply({ ...base, text: `${' '.repeat(RUN - 1)}x`, quote: true }),
    );
    expect(ms).toBeLessThan(LIMIT_MS);
  });
});

describe('a hostile message read through the tools', () => {
  let fake: FakeMail;
  let client: EmailClient;

  beforeEach(async () => {
    fake = await startFakeMail();
    client = createFakeClient(fake);
  });
  afterEach(async () => {
    await client.close();
    await fake.close();
  });

  const raw = (contentType: string, body: string) =>
    [
      'From: Mallory <mallory@example.org>',
      'To: assistant@example.test',
      'Subject: stall',
      'Message-ID: <stall@example.org>',
      'Date: Sat, 12 Dec 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      `Content-Type: ${contentType}`,
      '',
      body,
    ].join('\r\n');

  it('reads a plain-text body with a long blank run without stalling', async () => {
    // Lines of blanks, each shorter than mailparser's line limit, joined without line breaks
    // would be one huge run; here the run sits inside one long line.
    const msg = fake.store.addMessage(
      'INBOX',
      raw('text/plain; charset=utf-8', `x${' '.repeat(RUN)}y`),
    );
    const { value, ms } = await timedAsync(() =>
      okTool(messageGet, client, { folder: 'INBOX', uid: msg.uid }),
    );
    expect(ms).toBeLessThan(LIMIT_MS * 2);
    expect(value.message.body.text.startsWith('x')).toBe(true);
  });

  it('reads an HTML-only body with unclosed tags without stalling', async () => {
    const msg = fake.store.addMessage(
      'INBOX',
      raw('text/html; charset=utf-8', `<p>visible</p>${'<a '.repeat(RUN)}`),
    );
    const { value, ms } = await timedAsync(() =>
      okTool(messageGet, client, { folder: 'INBOX', uid: msg.uid }),
    );
    expect(ms).toBeLessThan(LIMIT_MS * 2);
    expect(value.message.body.text).toContain('visible');
  });

  it('parses the same message for a reply without stalling', async () => {
    const source = Buffer.from(raw('text/html; charset=utf-8', `<pre>a${' '.repeat(RUN)}b</pre>`));
    const { ms } = await timedAsync(async () => toParsedOriginal(await parseMessage(source)));
    expect(ms).toBeLessThan(LIMIT_MS * 2);
  });
});
