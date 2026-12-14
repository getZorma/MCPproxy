// Test helpers shared by the identity service tests. Not exported from the package.
import {
  apiTokens,
  connectorTools,
  connectorTypes,
  gatewayMeta,
  grants,
  groupMembers,
  instances,
  userGroups,
  userTotp,
  users,
  type Database,
} from '@zorma/db';
import { Result, newId, type GroupId, type InstanceId, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import type { Actor } from './actor.ts';
import type { AdminEvent, AuditExecutor } from './audit.ts';
import { MemoryAuditSink } from './audit.ts';
import type { PasswordHasher, SessionRevoker } from './users/ports.ts';
import type { DbTransaction } from './users/support.ts';

export class FakeHasher implements PasswordHasher {
  hash(password: string): Promise<string> {
    return Promise.resolve(`fake$${password}`);
  }
  checkPolicy(password: string, context: { username?: string } = {}): Result<void, string> {
    if (password.length < 8) return Result.err('Password is too short');
    const username = context.username?.toLowerCase();
    if (username && password.toLowerCase().includes(username)) {
      return Result.err('The password must not contain the username');
    }
    return Result.ok(undefined);
  }
}

export class FakeSessionRevoker implements SessionRevoker {
  readonly revoked: UserId[] = [];
  revokeAllForUser(_tx: DbTransaction, userId: UserId): Promise<void> {
    this.revoked.push(userId);
    return Promise.resolve();
  }
}

/** Sink that is slow, widening the window in which concurrent transactions overlap. */
export class SlowAuditSink extends MemoryAuditSink {
  private readonly delayMs: number;
  constructor(delayMs: number) {
    super();
    this.delayMs = delayMs;
  }
  override async recordAdminEvent(event: AdminEvent, tx?: AuditExecutor): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    await super.recordAdminEvent(event, tx);
  }
}

/** Sink that always fails, to prove that a failed audit write rolls the change back. */
export class FailingAuditSink extends MemoryAuditSink {
  override async recordAdminEvent(): Promise<void> {
    throw new Error('audit store unavailable');
  }
}

/**
 * Memory sink that also remembers the executor each admin event was recorded with, so tests can
 * assert that services pass their transaction.
 */
export class TxRecordingAuditSink extends MemoryAuditSink {
  readonly executors: (AuditExecutor | undefined)[] = [];
  override async recordAdminEvent(event: AdminEvent, tx?: AuditExecutor): Promise<void> {
    this.executors.push(tx);
    await super.recordAdminEvent(event, tx);
  }
}

let counter = 0;

export function actorFor(user: { id: UserId; username: string; role: 'admin' | 'user' }): Actor {
  return {
    kind: 'user',
    userId: user.id,
    username: user.username,
    role: user.role,
    ip: '127.0.0.1',
    requestId: `req-${++counter}`,
  };
}

export async function seedUser(
  db: Database,
  input: {
    username: string;
    role?: 'admin' | 'user';
    kind?: 'human' | 'service';
    status?: 'active' | 'disabled';
    password?: boolean;
    /** Confirmed TOTP enrolment; default true for administrators, so they can sign in. */
    totp?: boolean;
  },
) {
  const id = newId<UserId>();
  const kind = input.kind ?? 'human';
  const role = input.role ?? 'user';
  await db.insert(users).values({
    id,
    username: input.username,
    role,
    kind,
    status: input.status ?? 'active',
    passwordHash: kind === 'human' && input.password !== false ? 'fake$password' : null,
  });
  if (input.totp ?? (role === 'admin' && kind === 'human')) await confirmTotp(db, id);
  return { id, username: input.username, role };
}

/** Stores a confirmed TOTP enrolment, as completing the first sign-in does. */
export async function confirmTotp(db: Database, userId: UserId) {
  await db.insert(userTotp).values({
    userId,
    secretCiphertext: Buffer.from('test-totp-secret'),
    secretKeyId: 'test-key',
    confirmedAt: new Date(),
  });
}

export async function seedAdmin(db: Database, username = 'root') {
  const user = await seedUser(db, { username, role: 'admin' });
  return { user, actor: actorFor(user) };
}

export async function seedGroup(db: Database, name: string) {
  const id = newId<GroupId>();
  await db.insert(userGroups).values({ id, name });
  return id;
}

export async function addMember(db: Database, groupId: GroupId, userId: UserId) {
  await db.insert(groupMembers).values({ groupId, userId });
}

export const TOOLS = [
  { name: 'pve_node_list', risk: 'read' },
  { name: 'pve_vm_list', risk: 'read' },
  { name: 'pve_task_status', risk: 'read' },
  { name: 'pve_vm_start', risk: 'write' },
  { name: 'pve_vm_stop', risk: 'write' },
  { name: 'pve_vm_delete', risk: 'destructive' },
] as const;

/** Connector catalogue: `proxmox` (with one removed tool) and a second connector `other`. */
export async function seedCatalogue(db: Database) {
  await db.insert(connectorTypes).values([
    { id: 'proxmox', displayName: 'Proxmox VE', version: '0.1.0' },
    { id: 'other', displayName: 'Other', version: '0.1.0' },
  ]);
  await db.insert(connectorTools).values([
    ...TOOLS.map((t) => ({
      connectorTypeId: 'proxmox',
      name: t.name,
      title: t.name,
      risk: t.risk,
    })),
    {
      connectorTypeId: 'proxmox',
      name: 'pve_removed',
      title: 'removed',
      risk: 'read' as const,
      removedAt: new Date(),
    },
    { connectorTypeId: 'other', name: 'other_tool', title: 'other', risk: 'read' as const },
  ]);
}

export async function seedInstance(
  db: Database,
  slug: string,
  options: { connector?: string; deleted?: boolean; ownerUserId?: UserId } = {},
) {
  const id = newId<InstanceId>();
  await db.insert(instances).values({
    id,
    slug,
    ownerUserId: options.ownerUserId ?? null,
    connectorTypeId: options.connector ?? 'proxmox',
    displayName: slug,
    config: { baseUrl: 'https://pve.example.com:8006' },
    secretsCiphertext: Buffer.from('ciphertext'),
    secretsKeyId: 'k1',
    deletedAt: options.deleted ? new Date() : null,
  });
  return id;
}

export async function policyEpoch(db: Database): Promise<number> {
  const [row] = await db.select().from(gatewayMeta).where(eq(gatewayMeta.id, 1));
  return row!.policyEpoch;
}

/** Empties users, groups, grants, tokens and instances between tests; the catalogue stays. */
export async function resetIdentity(db: Database) {
  await db.delete(grants);
  await db.delete(instances);
  await db.delete(groupMembers);
  await db.delete(userGroups);
  await db.delete(apiTokens);
  await db.delete(users);
}

export * from './testing-instances.ts';
export * from './upstream-oauth/testing/index.ts';
