'use client';

import { Button, Form, Input, Label, TextField } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useState, type ReactNode } from 'react';
import { enrollAction, type EnrollState } from '@/app/(auth)/login/actions';
import { WizardStepper } from '../wizard-stepper';
import { CopyButton } from '../ui/copy-button';
import { FormError } from './form-error';
import { RecoveryCodes } from './recovery-codes';

const INITIAL: EnrollState = { status: 'idle' };

const STEPS = [
  { id: 'authenticator', label: 'Authenticator app' },
  { id: 'recovery', label: 'Recovery codes' },
];

export interface EnrollmentFlowProps {
  /**
   * Base32 secret for manual entry. `null` once the login is complete: confirming a code sets the
   * session cookie, so Next.js re-renders the page with a full session while this component
   * (and the recovery codes in its state) stays mounted.
   */
  secret: string | null;
  /** The QR code, rendered on the server (inline SVG). */
  qr: ReactNode;
  /** Rendered under the form while the authenticator step is shown (e.g. a cancel button). */
  footer?: ReactNode;
  /** Where to go once the user confirmed saving the recovery codes. */
  next: string;
}

/** Authenticator enrollment: scan or type the secret, confirm a code, then save recovery codes. */
export function EnrollmentFlow({ secret, qr, footer, next }: EnrollmentFlowProps) {
  const router = useRouter();
  const [state, formAction, pending] = useActionState(enrollAction, INITIAL);
  const [saving, setSaving] = useState(false);
  // Opened with a full session and nothing to show (a bookmark, the back button): go on.
  const leave = secret === null && state.status !== 'done';
  useEffect(() => {
    if (leave) router.replace(next);
  }, [leave, next, router]);

  if (state.status === 'done') {
    return (
      <div className="space-y-5">
        <WizardStepper steps={STEPS} current="recovery" />
        <RecoveryCodes
          codes={state.recoveryCodes}
          pending={saving}
          onConfirm={() => {
            setSaving(true);
            router.replace(next);
          }}
        />
      </div>
    );
  }

  if (secret === null) return null;

  return (
    <div className="space-y-5">
      <WizardStepper steps={STEPS} current="authenticator" />
      <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
        <div className="shrink-0">{qr}</div>
        <div className="min-w-0 space-y-2 text-sm">
          <p>
            Scan the QR code with an authenticator app (for example a password manager or any TOTP
            app).
          </p>
          <p className="text-muted">Or enter this key manually:</p>
          <div className="flex items-center gap-2 rounded-lg border border-border bg-background-secondary p-2">
            <code
              aria-label="Setup key"
              className="min-w-0 flex-1 break-all font-mono text-sm tracking-wider text-foreground"
            >
              {secret}
            </code>
            <CopyButton value={secret} label="Copy key" />
          </div>
        </div>
      </div>
      <Form action={formAction} className="flex flex-col gap-4" validationBehavior="aria">
        <FormError message={state.error} />
        <TextField name="code" autoComplete="one-time-code" isRequired>
          <Label>Authentication code</Label>
          <Input inputMode="numeric" pattern="[0-9 ]*" maxLength={7} placeholder="123456" />
        </TextField>
        <Button type="submit" isPending={pending} fullWidth>
          Confirm and continue
        </Button>
      </Form>
      {footer}
    </div>
  );
}
