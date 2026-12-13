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
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import { endpointUrl } from '@/lib/ui/my-servers';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { loadOwnServer } from '../../loaders';

export const metadata = { title: 'Server created' };

export default async function OwnServerCreatedPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  await requireUser();
  const slug = firstParam(await searchParams, 'slug');
  if (!slug) notFound();
  const server = await loadOwnServer(slug);
  const endpoint = endpointUrl((await getServices()).config.publicBaseUrl, server.slug);
  const base = `/me/servers/${server.slug}`;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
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
            <p className="text-sm text-muted">
              Only you can use it, with a token of your own. Check which tools are switched on
              before you connect an AI client.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/me/tokens" className={cn(buttonVariants({ variant: 'primary' }))}>
            Create a token
          </Link>
          <Link href={`${base}/tools`} className={cn(buttonVariants({ variant: 'secondary' }))}>
            Review tools
          </Link>
          <Link href={`${base}/overview`} className={cn(buttonVariants({ variant: 'tertiary' }))}>
            Open server
          </Link>
        </div>
      </Panel>

      <Section
        title="Connect a client"
        description="Add this to your MCP client. Replace the placeholder with one of your tokens; a token restricted to other servers cannot reach this one."
      >
        <ClientSnippets name={server.slug} url={endpoint} />
      </Section>
    </div>
  );
}
