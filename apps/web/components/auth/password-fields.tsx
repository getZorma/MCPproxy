'use client';

import { Description, FieldError, Input, Label, TextField } from '@heroui/react';

export interface PasswordFieldsProps {
  errors?: Record<string, string> | undefined;
  /** Field names; defaults suit sign-up style forms. */
  passwordName?: string;
  confirmName?: string;
  passwordLabel?: string;
}

/** New password and its confirmation, with the policy stated up front. */
export function PasswordFields({
  errors,
  passwordName = 'password',
  confirmName = 'confirm',
  passwordLabel = 'Password',
}: PasswordFieldsProps) {
  return (
    <>
      <TextField
        name={passwordName}
        type="password"
        autoComplete="new-password"
        isRequired
        isInvalid={Boolean(errors?.[passwordName])}
      >
        <Label>{passwordLabel}</Label>
        <Input />
        <Description>At least 12 characters. A passphrase works well.</Description>
        <FieldError>{errors?.[passwordName]}</FieldError>
      </TextField>
      <TextField
        name={confirmName}
        type="password"
        autoComplete="new-password"
        isRequired
        isInvalid={Boolean(errors?.[confirmName])}
      >
        <Label>Repeat password</Label>
        <Input />
        <FieldError>{errors?.[confirmName]}</FieldError>
      </TextField>
    </>
  );
}
