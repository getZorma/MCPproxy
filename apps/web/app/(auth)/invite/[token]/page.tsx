import Link from 'next/link';
import { AuthShell } from '@/components/auth/auth-shell';
import { InviteForm } from '@/components/auth/invite-form';
import { peekInvite } from '@/lib/server/invite';
import { ROUTES } from '@/lib/server/routes';

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const invite = await peekInvite(token);

  if (!invite) {
    return (
      <AuthShell
        title="Invitation not valid"
        description="This invitation link has expired, was already used, or is incorrect. Ask an administrator for a new one."
      >
        <Link
          href={ROUTES.login}
          className="text-sm font-medium text-accent underline-offset-2 hover:underline"
        >
          Go to sign in
        </Link>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Welcome"
      description={
        <>
          Choose a password for{' '}
          <strong className="font-medium text-foreground">{invite.username}</strong>. Next you will
          set up two-step verification.
        </>
      }
    >
      <InviteForm token={token} />
    </AuthShell>
  );
}
