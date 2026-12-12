'use client';

import { Button, FieldError, Form, Input, Label, TextField } from '@heroui/react';
import { useActionState, useState } from 'react';
import { loginAction } from '@/app/(auth)/login/actions';
import type { AuthFormState } from '@/lib/ui/auth-form';
import { FormError } from './form-error';

const INITIAL: AuthFormState = {};

export function LoginForm() {
  const [state, formAction, pending] = useActionState(loginAction, INITIAL);
  // Kept in state so a failed attempt does not clear the username (React resets uncontrolled fields).
  const [username, setUsername] = useState('');

  return (
    <Form action={formAction} className="flex flex-col gap-4" validationBehavior="aria">
      <FormError message={state.error} />
      <TextField
        name="username"
        value={username}
        onChange={setUsername}
        autoComplete="username"
        isRequired
        isInvalid={Boolean(state.fieldErrors?.username)}
      >
        <Label>Username</Label>
        <Input autoCapitalize="off" spellCheck={false} autoFocus />
        <FieldError>{state.fieldErrors?.username}</FieldError>
      </TextField>
      <TextField
        name="password"
        type="password"
        autoComplete="current-password"
        isRequired
        isInvalid={Boolean(state.fieldErrors?.password)}
      >
        <Label>Password</Label>
        <Input />
        <FieldError>{state.fieldErrors?.password}</FieldError>
      </TextField>
      <Button type="submit" isPending={pending} fullWidth>
        Sign in
      </Button>
    </Form>
  );
}
