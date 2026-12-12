'use server';

import { redirect } from 'next/navigation';
import {
  completeEnrollment,
  restartEnrollment,
  signIn,
  verifySecondFactor,
} from '@/lib/server/auth-flows';
import { ACCOUNT_ROUTES, ROUTES } from '@/lib/server/routes';
import {
  normalizeCode,
  rateLimitMessage,
  SIGN_IN_FAILED,
  type AuthFormState,
} from '@/lib/ui/auth-form';

const text = (form: FormData, name: string, max: number): string => {
  const value = form.get(name);
  return typeof value === 'string' && value.length <= max ? value : '';
};

/** Password step. Every failure reads the same; only throttling is told apart. */
export async function loginAction(
  _previous: AuthFormState,
  form: FormData,
): Promise<AuthFormState> {
  const username = text(form, 'username', 128).trim();
  const password = text(form, 'password', 4096);
  if (!username || !password) return { error: SIGN_IN_FAILED };

  const result = await signIn(username, password);
  if (result.status === 'second_factor') redirect(result.next);
  if (result.status === 'rate_limited') return { error: rateLimitMessage(result.retryAfterMs) };
  return { error: SIGN_IN_FAILED };
}

/** Second step with a TOTP code or a recovery code. */
export async function verifyAction(
  _previous: AuthFormState,
  form: FormData,
): Promise<AuthFormState> {
  const code = normalizeCode(text(form, 'code', 64));
  if (!code) return { error: SIGN_IN_FAILED };

  const result = await verifySecondFactor(code);
  if (result.status === 'success') {
    // A used recovery code is a reason to look at the remaining ones.
    redirect(
      result.usedRecoveryCode ? `${ACCOUNT_ROUTES.mySecurity}?notice=recovery-used` : ROUTES.home,
    );
  }
  if (result.status === 'rate_limited') return { error: rateLimitMessage(result.retryAfterMs) };
  return { error: SIGN_IN_FAILED };
}

export type EnrollState =
  { status: 'idle'; error?: string } | { status: 'done'; recoveryCodes: string[] };

/** Confirms the first authenticator code. The recovery codes in the result are shown once. */
export async function enrollAction(_previous: EnrollState, form: FormData): Promise<EnrollState> {
  const code = normalizeCode(text(form, 'code', 16));
  if (!/^\d{6}$/.test(code))
    return { status: 'idle', error: 'Enter the 6-digit code from your authenticator app.' };

  const result = await completeEnrollment(code);
  if (result.status === 'success') return { status: 'done', recoveryCodes: result.recoveryCodes };
  if (result.status === 'rate_limited') {
    return { status: 'idle', error: rateLimitMessage(result.retryAfterMs) };
  }
  return {
    status: 'idle',
    error: 'That code is not correct. Check the time on your device and try the next code.',
  };
}

/**
 * "Start over" on the enrollment page: replaces the unconfirmed authenticator secret with a new
 * one and shows the page again. Loading the page alone never replaces it.
 */
export async function restartEnrollmentAction(): Promise<void> {
  const restarted = await restartEnrollment();
  redirect(restarted ? ROUTES.loginEnroll : ROUTES.login);
}
