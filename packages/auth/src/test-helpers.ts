// Fixtures for this package's database tests. Not exported from the package.
import {
  connectorTools,
  connectorTypes,
  gatewayMeta,
  grants,
  groupMembers,
  instances,
  instanceToolOverrides,
  userGroups,
  users,
  type Database,
} from '@zorma/db';
import {
  newId,
  type GrantId,
  type GroupId,
  type InstanceId,
  type Risk,
  type UserId,
} from '@zorma/shared';
import { decodeBase32IgnorePadding } from '@oslojs/encoding';
import { generateHOTP } from '@oslojs/otp';
import { eq } from 'drizzle-orm';
import type { Clock } from './clock.ts';
import { createSecretBox } from './secret-box-aes.ts';

export const CONNECTOR = 'testconn';

export interface TestClock {
  now: Clock;
  advance(ms: number): void;
  set(date: Date): void;
  current(): Date;
}

/** Manually advanced clock starting at a fixed instant (whole seconds, so DATETIME(3) round-trips). */
export function testClock(start = new Date('2026-06-01T12:00:00.000Z')): TestClock {
  let t = start.getTime();
  return {
    now: () => new Date(t),
    advance(ms) {
      t += ms;
    },
    set(date) {
      t = date.getTime();
    },
    current: () => new Date(t),
  };
}

export const testSecretBox = () => createSecretBox({ current: Buffer.alloc(32, 7) });

export async function seedConnector(
  db: Database,
  tools: { name: string; risk: Risk; removed?: boolean }[] = [],
): Promise<void> {
  await db
    .insert(connectorTypes)
    .values({ id: CONNECTOR, displayName: 'Test', version: '1.0.0' })
    .onDuplicateKeyUpdate({ set: { version: '1.0.0' } });
  if (tools.length > 0) {
    await db.insert(connectorTools).values(
      tools.map((t) => ({
        connectorTypeId: CONNECTOR,
        name: t.name,
        title: t.name,
        risk: t.risk,
        removedAt: t.removed ? new Date('2026-01-01T00:00:00Z') : null,
      })),
    );
  }
}

let userSeq = 0;
export async function createUser(
  db: Database,
  options: {
    username?: string;
    passwordHash?: string | null;
    role?: 'admin' | 'user';
    status?: 'active' | 'disabled';
    kind?: 'human' | 'service';
  } = {},
): Promise<UserId> {
  const id = newId<UserId>();
  await db.insert(users).values({
    id,
    username: options.username ?? `user${++userSeq}-${id.slice(-6)}`,
    passwordHash: options.passwordHash ?? null,
    role: options.role ?? 'user',
    status: options.status ?? 'active',
    kind: options.kind ?? 'human',
  });
  return id;
}

let instanceSeq = 0;
export async function createInstance(
  db: Database,
  options: {
    enabled?: boolean;
    maxRisk?: Risk;
    deleted?: boolean;
    slug?: string;
    /** Makes it a user-owned instance. */
    ownerUserId?: UserId;
  } = {},
): Promise<InstanceId> {
  const id = newId<InstanceId>();
  await db.insert(instances).values({
    id,
    ownerUserId: options.ownerUserId ?? null,
    slug: options.slug ?? `inst-${++instanceSeq}-${id.slice(-6)}`,
    connectorTypeId: CONNECTOR,
    displayName: 'Instance',
    config: {},
    secretsCiphertext: options.deleted ? null : Buffer.from('ct'),
    secretsKeyId: options.deleted ? null : 'k',
    enabled: options.enabled ?? true,
    maxRisk: options.maxRisk ?? 'destructive',
    deletedAt: options.deleted ? new Date('2026-01-01T00:00:00Z') : null,
  });
  return id;
}

export async function createGroup(
  db: Database,
  name: string,
  members: UserId[] = [],
): Promise<GroupId> {
  const id = newId<GroupId>();
  await db.insert(userGroups).values({ id, name });
  if (members.length > 0) {
    await db.insert(groupMembers).values(members.map((userId) => ({ groupId: id, userId })));
  }
  return id;
}

export async function addGrant(
  db: Database,
  grant: {
    instanceId: InstanceId;
    userId?: UserId;
    groupId?: GroupId;
    toolName?: string;
    maxRisk?: Risk;
    expiresAt?: Date;
  },
): Promise<GrantId> {
  const id = newId<GrantId>();
  await db.insert(grants).values({
    id,
    instanceId: grant.instanceId,
    userId: grant.userId ?? null,
    groupId: grant.groupId ?? null,
    toolName: grant.toolName ?? null,
    maxRisk: grant.maxRisk ?? null,
    expiresAt: grant.expiresAt ?? null,
  });
  return id;
}

export async function setToolOverride(
  db: Database,
  instanceId: InstanceId,
  toolName: string,
  enabled: boolean,
): Promise<void> {
  await db
    .insert(instanceToolOverrides)
    .values({ instanceId, toolName, enabled })
    .onDuplicateKeyUpdate({ set: { enabled } });
}

export async function policyEpoch(db: Database): Promise<number> {
  const [row] = await db
    .select({ e: gatewayMeta.policyEpoch })
    .from(gatewayMeta)
    .where(eq(gatewayMeta.id, 1));
  return Number(row!.e);
}

/** The TOTP code an authenticator app would show at `at` (optionally some steps off). */
export function totpCode(secretBase32: string, at: Date, offsetSteps = 0): string {
  const step = BigInt(Math.floor(at.getTime() / 30_000) + offsetSteps);
  return generateHOTP(decodeBase32IgnorePadding(secretBase32), step, 6);
}
