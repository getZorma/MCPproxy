'use client';

import { Button } from '@heroui/react';
import { KeyRound } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { regenerateRecoveryCodesAction } from '@/app/(app)/me/security/actions';
import { ConfirmDialog } from '../dialogs/confirm-dialog';
import { ReauthDialog } from '../dialogs/reauth-dialog';
import { useWithCsrf } from '../csrf';
import { RecoveryCodes } from '../auth/recovery-codes';

/** Regenerating asks for confirmation, then for a fresh password + code, then shows the codes once. */
export function RecoveryCodesSection({ remaining }: { remaining: number }) {
  const router = useRouter();
  const withCsrf = useWithCsrf();
  const [reauthOpen, setReauthOpen] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function regenerate(): Promise<void> {
    setError(null);
    const result = await regenerateRecoveryCodesAction(withCsrf({}));
    if (result.ok) {
      setCodes(result.data.codes);
      return;
    }
    if (result.code === 'reauth_required') {
      setReauthOpen(true);
      return;
    }
    setError(result.message);
  }

  if (codes) {
    return (
      <RecoveryCodes
        codes={codes}
        onConfirm={() => {
          setCodes(null);
          router.refresh();
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="text-sm">
        <p className="text-foreground">
          <span className="font-medium tabular-nums">{remaining}</span> of 10 recovery codes left
        </p>
        <p className="text-muted">
          Use one to sign in if you lose your authenticator app. Generating new codes invalidates
          the old ones.
        </p>
        {error ? (
          <p role="alert" className="mt-1 text-danger">
            {error}
          </p>
        ) : null}
      </div>
      <ConfirmDialog
        trigger={
          <Button variant="secondary">
            <KeyRound className="size-4" aria-hidden />
            Regenerate codes…
          </Button>
        }
        title="Generate new recovery codes?"
        description="Your current recovery codes stop working. You will be asked to confirm your password and an authenticator code."
        confirmLabel="Generate new codes"
        onConfirm={regenerate}
      />
      <ReauthDialog
        isOpen={reauthOpen}
        onOpenChange={setReauthOpen}
        onSuccess={() => void regenerate()}
        reason="Generating new recovery codes needs a fresh confirmation."
      />
    </div>
  );
}
