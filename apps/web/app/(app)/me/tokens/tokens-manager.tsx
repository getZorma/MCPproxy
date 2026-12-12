'use client';

import {
  Button,
  Checkbox,
  CheckboxGroup,
  Description,
  FieldError,
  Input,
  Label,
  Modal,
  Radio,
  RadioGroup,
  TextField,
} from '@heroui/react';
import { Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { useWithCsrf } from '@/components/csrf';
import { SecretReveal } from '@/components/ui/secret-reveal';
import type { ExpiryChoice } from '@/lib/ui/token-time';
import { createTokenAction, revokeTokenAction, rotateTokenAction } from './actions';

export interface ServerChoice {
  id: string;
  name: string;
  slug: string;
}

interface ManagerApi {
  create: () => void;
  rotate: (token: { id: string; name: string }) => void;
  revoke: (token: { id: string; name: string }) => void;
}

const ManagerContext = createContext<ManagerApi | null>(null);

function useManager(): ManagerApi {
  const api = useContext(ManagerContext);
  if (!api) throw new Error('Token buttons must be rendered inside <TokensManager>');
  return api;
}

type CapChoice = 'none' | 'write' | 'read';

const CAP_OPTIONS: { id: CapChoice; label: string; hint: string }[] = [
  {
    id: 'none',
    label: 'No limit',
    hint: 'Everything your grants allow, including destructive tools. Creating it asks you to confirm again.',
  },
  {
    id: 'write',
    label: 'Up to write',
    hint: 'Never destructive tools, whatever your grants allow.',
  },
  { id: 'read', label: 'Read only', hint: 'Only tools that read.' },
];

export function TokensManager({
  servers,
  expiry,
  maxLifetimeDays,
  children,
}: {
  /** Servers the user can use: the choices for "limit to servers". */
  servers: ServerChoice[];
  expiry: ExpiryChoice;
  maxLifetimeDays: number;
  children: ReactNode;
}) {
  const router = useRouter();
  const withCsrf = useWithCsrf();
  // Creating or rotating a token without a risk limit asks for a fresh confirmation.
  const { run, dialog } = useReauthRetry(
    'A token without a risk limit can use destructive tools. Confirm your password and code to continue.',
  );

  const [creating, setCreating] = useState(false);
  const [rotating, setRotating] = useState<{ id: string; name: string } | null>(null);
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);
  const [secret, setSecret] = useState<{ plaintext: string; heading: string } | null>(null);

  const api = useMemo<ManagerApi>(
    () => ({ create: () => setCreating(true), rotate: setRotating, revoke: setRevoking }),
    [],
  );

  const created = useCallback(
    (plaintext: string, heading: string) => {
      setCreating(false);
      setSecret({ plaintext, heading });
      router.refresh();
    },
    [router],
  );

  return (
    <ManagerContext.Provider value={api}>
      {children}

      <CreateTokenDialog
        isOpen={creating}
        onOpenChange={setCreating}
        servers={servers}
        expiry={expiry}
        maxLifetimeDays={maxLifetimeDays}
        submit={(input) => run(() => createTokenAction(withCsrf(input)))}
        onCreated={(plaintext) => created(plaintext, 'Token created')}
      />

      <ConfirmDialog
        isOpen={rotating !== null}
        onOpenChange={(open) => {
          if (!open) setRotating(null);
        }}
        title={`Rotate “${rotating?.name ?? ''}”?`}
        description="A new secret replaces this one, with the same name, servers, limits and expiry date. The old token stops working immediately, so update every client that uses it."
        confirmLabel="Rotate token"
        onConfirm={async () => {
          if (!rotating) return;
          const id = rotating.id;
          const result = await run(() => rotateTokenAction(withCsrf({ id })));
          if (result.ok) created(result.data.plaintext, 'Token rotated');
          else router.refresh();
          return result;
        }}
      />

      <ConfirmDialog
        isOpen={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        variant="danger"
        title={`Revoke “${revoking?.name ?? ''}”?`}
        description="Clients that use this token stop working immediately. This cannot be undone."
        confirmLabel="Revoke token"
        onConfirm={async () => {
          if (!revoking) return;
          const result = await revokeTokenAction(withCsrf({ id: revoking.id }));
          router.refresh();
          return result;
        }}
      />

      <Modal
        isOpen={secret !== null}
        onOpenChange={(open) => {
          if (!open) setSecret(null);
        }}
      >
        <Modal.Backdrop isDismissable={false} isKeyboardDismissDisabled>
          <Modal.Container size="md">
            <Modal.Dialog aria-label={secret?.heading ?? 'Token'}>
              <Modal.Header>
                <Modal.Heading>{secret?.heading}</Modal.Heading>
              </Modal.Header>
              <Modal.Body>
                <div className="p-0.5">
                  {secret ? (
                    <SecretReveal secret={secret.plaintext} onDismiss={() => setSecret(null)} />
                  ) : null}
                </div>
              </Modal.Body>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {dialog}
    </ManagerContext.Provider>
  );
}

export function CreateTokenButton() {
  const { create } = useManager();
  return (
    <Button onPress={create}>
      <Plus className="size-4" aria-hidden />
      Create token
    </Button>
  );
}

/** Row buttons. An expired token can only be revoked: rotating it would revive it. */
export function TokenRowActions({
  id,
  name,
  canRotate = true,
}: {
  id: string;
  name: string;
  canRotate?: boolean;
}) {
  const { rotate, revoke } = useManager();
  return (
    <div className="flex justify-end gap-1">
      {canRotate ? (
        <Button
          size="sm"
          variant="tertiary"
          aria-label={`Rotate token ${name}`}
          onPress={() => rotate({ id, name })}
        >
          Rotate
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="danger-soft"
        aria-label={`Revoke token ${name}`}
        onPress={() => revoke({ id, name })}
      >
        Revoke
      </Button>
    </div>
  );
}

interface CreateInput {
  name: string;
  expiresOn: string | null;
  instanceIds?: string[];
  maxRisk?: 'read' | 'write';
}

function CreateTokenDialog({
  isOpen,
  onOpenChange,
  servers,
  expiry,
  maxLifetimeDays,
  submit,
  onCreated,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  servers: ServerChoice[];
  expiry: ExpiryChoice;
  maxLifetimeDays: number;
  submit: (
    input: CreateInput,
  ) => Promise<
    | { ok: true; data: { plaintext: string } }
    | { ok: false; message: string; fieldErrors?: Record<string, string> }
  >;
  onCreated: (plaintext: string) => void;
}) {
  const [name, setName] = useState('');
  const [expiresOn, setExpiresOn] = useState(expiry.defaultOn);
  const [restrict, setRestrict] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [cap, setCap] = useState<CapChoice>('none');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  function reset() {
    setName('');
    setExpiresOn(expiry.defaultOn);
    setRestrict(false);
    setChosen([]);
    setCap('none');
    setError(null);
    setFieldErrors({});
  }

  function setOpen(open: boolean) {
    if (pending) return;
    if (!open) reset();
    onOpenChange(open);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const local: Record<string, string> = {};
    if (!name.trim()) local.name = 'Enter a name.';
    if (restrict && chosen.length === 0) local.instanceIds = 'Choose at least one server.';
    setFieldErrors(local);
    if (Object.keys(local).length > 0) return;

    setPending(true);
    setError(null);
    try {
      const result = await submit({
        name: name.trim(),
        expiresOn: expiresOn || null,
        ...(restrict && { instanceIds: chosen }),
        ...(cap !== 'none' && { maxRisk: cap }),
      });
      if (!result.ok) {
        setError(result.message);
        setFieldErrors(result.fieldErrors ?? {});
        return;
      }
      const plaintext = result.data.plaintext;
      reset();
      onCreated(plaintext);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal isOpen={isOpen} onOpenChange={setOpen}>
      <Modal.Backdrop>
        <Modal.Container size="md" scroll="inside">
          <Modal.Dialog>
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading>Create token</Modal.Heading>
            </Modal.Header>
            <Modal.Body>
              <form
                id="create-token-form"
                className="space-y-5 p-0.5"
                noValidate
                onSubmit={onSubmit}
              >
                <TextField
                  value={name}
                  onChange={setName}
                  isRequired
                  isInvalid={Boolean(fieldErrors.name)}
                  autoComplete="off"
                >
                  <Label>Name</Label>
                  <Input placeholder="e.g. Claude Code on my laptop" maxLength={128} />
                  <FieldError>{fieldErrors.name}</FieldError>
                </TextField>

                <TextField
                  type="date"
                  value={expiresOn}
                  onChange={setExpiresOn}
                  isInvalid={Boolean(fieldErrors.expiresOn)}
                >
                  <Label>Expires</Label>
                  <Input min={expiry.minOn} max={expiry.maxOn} />
                  <Description>
                    Last day, in UTC. At most {maxLifetimeDays} days from today.
                  </Description>
                  <FieldError>{fieldErrors.expiresOn}</FieldError>
                </TextField>

                <div className="space-y-2">
                  <Checkbox
                    isSelected={restrict}
                    onChange={setRestrict}
                    isDisabled={servers.length === 0}
                  >
                    <Checkbox.Content>
                      <Checkbox.Control>
                        <Checkbox.Indicator />
                      </Checkbox.Control>
                      <span className="text-sm">Only for selected servers</span>
                    </Checkbox.Content>
                  </Checkbox>
                  {restrict ? (
                    <CheckboxGroup
                      aria-label="Servers"
                      value={chosen}
                      onChange={setChosen}
                      isInvalid={Boolean(fieldErrors.instanceIds)}
                      className="ml-6 gap-2"
                    >
                      {servers.map((server) => (
                        <Checkbox key={server.id} value={server.id}>
                          <Checkbox.Content>
                            <Checkbox.Control>
                              <Checkbox.Indicator />
                            </Checkbox.Control>
                            <span className="text-sm">
                              {server.name}{' '}
                              <code className="font-mono text-xs text-muted">{server.slug}</code>
                            </span>
                          </Checkbox.Content>
                        </Checkbox>
                      ))}
                      <FieldError>{fieldErrors.instanceIds}</FieldError>
                    </CheckboxGroup>
                  ) : (
                    <p className="ml-6 text-xs text-muted">
                      {servers.length === 0
                        ? 'You have no server to choose from yet.'
                        : 'Without a selection the token works on every server you can use.'}
                    </p>
                  )}
                </div>

                <RadioGroup
                  aria-label="Risk limit"
                  value={cap}
                  onChange={(value) => setCap(value as CapChoice)}
                  className="gap-2"
                >
                  <Label>Risk limit</Label>
                  {CAP_OPTIONS.map((option) => (
                    <Radio key={option.id} value={option.id}>
                      <Radio.Content>
                        <Radio.Control>
                          <Radio.Indicator />
                        </Radio.Control>
                        <span className="font-medium">{option.label}</span>
                      </Radio.Content>
                      <Description className="ml-6">{option.hint}</Description>
                    </Radio>
                  ))}
                </RadioGroup>

                {error ? (
                  <p role="alert" className="text-sm text-danger">
                    {error}
                  </p>
                ) : null}
              </form>
            </Modal.Body>
            <Modal.Footer>
              <Button variant="tertiary" onPress={() => setOpen(false)} isDisabled={pending}>
                Cancel
              </Button>
              <Button type="submit" form="create-token-form" isPending={pending}>
                Create token
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
