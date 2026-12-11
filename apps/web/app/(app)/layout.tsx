import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { AppShell } from '@/components/app-shell/app-shell';
import { TotpBanner } from '@/components/app-shell/totp-banner';
import { getCurrentUser } from '@/lib/ui/current-user';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await getCurrentUser();
  if (!user) redirect('/login');

  return (
    <AppShell user={user}>
      {user.totpEnrolled ? null : <TotpBanner />}
      {children}
    </AppShell>
  );
}
