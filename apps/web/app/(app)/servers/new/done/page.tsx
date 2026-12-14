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
import {
  endpointFor,
  isPassthroughType,
  loadServer,
  loadUpstreamOAuth,
} from '@/lib/server/server-pages';
import { requireAdmin } from '@/lib/server/session';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { presentStatus } from '@/lib/ui/upstream-oauth';

export const metadata = { title: 'Server created' };

export default async function ServerCreatedPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireAdmin();
  const slug = firstParam(await searchParams, 'slug');
  if (!slug) notFound();
  const server = await loadServer(slug);
  const endpoint = await endpointFor(server.slug);
  const base = `/servers/${server.slug}`;
  const passthrough = await isPassthroughType(server.connectorType);
  const oauth = passthrough ? await loadUpstreamOAuth(actor, server) : null;
  const authorization = oauth ? presentStatus(oauth.status) : null;
  const needsAuthorization = authorization?.needsAction === true;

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
            <p className="text-sm">
              <strong className="font-semibold">Nobody can use it yet (0 grants)</strong>
              <span className="text-muted">
                {' '}
                · Access is denied by default.{' '}
                {passthrough
                  ? 'Give a user or group a whole-server grant (a remote server cannot be shared in parts), and have users create a token, before anyone can connect.'
                  : 'Give a user or group a grant, and have users create a token, before anyone can connect.'}
              </span>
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
            href={`${base}/access?new=1`}
            className={cn(
              buttonVariants({ variant: needsAuthorization ? 'secondary' : 'primary' }),
            )}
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
        <ClientSnippets name={server.slug} url={endpoint} passthrough={passthrough} />
      </Section>
    </div>
  );
}
