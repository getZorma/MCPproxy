'use client';

import { Button, FieldError, Input, Label, Modal, TextArea, TextField } from '@heroui/react';
import { Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  createGroupAction,
  deleteGroupAction,
  updateGroupAction,
} from '@/app/(app)/groups/actions';
import { useWithCsrf } from '../csrf';
import { ConfirmDialog } from '../dialogs/confirm-dialog';

/** "New group" on the groups list. */
export function NewGroupDialog() {
  const withCsrf = useWithCsrf();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  function onOpenChange(next: boolean) {
    if (pending) return;
    setOpen(next);
    if (!next) {
      setName('');
      setDescription('');
      setError(null);
      setFieldErrors({});
    }
  }

  async function submit() {
    setPending(true);
    setError(null);
    setFieldErrors({});
    try {
      const result = await createGroupAction(withCsrf({ name, description }));
      if (!result.ok) {
        setError(result.message);
        setFieldErrors(result.fieldErrors ?? {});
        return;
      }
      setPending(false);
      onOpenChange(false);
      router.push(`/groups/${result.data.id}`);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Button onPress={() => setOpen(true)}>
        <Plus className="size-4" aria-hidden />
        New group
      </Button>
      <Modal isOpen={open} onOpenChange={onOpenChange}>
        <Modal.Backdrop>
          <Modal.Container size="md">
            <Modal.Dialog aria-label="New group">
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>New group</Modal.Heading>
              </Modal.Header>
              <Modal.Body>
                <form
                  id="new-group-form"
                  noValidate
                  className="space-y-4 p-0.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                  }}
                >
                  <TextField
                    value={name}
                    onChange={setName}
                    isRequired
                    isInvalid={Boolean(fieldErrors.name)}
                    autoComplete="off"
                  >
                    <Label>Name</Label>
                    <Input />
                    <FieldError>{fieldErrors.name}</FieldError>
                  </TextField>
                  <TextField
                    value={description}
                    onChange={setDescription}
                    isInvalid={Boolean(fieldErrors.description)}
                  >
                    <Label>Description (optional)</Label>
                    <TextArea rows={3} />
                    <FieldError>{fieldErrors.description}</FieldError>
                  </TextField>
                  <p className="text-sm text-muted">
                    A group has no access of its own. Grant it access on a server, then add members.
                  </p>
                  {error ? (
                    <p role="alert" className="text-sm text-danger">
                      {error}
                    </p>
                  ) : null}
                </form>
              </Modal.Body>
              <Modal.Footer>
                <Button variant="tertiary" onPress={() => onOpenChange(false)} isDisabled={pending}>
                  Cancel
                </Button>
                <Button type="submit" form="new-group-form" isPending={pending}>
                  Create group
                </Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
    </>
  );
}

export interface GroupSummary {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  grantCount: number;
}

/** Rename and describe. */
export function EditGroupForm({ group }: { group: GroupSummary }) {
  const withCsrf = useWithCsrf();
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description ?? '');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const unchanged = name === group.name && description === (group.description ?? '');

  async function save() {
    setPending(true);
    setMessage(null);
    setFieldErrors({});
    try {
      const result = await updateGroupAction(withCsrf({ id: group.id, name, description }));
      if (result.ok) setMessage({ ok: true, text: 'Saved.' });
      else {
        setFieldErrors(result.fieldErrors ?? {});
        setMessage({ ok: false, text: result.message });
      }
    } catch {
      setMessage({ ok: false, text: 'Something went wrong. Please try again.' });
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      noValidate
      className="max-w-xl space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <TextField
        value={name}
        onChange={setName}
        isRequired
        isInvalid={Boolean(fieldErrors.name)}
        autoComplete="off"
      >
        <Label>Name</Label>
        <Input />
        <FieldError>{fieldErrors.name}</FieldError>
      </TextField>
      <TextField
        value={description}
        onChange={setDescription}
        isInvalid={Boolean(fieldErrors.description)}
      >
        <Label>Description</Label>
        <TextArea rows={2} />
        <FieldError>{fieldErrors.description}</FieldError>
      </TextField>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="secondary" isPending={pending} isDisabled={unchanged}>
          Save
        </Button>
        {message ? (
          <p
            role={message.ok ? 'status' : 'alert'}
            className={message.ok ? 'text-sm text-success' : 'text-sm text-danger'}
          >
            {message.text}
          </p>
        ) : null}
      </div>
    </form>
  );
}

/** Type-the-name confirmation; says what is removed with the group. */
export function DeleteGroup({ group }: { group: GroupSummary }) {
  const withCsrf = useWithCsrf();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const { memberCount, grantCount } = group;
  return (
    <>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <p className="text-sm text-muted">
          Deleting the group removes its {grantCount} grant{grantCount === 1 ? '' : 's'} and its{' '}
          {memberCount} membership{memberCount === 1 ? '' : 's'}. Members lose the access the group
          gave them; their own grants and other groups stay.
        </p>
        <Button variant="danger" className="shrink-0" onPress={() => setOpen(true)}>
          Delete group
        </Button>
      </div>
      <ConfirmDialog
        isOpen={open}
        onOpenChange={setOpen}
        title={`Delete ${group.name}?`}
        description={`The group's ${grantCount} grant${grantCount === 1 ? ' is' : 's are'} removed and its ${memberCount} member${memberCount === 1 ? ' is' : 's are'} taken out. This cannot be undone.`}
        confirmLabel="Delete group"
        variant="danger"
        confirmText={group.name}
        onConfirm={async () => {
          const result = await deleteGroupAction(withCsrf({ id: group.id }));
          if (result.ok) router.push('/groups');
          return result;
        }}
      />
    </>
  );
}
