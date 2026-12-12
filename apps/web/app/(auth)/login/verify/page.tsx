import { redirect } from 'next/navigation';
import { AuthShell } from '@/components/auth/auth-shell';
import { VerifyForm } from '@/components/auth/verify-form';
import { Button } from '@heroui/react';
import { signOutAction } from '@/lib/server/actions';
import { ROUTES } from '@/lib/server/routes';
import { requirePendingLogin } from '@/lib/server/session';

export default async function VerifyPage() {
  const { session, step } = await requirePendingLogin();
  if (step === 'enroll') redirect(ROUTES.loginEnroll);

  return (
    <AuthShell
      title="Two-step verification"
      description={
        <>
          Signing in as <strong className="font-medium text-foreground">{session.username}</strong>.
          Enter the code from your authenticator app, or a recovery code.
        </>
      }
    >
      <VerifyForm />
      <form action={signOutAction} className="mt-2">
        <Button type="submit" variant="ghost" size="sm" fullWidth>
          Cancel and start over
        </Button>
      </form>
    </AuthShell>
  );
}
