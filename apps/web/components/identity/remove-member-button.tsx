'use client';

import { Button } from '@heroui/react';
import { useState } from 'react';
import { removeMemberAction } from '@/app/(app)/groups/actions';
import { useWithCsrf } from '../csrf';
import { ConfirmDialog } from '../dialogs/confirm-dialog';

export interface RemoveMemberButtonProps {
  groupId: string;
  userId: string;
  groupName: string;
  username: string;
}

/** Takes a user out of a group, after a confirmation that names what they lose. */
export function RemoveMemberButton({
  groupId,
  userId,
  groupName,
  username,
}: RemoveMemberButtonProps) {
  const withCsrf = useWithCsrf();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="tertiary"
        aria-label={`Remove ${username} from ${groupName}`}
        onPress={() => setOpen(true)}
      >
        Remove
      </Button>
      <ConfirmDialog
        isOpen={open}
        onOpenChange={setOpen}
        title={`Remove ${username} from ${groupName}?`}
        description={`${username} loses the access that ${groupName} gives. Access from other groups and direct grants stays.`}
        confirmLabel="Remove"
        variant="danger"
        onConfirm={() => removeMemberAction(withCsrf({ groupId, userId }))}
      />
    </>
  );
}
