'use client';

import { Button, Chip } from '@heroui/react';
import { LogOut } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { revokeSessionAction, signOutEverywhereAction } from '@/app/(app)/me/security/actions';
import { describeUserAgent, formatUtc } from '@/lib/ui/account-format';
import { ConfirmDialog } from '../dialogs/confirm-dialog';
import { useWithCsrf } from '../csrf';

export interface SessionRow {
  id: string;
  current: boolean;
  ip: string | null;
  userAgent: string | null;
  /** ISO timestamps (serialisable across the server/client boundary). */
  createdAt: string;
  lastSeenAt: string;
}

export function SessionsList({ sessions }: { sessions: SessionRow[] }) {
  const router = useRouter();
  const withCsrf = useWithCsrf();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function revoke(id: string) {
    setBusy(id);
    setError(null);
    try {
      const result = await revokeSessionAction(withCsrf({ id }));
      if (!result.ok) setError(result.message);
      else router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <ul className="divide-y divide-separator rounded-lg border border-border">
        {sessions.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0 space-y-0.5 text-sm">
              <p className="flex items-center gap-2 font-medium text-foreground">
                {describeUserAgent(s.userAgent)}
                {s.current ? (
                  <Chip size="sm" color="success" variant="soft">
                    This session
                  </Chip>
                ) : null}
              </p>
              <p className="text-muted">
                {s.ip ?? 'Unknown address'} · signed in {formatUtc(new Date(s.createdAt))} · last
                active {formatUtc(new Date(s.lastSeenAt))}
              </p>
            </div>
            {s.current ? null : (
              <Button
                size="sm"
                variant="tertiary"
                isPending={busy === s.id}
                onPress={() => void revoke(s.id)}
                aria-label={`Sign out session from ${s.ip ?? 'unknown address'}`}
              >
                Sign out
              </Button>
            )}
          </li>
        ))}
      </ul>
      <div className="flex justify-end">
        <ConfirmDialog
          trigger={
            <Button variant="danger-soft">
              <LogOut className="size-4" aria-hidden />
              Sign out everywhere…
            </Button>
          }
          title="Sign out everywhere?"
          description="Every session of your account ends, including this one. You will need to sign in again."
          confirmLabel="Sign out everywhere"
          variant="danger"
          onConfirm={() => signOutEverywhereAction(withCsrf({}))}
        />
      </div>
    </div>
  );
}
