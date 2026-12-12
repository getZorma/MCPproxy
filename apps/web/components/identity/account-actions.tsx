'use client';

import { Button, Input, Label, Modal, TextField } from '@heroui/react';
import { KeyRound, ShieldOff, UserCog, UserX } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import {
  deleteUserAction,
  newInviteAction,
  resetTwoFactorAction,
  setRoleAction,
  setStatusAction,
  updateEmailAction,
} from '@/app/(app)/users/actions';
import type { ActionResult } from '@/lib/actions/action';
import { friendlyFailure, friendlyResult } from '@/lib/ui/identity';
import { useWithCsrf } from '../csrf';
import { ConfirmDialog } from '../dialogs/confirm-dialog';
import { InviteLinkPanel } from './invite-link-panel';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';

export interface AccountUser {
  id: string;
  username: string;
  email: string | null;
  role: 'admin' | 'user';
  status: 'active' | 'disabled';
  kind: 'human' | 'service';
  totpEnrolled: boolean;
}

/** Email field with its own save button. */
export function EmailForm({ user }: { user: AccountUser }) {
  const withCsrf = useWithCsrf();
  const [email, setEmail] = useState(user.email ?? '');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    setPending(true);
    setMessage(null);
    try {
      const result = await updateEmailAction(withCsrf({ id: user.id, email }));
      setMessage(result.ok ? { ok: true, text: 'Saved.' } : { ok: false, text: result.message });
    } catch {
      setMessage({ ok: false, text: 'Something went wrong. Please try again.' });
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      className="flex flex-wrap items-end gap-3"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <TextField
        type="email"
        value={email}
        onChange={setEmail}
        autoComplete="off"
        className="min-w-64 flex-1 sm:max-w-sm"
      >
        <Label>Email</Label>
        <Input placeholder="Not set" />
      </TextField>
      <Button
        type="submit"
        variant="secondary"
        isPending={pending}
        isDisabled={email === (user.email ?? '')}
      >
        Save email
      </Button>
      {message ? (
        <p
          role={message.ok ? 'status' : 'alert'}
          className={message.ok ? 'text-sm text-success' : 'text-sm text-danger'}
        >
          {message.text}
        </p>
      ) : null}
    </form>
  );
}

function ActionRow({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-sm text-muted">{description}</p>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** Role, enable/disable, invite link and two-factor reset of one user. */
export function AccountActions({ user, isSelf }: { user: AccountUser; isSelf: boolean }) {
  const withCsrf = useWithCsrf();
  const { run, dialog } = useReauthRetry('This change needs a fresh confirmation.');
  const [roleOpen, setRoleOpen] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [invite, setInvite] = useState<{ url: string; expiresAt: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const human = user.kind === 'human';
  const nextRole = user.role === 'admin' ? 'user' : 'admin';

  async function quick(call: () => Promise<ActionResult<unknown>>, done?: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = friendlyResult(await run(call));
      if (!result.ok) setError(result.message);
      else if (done) setNotice(done);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function newInvite() {
    setBusy(true);
    setError(null);
    try {
      const result = await newInviteAction(withCsrf({ id: user.id }));
      if (!result.ok) setError(friendlyFailure(result.message));
      else setInvite(result.data);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="divide-y divide-separator">
        <ActionRow
          title="Role"
          description={
            user.role === 'admin'
              ? 'Administrator: manages this dashboard. Gives no MCP access by itself.'
              : 'User: no dashboard administration.'
          }
        >
          {user.kind === 'service' && user.role === 'user' ? (
            <span className="text-sm text-muted">Service accounts cannot be administrators</span>
          ) : (
            <Button variant="secondary" onPress={() => setRoleOpen(true)} isDisabled={busy}>
              <UserCog className="size-4" aria-hidden />
              {user.role === 'admin' ? 'Make regular user' : 'Make administrator'}
            </Button>
          )}
        </ActionRow>

        <ActionRow
          title={user.status === 'active' ? 'Disable account' : 'Enable account'}
          description={
            user.status === 'active'
              ? 'A disabled account cannot sign in or use MCP tokens. Sessions end immediately.'
              : 'The account is disabled. Enabling restores sign-in and token access.'
          }
        >
          {user.status === 'active' ? (
            <Button variant="secondary" onPress={() => setDisableOpen(true)} isDisabled={busy}>
              <UserX className="size-4" aria-hidden />
              Disable
            </Button>
          ) : (
            <Button
              variant="secondary"
              isDisabled={busy}
              onPress={() =>
                void quick(
                  () => setStatusAction(withCsrf({ id: user.id, status: 'active' })),
                  'Account enabled.',
                )
              }
            >
              Enable
            </Button>
          )}
        </ActionRow>

        {human ? (
          <>
            <ActionRow
              title="Password"
              description="Creates a new invite link. The old password stays valid until the link is used; any earlier link stops working."
            >
              <Button
                variant="secondary"
                onPress={() => void newInvite()}
                isDisabled={busy || user.status !== 'active'}
              >
                <KeyRound className="size-4" aria-hidden />
                New invite link
              </Button>
            </ActionRow>
            <ActionRow
              title="Two-factor authentication"
              description={
                user.totpEnrolled
                  ? 'Removes the authenticator and recovery codes, ends all sessions. The user enrolls again at the next sign-in.'
                  : 'Not enrolled yet. The user enrolls at the next sign-in.'
              }
            >
              <Button
                variant="secondary"
                onPress={() => setResetOpen(true)}
                isDisabled={busy || !user.totpEnrolled}
              >
                <ShieldOff className="size-4" aria-hidden />
                Reset two-factor
              </Button>
            </ActionRow>
          </>
        ) : null}
      </div>

      {notice ? (
        <p role="status" className="mt-3 text-sm text-success">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <ConfirmDialog
        isOpen={roleOpen}
        onOpenChange={setRoleOpen}
        title={
          nextRole === 'admin'
            ? `Make ${user.username} an administrator?`
            : `Make ${user.username} a regular user?`
        }
        description={
          nextRole === 'admin'
            ? 'Administrators manage users, groups, servers and settings. The role gives no MCP access by itself. You will be asked to confirm your identity.'
            : `${user.username} loses access to the administration and their dashboard sessions end.${isSelf ? ' This is your own account.' : ''}`
        }
        confirmLabel={nextRole === 'admin' ? 'Make administrator' : 'Make regular user'}
        variant={nextRole === 'admin' ? 'default' : 'danger'}
        onConfirm={() =>
          run(() => setRoleAction(withCsrf({ id: user.id, role: nextRole }))).then(friendlyResult)
        }
      />
      <ConfirmDialog
        isOpen={disableOpen}
        onOpenChange={setDisableOpen}
        title={`Disable ${user.username}?`}
        description={
          <>
            Sessions end immediately and the account cannot sign in or call MCP servers until it is
            enabled again.
            {isSelf ? ' This is your own account.' : ''}
          </>
        }
        confirmLabel="Disable account"
        variant="danger"
        onConfirm={() =>
          run(() => setStatusAction(withCsrf({ id: user.id, status: 'disabled' }))).then(
            friendlyResult,
          )
        }
      />
      <ConfirmDialog
        isOpen={resetOpen}
        onOpenChange={setResetOpen}
        title={`Reset two-factor for ${user.username}?`}
        description="The authenticator and all recovery codes are removed and every session of the user ends. They must enroll a new authenticator at the next sign-in. You will be asked to confirm your identity."
        confirmLabel="Reset two-factor"
        variant="danger"
        onConfirm={() =>
          run(() => resetTwoFactorAction(withCsrf({ id: user.id }))).then(friendlyResult)
        }
      />

      <Modal isOpen={invite !== null} onOpenChange={(open) => !open && setInvite(null)}>
        <Modal.Backdrop>
          <Modal.Container size="md">
            <Modal.Dialog aria-label="Invite link">
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>New invite link</Modal.Heading>
              </Modal.Header>
              <Modal.Body>
                {invite ? (
                  <InviteLinkPanel
                    username={user.username}
                    url={invite.url}
                    expiresAt={invite.expiresAt}
                  />
                ) : null}
              </Modal.Body>
              <Modal.Footer>
                <Button onPress={() => setInvite(null)}>Done</Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {dialog}
    </>
  );
}

/** Typed-name confirmation, then re-authentication, then deletion of the account and its grants. */
export function DeleteUser({ user, isSelf }: { user: AccountUser; isSelf: boolean }) {
  const withCsrf = useWithCsrf();
  const router = useRouter();
  const { run, dialog } = useReauthRetry('Deleting a user needs a fresh confirmation.');
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <p className="text-sm text-muted">
          Deletes the account together with its tokens, sessions, group memberships and direct
          grants. This cannot be undone. To keep the history, disable the account instead.
        </p>
        <Button variant="danger" className="shrink-0" onPress={() => setOpen(true)}>
          Delete user
        </Button>
      </div>
      <ConfirmDialog
        isOpen={open}
        onOpenChange={setOpen}
        title={`Delete ${user.username}?`}
        description={
          <>
            All tokens, sessions, group memberships and direct grants of {user.username} are
            removed. Audit entries stay. You will be asked to confirm your identity.
            {isSelf ? ' This is your own account.' : ''}
          </>
        }
        confirmLabel="Delete user"
        variant="danger"
        confirmText={user.username}
        onConfirm={async () => {
          const result = friendlyResult(
            await run(() => deleteUserAction(withCsrf({ id: user.id }))),
          );
          if (result.ok) router.push('/users');
          return result;
        }}
      />
      {dialog}
    </>
  );
}
