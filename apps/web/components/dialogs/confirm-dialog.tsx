'use client';

import { AlertDialog, Button, Input, Label, TextField } from '@heroui/react';
import { useState, type ReactNode } from 'react';
import type { ActionResult } from '@/lib/actions/action';

export interface ConfirmDialogProps {
  /** Element that opens the dialog, usually a `<Button>`. Omit when controlling `isOpen`. */
  trigger?: ReactNode;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /** `danger` styles the dialog and the confirm button as destructive. */
  variant?: 'default' | 'danger';
  /**
   * When set, the user must type exactly this text (for example the server slug) before the
   * confirm button is enabled.
   */
  confirmText?: string;
  /**
   * Runs when the user confirms. Pass a Server Action: a failed result keeps the dialog open and
   * shows its message; a successful one closes it.
   */
  onConfirm: () => Promise<ActionResult<unknown> | void>;
}

/** Confirmation for irreversible or high-impact actions, with an optional type-to-confirm step. */
export function ConfirmDialog({
  trigger,
  isOpen,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  variant = 'default',
  confirmText,
  onConfirm,
}: ConfirmDialogProps) {
  const [innerOpen, setInnerOpen] = useState(false);
  const open = isOpen ?? innerOpen;
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function setOpen(next: boolean) {
    if (pending) return;
    if (!next) {
      setTyped('');
      setError(null);
    }
    setInnerOpen(next);
    onOpenChange?.(next);
  }

  const matches = confirmText === undefined || typed === confirmText;
  const danger = variant === 'danger';

  async function confirm() {
    setPending(true);
    setError(null);
    try {
      const result = await onConfirm();
      if (result && !result.ok) {
        setError(result.message);
        return;
      }
      setPending(false);
      setOpen(false);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <AlertDialog isOpen={open} onOpenChange={setOpen}>
      {trigger}
      <AlertDialog.Backdrop>
        <AlertDialog.Container>
          <AlertDialog.Dialog className="sm:max-w-[440px]">
            <AlertDialog.Header>
              <AlertDialog.Icon status={danger ? 'danger' : 'accent'} />
              <AlertDialog.Heading>{title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body>
              <div className="space-y-3 text-sm">
                <div>{description}</div>
                {confirmText !== undefined ? (
                  <TextField value={typed} onChange={setTyped} autoComplete="off">
                    <Label>
                      Type <code className="rounded bg-default px-1 font-mono">{confirmText}</code>{' '}
                      to confirm
                    </Label>
                    <Input autoCapitalize="off" spellCheck={false} />
                  </TextField>
                ) : null}
                {error ? (
                  <p role="alert" className="text-sm text-danger">
                    {error}
                  </p>
                ) : null}
              </div>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button variant="tertiary" onPress={() => setOpen(false)} isDisabled={pending}>
                {cancelLabel}
              </Button>
              <Button
                variant={danger ? 'danger' : 'primary'}
                onPress={confirm}
                isDisabled={!matches}
                isPending={pending}
              >
                {confirmLabel}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
