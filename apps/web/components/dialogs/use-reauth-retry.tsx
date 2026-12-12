'use client';

import { ErrorCode } from '@zorma/shared';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { ActionResult } from '@/lib/actions/action';
import { reauthAction } from '@/lib/server/actions';
import { useCsrfToken } from '../csrf';
import { ReauthDialog } from './reauth-dialog';

interface Waiting {
  retry: () => Promise<ActionResult<unknown>>;
  settle: (result: ActionResult<unknown>) => void;
  confirmed: boolean;
}

/** What `run` resolves with when the user closes the dialog without confirming. */
export const REAUTH_CANCELLED: ActionResult<never> = {
  ok: false,
  code: ErrorCode.ReauthRequired,
  message: 'Confirmation cancelled. Nothing was changed.',
};

const FAILED: ActionResult<never> = {
  ok: false,
  code: ErrorCode.Internal,
  message: 'Something went wrong. Please try again.',
};

/**
 * The one way to handle `reauth_required` in the dashboard. Route every Server Action that may
 * need a fresh confirmation through `run`: when the action answers `reauth_required`, the
 * {@link ReauthDialog} asks for password and code, and after a successful confirmation the same
 * call runs once more. `run` resolves with the final result; closing the dialog resolves with
 * {@link REAUTH_CANCELLED}, so callers show it wherever they show other failures. The services
 * decide when a confirmation is needed, so routing all mutations through `run` keeps pages
 * working when more of them start to ask.
 *
 * ```tsx
 * const { run, dialog } = useReauthRetry('Granting write access needs a fresh confirmation.');
 * const result = await run(() => createGrant(withCsrf(input)));
 * return <>…{dialog}</>;
 * ```
 */
export function useReauthRetry(reason = 'Confirm your password and code to continue.'): {
  run: <T>(call: () => Promise<ActionResult<T>>) => Promise<ActionResult<T>>;
  /** Render once next to the component that calls `run`. */
  dialog: ReactNode;
} {
  const csrf = useCsrfToken();
  const [open, setOpen] = useState(false);
  const waiting = useRef<Waiting | null>(null);

  const run = useCallback(async function run<T>(
    call: () => Promise<ActionResult<T>>,
  ): Promise<ActionResult<T>> {
    const first = await call();
    if (first.ok || first.code !== ErrorCode.ReauthRequired) return first;
    return new Promise<ActionResult<T>>((resolve) => {
      waiting.current?.settle(REAUTH_CANCELLED);
      waiting.current = {
        retry: call,
        settle: (result) => resolve(result as ActionResult<T>),
        confirmed: false,
      };
      setOpen(true);
    });
  }, []);

  const dialog = (
    <ReauthDialog
      isOpen={open}
      reason={reason}
      onReauth={async (input) => {
        const result = await reauthAction({ ...input, _csrf: csrf ?? '' });
        // Marked before the dialog reports "closed", so closing after success is no cancel.
        if (result.ok && waiting.current) waiting.current.confirmed = true;
        return result;
      }}
      onOpenChange={(next) => {
        setOpen(next);
        const current = waiting.current;
        if (!next && current && !current.confirmed) {
          waiting.current = null;
          current.settle(REAUTH_CANCELLED);
        }
      }}
      onSuccess={() => {
        const current = waiting.current;
        waiting.current = null;
        if (current) void current.retry().then(current.settle, () => current.settle(FAILED));
      }}
    />
  );

  return { run, dialog };
}
