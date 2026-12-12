import { redirect } from 'next/navigation';
import { AuthShell } from '@/components/auth/auth-shell';
import { LoginForm } from '@/components/auth/login-form';
import { getServices } from '@/lib/server/container';
import { ROUTES } from '@/lib/server/routes';
import { redirectIfSignedIn } from '@/lib/server/session';

export default async function LoginPage() {
  await redirectIfSignedIn();
  if (await (await getServices()).setup.isRequired()) redirect(ROUTES.setup);

  return (
    <AuthShell title="Sign in" description="Use your username and password.">
      <LoginForm />
    </AuthShell>
  );
}
