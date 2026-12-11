import { z } from 'zod';

/** Ordered from least to most dangerous. The order is significant. */
export const RISKS = ['read', 'write', 'destructive'] as const;

export const riskSchema = z.enum(RISKS);

export type Risk = z.infer<typeof riskSchema>;

/** A tool without a declared risk is treated as the most dangerous level. */
export const DEFAULT_RISK: Risk = 'destructive';

const RANK: Readonly<Record<Risk, number>> = { read: 0, write: 1, destructive: 2 };

export function isRisk(value: unknown): value is Risk {
  return typeof value === 'string' && Object.hasOwn(RANK, value);
}

/** Numeric rank: read = 0, write = 1, destructive = 2. */
export function riskRank(risk: Risk): number {
  return RANK[risk];
}

/** Negative if a < b, 0 if equal, positive if a > b. Usable as a sort comparator. */
export function compareRisk(a: Risk, b: Risk): number {
  return RANK[a] - RANK[b];
}

/** True if `risk` does not exceed `cap`. A missing cap means "no cap". */
export function riskWithin(risk: Risk, cap: Risk | null | undefined): boolean {
  return cap == null || RANK[risk] <= RANK[cap];
}

/** The lowest of the given levels (the effective cap when several caps apply). */
export function minRisk(first: Risk, ...rest: Risk[]): Risk {
  return rest.reduce((lowest, r) => (RANK[r] < RANK[lowest] ? r : lowest), first);
}

/** The highest of the given levels. */
export function maxRisk(first: Risk, ...rest: Risk[]): Risk {
  return rest.reduce((highest, r) => (RANK[r] > RANK[highest] ? r : highest), first);
}

/** Maps an undeclared or unknown risk value to {@link DEFAULT_RISK}. */
export function normalizeRisk(value: unknown): Risk {
  return isRisk(value) ? value : DEFAULT_RISK;
}
