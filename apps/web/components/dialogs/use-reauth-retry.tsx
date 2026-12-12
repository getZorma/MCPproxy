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

const CANCELLED: ActionResult<never> = {
  ok: false,
  code: ErrorCode.ReauthRequired,
  message: 'Confirmation cancelled. Nothing was changed.',
};

/**
 * Runs Server Actions that may answer `reauth_required`: the first answer opens the
 * `ReauthDialog`, and once the user confirmed, the same call runs again. Cancelling the dialog
 * resolves with a "cancelled" failure, so the caller shows it where it shows any other error.
 *
 * ```tsx
 * const { run, dialog } = useReauthRetry('Granting write access needs a fresh confirmation.');
 * const result = await run(() => createGrant(withCsrf(input)));
 * return <>…{dialog}</>;
 * ```
 */
export function useReauthRetry(reason: string): {
  run: <T>(call: () => Promise<ActionResult<T>>) => Promise<ActionResult<T>>;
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
      waiting.current?.settle(CANCELLED);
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
      onOpenChange={(next) => {
        setOpen(next);
        const current = waiting.current;
        if (!next && current && !current.confirmed) {
          waiting.current = null;
          current.settle(CANCELLED);
        }
      }}
      onReauth={async (input) => {
        const result = await reauthAction({ ...input, _csrf: csrf });
        if (result.ok && waiting.current) waiting.current.confirmed = true;
        return result;
      }}
      onSuccess={() => {
        const current = waiting.current;
        waiting.current = null;
        if (current) {
          void current.retry().then(current.settle, () =>
            current.settle({
              ok: false,
              code: ErrorCode.Internal,
              message: 'Something went wrong. Please try again.',
            }),
          );
        }
      }}
      reason={reason}
    />
  );

  return { run, dialog };
}
