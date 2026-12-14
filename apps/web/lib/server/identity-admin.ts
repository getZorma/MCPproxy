/**
 * Thin helpers for the users and groups pages where a service has no method yet. Business rules
 * stay in the services; this file only combines them (and reuses `@zorma/auth` for the two-factor
 * reset, which no core service exposes).
 */
import { resetTotp } from '@zorma/auth';
import type { IdentityResult } from '@zorma/core';
import { groupMembers, users } from '@zorma/db';
import { ErrorCode, Result, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { notFound } from 'next/navigation';
import { summarizeMembership, type GrantImpact, type MembershipAccess } from '../ui/identity';
import type { Services, UserActor } from './services';

/** Ids of the groups the user belongs to. */
export async function groupIdsOfUser(services: Services, userId: UserId): Promise<Set<string>> {
  const rows = await services.db
    .select({ groupId: groupMembers.groupId })
    .from(groupMembers)
    .where(eq(groupMembers.userId, userId));
  return new Set(rows.map((row) => row.groupId));
}

/**
 * Deletes the user's authenticator secret and recovery codes, ends their sessions and bumps the
 * policy epoch; they enroll again at the next sign-in. Admin only (checked through
 * `users.getUser`). The reset and its audit row commit in one transaction: a failed audit write
 * leaves the authenticator in place.
 */
export async function resetTwoFactor(
  services: Services,
  actor: UserActor,
  userId: string,
): Promise<IdentityResult<{ username: string }>> {
  const found = await services.users.getUser(actor, userId);
  if (!found.ok) return found;
  const user = found.value;
  const reset = await services.db.transaction(async (tx) => {
    // The user may have been deleted since it was read; lock the row for the reset.
    const [row] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, user.id))
      .for('update');
    if (!row) return false;
    // A drizzle transaction is structurally a `Database`; the reset joins it as a savepoint.
    await resetTotp(tx as unknown as typeof services.db, user.id);
    await services.audit.recordAdminEvent(
      {
        actor,
        action: 'user.reset_totp',
        targetType: 'user',
        targetId: user.id,
        targetLabel: user.username,
        diff: { before: { totpEnrolled: user.totpEnrolled }, after: { totpEnrolled: false } },
      },
      tx,
    );
    return true;
  });
  if (!reset) return Result.err({ code: ErrorCode.NotFound, message: 'User not found' });
  return Result.ok({ username: user.username });
}

/**
 * What joining the group gives a member: for each unexpired grant of the group, the tools it
 * reaches right now (switched on and within the server's risk cap).
 */
export async function membershipAccess(
  services: Services,
  actor: UserActor,
  groupId: string,
): Promise<IdentityResult<MembershipAccess>> {
  const listed = await services.grants.listGrantsForSubject(actor, { kind: 'group', groupId });
  if (!listed.ok) return listed;
  const impacts: GrantImpact[] = [];
  // A passed-through server has no tools to count: whether a grant gives anything there depends
  // on its scope alone, so the summary needs to know which grants sit on such a server.
  const passthroughByInstance = new Map<string, boolean>();
  const isPassthrough = async (instanceId: string): Promise<boolean> => {
    const known = passthroughByInstance.get(instanceId);
    if (known !== undefined) return known;
    const instance = await services.instances.getInstance(actor, instanceId);
    const passthrough =
      instance.ok &&
      services.connectors.describe(instance.value.connectorType)?.passthrough === true;
    passthroughByInstance.set(instanceId, passthrough);
    return passthrough;
  };
  for (const grant of listed.value) {
    if (grant.expired) continue;
    const preview = await services.grants.previewGrant(actor, {
      instanceId: grant.instanceId,
      subject: { kind: 'group', groupId },
      scope: grant.scope,
    });
    if (!preview.ok) {
      // A grant that cannot be previewed (e.g. its tool vanished) confers nothing today.
      if (preview.error.code === ErrorCode.ValidationFailed) continue;
      return preview;
    }
    impacts.push({
      grantId: grant.id,
      instanceSlug: grant.instanceSlug,
      instanceName: grant.instanceName,
      scope: grant.scope,
      toolsByRisk: preview.value.toolsByRisk,
      ...((await isPassthrough(grant.instanceId)) && { passthrough: true }),
    });
  }
  return Result.ok(summarizeMembership(impacts));
}

/**
 * The value of a service result for a page: a missing record becomes the 404 page, any other
 * failure is an error (the error boundary shows it; admin pages have no other expected failure).
 */
export function pageValue<T>(result: IdentityResult<T>): T {
  if (result.ok) return result.value;
  if (result.error.code === ErrorCode.NotFound) notFound();
  throw new Error(result.error.message);
}
