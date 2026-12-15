import type { AdminEventRecord, ToolCallRecord } from '@zorma/core';
import type { Risk } from '@zorma/shared';
import { diffRows, type DiffRow } from './audit-diff';
import {
  denyReasonLabel,
  formatBytes,
  formatDuration,
  formatUtc,
  outcomeLabel,
  prettyJson,
  safeText,
} from './audit-text';

/**
 * View models for the audit pages. Records come from the audit service with untrusted text in
 * them; these functions sanitize everything once, so components can render fields as they are.
 */

export interface ToolCallView {
  id: string;
  time: string;
  user: string;
  /** Slug snapshot of the server; `null` when the call was not about a server. */
  server: string | null;
  tool: string;
  risk: Risk | null;
  decision: 'allow' | 'deny';
  /** Readable deny reason (admin views only). */
  reason: string | null;
  outcome: string;
  /** Raw outcome for styling decisions. */
  failed: boolean;
  duration: string;
  detail: {
    args: string | null;
    /** The arguments are hidden by the setting `audit.record_tool_arguments`. */
    argsHidden: boolean;
    argsSha256: string | null;
    requestId: string;
    tokenId: string | null;
    sourceIp: string | null;
    clientName: string | null;
    userId: string | null;
    grants: string[];
    upstreamStatus: string | null;
    resultSize: string;
  };
}

const FAILED_OUTCOMES = new Set(['tool_error', 'upstream_error', 'timeout']);

export function isFailedOutcome(outcome: string): boolean {
  return FAILED_OUTCOMES.has(outcome);
}

const orNull = (value: string | null, max = 200) => (value === null ? null : safeText(value, max));

export function toToolCallView(record: ToolCallRecord): ToolCallView {
  return {
    id: String(record.id),
    time: formatUtc(record.ts),
    user: safeText(record.username, 120),
    server: orNull(record.instanceSlug, 80),
    tool: record.toolName === null ? '—' : safeText(record.toolName, 120),
    risk: record.risk,
    decision: record.decision,
    reason: denyReasonLabel(record.denyReason),
    outcome: outcomeLabel(record.outcome),
    failed: isFailedOutcome(record.outcome),
    duration: formatDuration(record.durationMs),
    detail: {
      args:
        record.argsRedacted === null || record.argsRedacted === undefined
          ? null
          : prettyJson(record.argsRedacted),
      argsHidden: record.argsHidden === true,
      argsSha256: record.argsSha256,
      requestId: safeText(record.requestId, 80),
      tokenId: orNull(record.tokenId, 80),
      sourceIp: orNull(record.sourceIp, 64),
      clientName: orNull(record.clientName, 200),
      userId: orNull(record.userId, 80),
      grants: record.matchedGrantIds.slice(0, 50).map((id) => safeText(id, 80)),
      upstreamStatus: record.upstreamStatus === null ? null : String(record.upstreamStatus),
      resultSize: formatBytes(record.resultBytes),
    },
  };
}

export interface AdminEventView {
  id: string;
  time: string;
  actor: string;
  action: string;
  /** `type` and a label (or id) of the target. */
  targetType: string;
  target: string | null;
  diff: DiffRow[];
  detail: {
    requestId: string;
    sourceIp: string | null;
    actorUserId: string | null;
    targetId: string | null;
  };
}

export function toAdminEventView(record: AdminEventRecord): AdminEventView {
  return {
    id: String(record.id),
    time: formatUtc(record.ts),
    actor: safeText(record.actorUsername, 120),
    action: safeText(record.action, 80),
    targetType: safeText(record.targetType, 60),
    target: orNull(record.targetLabel ?? record.targetId, 200),
    diff: diffRows(record.diff),
    detail: {
      requestId: safeText(record.requestId, 80),
      sourceIp: orNull(record.sourceIp, 64),
      actorUserId: orNull(record.actorUserId, 80),
      targetId: orNull(record.targetId, 120),
    },
  };
}

export type OwnResultTone = 'ok' | 'denied' | 'failed' | 'neutral';

export interface OwnCallView {
  id: string;
  time: string;
  server: string;
  tool: string;
  result: { label: string; tone: OwnResultTone };
}

/**
 * A user's own call. Only what the user may see: a denial is just "Denied", with no reason,
 * grant or token detail.
 */
export function toOwnCallView(record: ToolCallRecord): OwnCallView {
  let result: OwnCallView['result'];
  if (record.decision === 'deny') result = { label: 'Denied', tone: 'denied' };
  else if (record.outcome === 'ok') result = { label: 'Succeeded', tone: 'ok' };
  else if (isFailedOutcome(record.outcome)) {
    result = { label: outcomeLabel(record.outcome), tone: 'failed' };
  } else result = { label: outcomeLabel(record.outcome), tone: 'neutral' };
  return {
    id: String(record.id),
    time: formatUtc(record.ts),
    server: record.instanceSlug === null ? '—' : safeText(record.instanceSlug, 80),
    tool: record.toolName === null ? '—' : safeText(record.toolName, 120),
    result,
  };
}
