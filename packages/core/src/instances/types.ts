import type { ErrorCode, InstanceId, Risk, TlsMode, UserId } from '@zorma/shared';
import type { ProbeResult, UpstreamTargets } from '@zorma/connector-sdk';
import type { SealedSecret } from '@zorma/auth';

/** Expected failure of an instance operation (returned in a `Result`, never thrown). */
export interface InstanceError {
  code: ErrorCode;
  /** Safe to show; never contains secrets. */
  message: string;
  /** Per input field (`config.baseUrl`, `secrets.tokenSecret`, `slug`, …). */
  fieldErrors?: Record<string, string[]>;
  /** Set when a connection test failed. */
  probe?: Extract<ProbeResult, { ok: false }>;
}

/** Gateway → upstream TLS settings as submitted by the dashboard. */
export interface TlsInput {
  mode: TlsMode;
  /** PEM bundle, required for `custom_ca`. */
  caPem?: string | undefined;
  /** SHA-256 of the leaf certificate, hex (colons allowed), required for `pinned`. */
  fingerprintSha256?: string | undefined;
}

export type InstanceHealth = 'unknown' | 'ok' | 'failing';

export interface InstanceTlsDto {
  mode: TlsMode;
  caPem: string | null;
  /** Lowercase hex, no colons. */
  fingerprintSha256: string | null;
  /** Certificate seen on the last TLS failure, if recorded. */
  observedFingerprintSha256: string | null;
}

/** Instance as shown in the dashboard. Never contains secrets. */
export interface InstanceDto {
  id: InstanceId;
  slug: string;
  /**
   * `null` for an admin-managed instance (always, in everything the admin instance service
   * returns); the owner's id for a user-owned one (only ever returned to that owner by
   * `UserInstanceService`).
   */
  ownerUserId: UserId | null;
  connectorType: string;
  connectorDisplayName: string;
  displayName: string;
  config: Record<string, unknown>;
  enabled: boolean;
  maxRisk: Risk;
  revision: number;
  tls: InstanceTlsDto;
  /** True while encrypted secrets are stored (false after soft delete). */
  secretSet: boolean;
  secretsRotatedAt: Date | null;
  lastTest: { at: Date; ok: boolean; error: string | null } | null;
  health: InstanceHealth;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface InstanceToolCounts {
  total: number;
  enabled: number;
  disabled: number;
}

export interface InstanceSummaryDto extends InstanceDto {
  toolCounts: InstanceToolCounts;
}

/** One tool of an instance: catalogue entry joined with the per-instance switch. */
export interface InstanceToolDto {
  name: string;
  title: string;
  description: string | null;
  risk: Risk;
  enabled: boolean;
}

/**
 * What the MCP gateway needs to serve one instance. Authorization state (tool switches,
 * `max_risk`, grants) is applied by the policy engine; `maxRisk` is informational here.
 */
export interface GatewayInstanceView {
  id: InstanceId;
  slug: string;
  /**
   * `null`: admin-managed. Set: user-owned; the gateway must answer everybody but this user as
   * if the slug did not exist, before it looks at anything else.
   */
  ownerUserId: UserId | null;
  connectorType: string;
  enabled: boolean;
  deleted: boolean;
  revision: number;
  maxRisk: Risk;
  config: Record<string, unknown>;
  /** Open with `SecretBox.open(sealed, instanceSecretAad(id))`; null after soft delete. */
  sealedSecrets: SealedSecret | null;
  /**
   * `targets: 'public'` for a user-owned instance unless `user_instances.allow_private_targets`
   * is on; the connector client must be built with exactly this object.
   */
  tls: { mode: TlsMode; caPem?: string; fingerprintSha256?: string; targets?: UpstreamTargets };
}
