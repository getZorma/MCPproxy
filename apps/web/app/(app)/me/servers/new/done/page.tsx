import { Alert } from '@heroui/react';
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
import { AuthorizeButton } from '@/components/servers/upstream-authorization';
import { WizardStepper } from '@/components/wizard-stepper';
import { getServices } from '@/lib/server/container';
import { isPassthroughType, loadUpstreamOAuth } from '@/lib/server/server-pages';
import { requireUser } from '@/lib/server/session';
import { endpointUrl } from '@/lib/ui/my-servers';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { presentStatus } from '@/lib/ui/upstream-oauth';
import { loadOwnServer } from '../../loaders';

export const metadata = { title: 'Server created' };

export default async function OwnServerCreatedPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireUser();
  const slug = firstParam(await searchParams, 'slug');
  if (!slug) notFound();
  const server = await loadOwnServer(slug);
  const endpoint = endpointUrl((await getServices()).config.publicBaseUrl, server.slug);
  const base = `/me/servers/${server.slug}`;
  const passthrough = await isPassthroughType(server.connectorType);
  const oauth = passthrough ? await loadUpstreamOAuth(actor, server) : null;
  const needsAuthorization = oauth ? presentStatus(oauth.status).needsAction : false;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <PageHeader
        title="Server created"
        badge={<TlsBadge mode={server.tls.mode} />}
        description={
          needsAuthorization
            ? `${server.displayName} is created. It waits for you to authorize it.`
            : `${server.displayName} is connected.`
        }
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
              {passthrough
                ? 'Only you can use it, with a token of your own. Its tools come from the remote server and are passed through as they are.'
                : 'Only you can use it, with a token of your own. Check which tools are switched on before you connect an AI client.'}
            </p>
          </div>
        </div>
        {needsAuthorization ? (
          <Alert status="warning" data-testid="authorize-first">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>Authorize the gateway at the remote server</Alert.Title>
              <Alert.Description>
                The server uses OAuth, so the gateway has to sign in once. Until then every request
                to it fails. You are sent to the remote server and come back here afterwards.
              </Alert.Description>
              <div className="mt-3">
                <AuthorizeButton serverId={server.id} />
              </div>
            </Alert.Content>
          </Alert>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Link
            href="/me/tokens"
            className={cn(
              buttonVariants({ variant: needsAuthorization ? 'secondary' : 'primary' }),
            )}
          >
            Create a token
          </Link>
          {passthrough ? null : (
            <Link href={`${base}/tools`} className={cn(buttonVariants({ variant: 'secondary' }))}>
              Review tools
            </Link>
          )}
          <Link href={`${base}/overview`} className={cn(buttonVariants({ variant: 'tertiary' }))}>
            Open server
          </Link>
        </div>
      </Panel>

      <Section
        title="Connect a client"
        description="Add this to your MCP client. Replace the placeholder with one of your tokens; a token restricted to other servers cannot reach this one."
      >
        <ClientSnippets name={server.slug} url={endpoint} passthrough={passthrough} />
      </Section>
    </div>
  );
}
