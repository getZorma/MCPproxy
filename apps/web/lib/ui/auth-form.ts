/** State returned by the sign-in, setup and invite Server Actions (for `useActionState`). */
export interface AuthFormState {
  /** Form-level problem; safe to show. */
  error?: string;
  /** Messages per field name. */
  fieldErrors?: Record<string, string>;
}

/** "Try again in 12 seconds" style message for a throttled attempt. */
export function rateLimitMessage(retryAfterMs: number): string {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  if (seconds < 60)
    return `Too many attempts. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`;
  const minutes = Math.ceil(seconds / 60);
  return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

/** Same text for every failed sign-in, whatever the reason. */
export const SIGN_IN_FAILED = 'Username, password or code is not correct.';

/** Removes spaces and dashes a user may have typed into a 6-digit code. */
export function normalizeCode(input: string): string {
  const compact = input.replace(/\s+/g, '');
  return /^\d{3}-?\d{3}$/.test(compact) ? compact.replace('-', '') : input.trim();
}
