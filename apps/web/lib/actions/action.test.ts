import { AppError, ErrorCode, Result } from '@zorma/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { action, unwrap } from './action.ts';
import {
  REAUTH_WINDOW_MS,
  createDevSessionProvider,
  setSessionProvider,
  type ActionSession,
} from './session.ts';

function withSession(overrides: Partial<ActionSession> | null) {
  setSessionProvider(
    overrides === null ? { getSession: async () => null } : createDevSessionProvider(overrides),
  );
}

const user = { id: 'u1', username: 'alice', role: 'user' as const, totpEnrolled: true };
const schema = z.object({ name: z.string().min(2), count: z.coerce.number().int().min(1) });

afterEach(() => {
  setSessionProvider(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('action()', () => {
  it('rejects anonymous callers', async () => {
    withSession(null);
    const fn = vi.fn();
    const result = await action(schema, {}, fn)({ name: 'ab', count: 1 });
    expect(result).toMatchObject({ ok: false, code: 'unauthenticated' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('enforces the admin role', async () => {
    withSession({ user });
    const fn = vi.fn();
    const result = await action(schema, { role: 'admin' }, fn)({ name: 'ab', count: 1 });
    expect(result).toMatchObject({ ok: false, code: 'forbidden' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('requires a fresh re-authentication', async () => {
    const fn = vi.fn(async () => 'done');
    const run = action(schema, { reauth: true }, fn);

    withSession({ reauthAt: null });
    expect(await run({ name: 'ab', count: 1 })).toMatchObject({
      ok: false,
      code: 'reauth_required',
    });

    withSession({ reauthAt: new Date(Date.now() - REAUTH_WINDOW_MS - 1000) });
    expect(await run({ name: 'ab', count: 1 })).toMatchObject({
      ok: false,
      code: 'reauth_required',
    });
    expect(fn).not.toHaveBeenCalled();

    withSession({ reauthAt: new Date(Date.now() - REAUTH_WINDOW_MS + 5000) });
    expect(await run({ name: 'ab', count: 1 })).toEqual({ ok: true, data: 'done' });
  });

  it('checks role before input so field errors do not leak to non-admins', async () => {
    withSession({ user });
    const result = await action(schema, { role: 'admin' }, vi.fn())({ name: '', count: 0 });
    expect(result).toMatchObject({ ok: false, code: 'forbidden' });
    expect(result).not.toHaveProperty('fieldErrors');
  });

  it('returns field errors keyed by path', async () => {
    withSession({});
    const nested = z.object({ tls: z.object({ caPem: z.string().min(1, 'CA required') }) });
    const result = await action(nested, {}, vi.fn())({ tls: { caPem: '' } });
    expect(result).toEqual({
      ok: false,
      code: 'validation_failed',
      message: 'Some fields are invalid.',
      fieldErrors: { 'tls.caPem': 'CA required' },
    });
  });

  it('passes parsed input and a typed context to the body', async () => {
    withSession({ user });
    const fn = vi.fn(async (input: { name: string; count: number }, ctx) => ({
      echo: input,
      by: ctx.user.username,
    }));
    const result = await action(schema, {}, fn)({ name: 'ab', count: '3' as unknown as number });
    expect(result).toEqual({ ok: true, data: { echo: { name: 'ab', count: 3 }, by: 'alice' } });
  });

  it('accepts FormData and turns repeated names into arrays', async () => {
    withSession({});
    const form = new FormData();
    form.append('tag', 'a');
    form.append('tag', 'b');
    form.append('name', 'zz');
    const result = await action(
      z.object({ name: z.string(), tag: z.array(z.string()) }),
      {},
      (i) => i,
    )(form);
    expect(result).toEqual({ ok: true, data: { name: 'zz', tag: ['a', 'b'] } });
  });

  it('maps AppError to its code and message', async () => {
    withSession({});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await action(z.object({}), {}, () => {
      throw new AppError(ErrorCode.Conflict, 'Slug already taken', {
        details: { fieldErrors: { slug: 'Taken' } },
      });
    })({});
    expect(result).toEqual({
      ok: false,
      code: 'conflict',
      message: 'Slug already taken',
      fieldErrors: { slug: 'Taken' },
    });
  });

  it('never leaks internals for unexpected errors', async () => {
    withSession({});
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await action(z.object({}), {}, () => {
      throw new Error('connect ECONNREFUSED 10.0.0.5:3306 password=hunter2');
    })({});
    expect(result).toEqual({
      ok: false,
      code: 'internal',
      message: 'Something went wrong. Please try again.',
    });
    expect(JSON.stringify(result)).not.toMatch(/hunter2|ECONNREFUSED|stack/);
    expect(spy).toHaveBeenCalled();
    const internal = await action(z.object({}), {}, () => {
      throw new AppError(ErrorCode.Internal, 'db password is hunter2');
    })({});
    expect(JSON.stringify(internal)).not.toContain('hunter2');
  });

  it('rethrows Next.js control-flow errors', async () => {
    withSession({});
    const redirectError = Object.assign(new Error('NEXT_REDIRECT'), {
      digest: 'NEXT_REDIRECT;replace;/x;307;',
    });
    await expect(
      action(z.object({}), {}, () => {
        throw redirectError;
      })({}),
    ).rejects.toBe(redirectError);
  });

  it('requires the session CSRF token as _csrf and strips it before parsing', async () => {
    const fn = vi.fn(async (input: { name: string; count: number }) => input);
    const run = action(schema, {}, fn);
    withSession({ csrfToken: 'tok-123' });

    expect(await run({ name: 'ab', count: 1 })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await run({ name: 'ab', count: 1, _csrf: 'tok-124' } as never)).toMatchObject({
      ok: false,
      code: 'forbidden',
    });
    expect(fn).not.toHaveBeenCalled();

    expect(await run({ name: 'ab', count: 1, _csrf: 'tok-123' } as never)).toEqual({
      ok: true,
      data: { name: 'ab', count: 1 },
    });
    const form = new FormData();
    form.append('_csrf', 'tok-123');
    form.append('name', 'cd');
    form.append('count', '2');
    expect(await run(form)).toEqual({ ok: true, data: { name: 'cd', count: 2 } });
  });

  it('hands the body an actor and the re-authentication state', async () => {
    withSession({ user, ip: '203.0.113.5', requestId: 'req-1', reauthAt: null });
    const fn = vi.fn(async (_input: unknown, ctx) => ({
      actor: ctx.actor,
      reauthenticated: ctx.reauthenticated,
    }));
    const result = await action(z.object({}), {}, fn)({});
    expect(result).toEqual({
      ok: true,
      data: {
        actor: {
          kind: 'user',
          userId: 'u1',
          username: 'alice',
          role: 'user',
          ip: '203.0.113.5',
          requestId: 'req-1',
        },
        reauthenticated: false,
      },
    });
  });

  it('unwrap() turns service failures into action results', async () => {
    withSession({});
    expect(unwrap(Result.ok(5))).toBe(5);
    const instanceStyle = await action(z.object({}), {}, () =>
      unwrap(
        Result.err({
          code: ErrorCode.ValidationFailed,
          message: 'Invalid config',
          fieldErrors: { 'config.baseUrl': ['Base URL must use https://'] },
        }),
      ),
    )({});
    expect(instanceStyle).toEqual({
      ok: false,
      code: 'validation_failed',
      message: 'Invalid config',
      fieldErrors: { 'config.baseUrl': 'Base URL must use https://' },
    });
    const identityStyle = await action(z.object({}), {}, () =>
      unwrap(Result.err({ code: ErrorCode.ReauthRequired, message: 'Re-authentication required' })),
    )({});
    expect(identityStyle).toEqual({
      ok: false,
      code: 'reauth_required',
      message: 'Re-authentication required',
    });
  });
});
