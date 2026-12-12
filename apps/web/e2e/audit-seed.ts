// Seeding for the audit browser tests: users, a signed-in session, audit rows with chosen
// timestamps. Data goes in through the same services and tables the app uses.
import {
  createSecretBox,
  createSession,
  loadMasterKey,
  markSessionReauthenticated,
} from '@zorma/auth';
import { auditAdminEvents, auditToolCalls, createDb, createPool, users } from '@zorma/db';
import { testDatabaseUrl } from '@zorma/db/testing';
import { parseConfig, type Result, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { createServices, type Services, type UserActor } from '../lib/server/services';
import { E2E_ADMIN, PUBLIC_ORIGIN } from './support';

export interface SeedContext {
  services: Services;
  admin: UserActor;
  db: ReturnType<typeof createDb>;
  close(): Promise<void>;
}

function value<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`);
  return result.value;
}

/** Opens the run's database (`ZORMA_E2E_DATABASE`) with the services the dashboard uses. */
export async function openSeedContext(): Promise<SeedContext> {
  const databaseName = process.env.ZORMA_E2E_DATABASE;
  const keyFile = process.env.ZORMA_E2E_MASTER_KEY_FILE;
  if (!databaseName || !keyFile)
    throw new Error('ZORMA_E2E_DATABASE / ZORMA_E2E_MASTER_KEY_FILE not set');
  const url = testDatabaseUrl(databaseName);
  const pool = createPool(url, { connectionLimit: 2 });
  const db = createDb(pool);
  const services = createServices({
    config: parseConfig({
      DATABASE_URL: url,
      PUBLIC_BASE_URL: PUBLIC_ORIGIN,
      MASTER_KEY_FILE: keyFile,
    }),
    db,
    pool,
    secretBox: createSecretBox({ current: await loadMasterKey(keyFile) }),
  });
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, E2E_ADMIN.username));
  if (!row) throw new Error('the e2e admin does not exist');
  const admin: UserActor = {
    kind: 'user',
    userId: row.id as UserId,
    username: E2E_ADMIN.username,
    role: 'admin',
    ip: null,
    requestId: 'e2e-audit-seed',
  };
  return { services, admin, db, close: () => pool.end() };
}

/** A user without the admin role, for the "own activity" and access checks. */
export async function createPlainUser(ctx: SeedContext, username: string): Promise<UserId> {
  const { user } = value(
    await ctx.services.users.createUser(ctx.admin, { username, role: 'user', kind: 'service' }),
  );
  return user.id;
}

/** A fully signed-in session (second factor done; re-authentication fresh unless turned off). Returns the cookie value. */
export async function signInSession(
  ctx: SeedContext,
  userId: UserId,
  options: { reauthenticated?: boolean } = {},
): Promise<string> {
  const issued = await createSession(ctx.db, { userId, mfaAt: new Date(), ip: '203.0.113.7' });
  if (options.reauthenticated ?? true) await markSessionReauthenticated(ctx.db, issued.token);
  return issued.token;
}

const MINUTE = 60_000;

export interface SeededAudit {
  alice: { id: UserId; name: string; rows: number; denied: number };
  evil: { name: string; rows: number; toolName: string };
}

/**
 * Tool calls with known timestamps (newest `now`, then one minute apart):
 * - `alice`: 60 calls, every third one denied (`no_grant`), against server `aud-<tag>`;
 * - `evil`: 4 calls whose tool name and user name start with formula characters.
 */
export async function seedToolCalls(ctx: SeedContext, tag: string): Promise<SeededAudit> {
  const aliceName = `alice-${tag}`;
  const evilName = `=evil-${tag}`;
  const aliceId = await createPlainUser(ctx, aliceName);
  const now = Date.now();
  const base = {
    tokenId: null,
    sourceIp: '203.0.113.7',
    clientName: 'e2e-client',
    instanceId: null,
    instanceSlug: `aud-${tag}`,
    argsSha256: null,
    upstreamStatus: null,
    resultBytes: 120,
  } as const;

  const rows: (typeof auditToolCalls.$inferInsert)[] = [];
  let denied = 0;
  for (let i = 0; i < 60; i++) {
    const deny = i % 3 === 0;
    if (deny) denied++;
    rows.push({
      ...base,
      ts: new Date(now - i * MINUTE),
      requestId: `req-${tag}-a${i}`,
      userId: aliceId,
      username: aliceName,
      toolName: deny ? 'pve_guest_start' : 'pve_guest_list',
      risk: deny ? 'write' : 'read',
      decision: deny ? 'deny' : 'allow',
      denyReason: deny ? 'no_grant' : null,
      matchedGrantIds: deny ? [] : ['grant-1'],
      argsRedacted: { vmid: 100 + i, token: '[redacted]' },
      outcome: deny ? 'not_executed' : 'ok',
      durationMs: deny ? 3 : 40 + i,
    });
  }
  const evilTool = `=cmd|' /C calc'!A0`;
  for (let i = 0; i < 4; i++) {
    rows.push({
      ...base,
      ts: new Date(now - (70 + i) * MINUTE),
      requestId: `req-${tag}-e${i}`,
      userId: null,
      username: evilName,
      toolName: evilTool,
      risk: 'destructive',
      decision: 'allow',
      denyReason: null,
      matchedGrantIds: [],
      argsRedacted: { note: '<img src=x onerror=alert(1)>' },
      outcome: 'tool_error',
      durationMs: 9,
    });
  }
  await ctx.db.insert(auditToolCalls).values(rows);
  return {
    alice: { id: aliceId, name: aliceName, rows: 60, denied },
    evil: { name: evilName, rows: 4, toolName: evilTool },
  };
}

/** A few admin events by a made-up actor with a before/after diff. */
export async function seedAdminEvents(ctx: SeedContext, tag: string): Promise<{ actor: string }> {
  const actor = `ops-${tag}`;
  const now = Date.now();
  await ctx.db.insert(auditAdminEvents).values(
    ['grant.create', 'grant.delete', 'user.disable'].map((action, i) => ({
      ts: new Date(now - i * MINUTE),
      requestId: `req-${tag}-ev${i}`,
      actorUserId: null,
      actorUsername: actor,
      sourceIp: '198.51.100.4',
      action,
      targetType: 'user',
      targetId: `target-${i}`,
      targetLabel: `target ${i}`,
      diff: { before: { enabled: true, role: 'user' }, after: { enabled: false, role: 'user' } },
    })),
  );
  return { actor };
}
