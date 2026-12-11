import { ErrorCode, isAppError } from '@zorma/shared';
import type { z } from 'zod';
import { REAUTH_WINDOW_MS, getSessionProvider, type ActionSession } from './session';

export type { ActionSession, SessionProvider } from './session';

/** Value returned to the browser by every Server Action wrapped with {@link action}. */
export type ActionResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: ErrorCode;
      /** Safe to show to the user. Never contains stack traces or internals. */
      message: string;
      /** Validation messages keyed by field path (`a.b.0`); the empty key means "form level". */
      fieldErrors?: Record<string, string>;
    };

export interface ActionOptions {
  /** Require this role. Omit for "any signed-in user". */
  role?: 'admin';
  /** Require password + TOTP confirmation within the last five minutes. */
  reauth?: boolean;
}

export interface ActionContext {
  session: ActionSession;
  user: ActionSession['user'];
}

/** Converts a form post into a plain object; repeated names become arrays. */
function formDataToObject(form: FormData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of form.entries()) {
    if (typeof value !== 'string') continue;
    const existing = out[name];
    if (existing === undefined) out[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[name] = [existing, value];
  }
  return out;
}

export function fieldErrorsFromZod(error: z.ZodError): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.map(String).join('.');
    if (!(key in errors)) errors[key] = issue.message;
  }
  return errors;
}

/** Errors Next.js uses for `redirect()`, `notFound()` and friends must propagate untouched. */
export function isNextControlFlowError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return false;
  const digest = (error as { digest: unknown }).digest;
  return (
    typeof digest === 'string' &&
    (digest.startsWith('NEXT_') ||
      digest === 'DYNAMIC_SERVER_USAGE' ||
      digest === 'BAILOUT_TO_CLIENT_SIDE_RENDERING')
  );
}

function fail(
  code: ErrorCode,
  message: string,
  fieldErrors?: Record<string, string>,
): Extract<ActionResult<never>, { ok: false }> {
  return fieldErrors ? { ok: false, code, message, fieldErrors } : { ok: false, code, message };
}

/**
 * Wraps a Server Action body:
 * 1. loads the session through the registered `SessionProvider`,
 * 2. checks the role and the freshness of the re-authentication,
 * 3. parses the input with zod,
 * 4. calls `fn` with a typed context,
 * 5. returns a typed result and never leaks stack traces.
 *
 * ```ts
 * 'use server';
 * export const revokeToken = action(z.object({ id: z.string() }), { reauth: true }, async (input, ctx) => {
 *   await tokens.revoke(actorOf(ctx.user), input.id);
 *   return { revoked: true };
 * });
 * ```
 *
 * Services stay authoritative: `fn` must call services that re-check permissions themselves.
 */
export function action<S extends z.ZodType, R>(
  schema: S,
  options: ActionOptions,
  fn: (input: z.output<S>, ctx: ActionContext) => Promise<R> | R,
): (input: z.input<S> | FormData) => Promise<ActionResult<R>> {
  return async (rawInput) => {
    try {
      const session = await getSessionProvider().getSession();
      if (!session) return fail(ErrorCode.Unauthenticated, 'You are not signed in.');

      if (options.role === 'admin' && session.user.role !== 'admin') {
        return fail(ErrorCode.Forbidden, 'You are not allowed to do this.');
      }

      if (options.reauth) {
        const at = session.reauthAt?.getTime();
        if (at === undefined || Date.now() - at > REAUTH_WINDOW_MS) {
          return fail(
            ErrorCode.ReauthRequired,
            'Confirm your password and authentication code to continue.',
          );
        }
      }

      const parsed = schema.safeParse(
        rawInput instanceof FormData ? formDataToObject(rawInput) : rawInput,
      );
      if (!parsed.success) {
        return fail(
          ErrorCode.ValidationFailed,
          'Some fields are invalid.',
          fieldErrorsFromZod(parsed.error),
        );
      }

      const data = await fn(parsed.data, { session, user: session.user });
      return { ok: true, data };
    } catch (error) {
      if (isNextControlFlowError(error)) throw error;
      if (isAppError(error) && error.code !== ErrorCode.Internal) {
        const details = error.details;
        const fieldErrors =
          details && typeof details.fieldErrors === 'object' && details.fieldErrors !== null
            ? (details.fieldErrors as Record<string, string>)
            : undefined;
        return fail(error.code, error.message, fieldErrors);
      }
      // Log server-side only; the client gets a generic message without internals.
      console.error(
        '[action] unexpected error:',
        error instanceof Error ? `${error.name}: ${error.message}` : 'non-error thrown',
      );
      return fail(ErrorCode.Internal, 'Something went wrong. Please try again.');
    }
  };
}
