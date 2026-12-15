import { auditAdminEvents, settings as settingsTable } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { getRuntime, newId, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemActor, type Actor } from '../actor.ts';
import { MemoryAuditSink } from '../audit.ts';
import { DbAuditSink } from '../audit-log/db-audit-sink.ts';
import { defaultSettings, isSettingKey, SETTING_KEYS } from './definitions.ts';
import { SettingsService } from './settings-service.ts';

const userActor = (role: 'admin' | 'user'): Actor => ({
  kind: 'user',
  userId: newId<UserId>(),
  username: role === 'admin' ? 'root' : 'bob',
  role,
  ip: '198.51.100.9',
  requestId: 'req-s',
});

describe('setting definitions', () => {
  it('has the documented defaults', () => {
    expect(defaultSettings()).toEqual({
      'session.idle_timeout_minutes': 30,
      'session.absolute_timeout_hours': 12,
      'token.default_lifetime_days': 90,
      'token.max_lifetime_days': 365,
      'token.service_account_no_expiry': false,
      'audit.retention_days': 90,
      'audit.record_tool_arguments': true,
      'user_instances.enabled': true,
      'user_instances.max_per_user': 10,
      'user_instances.allow_private_targets': false,
    });
    expect(SETTING_KEYS).toHaveLength(10);
    // TOTP is mandatory by design, not a setting.
    expect(isSettingKey('auth.require_totp_for_all')).toBe(false);
  });

  it('recognises only own keys', () => {
    expect(isSettingKey('audit.retention_days')).toBe(true);
    expect(isSettingKey('toString')).toBe(false);
    expect(isSettingKey('__proto__')).toBe(false);
  });
});

describe.skipIf(!hasTestDatabase())('SettingsService (MySQL)', () => {
  let t: TestDatabase;
  const admin = userActor('admin');
  let sink: MemoryAuditSink;
  let service: SettingsService;

  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(async () => {
    await t.db.delete(settingsTable);
    getRuntime().settingsCache?.delete(t.db);
    sink = new MemoryAuditSink();
    // A fresh service still shares the per-database snapshot; a zero TTL keeps tests independent.
    service = new SettingsService(t.db, sink, { cacheTtlMs: 0 });
  });

  it('returns defaults when nothing is stored', async () => {
    expect(await service.getAll()).toEqual(defaultSettings());
    expect(await service.get('audit.retention_days')).toBe(90);
  });

  it('stores a valid value, returns it and records before/after', async () => {
    const res = await service.set(admin, 'audit.retention_days', 30, { reauthenticated: true });
    expect(res).toEqual({
      ok: true,
      value: { key: 'audit.retention_days', before: 90, after: 30, changed: true },
    });
    expect(await service.get('audit.retention_days')).toBe(30);
    const [row] = await t.db.select().from(settingsTable);
    expect(row).toMatchObject({
      name: 'audit.retention_days',
      value: 30,
      updatedBy: admin.kind === 'user' ? admin.userId : null,
    });
    expect(sink.adminEvents).toEqual([
      {
        actor: admin,
        action: 'settings.update',
        targetType: 'setting',
        targetId: 'audit.retention_days',
        targetLabel: 'audit.retention_days',
        diff: { before: 90, after: 30 },
      },
    ]);
  });

  it('updates existing rows', async () => {
    await service.set(admin, 'token.default_lifetime_days', 60);
    expect(await service.get('token.default_lifetime_days')).toBe(60);
    await service.set(admin, 'token.default_lifetime_days', 90);
    expect(await service.get('token.default_lifetime_days')).toBe(90);
    expect(await t.db.select().from(settingsTable)).toHaveLength(1);
  });

  it('needs re-authentication to allow service-account tokens without expiry, not to forbid them', async () => {
    const key = 'token.service_account_no_expiry';
    expect(await service.get(key)).toBe(false);
    expect(await service.set(admin, key, true)).toMatchObject({
      ok: false,
      error: { code: 'reauth_required' },
    });
    expect(await service.get(key)).toBe(false);
    expect(await service.set(admin, key, 'yes')).toMatchObject({ ok: false });
    expect((await service.set(admin, key, true, { reauthenticated: true })).ok).toBe(true);
    expect(await service.get(key)).toBe(true);
    expect((await service.set(admin, key, false)).ok).toBe(true);
    expect(await service.get(key)).toBe(false);
  });

  it('turns recording of tool arguments off freely, but on again only after re-authentication', async () => {
    const key = 'audit.record_tool_arguments';
    expect(await service.get(key)).toBe(true);
    expect((await service.set(admin, key, false)).ok).toBe(true);
    expect(await service.get(key)).toBe(false);
    expect(await service.set(admin, key, true)).toMatchObject({
      ok: false,
      error: { code: 'reauth_required' },
    });
    expect(await service.get(key)).toBe(false);
    expect((await service.set(admin, key, true, { reauthenticated: true })).ok).toBe(true);
    expect(await service.get(key)).toBe(true);
  });

  it('needs re-authentication to allow private targets for user-owned servers, not to forbid them', async () => {
    const key = 'user_instances.allow_private_targets';
    expect(await service.get(key)).toBe(false);
    for (const actor of [admin, systemActor('req')]) {
      expect(await service.set(actor, key, true)).toMatchObject({
        ok: false,
        error: { code: 'reauth_required' },
      });
    }
    expect(await service.get(key)).toBe(false);
    expect(await service.set(admin, key, 'yes')).toMatchObject({ ok: false });
    expect((await service.set(admin, key, true, { reauthenticated: true })).ok).toBe(true);
    expect(await service.get(key)).toBe(true);
    expect(sink.adminEvents.at(-1)).toMatchObject({
      action: 'settings.update',
      targetId: key,
      diff: { before: false, after: true },
    });
    // Closing the hole again is the emergency path.
    expect((await service.set(admin, key, false)).ok).toBe(true);
    expect(await service.get(key)).toBe(false);
  });

  it('validates the user-owned server settings and needs no confirmation for the rest', async () => {
    expect(await service.get('user_instances.enabled')).toBe(true);
    expect(await service.get('user_instances.max_per_user')).toBe(10);
    expect((await service.set(admin, 'user_instances.enabled', false)).ok).toBe(true);
    expect((await service.set(admin, 'user_instances.enabled', true)).ok).toBe(true);
    for (const value of [0, 101, 2.5, '5', null]) {
      expect(await service.set(admin, 'user_instances.max_per_user', value)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
    for (const value of [1, 100, 3]) {
      expect((await service.set(admin, 'user_instances.max_per_user', value)).ok).toBe(true);
    }
    expect(await service.get('user_instances.max_per_user')).toBe(3);
    const refused = await service.set(userActor('user'), 'user_instances.enabled', false);
    expect(refused).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('keeps at least 30 days of audit retention and needs re-authentication to lower it', async () => {
    const tooShort = await service.set(admin, 'audit.retention_days', 29, {
      reauthenticated: true,
    });
    expect(tooShort).toMatchObject({ ok: false, error: { code: 'validation_failed' } });

    // Raising never needs re-authentication.
    expect((await service.set(admin, 'audit.retention_days', 120)).ok).toBe(true);
    for (const actor of [admin, systemActor('req')]) {
      const lowered = await service.set(actor, 'audit.retention_days', 60);
      expect(lowered).toMatchObject({ ok: false, error: { code: 'reauth_required' } });
    }
    expect(await service.get('audit.retention_days')).toBe(120);
    expect(sink.adminEvents).toHaveLength(1);

    const confirmed = await service.set(admin, 'audit.retention_days', 30, {
      reauthenticated: true,
    });
    expect(confirmed).toMatchObject({ ok: true, value: { before: 120, after: 30 } });
    expect(await service.get('audit.retention_days')).toBe(30);
  });

  it('no longer knows auth.require_totp_for_all and ignores a stored row of it', async () => {
    const res = await service.set(admin, 'auth.require_totp_for_all' as never, false);
    expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    await t.db.insert(settingsTable).values({ name: 'auth.require_totp_for_all', value: false });
    expect(await service.getAll()).not.toHaveProperty('auth.require_totp_for_all');
  });

  it('does not write or audit an unchanged value', async () => {
    const res = await service.set(admin, 'session.idle_timeout_minutes', 30);
    expect(res).toMatchObject({ ok: true, value: { changed: false } });
    expect(await t.db.select().from(settingsTable)).toHaveLength(0);
    expect(sink.adminEvents).toHaveLength(0);
  });

  it.each([
    ['audit.retention_days', 0],
    ['audit.retention_days', -1],
    ['audit.retention_days', 1.5],
    ['audit.retention_days', '30'],
    ['audit.retention_days', null],
    ['audit.retention_days', 29],
    ['session.idle_timeout_minutes', 100000],
    ['token.max_lifetime_days', Number.NaN],
  ] as const)('rejects %s = %j', async (key, value) => {
    const res = await service.set(admin, key, value);
    expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(await t.db.select().from(settingsTable)).toHaveLength(0);
    expect(sink.adminEvents).toHaveLength(0);
  });

  it('rejects unknown setting names', async () => {
    const res = await service.set(admin, 'nope' as never, 1);
    expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
  });

  it('keeps related settings consistent', async () => {
    const tooBig = await service.set(admin, 'token.default_lifetime_days', 400);
    expect(tooBig).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    const tooSmall = await service.set(admin, 'token.max_lifetime_days', 30);
    expect(tooSmall).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect((await service.set(admin, 'token.max_lifetime_days', 500)).ok).toBe(true);
    expect((await service.set(admin, 'token.default_lifetime_days', 400)).ok).toBe(true);

    const idle = await service.set(admin, 'session.idle_timeout_minutes', 13 * 60);
    expect(idle).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
  });

  it('refuses non-admins and accepts the system actor', async () => {
    const denied = await service.set(userActor('user'), 'audit.retention_days', 120);
    expect(denied).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await service.get('audit.retention_days')).toBe(90);
    expect(sink.adminEvents).toHaveLength(0);

    const system = await service.set(systemActor('req'), 'audit.retention_days', 120);
    expect(system.ok).toBe(true);
    const [row] = await t.db.select().from(settingsTable);
    expect(row?.updatedBy).toBeNull();
  });

  it('falls back to the default for stored values that no longer validate', async () => {
    await t.db.insert(settingsTable).values([
      { name: 'audit.retention_days', value: 'garbage' },
      { name: 'session.idle_timeout_minutes', value: 45 },
      { name: 'unknown.setting', value: 1 },
    ]);
    const all = await service.getAll();
    expect(all['audit.retention_days']).toBe(90);
    expect(all['session.idle_timeout_minutes']).toBe(45);
    expect(all).not.toHaveProperty('unknown.setting');
  });

  it('caches reads briefly and invalidates the cache on write', async () => {
    let now = Date.now() + 1_000;
    const cached = new SettingsService(t.db, sink, { cacheTtlMs: 5_000, now: () => now });
    expect(await cached.get('audit.retention_days')).toBe(90);

    // Out-of-band change is not seen until the TTL passes …
    await t.db.insert(settingsTable).values({ name: 'audit.retention_days', value: 100 });
    expect(await cached.get('audit.retention_days')).toBe(90);
    now += 5_001;
    expect(await cached.get('audit.retention_days')).toBe(100);

    // … but a write through any service instance on this database is visible at once.
    await cached.set(admin, 'audit.retention_days', 200);
    expect(await cached.get('audit.retention_days')).toBe(200);
    const other = new SettingsService(t.db, sink, { cacheTtlMs: 5_000, now: () => now });
    expect(await other.get('audit.retention_days')).toBe(200);
    await other.set(admin, 'audit.retention_days', 250);
    expect(await cached.get('audit.retention_days')).toBe(250);
  });

  it('does not hand out the cached object for mutation', async () => {
    const cached = new SettingsService(t.db, sink, { cacheTtlMs: 5_000 });
    const first = await cached.getAll();
    first['audit.retention_days'] = 1;
    expect((await cached.getAll())['audit.retention_days']).toBe(90);
  });

  it('writes through to the database audit log', async () => {
    const db = new SettingsService(t.db, new DbAuditSink(t.db), { cacheTtlMs: 0 });
    await db.set(admin, 'token.default_lifetime_days', 60);
    const rows = await t.db
      .select()
      .from(auditAdminEvents)
      .where(eq(auditAdminEvents.action, 'settings.update'));
    expect(rows.at(-1)).toMatchObject({
      targetId: 'token.default_lifetime_days',
      diff: { before: 90, after: 60 },
    });
  });
});
