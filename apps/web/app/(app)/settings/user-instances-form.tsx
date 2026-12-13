'use client';

import { Alert, Button, Checkbox, Description } from '@heroui/react';
import { inputVariants } from '@heroui/styles';
import { Check } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { useWithCsrf } from '@/components/csrf';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { cn } from '@/components/ui/cn';
import { saveUserInstanceSettings } from './user-instances-actions';
import type { PerUserRange, UserInstancesFormInput } from './user-instances-form-types';

type FieldName = keyof UserInstancesFormInput;

/**
 * Whether people may create MCP servers of their own, how many, and whether those servers may
 * point at private addresses. Allowing private targets asks for a fresh confirmation (the
 * settings service decides and answers `reauth_required`).
 */
export function UserInstancesForm({
  initial,
  range,
}: {
  initial: UserInstancesFormInput;
  range: PerUserRange;
}) {
  const router = useRouter();
  const withCsrf = useWithCsrf();
  const limitId = useId();
  const [values, setValues] = useState<UserInstancesFormInput>(initial);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const { run, dialog } = useReauthRetry(
    'Letting user-owned servers reach private addresses needs a fresh confirmation of your password and code.',
  );

  function update(name: FieldName, value: string) {
    setValues((prev) => ({ ...prev, [name]: value }));
    setErrors((prev) => ({ ...prev, [name]: undefined }));
  }

  async function submit() {
    setPending(true);
    setFormError(null);
    setSaved(null);
    try {
      const result = await run(() => saveUserInstanceSettings(withCsrf(values)));
      if (result.ok) {
        setErrors({});
        const count = result.data.changed.length;
        setSaved(
          count === 0 ? 'Nothing to change.' : `Saved ${count} setting${count === 1 ? '' : 's'}.`,
        );
        router.refresh();
      } else {
        setErrors(result.fieldErrors ?? {});
        if (!result.fieldErrors || Object.keys(result.fieldErrors).length === 0) {
          setFormError(result.message);
        }
      }
    } catch {
      setFormError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  const enabled = values.enabled === 'true';
  const privateTargets = values.allowPrivateTargets === 'true';

  return (
    <>
      <form
        className="flex flex-col gap-5"
        noValidate
        aria-label="User-owned servers"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {formError ? (
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{formError}</Alert.Title>
            </Alert.Content>
          </Alert>
        ) : null}

        <Toggle
          name="enabled"
          label="Let users create their own servers"
          help="Every person can then add MCP servers under My servers. Only the owner can see, use or change such a server; administrators cannot. Turning it off stops new servers from being created; existing ones keep working until their owners delete them."
          selected={enabled}
          error={errors.enabled}
          onChange={(selected) => update('enabled', selected ? 'true' : 'false')}
        />

        <div className="flex flex-col gap-1.5">
          <label htmlFor={limitId} className="text-sm font-medium text-foreground">
            Servers per user
          </label>
          <div className="flex items-center gap-2">
            <input
              id={limitId}
              name="maxPerUser"
              type="number"
              inputMode="numeric"
              min={range.min}
              max={range.max}
              step={1}
              value={values.maxPerUser}
              onChange={(event) => update('maxPerUser', event.target.value)}
              aria-invalid={Boolean(errors.maxPerUser)}
              aria-describedby={cn(`${limitId}-help`, errors.maxPerUser && `${limitId}-error`)}
              data-invalid={errors.maxPerUser ? 'true' : undefined}
              className={cn(inputVariants({}), 'h-9 w-32 py-0 tabular-nums')}
            />
            <span className="text-sm text-muted">servers</span>
          </div>
          <p id={`${limitId}-help`} className="text-xs text-muted">
            How many servers one person may own, deleted ones not counted. Lowering it keeps
            existing servers but blocks new ones above the limit. Allowed: {range.min}–{range.max}.
          </p>
          {errors.maxPerUser ? (
            <p id={`${limitId}-error`} className="text-xs text-danger">
              {errors.maxPerUser}
            </p>
          ) : null}
        </div>

        <Toggle
          name="allowPrivateTargets"
          label="Allow private network targets for user-owned servers"
          help="Off by default: a user-owned server may only connect to public addresses, never to loopback, private (RFC 1918, unique local) or link-local addresses. Turning it on lets any user reach systems inside your network through the gateway and asks you to confirm again."
          selected={privateTargets}
          error={errors.allowPrivateTargets}
          onChange={(selected) => update('allowPrivateTargets', selected ? 'true' : 'false')}
        />
        {privateTargets && initial.allowPrivateTargets !== 'true' ? (
          <p role="status" className="ml-6 text-xs text-warning">
            Users will be able to point their servers at hosts on your internal network, including
            the gateway host itself.
          </p>
        ) : null}

        <div className="flex items-center gap-3">
          <Button type="submit" isPending={pending}>
            Save user server settings
          </Button>
          {saved ? (
            <span role="status" className="inline-flex items-center gap-1 text-sm text-success">
              <Check className="size-4" aria-hidden /> {saved}
            </span>
          ) : null}
        </div>
      </form>

      {dialog}
    </>
  );
}

function Toggle({
  name,
  label,
  help,
  selected,
  error,
  onChange,
}: {
  name: FieldName;
  label: string;
  help: string;
  selected: boolean;
  error: string | undefined;
  onChange: (selected: boolean) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <Checkbox name={name} isSelected={selected} onChange={onChange}>
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          <span className="text-sm font-medium text-foreground">{label}</span>
        </Checkbox.Content>
        <Description className="ml-6 text-xs">{help}</Description>
      </Checkbox>
      {error ? <p className="ml-6 text-xs text-danger">{error}</p> : null}
    </div>
  );
}
