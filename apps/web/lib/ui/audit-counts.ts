/** Calls of one server in a time window, split into three disjoint groups. */
export interface CallCounts {
  /** Allowed and not failed (succeeded, cancelled, not executed). */
  allowed: number;
  denied: number;
  /** Allowed but failed: tool error, upstream error or timeout. */
  errors: number;
}

export interface CountRow {
  decision: 'allow' | 'deny';
  outcome: string;
  n: number;
}

const FAILED = new Set(['tool_error', 'upstream_error', 'timeout']);

/** Folds `(decision, outcome) → count` rows into {@link CallCounts}. */
export function bucketCounts(rows: readonly CountRow[]): CallCounts {
  const counts: CallCounts = { allowed: 0, denied: 0, errors: 0 };
  for (const row of rows) {
    if (row.decision === 'deny') counts.denied += row.n;
    else if (FAILED.has(row.outcome)) counts.errors += row.n;
    else counts.allowed += row.n;
  }
  return counts;
}
