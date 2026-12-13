import type { ReactNode } from 'react';
import { AppShell } from '@/components/app-shell/app-shell';
import { TotpBanner } from '@/components/app-shell/totp-banner';
import { CsrfProvider } from '@/components/csrf';
import { signOutAction } from '@/lib/server/actions';
import { requireUser } from '@/lib/server/session';
import { getUpdates } from '@/lib/server/updates';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const { user, csrfToken } = await requireUser();
  // Never waits for GitHub: the newest known result (a stale one refreshes in the background).
  const updateAvailable = user.role === 'admin' && getUpdates().checker.peek().available;

  return (
    <CsrfProvider token={csrfToken}>
      <AppShell user={user} signOutAction={signOutAction} updateAvailable={updateAvailable}>
        {user.totpEnrolled ? null : <TotpBanner />}
        {children}
      </AppShell>
    </CsrfProvider>
  );
}
