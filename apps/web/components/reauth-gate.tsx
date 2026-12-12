'use client';

import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { ActionResult } from '@/lib/actions/action';
import { ReauthDialog } from './dialogs/reauth-dialog';

interface Waiting {
  failure: Extract<ActionResult<never>, { ok: false }>;
  retry: () => Promise<ActionResult<unknown>>;
  settle: (result: ActionResult<unknown>) => void;
  done: boolean;
}

export interface ReauthGate {
  /**
   * Runs `call`. When it answers `reauth_required`, opens the re-authentication dialog and, after a
   * successful confirmation, runs `call` once more. Resolves with the final result; when the user
   * dismisses the dialog, with the original `reauth_required` failure.
   */
  run: <T>(call: () => Promise<ActionResult<T>>) => Promise<ActionResult<T>>;
  /** Render once next to the component that calls `run`. */
  dialog: ReactNode;
}

/**
 * Handles `reauth_required` for Server Actions: `const result = await gate.run(() => doIt(withCsrf(input)))`.
 * More service methods will need a fresh confirmation over time; routing every mutation through
 * `run` keeps the pages working when they do.
 */
export function useReauthGate(reason?: string): ReauthGate {
  const [open, setOpen] = useState(false);
  const waiting = useRef<Waiting | null>(null);

  const run = useCallback(async function run<T>(
    call: () => Promise<ActionResult<T>>,
  ): Promise<ActionResult<T>> {
    const first = await call();
    if (first.ok || first.code !== 'reauth_required') return first;
    return new Promise<ActionResult<T>>((resolve) => {
      waiting.current = {
        failure: first,
        retry: call,
        settle: (result) => resolve(result as ActionResult<T>),
        done: false,
      };
      setOpen(true);
    });
  }, []);

  function onSuccess() {
    const current = waiting.current;
    if (!current || current.done) return;
    current.done = true;
    current
      .retry()
      .then(current.settle)
      .catch(() =>
        current.settle({
          ok: false,
          code: 'internal',
          message: 'Something went wrong. Please try again.',
        } as ActionResult<never>),
      );
  }

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (next) return;
    // On success the dialog reports "closed" first and "success" right after, in the same task.
    setTimeout(() => {
      const current = waiting.current;
      if (current && !current.done) {
        current.done = true;
        current.settle(current.failure);
      }
    }, 0);
  }

  const dialog = (
    <ReauthDialog
      isOpen={open}
      onOpenChange={onOpenChange}
      onSuccess={onSuccess}
      {...(reason ? { reason } : {})}
    />
  );
  return { run, dialog };
}
