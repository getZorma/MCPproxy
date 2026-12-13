import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailClient } from './client.ts';
import { createFakeClient, SEED, startFakeMail } from './testing.ts';
import type { FakeMail } from './testing.ts';
import { callTool, okTool } from './testing/harness.ts';
import { folderCreate, folderList } from './tools/folders.ts';
import { attachmentGet, messageGet, messageList, threadGet } from './tools/messages.ts';
import { draftSave, messageCopy, messageMark, messageMove } from './tools/write.ts';

/**
 * Tools must stay inside their declared risk: a read tool changes nothing, a write tool never
 * sends, never expunges with MOVE available and never sets \Deleted.
 */

const MAILBOX_WRITES =
  /^(?:UID )?(?:STORE|EXPUNGE|COPY|MOVE)$|^(?:APPEND|CREATE|DELETE|RENAME|SELECT)$/;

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

function snapshot() {
  return JSON.stringify(
    fake.store.folders().map((f) => ({
      path: f.path,
      messages: f.messages.map((m) => ({ uid: m.uid, flags: [...m.flags].sort() })),
    })),
  );
}

describe('read tools', () => {
  it('issue no command that can change the mailbox and send nothing', async () => {
    const before = snapshot();
    const { folder, uid } = SEED.attachments;
    await okTool(folderList, client, { with_counts: true });
    await okTool(messageList, client, { folder: 'INBOX', limit: 50 });
    await okTool(messageList, client, { folder: 'INBOX', unseen: true, text: 'report' });
    for (const m of fake.store.messages('INBOX')) {
      await callTool(messageGet, client, { folder: 'INBOX', uid: m.uid });
      await callTool(threadGet, client, { folder: 'INBOX', uid: m.uid });
    }
    await okTool(attachmentGet, client, { folder, uid, index: 0 });
    await okTool(attachmentGet, client, { folder, uid, index: 0, mode: 'base64' });
    expect(fake.stats.imapCommands.filter((c) => MAILBOX_WRITES.test(c))).toEqual([]);
    expect(fake.stats.smtpConnections).toBe(0);
    expect(snapshot()).toBe(before);
  });
});

describe('write tools', () => {
  it('never connect to SMTP, never flag \\Deleted and never expunge when MOVE exists', async () => {
    const { uid } = SEED.plain;
    await okTool(messageMark, client, { folder: 'INBOX', uids: [uid], seen: false, flagged: true });
    await okTool(folderCreate, client, { folder: 'Archive2' });
    await okTool(messageCopy, client, { folder: 'INBOX', uids: [uid], destination: 'Archive2' });
    await okTool(messageMove, client, { folder: 'INBOX', uids: [uid], destination: 'Archive2' });
    await okTool(draftSave, client, {
      to: ['friend@example.org'],
      subject: 'Draft',
      body: 'Not sent.',
    });
    expect(fake.stats.smtpConnections).toBe(0);
    expect(fake.deliveries).toHaveLength(0);
    expect(fake.stats.imapCommands.filter((c) => /EXPUNGE/.test(c))).toEqual([]);
    for (const f of fake.store.folders()) {
      for (const m of f.messages) expect(m.flags.has('\\Deleted')).toBe(false);
    }
  });

  it('cannot reach the deleted or draft flags through the mark tool', () => {
    for (const extra of [{ deleted: true }, { draft: true }, { flags: ['\\Deleted'] }]) {
      const parsed = messageMark.input.safeParse({ folder: 'INBOX', uids: [1], ...extra });
      // Unknown keys are dropped by the schema: nothing but seen/flagged/answered reaches the tool.
      if (parsed.success) expect(Object.keys(parsed.data).sort()).toEqual(['folder', 'uids']);
    }
  });
});
