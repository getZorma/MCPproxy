'use client';

import {
  Alert,
  Button,
  Description,
  FieldError,
  Form,
  Input,
  Label,
  TextField,
} from '@heroui/react';
import { useState } from 'react';
import { changePasswordAction } from '@/app/(app)/me/security/actions';
import { useWithCsrf } from '../csrf';

export function ChangePasswordForm() {
  const withCsrf = useWithCsrf();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [done, setDone] = useState<number | null>(null);

  async function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const value = (name: string) => String(data.get(name) ?? '');
    setPending(true);
    setError(null);
    setErrors({});
    setDone(null);
    try {
      const result = await changePasswordAction(
        withCsrf({
          currentPassword: value('currentPassword'),
          newPassword: value('newPassword'),
          confirm: value('confirm'),
        }),
      );
      if (result.ok) {
        form.reset();
        setDone(result.data.signedOutSessions);
      } else {
        setErrors(result.fieldErrors ?? {});
        // Field messages say it better than the generic "Some fields are invalid".
        setError(result.fieldErrors ? null : result.message);
      }
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Form
      className="flex max-w-sm flex-col gap-4"
      validationBehavior="aria"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(event.currentTarget);
      }}
    >
      {error ? (
        <Alert status="danger" role="alert">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{error}</Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}
      {done !== null ? (
        <Alert status="success" role="status">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>Password changed</Alert.Title>
            <Alert.Description>
              {done === 0
                ? 'You had no other sessions.'
                : `${done} other session${done === 1 ? ' was' : 's were'} signed out.`}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      <TextField
        name="currentPassword"
        type="password"
        autoComplete="current-password"
        isRequired
        isInvalid={Boolean(errors.currentPassword)}
      >
        <Label>Current password</Label>
        <Input />
        <FieldError>{errors.currentPassword}</FieldError>
      </TextField>
      <TextField
        name="newPassword"
        type="password"
        autoComplete="new-password"
        isRequired
        isInvalid={Boolean(errors.newPassword)}
      >
        <Label>New password</Label>
        <Input />
        <Description>At least 12 characters. Your other sessions will be signed out.</Description>
        <FieldError>{errors.newPassword}</FieldError>
      </TextField>
      <TextField
        name="confirm"
        type="password"
        autoComplete="new-password"
        isRequired
        isInvalid={Boolean(errors.confirm)}
      >
        <Label>Repeat new password</Label>
        <Input />
        <FieldError>{errors.confirm}</FieldError>
      </TextField>
      <div>
        <Button type="submit" isPending={pending}>
          Change password
        </Button>
      </div>
    </Form>
  );
}
