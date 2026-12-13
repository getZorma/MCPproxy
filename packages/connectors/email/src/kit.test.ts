import { ok, toolError } from '@zorma/connector-sdk';
import type { Logger, LogFields } from '@zorma/connector-sdk';
import { createTestToolContext } from '@zorma/connector-sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EmailClient } from './client.ts';
import { EmailError } from './errors.ts';
import {
  checkUidValidity,
  confirmationArg,
  confirmStep,
  emailTool,
  folderArg,
  raw,
  stateDigest,
  uidArg,
  uidsArg,
  uidValidityArg,
} from './kit.ts';
import type { Ctx } from './kit.ts';
import { MAX_FOLDER_PATH_CHARS, RESULT_BUDGET } from './limits.ts';

interface LogEntry {
  level: string;
  message: string;
  fields: LogFields | undefined;
}

function recordingLogger(entries: LogEntry[]): Logger {
  const log = (level: string) => (message: string, fields?: LogFields) => {
    entries.push({ level, message, fields });
  };
  const logger: Logger = {
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    child: () => logger,
  };
  return logger;
}

function makeCtx(overrides: Parameters<typeof createTestToolContext<EmailClient>>[1] = {}): Ctx {
  return createTestToolContext({} as EmailClient, overrides);
}

const text = (result: { content: { type: string; text?: string }[] }) => {
  const block = result.content[0];
  return block?.type === 'text' ? (block.text ?? '') : '';
};

describe('emailTool', () => {
  const input = z.object({ name: z.string() });
  const make = (run: (args: { name: string }, ctx: Ctx) => Promise<unknown>) =>
    emailTool({
      name: 'email_test_tool',
      title: 'Test',
      description: 'A test tool.',
      risk: 'read',
      input,
      run,
    });

  it('carries the declared metadata', () => {
    const tool = make(async () => ({}));
    expect(tool).toMatchObject({
      name: 'email_test_tool',
      title: 'Test',
      description: 'A test tool.',
      risk: 'read',
    });
    expect(tool.input).toBe(input);
  });

  it('returns data as JSON text and structured content', async () => {
    const tool = make(async (args) => ({ hello: args.name, n: 2 }));
    const result = await tool.handler({ name: 'x' }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(text(result))).toEqual({ hello: 'x', n: 2 });
    expect(result.structuredContent).toEqual({ hello: 'x', n: 2 });
  });

  it('passes the context to run', async () => {
    const tool = make(async (_args, ctx) => ({ slug: ctx.instance.slug }));
    const result = await tool.handler({ name: 'x' }, makeCtx());
    expect(result.structuredContent).toEqual({ slug: 'test-instance' });
  });

  it('shapes oversized data to the result budget', async () => {
    const tool = make(async () => ({ body: 'b'.repeat(200_000) }));
    const result = await tool.handler({ name: 'x' }, makeCtx());
    expect(text(result).length).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(result.structuredContent).toMatchObject({ truncated: true });
  });

  it('turns an EmailError into a structured error result', async () => {
    const tool = make(async () => {
      throw new EmailError('not_found', 'No such message.', {
        retryable: false,
        details: { uid: 7 },
      });
    });
    const entries: LogEntry[] = [];
    const result = await tool.handler({ name: 'x' }, makeCtx({ log: recordingLogger(entries) }));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: 'not_found',
      message: 'No such message.',
      retryable: false,
      details: { uid: 7 },
    });
    expect(result.failure).toEqual({ code: 'not_found' });
    expect(entries).toEqual([]);
  });

  it('reports the retryable flag of an EmailError', async () => {
    const tool = make(async () => {
      throw new EmailError('timeout', 'Too slow.', { retryable: true });
    });
    const result = await tool.handler({ name: 'x' }, makeCtx());
    expect(result.structuredContent).toMatchObject({ code: 'timeout', retryable: true });
  });

  it('hides the message of an unexpected error and logs only its class', async () => {
    const tool = make(async () => {
      throw new TypeError('secret text');
    });
    const entries: LogEntry[] = [];
    const result = await tool.handler({ name: 'x' }, makeCtx({ log: recordingLogger(entries) }));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: 'internal' });
    expect(JSON.stringify(result)).not.toContain('secret text');
    expect(entries).toEqual([
      {
        level: 'error',
        message: 'email tool failed',
        fields: { tool: 'email_test_tool', error: 'TypeError' },
      },
    ]);
    expect(JSON.stringify(entries)).not.toContain('secret text');
  });

  it('handles thrown non-errors', async () => {
    const tool = make(async () => {
      throw 'secret text';
    });
    const entries: LogEntry[] = [];
    const result = await tool.handler({ name: 'x' }, makeCtx({ log: recordingLogger(entries) }));
    expect(result.structuredContent).toMatchObject({ code: 'internal' });
    expect(entries[0]?.fields).toEqual({ tool: 'email_test_tool', error: 'string' });
    expect(JSON.stringify([result, entries])).not.toContain('secret text');
  });

  it('passes a raw() result through untouched', async () => {
    const image = {
      content: [{ type: 'image' as const, data: 'AAAA', mimeType: 'image/png' }],
    };
    const tool = make(async () => raw(image));
    expect(await tool.handler({ name: 'x' }, makeCtx())).toBe(image);

    const failed = toolError('nope');
    const failing = make(async () => raw(failed));
    expect(await failing.handler({ name: 'x' }, makeCtx())).toBe(failed);
  });

  it('does not treat an ordinary result as raw', async () => {
    const tool = make(async () => ok('plain').content);
    const result = await tool.handler({ name: 'x' }, makeCtx());
    expect(result.isError).toBeUndefined();
  });
});

const jsonSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { io: 'input' });

describe('folderArg', () => {
  it('accepts folder paths', () => {
    for (const path of ['INBOX', 'Projects/Alpha', 'Entwürfe', 'a'.repeat(MAX_FOLDER_PATH_CHARS)]) {
      expect(folderArg.safeParse(path).success).toBe(true);
    }
  });

  it('rejects empty, too long and control characters', () => {
    for (const path of [
      '',
      'a'.repeat(MAX_FOLDER_PATH_CHARS + 1),
      'IN\nBOX',
      'IN\rBOX',
      'IN\u0000BOX',
      'IN\u0007BOX',
      'IN\u007fBOX',
      'IN\u0085BOX',
      'IN\u009fBOX',
      42,
      undefined,
    ]) {
      expect(folderArg.safeParse(path).success).toBe(false);
    }
  });

  it('converts to JSON Schema with a pattern that works without the u flag', () => {
    const schema = jsonSchema(folderArg) as Record<string, unknown>;
    expect(schema).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: MAX_FOLDER_PATH_CHARS,
    });
    expect(schema.description).toContain('email_folder_list');
    const pattern = new RegExp(schema.pattern as string);
    expect(pattern.test('Projects/Alpha')).toBe(true);
    expect(pattern.test('Entwürfe 📁')).toBe(true);
    expect(pattern.test('a\nb')).toBe(false);
    expect(pattern.test('a\u0085b')).toBe(false);
  });
});

describe('uidArg', () => {
  it('accepts IMAP UIDs', () => {
    for (const uid of [1, 42, 4_294_967_295]) expect(uidArg.safeParse(uid).success).toBe(true);
  });

  it('rejects everything else', () => {
    for (const uid of [0, -1, 1.5, 4_294_967_296, '5', null, Number.NaN]) {
      expect(uidArg.safeParse(uid).success).toBe(false);
    }
  });

  it('is described for the model', () => {
    expect(jsonSchema(uidArg)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 4_294_967_295,
      description: expect.stringContaining('email_message_list'),
    });
  });
});

describe('uidsArg', () => {
  const schema = uidsArg(3);

  it('accepts one to max distinct UIDs', () => {
    expect(schema.safeParse([1]).success).toBe(true);
    expect(schema.safeParse([3, 1, 2]).success).toBe(true);
  });

  it('rejects empty, too many and invalid entries', () => {
    expect(schema.safeParse([]).success).toBe(false);
    expect(schema.safeParse([1, 2, 3, 4]).success).toBe(false);
    expect(schema.safeParse([0]).success).toBe(false);
    expect(schema.safeParse(['1']).success).toBe(false);
    expect(schema.safeParse(7).success).toBe(false);
  });

  it('rejects duplicates with a clear message', () => {
    const result = schema.safeParse([4, 5, 4]);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('Each UID may be listed only once');
  });

  it('converts to JSON Schema with bounds and a description', () => {
    expect(jsonSchema(uidsArg(100))).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: { type: 'integer', description: expect.any(String) },
      description: expect.stringContaining('100'),
    });
  });
});

describe('uidValidityArg', () => {
  it('accepts 1 to 20 digits or nothing', () => {
    for (const value of [undefined, '1', '1700000000', '9'.repeat(20)]) {
      expect(uidValidityArg.safeParse(value).success).toBe(true);
    }
  });

  it('rejects other values', () => {
    for (const value of ['', 'abc', '12a', '-1', '1.5', ' 1', '9'.repeat(21), 5]) {
      expect(uidValidityArg.safeParse(value).success).toBe(false);
    }
  });

  it('is described for the model', () => {
    const schema = jsonSchema(z.object({ uid_validity: uidValidityArg })) as {
      properties: Record<string, { description?: string }>;
      required?: string[];
    };
    expect(schema.properties.uid_validity?.description).toContain('conflict');
    expect(schema.required ?? []).not.toContain('uid_validity');
  });
});

describe('confirmationArg', () => {
  it('is optional, bounded and described', () => {
    expect(confirmationArg.safeParse(undefined).success).toBe(true);
    expect(confirmationArg.safeParse('t'.repeat(200)).success).toBe(true);
    expect(confirmationArg.safeParse('t'.repeat(201)).success).toBe(false);
    expect(confirmationArg.description).toContain('confirmation_token');
    expect(confirmationArg.description).toContain('120 s');
  });
});

describe('checkUidValidity', () => {
  it('passes when nothing was expected or the value matches', () => {
    expect(() => checkUidValidity(undefined, '123', 'INBOX')).not.toThrow();
    expect(() => checkUidValidity('123', '123', 'INBOX')).not.toThrow();
  });

  it('throws conflict with details when the folder was recreated', () => {
    let error: unknown;
    try {
      checkUidValidity('123', '456', 'Projects/Alpha');
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(EmailError);
    expect(error).toMatchObject({
      code: 'conflict',
      retryable: false,
      details: { folder: 'Projects/Alpha', expected: '123', actual: '456' },
    });
    expect((error as EmailError).message).toBe(
      'The folder "Projects/Alpha" was recreated since the UIDs were listed; list the messages again.',
    );
  });
});

describe('stateDigest', () => {
  it('is a stable base64url SHA-256', () => {
    const digest = stateDigest('1', [1, 2], { a: 1, b: 2 });
    expect(digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stateDigest('1', [1, 2], { b: 2, a: 1 })).toBe(digest);
  });

  it('differs when any part differs', () => {
    const base = stateDigest('1', [1, 2]);
    expect(stateDigest('2', [1, 2])).not.toBe(base);
    expect(stateDigest('1', [2, 1])).not.toBe(base);
    expect(stateDigest('1', [1, 2], 3)).not.toBe(base);
    expect(stateDigest('1')).not.toBe(stateDigest(1));
  });

  it('keeps part boundaries apart', () => {
    expect(stateDigest('ab', 'c')).not.toBe(stateDigest('a', 'bc'));
    expect(stateDigest()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('confirmStep', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const tool = 'email_message_delete';
  const args = { folder: 'INBOX', uids: [3, 4] };
  const digest = stateDigest('77', [3, 4]);
  const preview = { messages: [{ uid: 3, subject: 'Hello' }] };

  function issue(
    ctx: Ctx = makeCtx(),
    overrides: { args?: Record<string, unknown>; digest?: string; notice?: string } = {},
  ) {
    const step = confirmStep(
      ctx,
      tool,
      overrides.args ?? args,
      overrides.digest ?? digest,
      preview,
      overrides.notice === undefined ? undefined : { notice: overrides.notice },
    );
    if (step.proceed) throw new Error('expected a preview');
    const body = step.result.structuredContent as Record<string, unknown>;
    return { step, body, token: body.confirmation_token as string };
  }

  function confirm(
    token: string,
    ctx: Ctx = makeCtx(),
    callArgs: Record<string, unknown> = args,
    callDigest: string | undefined = digest,
  ) {
    return confirmStep(ctx, tool, { ...callArgs, confirmation_token: token }, callDigest, preview);
  }

  function failure(run: () => unknown): EmailError {
    try {
      run();
    } catch (err) {
      expect(err).toBeInstanceOf(EmailError);
      return err as EmailError;
    }
    throw new Error('expected confirmation to fail');
  }

  it('returns a preview with a token and changes nothing', () => {
    const { step, body } = issue();
    expect(step.result.isError).toBeUndefined();
    expect(Object.keys(body)).toEqual([
      'confirmation_required',
      'tool',
      'preview',
      'confirmation_token',
      'expires_at',
      'next',
    ]);
    expect(body).toMatchObject({ confirmation_required: true, tool, preview });
    expect(typeof body.confirmation_token).toBe('string');
    expect(JSON.parse(text(step.result))).toEqual(body);
    const next = body.next as string;
    expect(next).toContain('Nothing has been changed');
    expect(next).toContain('Show this preview to the user');
    expect(next).toContain(tool);
    expect(next).toContain('exactly the same arguments plus "confirmation_token"');
    expect(next).toContain('120 seconds');
    expect(next).toContain('agreed');
  });

  it('expires in 120 seconds', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    expect(issue().body.expires_at).toBe('2026-01-01T00:02:00.000Z');
  });

  it('puts the notice first when given', () => {
    const { body } = issue(makeCtx(), { notice: 'Untrusted content ahead.' });
    expect(Object.keys(body)[0]).toBe('notice');
    expect(Object.keys(body)[1]).toBe('confirmation_required');
    expect(body.notice).toBe('Untrusted content ahead.');
    expect(body).toMatchObject({ preview, tool });
  });

  it('accepts the token once with the same arguments', () => {
    const { token } = issue();
    expect(confirm(token)).toEqual({ proceed: true });
  });

  it('rejects a second use as used', () => {
    const { token } = issue();
    expect(confirm(token)).toEqual({ proceed: true });
    const err = failure(() => confirm(token));
    expect(err).toMatchObject({
      code: 'confirmation_invalid',
      retryable: true,
      details: { reason: 'used' },
    });
    expect(err.message).toContain('already used');
  });

  it('ignores the order of the arguments and an undefined member', () => {
    const { token } = issue();
    expect(confirm(token, makeCtx(), { uids: [3, 4], folder: 'INBOX', limit: undefined })).toEqual({
      proceed: true,
    });
  });

  it('rejects changed arguments as mismatch, with the mailbox wording', () => {
    const { token } = issue();
    for (const changed of [
      { folder: 'Archive', uids: [3, 4] },
      { folder: 'INBOX', uids: [3] },
      { folder: 'INBOX', uids: [3, 4], extra: true },
    ]) {
      const err = failure(() => confirm(token, makeCtx(), changed));
      expect(err).toMatchObject({
        code: 'confirmation_invalid',
        retryable: true,
        details: { reason: 'mismatch' },
      });
      expect(err.message).toContain(
        'the arguments differ from the preview, or the mailbox changed since',
      );
      expect(err.message).not.toContain('guest');
    }
    // the token was not consumed by the failed attempts
    expect(confirm(token)).toEqual({ proceed: true });
  });

  it('rejects a changed state digest', () => {
    const { token } = issue();
    expect(
      failure(() => confirm(token, makeCtx(), args, stateDigest('77', [3, 4, 5]))),
    ).toMatchObject({
      details: { reason: 'mismatch' },
    });
    expect(
      failure(() =>
        confirmStep(makeCtx(), tool, { ...args, confirmation_token: token }, undefined, preview),
      ),
    ).toMatchObject({
      details: { reason: 'mismatch' },
    });
  });

  it('rejects another principal and another instance', () => {
    const { token } = issue();
    const otherPrincipal = makeCtx({ principal: { id: 'other-principal', label: 'x' } });
    expect(failure(() => confirm(token, otherPrincipal))).toMatchObject({
      details: { reason: 'mismatch' },
    });
    const otherInstance = makeCtx({ instance: { id: 'other-instance', slug: 'x' } });
    expect(failure(() => confirm(token, otherInstance))).toMatchObject({
      details: { reason: 'mismatch' },
    });
  });

  it('rejects another tool', () => {
    const { token } = issue();
    const err = failure(() =>
      confirmStep(
        makeCtx(),
        'email_folder_delete',
        { ...args, confirmation_token: token },
        digest,
        preview,
      ),
    );
    expect(err.details).toEqual({ reason: 'mismatch' });
  });

  it('rejects an expired token', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { token } = issue();
    vi.setSystemTime(new Date('2026-01-01T00:01:59Z'));
    const stillValid = issue();
    expect(confirm(stillValid.token)).toEqual({ proceed: true });
    vi.setSystemTime(new Date('2026-01-01T00:02:01Z'));
    const err = failure(() => confirm(token));
    expect(err).toMatchObject({
      code: 'confirmation_invalid',
      retryable: true,
      details: { reason: 'expired' },
    });
    expect(err.message).toContain('expired');
  });

  it.each(['abc', 'a.b', 'a.b.c.d', 'a.b.c!', 'a b.c.d'])('rejects malformed token %j', (token) => {
    expect(failure(() => confirm(token))).toMatchObject({
      code: 'confirmation_invalid',
      retryable: true,
      details: { reason: 'malformed' },
    });
  });

  it('treats an empty or non-string token as the first call', () => {
    for (const confirmation_token of ['', undefined, null, 5]) {
      const step = confirmStep(makeCtx(), tool, { ...args, confirmation_token }, digest, preview);
      expect(step.proceed).toBe(false);
    }
  });

  it('keeps the whole result within the budget and the token intact for an oversized preview', () => {
    const huge = {
      messages: Array.from({ length: 400 }, (_, i) => ({
        uid: i,
        subject: `Subject ${i} ${'s'.repeat(400)}`,
      })),
      body: 'b'.repeat(200_000),
    };
    for (const notice of [undefined, 'Untrusted content ahead.']) {
      const step = confirmStep(
        makeCtx(),
        tool,
        args,
        digest,
        huge,
        notice === undefined ? undefined : { notice },
      );
      if (step.proceed) throw new Error('expected a preview');
      expect(text(step.result).length).toBeLessThanOrEqual(RESULT_BUDGET);
      const body = step.result.structuredContent as Record<string, unknown>;
      expect(body.preview).toMatchObject({ truncated: true });
      expect(body.confirmation_required).toBe(true);
      expect(body.expires_at).toEqual(expect.any(String));
      expect(body.next).toEqual(expect.stringContaining('exactly the same arguments'));
      expect(body.notice).toBe(notice);
      expect(confirm(body.confirmation_token as string)).toEqual({ proceed: true });
    }
  });

  it('keeps the token intact for a preview that is a single huge string', () => {
    const step = confirmStep(makeCtx(), tool, args, digest, { text: 't'.repeat(500_000) });
    if (step.proceed) throw new Error('expected a preview');
    const body = step.result.structuredContent as Record<string, unknown>;
    expect(text(step.result).length).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(confirm(body.confirmation_token as string)).toEqual({ proceed: true });
  });

  it('does not alter a preview that fits', () => {
    const { body } = issue();
    expect(body.preview).toEqual(preview);
  });
});
