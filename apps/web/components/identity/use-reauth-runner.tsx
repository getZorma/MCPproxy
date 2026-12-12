'use client';

import { ErrorCode } from '@zorma/shared';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { ActionResult } from '@/lib/actions/action';
import { reauthAction } from '@/lib/server/actions';
import { friendlyFailure } from '@/lib/ui/identity';
import { ReauthDialog } from '../dialogs/reauth-dialog';
import { useCsrfToken } from '../csrf';

interface Waiting<T> {
  call: () => Promise<ActionResult<T>>;
  resolve: (result: ActionResult<T>) => void;
}

function friendly<T>(result: ActionResult<T>): ActionResult<T> {
  return result.ok ? result : { ...result, message: friendlyFailure(result.message) };
}

const CANCELLED: ActionResult<never> = {
  ok: false,
  code: ErrorCode.ReauthRequired,
  message: 'Confirmation cancelled. Nothing was changed.',
};

/**
 * Runs Server Actions and, when one answers `reauth_required`, asks for password and code in a
 * {@link ReauthDialog}, then runs it again. `run` resolves with the final result, so it composes
 * with `ConfirmDialog.onConfirm` and with forms. Render `dialog` once next to the caller.
 */
export function useReauthRunner(reason = 'Confirm your identity to continue.'): {
  run: <T>(call: () => Promise<ActionResult<T>>) => Promise<ActionResult<T>>;
  dialog: ReactNode;
} {
  const csrf = useCsrfToken();
  const [open, setOpen] = useState(false);
  const waiting = useRef<Waiting<never> | null>(null);
  const confirmed = useRef(false);

  const run = useCallback(async function run<T>(
    call: () => Promise<ActionResult<T>>,
  ): Promise<ActionResult<T>> {
    const first = await call();
    if (first.ok) return first;
    if (first.code !== ErrorCode.ReauthRequired) return friendly(first);
    const final = await new Promise<ActionResult<T>>((resolve) => {
      confirmed.current = false;
      waiting.current = { call, resolve } as unknown as Waiting<never>;
      setOpen(true);
    });
    return final.ok ? final : friendly(final);
  }, []);

  const dialog = (
    <ReauthDialog
      isOpen={open}
      reason={reason}
      onReauth={async (input) => {
        const result = await reauthAction({ ...input, _csrf: csrf });
        if (result.ok) confirmed.current = true;
        return result;
      }}
      onOpenChange={(next) => {
        setOpen(next);
        // Closed without a successful confirmation: give up on the waiting action.
        if (!next && !confirmed.current) {
          waiting.current?.resolve(CANCELLED);
          waiting.current = null;
        }
      }}
      onSuccess={() => {
        const current = waiting.current;
        waiting.current = null;
        if (current) void current.call().then(current.resolve);
      }}
    />
  );

  return { run, dialog };
}
