'use client';

import { Button, FieldError, Input, InputOTP, Label, Modal, TextField } from '@heroui/react';
import { useState } from 'react';
import type { ActionResult } from '@/lib/actions/action';
import { reauthAction } from '@/lib/server/actions';
import { useOptionalCsrfToken } from '../csrf';

export interface ReauthInput {
  password: string;
  /** Six-digit TOTP code. */
  code: string;
}

export interface ReauthDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Verifies password and TOTP code and refreshes the re-authentication. Defaults to the shared
   * `reauthAction` (with the session's CSRF token), which is what pages normally want.
   */
  onReauth?: (input: ReauthInput) => Promise<ActionResult<unknown>>;
  /** Called after a successful confirmation, e.g. to retry the action that needed it. */
  onSuccess?: () => void;
  /** What the user is about to do, shown under the title. */
  reason?: string;
}

/**
 * Asks for password and authenticator code. Shown when an action answers `reauth_required`;
 * a confirmation stays valid for five minutes.
 */
export function ReauthDialog({
  isOpen,
  onOpenChange,
  onReauth,
  onSuccess,
  reason = 'Confirm your identity to continue.',
}: ReauthDialogProps) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const csrf = useOptionalCsrfToken();
  const verify =
    onReauth ?? ((input: ReauthInput) => reauthAction({ ...input, _csrf: csrf ?? '' }));

  function reset() {
    setPassword('');
    setCode('');
    setError(null);
    setFieldErrors({});
  }

  function setOpen(next: boolean) {
    if (pending) return;
    if (!next) reset();
    onOpenChange(next);
  }

  async function submit() {
    const local: Record<string, string> = {};
    if (!password) local.password = 'Enter your password.';
    if (!/^\d{6}$/.test(code)) local.code = 'Enter the 6-digit code from your authenticator app.';
    setFieldErrors(local);
    if (Object.keys(local).length > 0) return;

    setPending(true);
    setError(null);
    try {
      const result = await verify({ password, code });
      if (!result.ok) {
        setFieldErrors(result.fieldErrors ?? {});
        setError(result.message);
        setCode('');
        return;
      }
      reset();
      onOpenChange(false);
      onSuccess?.();
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal isOpen={isOpen} onOpenChange={setOpen}>
      <Modal.Backdrop>
        <Modal.Container size="sm">
          <Modal.Dialog>
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading>Confirm it’s you</Modal.Heading>
            </Modal.Header>
            <Modal.Body>
              <form
                id="reauth-form"
                className="space-y-4 p-0.5"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                <p className="text-sm text-muted">{reason}</p>
                <TextField
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={setPassword}
                  isInvalid={Boolean(fieldErrors.password)}
                  isRequired
                >
                  <Label>Password</Label>
                  <Input />
                  <FieldError>{fieldErrors.password}</FieldError>
                </TextField>
                <div className="space-y-1.5">
                  <Label id="reauth-code-label">Authentication code</Label>
                  <InputOTP
                    maxLength={6}
                    value={code}
                    onChange={setCode}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]*"
                    aria-labelledby="reauth-code-label"
                  >
                    <InputOTP.Group>
                      {[0, 1, 2].map((i) => (
                        <InputOTP.Slot key={i} index={i} />
                      ))}
                    </InputOTP.Group>
                    <InputOTP.Separator />
                    <InputOTP.Group>
                      {[3, 4, 5].map((i) => (
                        <InputOTP.Slot key={i} index={i} />
                      ))}
                    </InputOTP.Group>
                  </InputOTP>
                  {fieldErrors.code ? (
                    <p role="alert" className="text-xs text-danger">
                      {fieldErrors.code}
                    </p>
                  ) : null}
                </div>
                {error ? (
                  <p role="alert" className="text-sm text-danger">
                    {error}
                  </p>
                ) : null}
              </form>
            </Modal.Body>
            <Modal.Footer>
              <Button variant="tertiary" onPress={() => setOpen(false)} isDisabled={pending}>
                Cancel
              </Button>
              <Button type="submit" form="reauth-form" isPending={pending}>
                Confirm
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
