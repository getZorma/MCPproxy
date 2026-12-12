import Link from 'next/link';
import { AuthShell } from '@/components/auth/auth-shell';

export const metadata = { title: 'Page not found' };

/** Unknown addresses outside the dashboard. Next.js's built-in page would break the CSP. */
export default function NotFound() {
  return (
    <AuthShell title="Page not found" description="This page does not exist.">
      <Link href="/" className="text-sm font-medium text-accent underline-offset-2 hover:underline">
        Go to the dashboard
      </Link>
    </AuthShell>
  );
}
