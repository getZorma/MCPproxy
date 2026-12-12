import { createHash } from 'node:crypto';
import { userInvites, users } from '@zorma/db';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { getServices } from './container';

/**
 * Whether an invite link can still be used, and for whom, so the page can say "expired" before
 * the user types a password. Does not consume the token; `users.acceptInvite` stays the
 * authority.
 */
export async function peekInvite(token: string): Promise<{ username: string } | null> {
  if (token.length === 0 || token.length > 256) return null;
  const { db } = await getServices();
  const [row] = await db
    .select({ username: users.username, kind: users.kind, status: users.status })
    .from(userInvites)
    .innerJoin(users, eq(users.id, userInvites.userId))
    .where(
      and(
        eq(userInvites.tokenSha256, createHash('sha256').update(token).digest()),
        isNull(userInvites.usedAt),
        gt(userInvites.expiresAt, new Date()),
      ),
    );
  return row && row.kind === 'human' && row.status === 'active' ? { username: row.username } : null;
}
