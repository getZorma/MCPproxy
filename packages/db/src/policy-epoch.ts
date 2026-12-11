import { eq, sql } from 'drizzle-orm';
import type { InstanceId } from '@zorma/shared';
import type { Database } from './client.ts';
import { gatewayMeta, instances } from './schema/index.ts';

/**
 * Invalidates every cached authorization decision. Call it inside the same
 * transaction as any policy-relevant write: grants, group membership, user
 * status or role, token status, tool overrides, instance enablement.
 */
export async function bumpPolicyEpoch(tx: Database): Promise<void> {
  await tx
    .update(gatewayMeta)
    .set({ policyEpoch: sql`${gatewayMeta.policyEpoch} + 1` })
    .where(eq(gatewayMeta.id, 1));
}

/**
 * Invalidates the cached runtime (client, decrypted secrets) of one instance.
 * Call it inside the same transaction as any config, secret or TLS change.
 */
export async function bumpInstanceRevision(tx: Database, instanceId: InstanceId): Promise<void> {
  await tx
    .update(instances)
    .set({ revision: sql`${instances.revision} + 1` })
    .where(eq(instances.id, instanceId));
}
