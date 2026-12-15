import { auditAdminEvents, auditToolCalls, type Database } from '@zorma/db';
import {
  DenyReason,
  Result,
  type InstanceId,
  type Risk,
  type ToolCallOutcome,
  type UserId,
} from '@zorma/shared';
import { and, count, desc, eq, gte, inArray, isNull, lt, not, or, type SQL } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import { USER_INSTANCE_TARGET_TYPE } from '../user-instances/types.ts';
import { csvRow } from './csv.ts';
import {
  clampLimit,
  decodeCursor,
  encodeCursor,
  failure,
  type AuditFailure,
  type Page,
  type PageRequest,
} from './pagination.ts';

export interface TimeRange {
  /** Inclusive. */
  from?: Date;
  /** Exclusive. */
  to?: Date;
}

export interface ToolCallFilter extends TimeRange {
  userId?: UserId;
  /** Exact username snapshot. */
  username?: string;
  instanceId?: InstanceId;
  toolName?: string;
  risk?: Risk;
  decision?: 'allow' | 'deny';
  outcome?: ToolCallOutcome;
  requestId?: string;
}

/** Filter for non-admins: the user is fixed, so it cannot be widened to someone else. */
export type OwnToolCallFilter = Omit<ToolCallFilter, 'userId' | 'username'>;

export interface AdminEventFilter extends TimeRange {
  actorUserId?: UserId;
  actorUsername?: string;
  /** Exact action, e.g. `grant.create`. */
  action?: string;
  targetType?: string;
  targetId?: string;
  requestId?: string;
}

export interface ToolCallRecord {
  id: number;
  ts: Date;
  requestId: string;
  userId: string | null;
  username: string;
  tokenId: string | null;
  sourceIp: string | null;
  clientName: string | null;
  instanceId: string | null;
  instanceSlug: string | null;
  toolName: string | null;
  risk: Risk | null;
  decision: 'allow' | 'deny';
  denyReason: string | null;
  matchedGrantIds: string[];
  argsRedacted: unknown;
  /**
   * `true` when the arguments are hidden because `audit.record_tool_arguments` is off
   * (`argsRedacted` is then `null`, whatever the row holds).
   */
  argsHidden?: true;
  /** Hex. */
  argsSha256: string | null;
  outcome: ToolCallOutcome;
  upstreamStatus: number | null;
  durationMs: number | null;
  resultBytes: number | null;
}

export interface AdminEventRecord {
  id: number;
  ts: Date;
  requestId: string;
  actorUserId: string | null;
  actorUsername: string;
  sourceIp: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  targetLabel: string | null;
  diff: unknown;
}

export const TOOL_CALL_CSV_COLUMNS = [
  'id',
  'ts',
  'request_id',
  'user_id',
  'username',
  'token_id',
  'source_ip',
  'client_name',
  'instance_id',
  'instance_slug',
  'tool_name',
  'risk',
  'decision',
  'deny_reason',
  'matched_grant_ids',
  'args_redacted',
  'args_sha256',
  'outcome',
  'upstream_status',
  'duration_ms',
  'result_bytes',
] as const;

export const ADMIN_EVENT_CSV_COLUMNS = [
  'id',
  'ts',
  'request_id',
  'actor_user_id',
  'actor_username',
  'source_ip',
  'action',
  'target_type',
  'target_id',
  'target_label',
  'diff',
] as const;

export interface ExportOptions {
  /** Stop after this many rows (default: all matching rows). */
  maxRows?: number;
  /** Rows fetched per query (default 1000). */
  batchSize?: number;
}

type Failure = Result<never, AuditFailure>;

const notAdmin = (): Failure => failure('forbidden', 'Administrator access required');

function isAdmin(actor: Actor): boolean {
  return actor.kind === 'system' || actor.role === 'admin';
}

function toToolCallRecord(row: typeof auditToolCalls.$inferSelect): ToolCallRecord {
  // The owner snapshot decides who may read the row; it is not part of the record.
  const { instanceOwnerId: _owner, ...rest } = row;
  return {
    ...rest,
    matchedGrantIds: row.matchedGrantIds ?? [],
    argsSha256: row.argsSha256 ? row.argsSha256.toString('hex') : null,
  };
}

/**
 * What administrators may read of the tool-call log: calls on admin-managed instances and calls
 * that reached no instance. Calls on a user-owned instance belong to its owner alone (see
 * `audit_tool_calls.instance_owner_id`); not even their existence is shown here.
 */
function adminVisibleToolCall(): SQL {
  return isNull(auditToolCalls.instanceOwnerId);
}

/**
 * The administrators' view of an admin event. An event about a user-owned instance
 * (`user_instance.*`) tells an administrator that it happened: who, when, which action and the
 * instance id. Its slug and its diff (base URL, display name, TLS settings, tool names) stay with
 * the owner, so they are blanked for everybody else.
 */
function toAdminEventRecord(
  row: typeof auditAdminEvents.$inferSelect,
  viewer: Actor,
): AdminEventRecord {
  if (row.targetType !== USER_INSTANCE_TARGET_TYPE) return row;
  const own =
    viewer.kind === 'user' && row.actorUserId !== null && row.actorUserId === viewer.userId;
  return own ? row : { ...row, targetLabel: null, diff: null };
}

/**
 * Denials the gateway answers with the uniform 404 (before the caller is shown to have any access
 * to the instance): invalid token, unknown/disabled instance, instance not allowed for the token,
 * and "no grant at all" for the instance. A `no_grant` for one tool comes later, with the tool's
 * risk set; the early one has no risk.
 */
const EARLY_DENY_REASONS: readonly string[] = [
  DenyReason.TokenInvalid,
  DenyReason.InstanceUnavailable,
  DenyReason.TokenInstanceNotAllowed,
];

function isEarlyDenial(row: { decision: string; denyReason: string | null; risk: Risk | null }) {
  if (row.decision !== 'deny') return false;
  if (row.denyReason !== null && EARLY_DENY_REASONS.includes(row.denyReason)) return true;
  return row.denyReason === DenyReason.NoGrant && row.risk === null;
}

function earlyDenialCondition(): SQL {
  const t = auditToolCalls;
  return and(
    eq(t.decision, 'deny'),
    or(
      inArray(t.denyReason, [...EARLY_DENY_REASONS]),
      and(eq(t.denyReason, DenyReason.NoGrant), isNull(t.risk)),
    ),
  )!;
}

/** The deny reason shown to the caller in their own audit view. */
export const OWN_VIEW_DENY_REASON = 'denied';

/**
 * A user's own view of a call. Admins see why a call was denied; the user must not learn more
 * than the gateway told them (one uniform 404 and one "Unknown tool" error). So every deny reason
 * becomes {@link OWN_VIEW_DENY_REASON}, a denied call shows no risk (it would tell a forbidden
 * tool apart from a non-existent one), and early denials show no instance id or slug.
 */
function toOwnToolCallRecord(row: typeof auditToolCalls.$inferSelect): ToolCallRecord {
  const record = toToolCallRecord(row);
  if (record.decision !== 'deny') return record;
  const early = isEarlyDenial(row);
  return {
    ...record,
    denyReason: OWN_VIEW_DENY_REASON,
    risk: null,
    matchedGrantIds: [],
    instanceId: early ? null : record.instanceId,
    instanceSlug: early ? null : record.instanceSlug,
  };
}

/**
 * Own-view filters must not reveal what the record hides: filtering by instance never matches an
 * early denial, and filtering by risk only matches allowed calls.
 */
function ownToolCallConditions(filter: ToolCallFilter): (SQL | undefined)[] {
  const t = auditToolCalls;
  return [
    ...toolCallConditions({ ...filter, instanceId: undefined, risk: undefined }),
    filter.instanceId
      ? and(eq(t.instanceId, filter.instanceId), not(earlyDenialCondition()))
      : undefined,
    filter.risk ? and(eq(t.risk, filter.risk), eq(t.decision, 'allow')) : undefined,
  ];
}

function toolCallConditions(filter: ToolCallFilter): (SQL | undefined)[] {
  const t = auditToolCalls;
  return [
    filter.userId ? eq(t.userId, filter.userId) : undefined,
    filter.username !== undefined ? eq(t.username, filter.username) : undefined,
    filter.instanceId ? eq(t.instanceId, filter.instanceId) : undefined,
    filter.toolName !== undefined ? eq(t.toolName, filter.toolName) : undefined,
    filter.risk ? eq(t.risk, filter.risk) : undefined,
    filter.decision ? eq(t.decision, filter.decision) : undefined,
    filter.outcome ? eq(t.outcome, filter.outcome) : undefined,
    filter.requestId !== undefined ? eq(t.requestId, filter.requestId) : undefined,
    filter.from ? gte(t.ts, filter.from) : undefined,
    filter.to ? lt(t.ts, filter.to) : undefined,
  ];
}

function adminEventConditions(filter: AdminEventFilter): (SQL | undefined)[] {
  const t = auditAdminEvents;
  return [
    filter.actorUserId ? eq(t.actorUserId, filter.actorUserId) : undefined,
    filter.actorUsername !== undefined ? eq(t.actorUsername, filter.actorUsername) : undefined,
    filter.action !== undefined ? eq(t.action, filter.action) : undefined,
    filter.targetType !== undefined ? eq(t.targetType, filter.targetType) : undefined,
    filter.targetId !== undefined ? eq(t.targetId, filter.targetId) : undefined,
    filter.requestId !== undefined ? eq(t.requestId, filter.requestId) : undefined,
    filter.from ? gte(t.ts, filter.from) : undefined,
    filter.to ? lt(t.ts, filter.to) : undefined,
  ];
}

export interface AuditLogQueriesOptions {
  /**
   * The setting `audit.record_tool_arguments`; read once per query. While it is off, every
   * tool-call record (lists, activity, CSV export) comes without arguments. Default: shown.
   */
  recordToolArguments?: () => Promise<boolean>;
}

/** Leaves the record as it is, or drops its arguments (see `AuditLogQueriesOptions`). */
type ArgumentsMask = (record: ToolCallRecord) => ToolCallRecord;

const showArguments: ArgumentsMask = (record) => record;
const hideArguments: ArgumentsMask = (record) => ({
  ...record,
  argsRedacted: null,
  argsHidden: true,
});

/** Read side of the audit log for the dashboard. Admin-only methods take an {@link Actor}. */
export class AuditLogQueries {
  readonly #db: Database;
  readonly #recordToolArguments: (() => Promise<boolean>) | undefined;

  constructor(db: Database, options: AuditLogQueriesOptions = {}) {
    this.#db = db;
    this.#recordToolArguments = options.recordToolArguments;
  }

  /** The mask for this query. A setting that cannot be read hides the arguments. */
  async #argumentsMask(): Promise<ArgumentsMask> {
    if (!this.#recordToolArguments) return showArguments;
    try {
      return (await this.#recordToolArguments()) ? showArguments : hideArguments;
    } catch {
      return hideArguments;
    }
  }

  /**
   * Tool calls matching `filter`, newest first. Admin only. Calls on user-owned instances are
   * never part of it (their owners read them through `UserInstanceService.listToolCalls`).
   */
  async listToolCalls(
    actor: Actor,
    filter: ToolCallFilter,
    page: PageRequest = {},
  ): Promise<Result<Page<ToolCallRecord>, AuditFailure>> {
    if (!isAdmin(actor)) return notAdmin();
    return this.#pageToolCalls(filter, page);
  }

  /**
   * Tool calls on one user-owned instance, for its owner, newest first, with the full record
   * (deny reasons included: the owner administers this instance). The owner is matched against
   * the snapshot taken when the call was recorded, so nobody else can ever read these rows and
   * they stay readable after the instance was deleted. `UserInstanceService.listToolCalls`
   * resolves and checks the instance first.
   */
  async listOwnedInstanceToolCalls(
    ownerUserId: UserId,
    instanceId: InstanceId,
    filter: OwnToolCallFilter = {},
    page: PageRequest = {},
  ): Promise<Result<Page<ToolCallRecord>, AuditFailure>> {
    const { userId: _u, username: _n, ...safe } = filter as ToolCallFilter;
    const t = auditToolCalls;
    const mask = await this.#argumentsMask();
    return this.#keyset<typeof t.$inferSelect, ToolCallRecord>(
      t,
      [...toolCallConditions({ ...safe, instanceId }), eq(t.instanceOwnerId, ownerUserId)],
      page,
      (row) => mask(toToolCallRecord(row)),
      (limit, where) =>
        this.#db.select().from(t).where(where).orderBy(desc(t.ts), desc(t.id)).limit(limit),
    );
  }

  /**
   * The `user_instance.*` events of one user-owned instance, for its owner, newest first, with
   * slug and diff. Only events the owner performed themselves are returned.
   */
  async listOwnedInstanceEvents(
    ownerUserId: UserId,
    instanceId: InstanceId,
    page: PageRequest = {},
  ): Promise<Result<Page<AdminEventRecord>, AuditFailure>> {
    const t = auditAdminEvents;
    return this.#keyset<typeof t.$inferSelect, AdminEventRecord>(
      t,
      [
        eq(t.targetType, USER_INSTANCE_TARGET_TYPE),
        eq(t.targetId, instanceId),
        eq(t.actorUserId, ownerUserId),
      ],
      page,
      (row) => row,
      (limit, where) =>
        this.#db.select().from(t).where(where).orderBy(desc(t.ts), desc(t.id)).limit(limit),
    );
  }

  /**
   * The user's own tool calls, newest first. No admin role needed; the user id is fixed. Denied
   * calls are shown as generically as the gateway answered them (see `toOwnToolCallRecord`).
   */
  async listOwnToolCalls(
    userId: UserId,
    filter: OwnToolCallFilter,
    page: PageRequest = {},
  ): Promise<Result<Page<ToolCallRecord>, AuditFailure>> {
    // Spread order matters: a stray `userId`/`username` smuggled into `filter` must not win.
    const { userId: _u, username: _n, ...safe } = filter as ToolCallFilter;
    const t = auditToolCalls;
    const mask = await this.#argumentsMask();
    return this.#keyset<typeof t.$inferSelect, ToolCallRecord>(
      t,
      ownToolCallConditions({ ...safe, userId }),
      page,
      (row) => mask(toOwnToolCallRecord(row)),
      (limit, where) =>
        this.#db.select().from(t).where(where).orderBy(desc(t.ts), desc(t.id)).limit(limit),
    );
  }

  async listAdminEvents(
    actor: Actor,
    filter: AdminEventFilter,
    page: PageRequest = {},
  ): Promise<Result<Page<AdminEventRecord>, AuditFailure>> {
    if (!isAdmin(actor)) return notAdmin();
    return this.#pageAdminEvents(actor, filter, page);
  }

  /** Latest calls of one instance, newest first. `limit` is capped at 200. Admin only. */
  async recentCallsForInstance(
    actor: Actor,
    instanceId: InstanceId,
    limit = 20,
  ): Promise<Result<ToolCallRecord[], AuditFailure>> {
    if (!isAdmin(actor)) return notAdmin();
    const rows = await this.#db
      .select()
      .from(auditToolCalls)
      .where(and(eq(auditToolCalls.instanceId, instanceId), adminVisibleToolCall()))
      .orderBy(desc(auditToolCalls.ts), desc(auditToolCalls.id))
      .limit(clampLimit(limit, 20));
    const mask = await this.#argumentsMask();
    return Result.ok(rows.map((row) => mask(toToolCallRecord(row))));
  }

  /** Number of calls (allowed and denied) to an instance at or after `since`. Admin only. */
  async countCallsSince(
    actor: Actor,
    instanceId: InstanceId,
    since: Date,
  ): Promise<Result<number, AuditFailure>> {
    if (!isAdmin(actor)) return notAdmin();
    const [row] = await this.#db
      .select({ n: count() })
      .from(auditToolCalls)
      .where(
        and(
          eq(auditToolCalls.instanceId, instanceId),
          gte(auditToolCalls.ts, since),
          adminVisibleToolCall(),
        ),
      );
    return Result.ok(Number(row?.n ?? 0));
  }

  /**
   * CSV of all matching tool calls (header first), newest first, read in keyset batches so
   * memory stays flat. Admin only; the permission check happens before any row is read.
   */
  exportToolCallsCsv(
    actor: Actor,
    filter: ToolCallFilter,
    options: ExportOptions = {},
  ): Result<AsyncGenerator<string, void, void>, AuditFailure> {
    if (!isAdmin(actor)) return notAdmin();
    return Result.ok(
      this.#csv(
        TOOL_CALL_CSV_COLUMNS,
        (page) => this.#pageToolCalls(filter, page),
        (r: ToolCallRecord) => [
          r.id,
          r.ts,
          r.requestId,
          r.userId,
          r.username,
          r.tokenId,
          r.sourceIp,
          r.clientName,
          r.instanceId,
          r.instanceSlug,
          r.toolName,
          r.risk,
          r.decision,
          r.denyReason,
          r.matchedGrantIds.join(' '),
          r.argsRedacted === null || r.argsRedacted === undefined
            ? null
            : JSON.stringify(r.argsRedacted),
          r.argsSha256,
          r.outcome,
          r.upstreamStatus,
          r.durationMs,
          r.resultBytes,
        ],
        options,
      ),
    );
  }

  exportAdminEventsCsv(
    actor: Actor,
    filter: AdminEventFilter,
    options: ExportOptions = {},
  ): Result<AsyncGenerator<string, void, void>, AuditFailure> {
    if (!isAdmin(actor)) return notAdmin();
    return Result.ok(
      this.#csv(
        ADMIN_EVENT_CSV_COLUMNS,
        (page) => this.#pageAdminEvents(actor, filter, page),
        (r: AdminEventRecord) => [
          r.id,
          r.ts,
          r.requestId,
          r.actorUserId,
          r.actorUsername,
          r.sourceIp,
          r.action,
          r.targetType,
          r.targetId,
          r.targetLabel,
          r.diff === null || r.diff === undefined ? null : JSON.stringify(r.diff),
        ],
        options,
      ),
    );
  }

  async *#csv<T>(
    columns: readonly string[],
    fetchPage: (page: PageRequest) => Promise<Result<Page<T>, AuditFailure>>,
    cells: (record: T) => unknown[],
    options: ExportOptions,
  ): AsyncGenerator<string, void, void> {
    const batchSize = clampLimit(options.batchSize, 1000);
    let remaining = options.maxRows ?? Number.POSITIVE_INFINITY;
    let cursor: string | null = null;
    yield csvRow(columns);
    while (remaining > 0) {
      const result: Result<Page<T>, AuditFailure> = await fetchPage({
        limit: Math.min(batchSize, remaining),
        cursor,
      });
      if (!result.ok) throw new Error(result.error.message);
      let chunk = '';
      for (const item of result.value.items) chunk += csvRow(cells(item));
      if (chunk !== '') yield chunk;
      remaining -= result.value.items.length;
      cursor = result.value.nextCursor;
      if (cursor === null) return;
    }
  }

  /** The administrators' tool-call log; see {@link adminVisibleToolCall}. */
  async #pageToolCalls(
    filter: ToolCallFilter,
    page: PageRequest,
  ): Promise<Result<Page<ToolCallRecord>, AuditFailure>> {
    const t = auditToolCalls;
    const mask = await this.#argumentsMask();
    return this.#keyset<typeof t.$inferSelect, ToolCallRecord>(
      t,
      [...toolCallConditions(filter), adminVisibleToolCall()],
      page,
      (row) => mask(toToolCallRecord(row)),
      (limit, where) =>
        this.#db.select().from(t).where(where).orderBy(desc(t.ts), desc(t.id)).limit(limit),
    );
  }

  async #pageAdminEvents(
    viewer: Actor,
    filter: AdminEventFilter,
    page: PageRequest,
  ): Promise<Result<Page<AdminEventRecord>, AuditFailure>> {
    const t = auditAdminEvents;
    return this.#keyset<typeof t.$inferSelect, AdminEventRecord>(
      t,
      adminEventConditions(filter),
      page,
      (row) => toAdminEventRecord(row, viewer),
      (limit, where) =>
        this.#db.select().from(t).where(where).orderBy(desc(t.ts), desc(t.id)).limit(limit),
    );
  }

  /** Keyset pagination on `(ts, id)` descending: `ts < c OR (ts = c AND id < cid)`. */
  async #keyset<Row extends { ts: Date; id: number }, Out>(
    table: typeof auditToolCalls | typeof auditAdminEvents,
    conditions: (SQL | undefined)[],
    page: PageRequest,
    map: (row: Row) => Out,
    run: (limit: number, where: SQL | undefined) => PromiseLike<Row[]>,
  ): Promise<Result<Page<Out>, AuditFailure>> {
    const limit = clampLimit(page.limit);
    const where = [...conditions];
    if (page.cursor) {
      const decoded = decodeCursor(page.cursor);
      if (!decoded.ok) return decoded;
      const ts = new Date(decoded.value.tsMs);
      where.push(or(lt(table.ts, ts), and(eq(table.ts, ts), lt(table.id, decoded.value.id))));
    }
    const rows = await run(limit + 1, and(...where));
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);
    return Result.ok({
      items: pageRows.map(map),
      nextCursor: hasMore && last ? encodeCursor({ tsMs: last.ts.getTime(), id: last.id }) : null,
    });
  }
}
