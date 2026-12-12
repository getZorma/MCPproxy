import { buttonVariants } from '@heroui/styles';
import { CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ClientSnippets } from '@/components/client-snippets';
import { cn } from '@/components/ui/cn';
import { CopyButton } from '@/components/ui/copy-button';
import { PageHeader } from '@/components/ui/page-header';
import { Panel, Section } from '@/components/ui/section';
import { TlsBadge } from '@/components/ui/tls-badge';
import { WizardStepper } from '@/components/wizard-stepper';
import { endpointFor, loadServer } from '@/lib/server/server-pages';
import { requireAdmin } from '@/lib/server/session';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';

export const metadata = { title: 'Server created' };

export default async function ServerCreatedPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  await requireAdmin();
  const slug = firstParam(await searchParams, 'slug');
  if (!slug) notFound();
  const server = await loadServer(slug);
  const endpoint = await endpointFor(server.slug);
  const base = `/servers/${server.slug}`;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 p-4 sm:p-6">
      <PageHeader
        title="Server created"
        badge={<TlsBadge mode={server.tls.mode} />}
        description={`${server.displayName} is connected.`}
      />
      <WizardStepper current="done" />

      <Panel className="space-y-4">
        <div className="flex items-start gap-3">
          <CircleCheck className="mt-0.5 size-5 shrink-0 text-success" aria-hidden />
          <div className="min-w-0 space-y-1">
            <p className="flex flex-wrap items-center gap-1 text-sm text-foreground">
              Live at{' '}
              <code className="font-mono text-[13px] break-all" data-testid="endpoint">
                {endpoint}
              </code>
              <CopyButton value={endpoint} label="Copy endpoint" />
            </p>
            <p className="text-sm">
              <strong className="font-semibold">Nobody can use it yet (0 grants)</strong>
              <span className="text-muted">
                {' '}
                · Access is denied by default. Give a user or group a grant, and have users create a
                token, before anyone can connect.
              </span>
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            href={`${base}/access?new=1`}
            className={cn(buttonVariants({ variant: 'primary' }))}
          >
            Grant access
          </Link>
          <Link
            href={`${base}/access?new=1&self=1`}
            className={cn(buttonVariants({ variant: 'secondary' }))}
          >
            Grant to myself
          </Link>
          <Link href={`${base}/overview`} className={cn(buttonVariants({ variant: 'tertiary' }))}>
            Open server
          </Link>
        </div>
      </Panel>

      <Section
        title="Connect a client"
        description="What your users add to their MCP client once they have a grant and a token. The placeholder stays a placeholder: tokens are created by each user."
      >
        <ClientSnippets name={server.slug} url={endpoint} />
      </Section>
    </div>
  );
}
