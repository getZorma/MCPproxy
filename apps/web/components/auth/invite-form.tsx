'use client';

import { Button, Form } from '@heroui/react';
import { useActionState } from 'react';
import { acceptInviteAction } from '@/app/(auth)/invite/[token]/actions';
import type { AuthFormState } from '@/lib/ui/auth-form';
import { FormError } from './form-error';
import { PasswordFields } from './password-fields';

const INITIAL: AuthFormState = {};

export function InviteForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState(acceptInviteAction, INITIAL);
  return (
    <Form action={formAction} className="flex flex-col gap-4" validationBehavior="aria">
      <input type="hidden" name="token" value={token} />
      <FormError message={state.error} />
      <PasswordFields errors={state.fieldErrors} />
      <Button type="submit" isPending={pending} fullWidth>
        Set password and continue
      </Button>
    </Form>
  );
}
