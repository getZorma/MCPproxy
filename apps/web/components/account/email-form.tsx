'use client';

import { Button, FieldError, Form, Input, Label, TextField } from '@heroui/react';
import { Check } from 'lucide-react';
import { useState } from 'react';
import { updateEmailAction } from '@/app/(app)/me/profile/actions';
import { useWithCsrf } from '../csrf';

export function EmailForm({ initial }: { initial: string | null }) {
  const withCsrf = useWithCsrf();
  const [email, setEmail] = useState(initial ?? '');
  const [saved, setSaved] = useState(initial ?? '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);

  async function submit() {
    setPending(true);
    setError(null);
    setJustSaved(false);
    try {
      const result = await updateEmailAction(withCsrf({ email }));
      if (result.ok) {
        const next = result.data.email ?? '';
        setSaved(next);
        setEmail(next);
        setJustSaved(true);
      } else {
        setError(result.fieldErrors?.email ?? result.message);
      }
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Form
      className="flex max-w-sm flex-col gap-3"
      validationBehavior="aria"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <TextField
        type="email"
        value={email}
        onChange={(value) => {
          setEmail(value);
          setJustSaved(false);
        }}
        autoComplete="email"
        isInvalid={error !== null}
      >
        <Label>Email address</Label>
        <Input placeholder="you@example.org" />
        <FieldError>{error}</FieldError>
      </TextField>
      <div className="flex items-center gap-3">
        <Button type="submit" isPending={pending} isDisabled={email.trim() === saved}>
          Save
        </Button>
        <span role="status" className="flex items-center gap-1 text-sm text-success">
          {justSaved ? (
            <>
              <Check className="size-4" aria-hidden /> Saved
            </>
          ) : null}
        </span>
      </div>
    </Form>
  );
}
