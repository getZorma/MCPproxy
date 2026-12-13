import type { ProbeResult } from '@zorma/connector-sdk';
import type { Result, Risk } from '@zorma/shared';
import type { Actor } from '../actor.ts';
import type { Page, PageRequest } from '../audit-log/pagination.ts';
import type { AdminEventRecord, OwnToolCallFilter, ToolCallRecord } from '../audit-log/queries.ts';
import type {
  CreateInstanceInput,
  RotateSecretsInput,
  SetTlsInput,
  UpdateInstanceInput,
} from '../instances/mutations.ts';
import type { ProbeInstanceInput } from '../instances/probes.ts';
import type { ToolSwitchResult } from '../instances/tools.ts';
import type {
  InstanceDto,
  InstanceError,
  InstanceSummaryDto,
  InstanceToolDto,
} from '../instances/types.ts';

/**
 * User-owned MCP servers: the public contract of `services.userInstances`.
 *
 * An instance with `instances.owner_user_id` set belongs to exactly one user. Only that user has
 * any rights on it: no administrator, no grant and no group can reach, see or change it. The
 * owner needs no grant (implicit full access), but every cap still applies: instance enabled,
 * the token's instance allow-list, the per-instance tool switches, the instance `max_risk` and
 * the token's `max_risk`. The endpoint stays `/mcp/<slug>`.
 *
 * Rules every method follows:
 *
 * - The first argument is the acting user. Only `actor.kind === 'user'` is accepted (any role;
 *   the admin role adds nothing). A system actor gets `forbidden`.
 * - `idOrSlug` is the instance's UUID or its slug. Anything that is not a live instance owned by
 *   the actor (unknown, admin-managed, owned by someone else) answers the same `not_found`
 *   ("Instance not found"), so the existence of other people's servers never leaks.
 * - Expected failures are returned as `Result.err(InstanceError)`, never thrown. Codes used:
 *   `not_found`, `forbidden` (system actor; creating while `user_instances.enabled` is off),
 *   `conflict` (personal limit reached; instance changed concurrently), `validation_failed`
 *   (with `fieldErrors`, e.g. `config.baseUrl` for a refused target address), `reauth_required`,
 *   `rate_limited` (too many connection tests or creations by this user in a short time),
 *   `upstream_error` / `upstream_timeout` (secret rotation whose connection test failed) and
 *   `internal`.
 * - Re-authentication mirrors the admin flow: pass the session's state as `reauthenticated` and
 *   let the service answer `reauth_required`. Needed for: `create` with `tls.mode = 'insecure'`,
 *   `update` that changes the base URL, every `rotateSecrets`, every effective `setTls`,
 *   `setEnabled(true)`, raising `setMaxRisk`, and switching a write or destructive tool back on.
 *   Disabling, lowering, switching off and deleting never need it.
 * - Every mutation writes one row to `audit_admin_events` with `target_type = 'user_instance'`
 *   (actions `user_instance.create`, `.update`, `.rotate_secrets`, `.set_tls`, `.enable`,
 *   `.disable`, `.set_max_risk`, `.tools_enable`, `.tools_disable`, `.delete`) in the same
 *   transaction. Administrators see that such an event happened (who, when, which action, the
 *   instance id) but neither its slug nor its diff; tool calls on a user-owned instance are not
 *   in the administrators' audit log at all. The owner reads both with `listEvents` and
 *   `listToolCalls`.
 * - Deleting the owner's account removes their instances for good (rows and secrets); a
 *   disabled owner's tokens stop working, so the instances are unreachable while the account
 *   is disabled.
 * - Target addresses: unless the admin setting `user_instances.allow_private_targets` is on, the
 *   base URL must not point at a loopback, link-local, private (RFC 1918), CGNAT, unique-local,
 *   unspecified, multicast or otherwise non-public address, and a host name must resolve.
 *   `create`, `update` (when the base URL changes) and `probe` check this up front and answer
 *   `validation_failed` on `config.baseUrl` (one message for "not allowed" and "does not
 *   resolve"). Every connection is checked again where it is opened: connection tests (`probe`,
 *   `test`, `rotateSecrets`), the health check and every tool call resolve the name, validate
 *   every resolved address and connect to exactly that address, so DNS rebinding and redirects
 *   cannot get around it. There a refused address is a failed `ProbeResult` (`kind: 'network'`)
 *   or a tool error, with a generic message. The setting applies in both directions at once:
 *   switching it off cuts existing instances off from private addresses on their next call.
 * - `tls.mode = 'insecure'` is available to users under the same target rule and needs a fresh
 *   re-authentication, exactly like for administrators.
 */
export interface UserInstanceService {
  /**
   * The actor's own instances, ordered by slug. Soft-deleted ones only with `includeDeleted`.
   */
  list(
    actor: Actor,
    options?: { includeDeleted?: boolean },
  ): Promise<Result<InstanceSummaryDto[], InstanceError>>;

  /** One own instance by id or slug. Returns a soft-deleted one too (see `deletedAt`). */
  get(actor: Actor, idOrSlug: string): Promise<Result<InstanceDto, InstanceError>>;

  /**
   * What the actor may do: whether creating is switched on, the personal limit, how many live
   * (not deleted) instances the actor owns, and whether private target addresses are allowed.
   * `enabled = false` only blocks `create` and `probe`; existing instances keep serving and stay
   * manageable by their owner.
   */
  limits(actor: Actor): Promise<Result<UserInstanceLimits, InstanceError>>;

  /**
   * Creates an instance owned by the actor. The slug is generated: `<prefix>-<8 random chars>`,
   * where the prefix is `input.slug` (optional, 1 to 39 characters, lowercase letters, digits and
   * single hyphens) or, when omitted, derived from the connector type. Read the final slug from
   * the returned DTO. `forbidden` while `user_instances.enabled` is off; `conflict` when the
   * actor already owns `user_instances.max_per_user` live instances.
   */
  create(actor: Actor, input: CreateUserInstanceInput): Promise<Result<InstanceDto, InstanceError>>;

  /** Display name and config. A base URL change needs `secrets` and `reauthenticated`. */
  update(
    actor: Actor,
    idOrSlug: string,
    input: UpdateInstanceInput,
  ): Promise<Result<InstanceDto, InstanceError>>;

  /** Tests the new secret against the upstream before it replaces the stored one. */
  rotateSecrets(
    actor: Actor,
    idOrSlug: string,
    input: RotateSecretsInput,
  ): Promise<Result<InstanceDto, InstanceError>>;

  setTls(
    actor: Actor,
    idOrSlug: string,
    input: SetTlsInput,
  ): Promise<Result<InstanceDto, InstanceError>>;

  /** Enabling needs `reauthenticated`; disabling never does. */
  setEnabled(
    actor: Actor,
    idOrSlug: string,
    enabled: boolean,
    reauthenticated?: boolean,
  ): Promise<Result<InstanceDto, InstanceError>>;

  /** The instance's risk cap. Raising needs `reauthenticated`; lowering never does. */
  setMaxRisk(
    actor: Actor,
    idOrSlug: string,
    maxRisk: Risk,
    reauthenticated?: boolean,
  ): Promise<Result<InstanceDto, InstanceError>>;

  /**
   * Soft delete: wipes the secrets, disables the instance and keeps the slug reserved. Not
   * reversible. The service asks for no re-authentication; the admin page wraps its delete action
   * in `{ reauth: true }`, and the user page should do the same.
   */
  delete(actor: Actor, idOrSlug: string): Promise<Result<InstanceDto, InstanceError>>;

  /**
   * Connection test before an instance exists; persists nothing. A failed connection is a
   * successful call returning `{ ok: false, … }`; `Result.err` is for invalid input, a refused
   * target address (`validation_failed` on `config.baseUrl`) or creation being switched off.
   */
  probe(actor: Actor, input: ProbeInstanceInput): Promise<Result<ProbeResult, InstanceError>>;

  /**
   * Connection test of a stored instance with its stored secrets; records the outcome in
   * `lastTest` / `health` (and the certificate a failed TLS check saw). A target address the
   * policy refuses is a failed probe (`{ ok: false, kind: 'network' }`), not a `Result.err`.
   */
  test(actor: Actor, idOrSlug: string): Promise<Result<ProbeResult, InstanceError>>;

  /** Tool catalogue of the instance's connector joined with the per-instance switch. */
  listTools(actor: Actor, idOrSlug: string): Promise<Result<InstanceToolDto[], InstanceError>>;

  /** Switching a write or destructive tool on needs `reauthenticated`. */
  setToolEnabled(
    actor: Actor,
    idOrSlug: string,
    toolName: string,
    enabled: boolean,
    reauthenticated?: boolean,
  ): Promise<Result<ToolSwitchResult, InstanceError>>;

  /** Bulk switch by risk level, e.g. "disable all destructive tools". */
  setToolsEnabledByRisk(
    actor: Actor,
    idOrSlug: string,
    risks: readonly Risk[],
    enabled: boolean,
    reauthenticated?: boolean,
  ): Promise<Result<ToolSwitchResult, InstanceError>>;

  /**
   * Tool calls made on one own instance, newest first (keyset pages). Works for soft-deleted
   * instances too. `filter.instanceId` is ignored: the instance is fixed by `idOrSlug`.
   */
  listToolCalls(
    actor: Actor,
    idOrSlug: string,
    filter?: OwnToolCallFilter,
    page?: PageRequest,
  ): Promise<Result<Page<ToolCallRecord>, InstanceError>>;

  /** Configuration changes of one own instance (the `user_instance.*` events), newest first. */
  listEvents(
    actor: Actor,
    idOrSlug: string,
    page?: PageRequest,
  ): Promise<Result<Page<AdminEventRecord>, InstanceError>>;
}

/**
 * Input of {@link UserInstanceService.create}: the admin `CreateInstanceInput`, except that
 * `slug` is only an optional readable prefix (a random suffix is always appended, so two users
 * can never collide on, or probe for, each other's slugs). A full `CreateInstanceInput` is
 * assignable to this type.
 */
export type CreateUserInstanceInput = Omit<CreateInstanceInput, 'slug'> & {
  /** Readable slug prefix, 1 to 39 characters. Default: derived from the connector type. */
  slug?: string | undefined;
};

/** Answer of {@link UserInstanceService.limits}. */
export interface UserInstanceLimits {
  /** Setting `user_instances.enabled`: may users create instances at all? */
  enabled: boolean;
  /** Setting `user_instances.max_per_user` (1 to 100). */
  maxPerUser: number;
  /** Live (not deleted) instances the actor owns. Creating needs `used < maxPerUser`. */
  used: number;
  /** Setting `user_instances.allow_private_targets`: are non-public target addresses allowed? */
  allowPrivateTargets: boolean;
}

/** `audit_admin_events.target_type` of every event about a user-owned instance. */
export const USER_INSTANCE_TARGET_TYPE = 'user_instance';

/** Longest slug prefix a user may choose (48 minus the hyphen and the random suffix). */
export const USER_SLUG_PREFIX_MAX = 39;
/** Length of the random suffix of a user-owned slug. */
export const USER_SLUG_SUFFIX_LENGTH = 8;
