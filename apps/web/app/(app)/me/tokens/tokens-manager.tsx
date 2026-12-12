'use client';

import { Button, Modal } from '@heroui/react';
import { Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { useWithCsrf } from '@/components/csrf';
import { CreateTokenDialog, type ServerChoice } from '@/components/tokens/create-token-dialog';
import { SecretReveal } from '@/components/ui/secret-reveal';
import type { ExpiryChoice } from '@/lib/ui/token-time';
import { createTokenAction, revokeTokenAction, rotateTokenAction } from './actions';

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
