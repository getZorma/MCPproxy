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
import { useState, type FormEvent } from 'react';
import { PASSTHROUGH_TOKEN_TEXT } from '@/lib/ui/passthrough';
import { capBlocksPassthrough } from '@/lib/ui/token-reach';
import type { ExpiryChoice } from '@/lib/ui/token-time';

export interface ServerChoice {
  id: string;
  name: string;
  slug: string;
  /** A remote MCP server the gateway only proxies: it needs a token without a risk limit. */
  passthrough?: boolean;
}

type CapChoice = 'none' | 'write' | 'read';

function capOptions(owner: string | undefined): { id: CapChoice; label: string; hint: string }[] {
  const grants = owner ? `the grants of ${owner}` : 'your grants';
  return [
    {
      id: 'none',
      label: 'No limit',
      hint: `Everything ${grants} allow, including destructive tools. Creating it asks you to confirm again.`,
    },
    {
      id: 'write',
      label: 'Up to write',
      hint: `Never destructive tools, whatever ${grants} allow.`,
    },
    { id: 'read', label: 'Read only', hint: 'Only tools that read.' },
  ];
}

export interface CreateTokenInput {
  name: string;
  expiresOn: string | null;
  /** Only offered when `allowNoExpiry` is set (service accounts, if the settings allow it). */
  neverExpires?: boolean;
  instanceIds?: string[];
  maxRisk?: 'read' | 'write';
}

/**
 * The "Create token" form: name, expiry, servers and risk limit. Used for a person's own tokens
 * (`/me/tokens`) and by administrators for service accounts (`owner` set, which changes the
 * wording; `allowNoExpiry` offers "never expires").
 */
export function CreateTokenDialog({
  isOpen,
  onOpenChange,
  servers,
  expiry,
  maxLifetimeDays,
  submit,
  onCreated,
  owner,
  allowNoExpiry = false,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  servers: ServerChoice[];
  expiry: ExpiryChoice;
  maxLifetimeDays: number;
  submit: (
    input: CreateTokenInput,
  ) => Promise<
    | { ok: true; data: { plaintext: string } }
    | { ok: false; message: string; fieldErrors?: Record<string, string> }
  >;
  onCreated: (plaintext: string) => void;
  /** Username of the service account the token is for; unset for the signed-in user's own. */
  owner?: string;
  allowNoExpiry?: boolean;
}) {
  const [name, setName] = useState('');
  const [expiresOn, setExpiresOn] = useState(expiry.defaultOn);
  const [neverExpires, setNeverExpires] = useState(false);
  const [restrict, setRestrict] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [cap, setCap] = useState<CapChoice>('none');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  // A risk limit below destructive locks passed-through servers out: say which ones.
  const hasPassthrough = servers.some((server) => server.passthrough);
  const blockedBy = capBlocksPassthrough(cap === 'none' ? null : cap)
    ? servers.filter((s) => s.passthrough && (!restrict || chosen.includes(s.id)))
    : [];

  function reset() {
    setName('');
    setExpiresOn(expiry.defaultOn);
    setNeverExpires(false);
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
        expiresOn: neverExpires ? null : expiresOn || null,
        ...(neverExpires && { neverExpires: true }),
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
              <Modal.Heading>{owner ? `Create token for ${owner}` : 'Create token'}</Modal.Heading>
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
                  <Input
                    placeholder={
                      owner ? 'e.g. Nightly backup job' : 'e.g. Claude Code on my laptop'
                    }
                    maxLength={128}
                  />
                  <FieldError>{fieldErrors.name}</FieldError>
                </TextField>

                <TextField
                  type="date"
                  value={expiresOn}
                  onChange={setExpiresOn}
                  isDisabled={neverExpires}
                  isInvalid={Boolean(fieldErrors.expiresOn)}
                >
                  <Label>Expires</Label>
                  <Input min={expiry.minOn} max={expiry.maxOn} />
                  <Description>
                    Last day, in UTC. At most {maxLifetimeDays} days from today.
                  </Description>
                  <FieldError>{fieldErrors.expiresOn}</FieldError>
                </TextField>

                {allowNoExpiry ? (
                  <Checkbox isSelected={neverExpires} onChange={setNeverExpires}>
                    <Checkbox.Content>
                      <Checkbox.Control>
                        <Checkbox.Indicator />
                      </Checkbox.Control>
                      <span className="text-sm">Never expires</span>
                    </Checkbox.Content>
                    <Description className="ml-6">
                      Allowed for service accounts by the settings. Revoke it when it is no longer
                      needed.
                    </Description>
                  </Checkbox>
                ) : null}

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
                              {server.passthrough ? (
                                <span className="ml-1.5 rounded-full bg-default px-2 py-0.5 text-xs text-muted">
                                  Passed through
                                </span>
                              ) : null}
                            </span>
                          </Checkbox.Content>
                        </Checkbox>
                      ))}
                      <FieldError>{fieldErrors.instanceIds}</FieldError>
                    </CheckboxGroup>
                  ) : (
                    <p className="ml-6 text-xs text-muted">
                      {servers.length === 0
                        ? owner
                          ? 'There is no server to choose from yet.'
                          : 'You have no server to choose from yet.'
                        : owner
                          ? `Without a selection the token works on every server ${owner} can use.`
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
                  {capOptions(owner).map((option) => (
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

                {hasPassthrough ? (
                  <p className="text-xs text-muted" data-testid="passthrough-cap-hint">
                    {PASSTHROUGH_TOKEN_TEXT}
                  </p>
                ) : null}
                {blockedBy.length > 0 ? (
                  <p role="status" className="text-sm text-warning" data-testid="cap-blocks">
                    With this limit the token cannot use {blockedBy.map((s) => s.name).join(', ')}.
                  </p>
                ) : null}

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
