'use client';

import { Alert, Button, Checkbox, Description } from '@heroui/react';
import { inputVariants } from '@heroui/styles';
import { Check } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { useWithCsrf } from '@/components/csrf';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { cn } from '@/components/ui/cn';
import {
  SETTING_FIELDS,
  SETTING_TOGGLES,
  type SettingField,
  type SettingFieldName,
  type SettingsFormInput,
} from '@/lib/ui/settings-fields';
import { saveSettings } from './actions';

/** Editable settings with an explanation and the validation message under each field. */
export function SettingsForm({ initial }: { initial: SettingsFormInput }) {
  const router = useRouter();
  const withCsrf = useWithCsrf();
  const [values, setValues] = useState<SettingsFormInput>(initial);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const { run, dialog } = useReauthRetry(
    'Changing these settings needs a fresh confirmation of your password and code.',
  );

  async function submit() {
    setPending(true);
    setFormError(null);
    setSaved(null);
    try {
      const result = await run(() => saveSettings(withCsrf(values)));
      if (result.ok) {
        setErrors({});
        setSaved(
          result.data.changed.length === 0
            ? 'Nothing to change.'
            : `Saved ${result.data.changed.length} setting${result.data.changed.length === 1 ? '' : 's'}.`,
        );
        router.refresh();
      } else {
        setErrors(result.fieldErrors ?? {});
        // Messages for single fields are shown there; the rest goes into the summary.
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

  return (
    <>
      <form
        className="flex flex-col gap-5"
        noValidate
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

        <div className="grid gap-5 lg:grid-cols-2">
          {SETTING_FIELDS.map((field) => (
            <NumberField
              key={field.name}
              field={field}
              value={values[field.name]}
              initial={initial[field.name]}
              error={errors[field.name]}
              onChange={(value) => {
                setValues((prev) => ({ ...prev, [field.name as SettingFieldName]: value }));
                setErrors((prev) => ({ ...prev, [field.name]: undefined }));
              }}
            />
          ))}
        </div>

        {SETTING_TOGGLES.map((toggle) => (
          <div key={toggle.name} className="flex flex-col gap-1">
            <Checkbox
              name={toggle.name}
              isSelected={values[toggle.name] === 'true'}
              onChange={(selected) => {
                setValues((prev) => ({ ...prev, [toggle.name]: selected ? 'true' : 'false' }));
                setErrors((prev) => ({ ...prev, [toggle.name]: undefined }));
              }}
            >
              <Checkbox.Content>
                <Checkbox.Control>
                  <Checkbox.Indicator />
                </Checkbox.Control>
                <span className="text-sm font-medium text-foreground">{toggle.label}</span>
              </Checkbox.Content>
              <Description className="ml-6 text-xs">{toggle.help}</Description>
            </Checkbox>
            {errors[toggle.name] ? (
              <p className="ml-6 text-xs text-danger">{errors[toggle.name]}</p>
            ) : null}
          </div>
        ))}

        <div className="flex items-center gap-3">
          <Button type="submit" isPending={pending}>
            Save settings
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

function NumberField({
  field,
  value,
  initial,
  error,
  onChange,
}: {
  field: SettingField;
  value: string;
  initial: string;
  error: string | undefined;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const lowersRetention =
    field.name === 'auditRetentionDays' &&
    /^\d+$/.test(value) &&
    /^\d+$/.test(initial) &&
    Number(value) < Number(initial);

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-foreground">
        {field.label}
      </label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          name={field.name}
          type="number"
          inputMode="numeric"
          min={field.min}
          max={field.max}
          step={1}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={Boolean(error)}
          aria-describedby={cn(helpId, error && errorId)}
          data-invalid={error ? 'true' : undefined}
          className={cn(inputVariants({}), 'h-9 w-32 py-0 tabular-nums')}
        />
        <span className="text-sm text-muted">{field.unit}</span>
      </div>
      <p id={helpId} className="text-xs text-muted">
        {field.help} Allowed: {field.min}–{field.max}.
      </p>
      {lowersRetention ? (
        <p role="status" className="text-xs text-warning">
          Audit rows older than {value} days will be deleted permanently by the next daily purge.
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="text-xs text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
