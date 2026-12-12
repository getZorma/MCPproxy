import { FileQuestion } from 'lucide-react';
import Link from 'next/link';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';

export const metadata = { title: 'Page not found' };

/**
 * Inside the dashboard: unknown addresses, records that do not exist, and administration pages
 * for users who are not administrators (they get a 404, not a 403).
 */
export default function DashboardNotFound() {
  return (
    <div className="space-y-5">
      <PageHeader title="Page not found" />
      <EmptyState
        icon={FileQuestion}
        title="This page does not exist"
        description="It may have been removed, or the address is mistyped."
      >
        <Link
          href="/"
          className="text-sm font-medium text-accent underline-offset-2 hover:underline"
        >
          Go to the start page
        </Link>
      </EmptyState>
    </div>
  );
}
