import type { ReactNode } from 'react';
import { AppShell } from '@/components/app-shell/app-shell';
import { TotpBanner } from '@/components/app-shell/totp-banner';
import { CsrfProvider } from '@/components/csrf';
import { signOutAction } from '@/lib/server/actions';
import { requireUser } from '@/lib/server/session';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const { user, csrfToken } = await requireUser();

  return (
    <CsrfProvider token={csrfToken}>
      <AppShell user={user} signOutAction={signOutAction}>
        {user.totpEnrolled ? null : <TotpBanner />}
        {children}
      </AppShell>
    </CsrfProvider>
  );
}
