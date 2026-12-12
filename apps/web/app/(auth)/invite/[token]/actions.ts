'use server';

import { redirect } from 'next/navigation';
import { signIn } from '@/lib/server/auth-flows';
import { getServices } from '@/lib/server/container';
import { getRequestMeta } from '@/lib/server/request';
import { ROUTES } from '@/lib/server/routes';
import { rateLimitMessage, type AuthFormState } from '@/lib/ui/auth-form';

const text = (form: FormData, name: string, max: number): string => {
  const value = form.get(name);
  return typeof value === 'string' && value.length <= max ? value : '';
};

/** Sets the password from an invite link, signs the user in and continues to enrollment. */
export async function acceptInviteAction(
  _previous: AuthFormState,
  form: FormData,
): Promise<AuthFormState> {
  const token = text(form, 'token', 256);
  const password = text(form, 'password', 4096);
  const confirm = text(form, 'confirm', 4096);
  if (!password) return { fieldErrors: { password: 'Choose a password.' } };
  if (password !== confirm) return { fieldErrors: { confirm: 'The passwords do not match.' } };

  const [services, meta] = await Promise.all([getServices(), getRequestMeta()]);
  const accepted = await services.users.acceptInvite(token, password, {
    ip: meta.ip,
    requestId: meta.requestId,
  });
  if (!accepted.ok) {
    if (accepted.error.code === 'validation_failed') {
      return { fieldErrors: { password: accepted.error.message } };
    }
    return {
      error: 'This invitation link is not valid any more. Ask an administrator for a new one.',
    };
  }

  // The password just set is the first factor; continue straight to the authenticator step.
  const signedIn = await signIn(accepted.value.username, password);
  if (signedIn.status === 'second_factor') redirect(signedIn.next);
  if (signedIn.status === 'rate_limited') return { error: rateLimitMessage(signedIn.retryAfterMs) };
  redirect(ROUTES.login);
}
