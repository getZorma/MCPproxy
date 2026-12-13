import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailClient } from './client.ts';
import { createFakeClient, startFakeMail } from './testing.ts';
import type { FakeMail } from './testing.ts';
import { callTool, okTool } from './testing/harness.ts';
import { messageDelete } from './tools/destructive.ts';
import { messageSend } from './tools/send.ts';

let fake: FakeMail;
let client: EmailClient;

beforeEach(async () => {
  fake = await startFakeMail({ seed: false });
  client = createFakeClient(fake);
});
afterEach(async () => {
  await client.close();
  await fake.close();
});

const message = (id: string) =>
  [
    'From: Someone <someone@example.org>',
    'To: assistant@example.test',
    `Subject: message ${id}`,
    `Message-ID: <${id}@example.org>`,
    'Date: Sat, 12 Dec 2026 10:00:00 +0000',
    '',
    `body ${id}`,
  ].join('\r\n');

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('email_message_delete and a folder recreated during the confirmed call', () => {
  it('never deletes a message that took over a confirmed UID', async () => {
    fake.store.createFolder('Projects');
    const a = fake.store.addMessage('Projects', message('a'));
    fake.store.addMessage('Projects', message('b'));

    const args = { folder: 'Projects', uids: [a.uid] };
    const preview = await okTool(messageDelete, client, args);
    expect(preview.confirmation_required).toBe(true);

    // The confirmed call reads the folder (EXAMINE), then selects it for writing. Another mail
    // program deletes and recreates the folder in between: UID 1 is now a different message.
    fake.inject({ protocol: 'imap', command: 'SELECT', delayMs: 400 });
    const before = fake.stats.imapCommands.length;
    const confirmed = callTool(messageDelete, client, {
      ...args,
      confirmation_token: preview.confirmation_token,
    });
    await until(() => fake.stats.imapCommands.slice(before).includes('SELECT'));
    fake.store.deleteFolder('Projects');
    fake.store.createFolder('Projects');
    const c = fake.store.addMessage('Projects', message('c'));
    expect(c.uid).toBe(a.uid);

    const result = await confirmed;
    expect(fake.store.messages('Projects').map((m) => m.raw.toString())).toContain(
      c.raw.toString(),
    );
    expect(result.isError).toBe(true);
    expect(result.data.code).toBe('conflict');
  });
});

describe('a send confirmed twice at the same time', () => {
  it('is delivered exactly once', async () => {
    const args = { to: ['friend@example.org'], subject: 'Once', body: 'Only once.' };
    const preview = await okTool(messageSend, client, args);
    const withToken = { ...args, confirmation_token: preview.confirmation_token };
    const results = await Promise.all([
      callTool(messageSend, client, withToken),
      callTool(messageSend, client, withToken),
      callTool(messageSend, client, withToken),
    ]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(results.filter((r) => r.isError).map((r) => r.data.code)).toEqual([
      'confirmation_invalid',
      'confirmation_invalid',
    ]);
    expect(fake.deliveries).toHaveLength(1);
  });

  it('cannot be confirmed again after a failed delivery', async () => {
    const args = { to: ['friend@example.org'], subject: 'Fails', body: 'x' };
    const preview = await okTool(messageSend, client, args);
    fake.inject({ protocol: 'smtp', stage: 'mail', code: 451, message: 'try later' });
    const withToken = { ...args, confirmation_token: preview.confirmation_token };
    const first = await callTool(messageSend, client, withToken);
    expect(first.isError).toBe(true);
    const second = await callTool(messageSend, client, withToken);
    expect(second.data.code).toBe('confirmation_invalid');
    expect(fake.deliveries).toHaveLength(0);
  });
});
