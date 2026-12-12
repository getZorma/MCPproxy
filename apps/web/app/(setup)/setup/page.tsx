import { notFound } from 'next/navigation';
import { AuthShell } from '@/components/auth/auth-shell';
import { SetupForm } from '@/components/auth/setup-form';
import { getServices } from '@/lib/server/container';

export default async function SetupPage() {
  // Once an administrator exists this page does not exist any more.
  if (!(await (await getServices()).setup.isRequired())) notFound();

  return (
    <AuthShell
      title="First-run setup"
      description="Create the first administrator. Next you will set up two-step verification."
    >
      <SetupForm />
    </AuthShell>
  );
}
