import Link from 'next/link';
import { AuthShell } from '@/components/auth/auth-shell';
import { ROUTES } from '@/lib/server/routes';

/** What `/setup` shows once an administrator exists: the page is simply not there. */
export default function SetupNotFound() {
  return (
    <AuthShell title="Page not found" description="This page does not exist.">
      <Link
        href={ROUTES.login}
        className="text-sm font-medium text-accent underline-offset-2 hover:underline"
      >
        Go to sign in
      </Link>
    </AuthShell>
  );
}
