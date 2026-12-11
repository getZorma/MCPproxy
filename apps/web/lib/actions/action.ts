import type { Actor } from '@zorma/core';
import { AppError, ErrorCode, isAppError, type Result, type UserId } from '@zorma/shared';
import type { z } from 'zod';
import { CSRF_FIELD } from './csrf';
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
  /** Pass to every service call: `services.groups.createGroup(ctx.actor, input)`. */
  actor: Extract<Actor, { kind: 'user' }>;
  /**
   * Password + TOTP confirmed within the last five minutes. Services that decide themselves
   * whether an operation needs it take this as `reauthenticated` and answer `reauth_required`.
   */
  reauthenticated: boolean;
}

export { CSRF_FIELD };

const ERROR_CODES = new Set<string>(Object.values(ErrorCode));

/** The failure shape returned by the services in `@zorma/core` (and the token functions). */
export interface ServiceFailure {
  code: string;
  message: string;
  /** `InstanceError` style: messages per field. */
  fieldErrors?: Record<string, string[] | string>;
  /** `IdentityError` style: safe details, possibly with `fieldErrors`. */
  details?: Record<string, unknown>;
}

/**
 * Returns the value of a service `Result`, or throws an `AppError` that `action()` turns into the
 * matching `{ ok: false, code, message, fieldErrors }`.
 *
 * ```ts
 * const group = unwrap(await services.groups.createGroup(ctx.actor, input));
 * ```
 */
export function unwrap<T>(result: Result<T, ServiceFailure>): T {
  if (result.ok) return result.value;
  const { code, message } = result.error;
  const raw =
    result.error.fieldErrors ??
    (result.error.details?.fieldErrors as ServiceFailure['fieldErrors'] | undefined);
  const fieldErrors = raw
    ? Object.fromEntries(
        Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v.join(' ') : String(v)]),
      )
    : undefined;
  throw new AppError(ERROR_CODES.has(code) ? (code as ErrorCode) : ErrorCode.Internal, message, {
    ...(fieldErrors && { details: { fieldErrors } }),
  });
}

/** Constant-time string comparison without Node imports (this module is reachable from client types). */
function sameToken(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** Takes `_csrf` out of the raw input; returns the token and the remaining input. */
function splitCsrf(input: unknown): { token: string | null; rest: unknown } {
  if (input instanceof FormData) {
    const token = input.get(CSRF_FIELD);
    const rest = new FormData();
    for (const [name, value] of input.entries()) if (name !== CSRF_FIELD) rest.append(name, value);
    return { token: typeof token === 'string' ? token : null, rest };
  }
  if (input !== null && typeof input === 'object' && !Array.isArray(input) && CSRF_FIELD in input) {
    const { [CSRF_FIELD]: token, ...rest } = input as Record<string, unknown>;
    return { token: typeof token === 'string' ? token : null, rest };
  }
  return { token: null, rest: input };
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
 * 1. loads the session from the session cookie (pending second-factor sessions count as signed out),
 * 2. verifies the CSRF token (`_csrf` field or property; see `CSRF_FIELD`),
 * 3. checks the role and the freshness of the re-authentication,
 * 4. parses the input (without `_csrf`) with zod,
 * 5. calls `fn` with a typed context (`ctx.actor` for services),
 * 6. returns a typed result and never leaks stack traces.
 *
 * ```ts
 * 'use server';
 * export const revokeToken = action(z.object({ id: z.string() }), { reauth: true }, async (input, ctx) => {
 *   const services = await getServices();
 *   unwrap(await services.tokens.revoke(ctx.actor, input.id as ApiTokenId));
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

      const { token, rest } = splitCsrf(rawInput);
      if (session.csrfToken !== null && (token === null || !sameToken(token, session.csrfToken))) {
        return fail(
          ErrorCode.Forbidden,
          'Your session has changed. Reload the page and try again.',
        );
      }

      if (options.role === 'admin' && session.user.role !== 'admin') {
        return fail(ErrorCode.Forbidden, 'You are not allowed to do this.');
      }

      const reauthAt = session.reauthAt?.getTime();
      const reauthenticated =
        reauthAt !== undefined &&
        Date.now() - reauthAt >= 0 &&
        Date.now() - reauthAt < REAUTH_WINDOW_MS;
      if (options.reauth) {
        if (!reauthenticated) {
          return fail(
            ErrorCode.ReauthRequired,
            'Confirm your password and authentication code to continue.',
          );
        }
      }

      const parsed = schema.safeParse(rest instanceof FormData ? formDataToObject(rest) : rest);
      if (!parsed.success) {
        return fail(
          ErrorCode.ValidationFailed,
          'Some fields are invalid.',
          fieldErrorsFromZod(parsed.error),
        );
      }

      const actor: ActionContext['actor'] = {
        kind: 'user',
        userId: session.user.id as UserId,
        username: session.user.username,
        role: session.user.role,
        ip: session.ip,
        requestId: session.requestId,
      };
      const data = await fn(parsed.data, {
        session,
        user: session.user,
        actor,
        reauthenticated,
      });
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
