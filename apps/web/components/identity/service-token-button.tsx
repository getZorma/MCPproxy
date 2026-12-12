'use client';

import { Button, Modal } from '@heroui/react';
import { Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { createServiceTokenAction } from '@/app/(app)/users/actions';
import { useWithCsrf } from '@/components/csrf';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { CreateTokenDialog, type ServerChoice } from '@/components/tokens/create-token-dialog';
import { SecretReveal } from '@/components/ui/secret-reveal';
import type { ExpiryChoice } from '@/lib/ui/token-time';

/**
 * "Create token" for a service account on its user page. Minting one always asks the
 * administrator to confirm password and code; the secret is shown once.
 */
export function ServiceTokenButton({
  userId,
  username,
  servers,
  expiry,
  maxLifetimeDays,
  allowNoExpiry,
}: {
  userId: string;
  username: string;
  servers: ServerChoice[];
  expiry: ExpiryChoice;
  maxLifetimeDays: number;
  allowNoExpiry: boolean;
}) {
  const router = useRouter();
  const withCsrf = useWithCsrf();
  const { run, dialog } = useReauthRetry(
    `Whoever holds a token of ${username} acts as that account. Confirm your password and code to create one.`,
  );
  const [open, setOpen] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);

  return (
    <>
      <Button size="sm" onPress={() => setOpen(true)}>
        <Plus className="size-4" aria-hidden />
        Create token
      </Button>
      <CreateTokenDialog
        isOpen={open}
        onOpenChange={setOpen}
        servers={servers}
        expiry={expiry}
        maxLifetimeDays={maxLifetimeDays}
        owner={username}
        allowNoExpiry={allowNoExpiry}
        submit={(input) => run(() => createServiceTokenAction(withCsrf({ ...input, userId })))}
        onCreated={(plaintext) => {
          setOpen(false);
          setSecret(plaintext);
          router.refresh();
        }}
      />
      <Modal
        isOpen={secret !== null}
        onOpenChange={(next) => {
          if (!next) setSecret(null);
        }}
      >
        <Modal.Backdrop isDismissable={false} isKeyboardDismissDisabled>
          <Modal.Container size="md">
            <Modal.Dialog aria-label="Token created">
              <Modal.Header>
                <Modal.Heading>Token created</Modal.Heading>
              </Modal.Header>
              <Modal.Body>
                <div className="p-0.5">
                  {secret ? (
                    <SecretReveal secret={secret} onDismiss={() => setSecret(null)} />
                  ) : null}
                </div>
              </Modal.Body>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {dialog}
    </>
  );
}
