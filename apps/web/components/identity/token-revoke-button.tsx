'use client';

import { Button } from '@heroui/react';
import { useState } from 'react';
import { revokeTokenAction } from '@/app/(app)/users/actions';
import { useWithCsrf } from '../csrf';
import { ConfirmDialog } from '../dialogs/confirm-dialog';

export interface TokenRevokeButtonProps {
  userId: string;
  tokenId: string;
  tokenName: string;
  username: string;
}

export function TokenRevokeButton({
  userId,
  tokenId,
  tokenName,
  username,
}: TokenRevokeButtonProps) {
  const withCsrf = useWithCsrf();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="tertiary"
        aria-label={`Revoke token ${tokenName}`}
        onPress={() => setOpen(true)}
      >
        Revoke
      </Button>
      <ConfirmDialog
        isOpen={open}
        onOpenChange={setOpen}
        title={`Revoke “${tokenName}”?`}
        description={`Clients using this token of ${username} stop working immediately. Revoking cannot be undone; ${username} can create a new token.`}
        confirmLabel="Revoke token"
        variant="danger"
        onConfirm={() => revokeTokenAction(withCsrf({ userId, tokenId }))}
      />
    </>
  );
}
