'use server';

import { redirect } from 'next/navigation';
import { completeSetup } from '@/lib/server/auth-flows';
import { rateLimitMessage, type AuthFormState } from '@/lib/ui/auth-form';

const text = (form: FormData, name: string, max: number): string => {
  const value = form.get(name);
  return typeof value === 'string' && value.length <= max ? value : '';
};

/** Creates the first administrator, then continues with the mandatory authenticator enrollment. */
export async function setupAction(
  _previous: AuthFormState,
  form: FormData,
): Promise<AuthFormState> {
  const code = text(form, 'setupCode', 128).trim();
  const username = text(form, 'username', 128).trim();
  const password = text(form, 'password', 4096);
  const confirm = text(form, 'confirm', 4096);

  const fieldErrors: Record<string, string> = {};
  if (!code) fieldErrors.setupCode = 'Enter the setup code from the server log.';
  if (!username) fieldErrors.username = 'Choose a username.';
  if (!password) fieldErrors.password = 'Choose a password.';
  else if (password !== confirm) fieldErrors.confirm = 'The passwords do not match.';
  if (Object.keys(fieldErrors).length > 0) return { fieldErrors };

  const result = await completeSetup(code, username, password);
  switch (result.status) {
    case 'created':
      redirect(result.next);
    // eslint-disable-next-line no-fallthrough
    case 'rate_limited':
      return { error: rateLimitMessage(result.retryAfterMs) };
    case 'setup_unavailable':
      return {
        error:
          'The setup code has expired or was used up. Restart the server to get a new one from its log.',
      };
    case 'invalid_code':
      return { fieldErrors: { setupCode: 'This setup code is not correct.' } };
    case 'invalid_username':
      return {
        fieldErrors: {
          username:
            'Use 3–64 letters, digits, dots, dashes or underscores, starting with a letter or digit.',
        },
      };
    case 'username_taken':
      return { fieldErrors: { username: 'This username is already taken.' } };
    case 'weak_password':
      return { fieldErrors: { password: result.message } };
  }
}
