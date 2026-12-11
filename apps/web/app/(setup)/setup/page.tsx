import { redirect } from 'next/navigation';
import { getServices } from '@/lib/server/container';
import { ROUTES } from '@/lib/server/routes';

export default async function SetupPage() {
  if (!(await (await getServices()).setup.isRequired())) redirect(ROUTES.login);

  return (
    <main className="mx-auto max-w-md p-8">
      <h1 className="text-xl font-semibold">First-run setup</h1>
      <p className="mt-2 text-sm">Not implemented yet.</p>
    </main>
  );
}
