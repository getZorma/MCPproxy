import { inspect } from 'node:util';
import { connectorEndpointKeys } from '@zorma/connector-sdk';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { toolRequirements } from './capabilities.ts';
import { emailConfigSchema, emailConnector, emailSecretSchema } from './index.ts';

const CATALOGUE = {
  read: [
    'email_folder_list',
    'email_message_list',
    'email_message_get',
    'email_attachment_get',
    'email_thread_get',
  ],
  write: [
    'email_message_mark',
    'email_message_move',
    'email_message_copy',
    'email_folder_create',
    'email_draft_save',
  ],
  destructive: [
    'email_message_send',
    'email_message_reply',
    'email_message_forward',
    'email_message_delete',
    'email_folder_delete',
  ],
};

const CONFIG = {
  imapHost: 'imap.example.com',
  smtpHost: 'smtp.example.com',
  username: 'assistant@example.com',
  fromAddress: 'assistant@example.com',
};

function inputProperties(tool: (typeof emailConnector.tools)[number]) {
  return (
    (
      z.toJSONSchema(tool.input, { io: 'input' }) as {
        properties?: Record<string, { description?: string }>;
      }
    ).properties ?? {}
  );
}

describe('email connector', () => {
  it('declares its identity', () => {
    expect(emailConnector.type).toBe('email');
    expect(emailConnector.displayName).toBe('E-mail (IMAP/SMTP)');
    expect(emailConnector.version).toBe('1.0.0');
  });

  it('exposes exactly the tool catalogue with the declared risks', () => {
    const byRisk = { read: [] as string[], write: [] as string[], destructive: [] as string[] };
    for (const tool of emailConnector.tools) byRisk[tool.risk].push(tool.name);
    expect(byRisk).toEqual(CATALOGUE);
  });

  it('documents every tool for an LLM caller and maps it to requirements', () => {
    const reqs = toolRequirements();
    for (const tool of emailConnector.tools) {
      expect(tool.name, tool.name).toMatch(/^email_[a-z]+_[a-z]+$/);
      expect(tool.title.length, tool.name).toBeGreaterThan(3);
      expect(tool.description.length, tool.name).toBeGreaterThan(120);
      expect(reqs, tool.name).toHaveProperty(tool.name);
      for (const [prop, def] of Object.entries(inputProperties(tool))) {
        expect(def.description, `${tool.name}.${prop}`).toBeTruthy();
      }
    }
    expect(Object.keys(reqs).sort()).toEqual(emailConnector.tools.map((t) => t.name).sort());
  });

  it('requires two-step confirmation arguments on destructive tools only', () => {
    for (const tool of emailConnector.tools) {
      const props = Object.keys(inputProperties(tool));
      expect(props.includes('confirmation_token'), tool.name).toBe(tool.risk === 'destructive');
    }
  });

  it('classes everything that sends mail or removes data as destructive', () => {
    for (const tool of emailConnector.tools) {
      if (/_(send|reply|forward|delete)$/.test(tool.name)) {
        expect(tool.risk, tool.name).toBe('destructive');
      }
    }
  });

  it('never lets a caller choose the sender or raw headers', () => {
    // Read tools may filter by sender (`from`); tools that write or send must not take one.
    for (const tool of emailConnector.tools.filter((t) => t.risk !== 'read')) {
      const props = Object.keys(inputProperties(tool));
      for (const bad of ['from', 'sender', 'reply_to', 'headers', 'envelope', 'raw', 'html']) {
        expect(props, `${tool.name} exposes ${bad}`).not.toContain(bad);
      }
    }
  });

  it('asks for a pause between automatic health checks, which are logins', () => {
    expect(emailConnector.healthCheckIntervalMs).toBe(15 * 60_000);
  });

  it('names the server addresses as endpoint keys', () => {
    expect(connectorEndpointKeys(emailConnector)).toEqual([
      'imapHost',
      'imapPort',
      'smtpHost',
      'smtpPort',
    ]);
  });

  it('fills in ports and encryption, and has no plaintext mode', () => {
    expect(emailConfigSchema.parse(CONFIG)).toMatchObject({
      imapPort: 993,
      imapSecurity: 'tls',
      smtpPort: 465,
      smtpSecurity: 'tls',
      saveSentCopy: true,
    });
    for (const security of ['none', 'plain', 'insecure', '']) {
      expect(emailConfigSchema.safeParse({ ...CONFIG, imapSecurity: security }).success).toBe(
        false,
      );
      expect(emailConfigSchema.safeParse({ ...CONFIG, smtpSecurity: security }).success).toBe(
        false,
      );
    }
    expect(emailConfigSchema.safeParse({ ...CONFIG, smtpHost: undefined }).success).toBe(true);
  });

  it('accepts host names and IP addresses only as servers', () => {
    for (const imapHost of ['imap.example.com', 'localhost', '192.0.2.10', '2001:db8::1']) {
      expect(emailConfigSchema.safeParse({ ...CONFIG, imapHost }).success, imapHost).toBe(true);
    }
    for (const imapHost of [
      'imaps://imap.example.com',
      'imap.example.com:993',
      'user@imap.example.com',
      'imap.example.com/path',
      'imap example.com',
      'imap.example.com\r\nA1 LOGOUT',
      '',
    ]) {
      expect(emailConfigSchema.safeParse({ ...CONFIG, imapHost }).success, imapHost).toBe(false);
      expect(emailConfigSchema.safeParse({ ...CONFIG, smtpHost: imapHost }).success).toBe(false);
    }
    for (const imapPort of [0, 65_536, 1.5, -1]) {
      expect(emailConfigSchema.safeParse({ ...CONFIG, imapPort }).success).toBe(false);
    }
  });

  it('validates the from address, names and the password', () => {
    for (const fromAddress of ['a', 'a@', '@example.com', 'a@b@c', 'a@example.com\r\nBcc: x@y.z']) {
      expect(emailConfigSchema.safeParse({ ...CONFIG, fromAddress }).success, fromAddress).toBe(
        false,
      );
    }
    expect(emailConfigSchema.safeParse({ ...CONFIG, fromName: 'A\r\nB' }).success).toBe(false);
    expect(emailConfigSchema.safeParse({ ...CONFIG, username: 'a\nb' }).success).toBe(false);
    expect(emailSecretSchema.safeParse({ password: 'app pass word' }).success).toBe(true);
    expect(emailSecretSchema.safeParse({ password: '' }).success).toBe(false);
    expect(emailSecretSchema.safeParse({ password: 'a\r\nb' }).success).toBe(false);
  });

  it('creates a client that hides the password', async () => {
    const client = await emailConnector.createClient(
      emailConfigSchema.parse(CONFIG),
      { password: 'super-secret-value' },
      { mode: 'system' },
    );
    try {
      expect(client.sendingConfigured).toBe(true);
      expect(JSON.stringify(client)).not.toContain('super-secret-value');
      expect(inspect(client, { showHidden: true, depth: 8 })).not.toContain('super-secret-value');
      expect(Object.values(client).join(' ')).not.toContain('super-secret-value');
    } finally {
      await emailConnector.disposeClient!(client);
    }
  });

  it('refuses invalid TLS settings and a bad recipient allow-list when creating a client', async () => {
    await expect(
      emailConnector.createClient(
        emailConfigSchema.parse(CONFIG),
        { password: 's' },
        { mode: 'pinned' },
      ),
    ).rejects.toThrow(/fingerprint/);
    await expect(
      emailConnector.createClient(
        emailConfigSchema.parse({ ...CONFIG, allowedRecipients: 'not a domain!' }),
        { password: 's' },
        { mode: 'system' },
      ),
    ).rejects.toThrow(/allowed recipient/i);
  });
});
