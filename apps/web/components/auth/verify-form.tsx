'use client';

import { Button, Form, Input, Label, TextField } from '@heroui/react';
import { useActionState, useEffect, useRef, useState } from 'react';
import { verifyAction } from '@/app/(auth)/login/actions';
import type { AuthFormState } from '@/lib/ui/auth-form';
import { FormError } from './form-error';

const INITIAL: AuthFormState = {};

/** TOTP code (six digits) or, on request, a recovery code. */
export function VerifyForm() {
  const [state, formAction, pending] = useActionState(verifyAction, INITIAL);
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState('');
  const form = useRef<HTMLFormElement>(null);

  // A rejected code is cleared so the next attempt starts empty.
  const [seen, setSeen] = useState(state);
  if (seen !== state) {
    setSeen(state);
    if (state.error) setCode('');
  }

  // Six digits are a complete authenticator code: no need to press a button.
  const complete = !recovery && /^\d{6}$/.test(code.replace(/\s/g, ''));
  useEffect(() => {
    if (complete) form.current?.requestSubmit();
  }, [complete]);

  return (
    <Form ref={form} action={formAction} className="flex flex-col gap-4" validationBehavior="aria">
      <FormError message={state.error} />
      <TextField name="code" value={code} onChange={setCode} autoComplete="off" isRequired>
        <Label>{recovery ? 'Recovery code' : 'Authentication code'}</Label>
        {recovery ? (
          <Input
            autoCapitalize="characters"
            spellCheck={false}
            placeholder="XXXX-XXXX-XXXX-XXXX"
            className="font-mono"
            autoFocus
          />
        ) : (
          <Input
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="123456"
            className="font-mono tracking-widest"
            autoFocus
          />
        )}
      </TextField>
      <Button type="submit" isPending={pending} fullWidth>
        Verify
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        fullWidth
        onPress={() => {
          setRecovery((value) => !value);
          setCode('');
        }}
      >
        {recovery ? 'Use an authenticator code' : 'Use a recovery code instead'}
      </Button>
    </Form>
  );
}
