import { redirect } from 'next/navigation';
import { Button } from '@heroui/react';
import { AuthShell } from '@/components/auth/auth-shell';
import { EnrollmentFlow } from '@/components/auth/enrollment-flow';
import { QrCode } from '@/components/auth/qr-code';
import { getServices } from '@/lib/server/container';
import { signOutAction } from '@/lib/server/actions';
import { beginEnrollment } from '@/lib/server/auth-flows';
import { restartEnrollmentAction } from '../actions';
import { ROUTES } from '@/lib/server/routes';
import { getSession } from '@/lib/server/session';

export default async function EnrollPage() {
  const current = await getSession();
  if (!current) redirect(ROUTES.login);
  // With a full session the enrollment is over. That is also what a render right after the last
  // step looks like (the confirming action sets the session cookie); the client component keeps
  // showing the recovery codes then and sends everyone else home.
  const complete = current.session.mfaAt !== null;
  if (
    !complete &&
    (await (await getServices()).sessions.hasConfirmedTotp(current.session.userId))
  ) {
    redirect(ROUTES.loginVerify);
  }
  // Shows the unconfirmed secret again if there is one; only "Start over" replaces it.
  const enrollment = complete ? null : await beginEnrollment();
  if (!complete && !enrollment) redirect(ROUTES.login);

  return (
    <AuthShell
      wide
      title="Set up two-step verification"
      description="Every account needs an authenticator app. You will use it each time you sign in."
    >
      <EnrollmentFlow
        secret={enrollment?.secret ?? null}
        qr={
          enrollment ? (
            <QrCode value={enrollment.uri} label="QR code for your authenticator app" />
          ) : null
        }
        next={ROUTES.home}
        footer={
          <div className="space-y-1">
            <form action={restartEnrollmentAction}>
              <Button type="submit" variant="ghost" size="sm" fullWidth>
                Start over with a new key
              </Button>
            </form>
            <form action={signOutAction}>
              <Button type="submit" variant="ghost" size="sm" fullWidth>
                Cancel and sign out
              </Button>
            </form>
          </div>
        }
      />
    </AuthShell>
  );
}
