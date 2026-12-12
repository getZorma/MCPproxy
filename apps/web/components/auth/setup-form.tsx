'use client';

import { Button, Description, FieldError, Form, Input, Label, TextField } from '@heroui/react';
import { useActionState, useState } from 'react';
import { USERNAME_RULE_TEXT } from '@zorma/shared';
import { setupAction } from '@/app/(setup)/setup/actions';
import type { AuthFormState } from '@/lib/ui/auth-form';
import { FormError } from './form-error';
import { PasswordFields } from './password-fields';

const INITIAL: AuthFormState = {};

export function SetupForm() {
  const [state, formAction, pending] = useActionState(setupAction, INITIAL);
  const [setupCode, setSetupCode] = useState('');
  const [username, setUsername] = useState('');
  const errors = state.fieldErrors;

  return (
    <Form action={formAction} className="flex flex-col gap-4" validationBehavior="aria">
      <FormError message={state.error} />
      <TextField
        name="setupCode"
        value={setupCode}
        onChange={setSetupCode}
        autoComplete="off"
        isRequired
        isInvalid={Boolean(errors?.setupCode)}
      >
        <Label>Setup code</Label>
        <Input autoCapitalize="off" spellCheck={false} className="font-mono" autoFocus />
        <Description>Printed once in the server log when the application starts.</Description>
        <FieldError>{errors?.setupCode}</FieldError>
      </TextField>
      <TextField
        name="username"
        value={username}
        onChange={setUsername}
        autoComplete="username"
        isRequired
        isInvalid={Boolean(errors?.username)}
      >
        <Label>Administrator username</Label>
        <Input autoCapitalize="off" spellCheck={false} />
        <Description>{USERNAME_RULE_TEXT}</Description>
        <FieldError>{errors?.username}</FieldError>
      </TextField>
      <PasswordFields errors={errors} />
      <Button type="submit" isPending={pending} fullWidth>
        Create administrator
      </Button>
    </Form>
  );
}
