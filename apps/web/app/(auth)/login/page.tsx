import { redirect } from 'next/navigation';
import { ThemeToggle } from '@/components/theme-toggle';
import { getServices } from '@/lib/server/container';
import { ROUTES } from '@/lib/server/routes';
import { redirectIfSignedIn } from '@/lib/server/session';

export default async function LoginPage() {
  await redirectIfSignedIn();
  if (await (await getServices()).setup.isRequired()) redirect(ROUTES.setup);

  return (
    <main className="mx-auto max-w-md p-8">
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Sign in</h1>
        <ThemeToggle />
      </header>
      <p className="mt-2 text-sm">Not implemented yet.</p>
    </main>
  );
}
