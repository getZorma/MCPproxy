'use client';

import {
  Alert,
  Button,
  Description,
  FieldError,
  Form,
  Input,
  Label,
  Switch,
  TextArea,
  TextField,
} from '@heroui/react';
import { inputVariants } from '@heroui/styles';
import { Check, KeyRound } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import type { ActionResult } from '@/lib/actions/action';
import {
  initialValues,
  toPayload,
  validateValues,
  type FieldErrors,
  type FieldSpec,
  type FieldValue,
  type FieldValues,
  type FormPayload,
} from '@/lib/ui/schema-form';
import { cn } from '../ui/cn';

export interface SchemaFormProps {
  fields: FieldSpec[];
  /** Stored non-secret values when editing. Secrets are never passed in. */
  initial?: Record<string, unknown>;
  /** Names of secret fields that already have a stored value; they render as "Set · Replace". */
  secretsSet?: string[];
  /**
   * Called with typed values after client-side validation. Pass a Server Action (or a client
   * function wrapping one); validation failures come back as `fieldErrors` keyed by field name.
   */
  onSubmit: (payload: FormPayload) => Promise<ActionResult<unknown>>;
  onSuccess?: () => void;
  submitLabel?: string;
  /** Extra form content rendered after the fields, e.g. a `ConnectionSecurityFieldset`. */
  children?: ReactNode;
  /** Errors owned by the parent (for fields rendered in `children`); shown as a summary. */
  formError?: string | null;
  className?: string;
}

/** Renders and validates a form from a serialisable field list. */
export function SchemaForm({
  fields,
  initial,
  secretsSet = [],
  onSubmit,
  onSuccess,
  submitLabel = 'Save',
  children,
  formError,
  className,
}: SchemaFormProps) {
  const [values, setValues] = useState<FieldValues>(() => initialValues(fields, initial));
  const [replacing, setReplacing] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<FieldErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);

  // A stored secret that the user is not replacing counts as "kept".
  const effectiveSecretsSet = secretsSet.filter((name) => !replacing.has(name));

  function setValue(name: string, value: FieldValue) {
    setValues((prev) => ({ ...prev, [name]: value }));
    setSaved(false);
    if (errors[name]) setErrors(({ [name]: _removed, ...rest }) => rest);
  }

  async function submit() {
    setSaved(false);
    // Fields whose stored secret is being kept are exempt from "required".
    const found = validateValues(fields, values, { secretsSet: effectiveSecretsSet });
    setErrors(found);
    setServerError(null);
    if (Object.keys(found).length > 0) return;

    setPending(true);
    try {
      const result = await onSubmit(toPayload(fields, values));
      if (!result.ok) {
        setErrors(result.fieldErrors ?? {});
        setServerError(result.message);
        return;
      }
      setSaved(true);
      // Never keep typed secrets around after they were sent.
      setValues((prev) => {
        const next = { ...prev };
        for (const f of fields) if (f.secret && f.kind !== 'boolean') next[f.name] = '';
        return next;
      });
      setReplacing(new Set());
      onSuccess?.();
    } catch {
      setServerError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Form
      className={cn('flex flex-col gap-5', className)}
      validationBehavior="aria"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {serverError || formError ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{serverError ?? formError}</Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}

      {fields.map((field) => (
        <FieldControl
          key={field.name}
          field={field}
          value={values[field.name] ?? ''}
          error={errors[field.name]}
          secretIsSet={secretsSet.includes(field.name)}
          replacing={replacing.has(field.name)}
          onReplace={(on) => {
            setReplacing((prev) => {
              const next = new Set(prev);
              if (on) next.add(field.name);
              else next.delete(field.name);
              return next;
            });
            if (!on) setValue(field.name, '');
          }}
          onChange={(value) => setValue(field.name, value)}
        />
      ))}

      {children}

      <div className="flex items-center gap-3">
        <Button type="submit" isPending={pending}>
          {submitLabel}
        </Button>
        {saved ? (
          <span role="status" className="inline-flex items-center gap-1 text-sm text-success">
            <Check className="size-4" aria-hidden /> Saved
          </span>
        ) : null}
      </div>
    </Form>
  );
}

interface FieldControlProps {
  field: FieldSpec;
  value: FieldValue;
  error: string | undefined;
  secretIsSet: boolean;
  replacing: boolean;
  onReplace: (on: boolean) => void;
  onChange: (value: FieldValue) => void;
}

function FieldControl({
  field,
  value,
  error,
  secretIsSet,
  replacing,
  onReplace,
  onChange,
}: FieldControlProps) {
  const selectId = useId();

  if (field.kind === 'boolean') {
    return (
      <Switch isSelected={value === true} onChange={onChange} name={field.name}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          {field.label}
        </Switch.Content>
        {field.description ? <Description>{field.description}</Description> : null}
      </Switch>
    );
  }

  // Write-only secret that is already stored: show its state instead of an input.
  if (field.secret && secretIsSet && !replacing) {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-foreground">{field.label}</span>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background-secondary px-3 py-2">
          <span className="inline-flex items-center gap-2 text-sm text-foreground">
            <KeyRound className="size-4 text-muted" aria-hidden />
            Set
            <span aria-hidden className="text-muted">
              ·
            </span>
            <span className="text-muted">hidden</span>
          </span>
          <Button size="sm" variant="secondary" onPress={() => onReplace(true)}>
            Replace
            <span className="sr-only"> {field.label}</span>
          </Button>
        </div>
        {field.description ? <p className="text-xs text-muted">{field.description}</p> : null}
      </div>
    );
  }

  if (field.kind === 'enum') {
    const errorId = `${selectId}-error`;
    return (
      <div className="flex flex-col gap-1.5">
        <label htmlFor={selectId} className="text-sm font-medium text-foreground">
          {field.label}
          {field.required ? <span className="text-danger"> *</span> : null}
        </label>
        <select
          id={selectId}
          name={field.name}
          value={String(value)}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          data-invalid={error ? 'true' : undefined}
          className={cn(inputVariants({}), 'h-9 w-full py-0')}
        >
          {field.required ? null : <option value="">—</option>}
          {field.options?.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {field.description ? <p className="text-xs text-muted">{field.description}</p> : null}
        {error ? (
          <p id={errorId} className="text-xs text-danger">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  if (field.multiline) {
    return (
      <TextField
        name={field.name}
        value={String(value)}
        onChange={onChange}
        isInvalid={Boolean(error)}
        isRequired={field.required && !(field.secret && secretIsSet)}
      >
        <Label>{field.label}</Label>
        <TextArea
          rows={field.secret ? 6 : 5}
          placeholder={field.placeholder}
          spellCheck={false}
          autoComplete="off"
          className="font-mono text-xs"
        />
        {field.description ? <p className="text-xs text-muted">{field.description}</p> : null}
        <FieldError>{error}</FieldError>
        {field.secret && secretIsSet ? (
          <div>
            <Button size="sm" variant="tertiary" onPress={() => onReplace(false)}>
              Keep the current value
            </Button>
          </div>
        ) : null}
      </TextField>
    );
  }

  const type = field.secret
    ? 'password'
    : field.kind === 'number'
      ? 'number'
      : field.kind === 'url'
        ? 'url'
        : 'text';
  return (
    <TextField
      name={field.name}
      value={String(value)}
      onChange={onChange}
      isInvalid={Boolean(error)}
      isRequired={field.required && !(field.secret && secretIsSet)}
      type={type}
      autoComplete={field.secret ? 'off' : undefined}
    >
      <Label>{field.label}</Label>
      <Input
        placeholder={field.placeholder}
        inputMode={field.kind === 'number' ? 'decimal' : field.kind === 'url' ? 'url' : undefined}
        spellCheck={false}
      />
      {field.description ? <p className="text-xs text-muted">{field.description}</p> : null}
      <FieldError>{error}</FieldError>
      {field.secret && secretIsSet ? (
        <div>
          <Button size="sm" variant="tertiary" onPress={() => onReplace(false)}>
            Keep the current value
          </Button>
        </div>
      ) : null}
    </TextField>
  );
}
