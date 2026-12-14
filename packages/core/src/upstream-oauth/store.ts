import { instanceOauth, instanceOauthFlows, type Database } from '@zorma/db';
import type { InstanceId } from '@zorma/shared';
import { eq } from 'drizzle-orm';

/**
 * AAD of the sealed token blob of an instance (`instance-oauth:<id>`), domain-separated from the
 * instance's static secrets (`instance:<id>`): neither ciphertext opens as the other.
 */
export function instanceOauthAad(instanceId: string): string {
  return `instance-oauth:${instanceId}`;
}

/** AAD of the sealed PKCE verifier of one pending authorization request (`oauth-flow:<id>`). */
export function oauthFlowAad(flowId: string): string {
  return `oauth-flow:${flowId}`;
}

/**
 * Deletes the stored upstream authorization of an instance and its pending authorization
 * requests. Called by the instance services in the transaction of every change that invalidates
 * them (soft delete, new base URL, auth mode or client id, rotated secret), so no token outlives
 * what it was issued for. A no-op for instances without OAuth state.
 */
export async function wipeUpstreamOAuth(tx: Database, instanceId: InstanceId): Promise<void> {
  await tx.delete(instanceOauthFlows).where(eq(instanceOauthFlows.instanceId, instanceId));
  await tx.delete(instanceOauth).where(eq(instanceOauth.instanceId, instanceId));
}
