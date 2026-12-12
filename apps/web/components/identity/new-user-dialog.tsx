'use client';

import {
  Button,
  Description,
  FieldError,
  Input,
  Label,
  Modal,
  Radio,
  RadioGroup,
  TextField,
} from '@heroui/react';
import { UserPlus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { createUserAction } from '@/app/(app)/users/actions';
import { useWithCsrf } from '../csrf';
import { InviteLinkPanel } from './invite-link-panel';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';

interface Created {
  id: string;
  username: string;
  invite: { url: string; expiresAt: string } | null;
}

/** "New user": username, optional email, role and kind. Human users get a one-time invite link. */
export function NewUserDialog() {
  const withCsrf = useWithCsrf();
  const { run, dialog } = useReauthRetry('Creating an administrator needs a fresh confirmation.');
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'user' | 'admin'>('user');
  const [kind, setKind] = useState<'human' | 'service'>('human');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<Created | null>(null);

  function reset() {
    setUsername('');
    setEmail('');
    setRole('user');
    setKind('human');
    setError(null);
    setFieldErrors({});
    setCreated(null);
  }

  function onOpenChange(next: boolean) {
    if (pending) return;
    setOpen(next);
    if (!next) reset();
  }

  async function submit() {
    setPending(true);
    setError(null);
    setFieldErrors({});
    try {
      const result = await run(() => createUserAction(withCsrf({ username, email, role, kind })));
      if (!result.ok) {
        setError(result.message);
        setFieldErrors(result.fieldErrors ?? {});
        return;
      }
      setCreated(result.data);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Button onPress={() => setOpen(true)}>
        <UserPlus className="size-4" aria-hidden />
        New user
      </Button>
      <Modal isOpen={open} onOpenChange={onOpenChange}>
        <Modal.Backdrop>
          <Modal.Container size="md">
            <Modal.Dialog aria-label="New user">
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>{created ? 'User created' : 'New user'}</Modal.Heading>
              </Modal.Header>
              {created ? (
                <>
                  <Modal.Body>
                    {created.invite ? (
                      <InviteLinkPanel
                        username={created.username}
                        url={created.invite.url}
                        expiresAt={created.invite.expiresAt}
                      />
                    ) : (
                      <p className="text-sm">
                        The service account <strong>{created.username}</strong> was created. It has
                        no password; give it access with a group or a grant.
                      </p>
                    )}
                  </Modal.Body>
                  <Modal.Footer>
                    <Link
                      href={`/users/${created.id}`}
                      className="text-sm text-accent underline-offset-2 hover:underline"
                    >
                      Open {created.username}
                    </Link>
                    <Button onPress={() => onOpenChange(false)}>Done</Button>
                  </Modal.Footer>
                </>
              ) : (
                <>
                  <Modal.Body>
                    <form
                      id="new-user-form"
                      noValidate
                      className="space-y-4 p-0.5"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void submit();
                      }}
                    >
                      <TextField
                        value={username}
                        onChange={setUsername}
                        isRequired
                        isInvalid={Boolean(fieldErrors.username)}
                        autoComplete="off"
                      >
                        <Label>Username</Label>
                        <Input autoCapitalize="off" spellCheck={false} />
                        <Description>
                          3–64 letters, digits, dots, dashes or underscores.
                        </Description>
                        <FieldError>{fieldErrors.username}</FieldError>
                      </TextField>
                      <TextField
                        type="email"
                        value={email}
                        onChange={setEmail}
                        isInvalid={Boolean(fieldErrors.email)}
                        autoComplete="off"
                      >
                        <Label>Email (optional)</Label>
                        <Input />
                        <FieldError>{fieldErrors.email}</FieldError>
                      </TextField>
                      <RadioGroup
                        aria-label="Kind"
                        value={kind}
                        onChange={(value) => {
                          setKind(value as 'human' | 'service');
                          if (value === 'service') setRole('user');
                        }}
                        className="gap-2"
                      >
                        <Label>Kind</Label>
                        <Radio value="human">
                          <Radio.Content>
                            <Radio.Control>
                              <Radio.Indicator />
                            </Radio.Control>
                            Person
                          </Radio.Content>
                          <Description className="ml-6">
                            Signs in to the dashboard; gets an invite link to set a password.
                          </Description>
                        </Radio>
                        <Radio value="service">
                          <Radio.Content>
                            <Radio.Control>
                              <Radio.Indicator />
                            </Radio.Control>
                            Service account
                          </Radio.Content>
                          <Description className="ml-6">
                            No dashboard sign-in; only holds access and tokens for automation.
                          </Description>
                        </Radio>
                      </RadioGroup>
                      <RadioGroup
                        aria-label="Role"
                        orientation="horizontal"
                        value={role}
                        onChange={(value) => setRole(value as 'user' | 'admin')}
                        className="gap-4"
                      >
                        <Label>Role</Label>
                        <Radio value="user">
                          <Radio.Content>
                            <Radio.Control>
                              <Radio.Indicator />
                            </Radio.Control>
                            User
                          </Radio.Content>
                        </Radio>
                        <Radio value="admin" isDisabled={kind === 'service'}>
                          <Radio.Content>
                            <Radio.Control>
                              <Radio.Indicator />
                            </Radio.Control>
                            Administrator
                          </Radio.Content>
                        </Radio>
                      </RadioGroup>
                      <p className="text-sm text-muted">
                        The administrator role manages this dashboard. It gives no access to MCP
                        servers by itself.
                      </p>
                      {error ? (
                        <p role="alert" className="text-sm text-danger">
                          {error}
                        </p>
                      ) : null}
                    </form>
                  </Modal.Body>
                  <Modal.Footer>
                    <Button
                      variant="tertiary"
                      onPress={() => onOpenChange(false)}
                      isDisabled={pending}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" form="new-user-form" isPending={pending}>
                      Create user
                    </Button>
                  </Modal.Footer>
                </>
              )}
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {dialog}
    </>
  );
}
