import { Alert } from '@heroui/react';
import { buttonVariants } from '@heroui/styles';
import { Plug, Plus, Server, ServerOff } from 'lucide-react';
import Link from 'next/link';
import { BlockedServers, GrantedServers } from '@/components/servers/granted-servers';
import { OwnServersTable } from '@/components/servers/own-servers-table';
import { OAuthNotice } from '@/components/servers/upstream-authorization';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { getServices } from '@/lib/server/container';
import { loadOAuthStates, passthroughTypesOf } from '@/lib/server/server-pages';
import { requireUser } from '@/lib/server/session';
import { toBlockedServers, toMyServers } from '@/lib/ui/my-servers';
import { creationState } from '@/lib/ui/own-servers';
import type { SearchParams } from '@/lib/ui/search-params';
import { parseOAuthMarker } from '@/lib/ui/upstream-oauth';
import { loadOwnLimits } from './loaders';

export const metadata = { title: 'My servers' };

const ADMIN_HINT = 'Admin rights cover the dashboard only. They don’t include MCP access.';

export default async function MyServersPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { user, actor } = await requireUser();
  const query = await searchParams;
  const services = await getServices();
  const passthroughTypes = passthroughTypesOf(services.connectors);
  const [ownResult, limits, explained] = await Promise.all([
    services.userInstances.list(actor),
    loadOwnLimits(),
    services.explainAccess(user.id),
  ]);
  const own = ownResult.ok ? ownResult.value : [];
  const ownIds = new Set<string>(own.map((s) => s.id));
  // Own servers need no grant and are listed above; this part is about what admins shared.
  const shared = explained.filter((e) => !ownIds.has(e.instanceId));
  const granted = toMyServers(shared, services.config.publicBaseUrl, passthroughTypes);
  const blocked = toBlockedServers(shared, services.config.publicBaseUrl, passthroughTypes);
  const oauthStates = await loadOAuthStates(actor, own);
  // The callback sends the browser here when it could not tell which server was meant.
  const oauthFailed = parseOAuthMarker(query.oauth) === 'failed';
  const creation = creationState(limits);
  const isAdmin = user.role === 'admin';
  const createLink = (
    <Link href="/me/servers/new" className={buttonVariants({ variant: 'primary', size: 'sm' })}>
      <Plus className="size-4" aria-hidden /> Create my own server
    </Link>
  );

  return (
    <div className="space-y-8">
      <PageHeader
        title="My servers"
        description="MCP servers you created yourself and servers an administrator shared with you."
        actions={
          own.length > 0 || granted.length > 0 || blocked.length > 0 ? (
            <Link href="/me/connect" className={buttonVariants({ variant: 'secondary' })}>
              <Plug className="size-4" aria-hidden />
              Connect a client
            </Link>
          ) : null
        }
      />

      {oauthFailed ? <OAuthNotice marker="failed" place="list" /> : null}

      <section aria-label="Your own servers" className="space-y-4" data-testid="own-servers">
        <PageHeader
          as="h2"
          className="pb-0"
          title="Your own servers"
          description="Only you can see, use and change these. Administrators and grants have no access to them."
          badge={
            limits.enabled ? (
              <span className="rounded-full bg-default px-2 py-0.5 text-xs font-medium text-default-foreground">
                {limits.used} of {limits.maxPerUser}
              </span>
            ) : undefined
          }
          actions={creation.canCreate && own.length > 0 ? createLink : undefined}
        />

        {creation.canCreate ? null : (
          <Alert
            status={creation.reason === 'quota' ? 'warning' : 'default'}
            data-testid="create-unavailable"
          >
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{creation.title}</Alert.Title>
              <Alert.Description>{creation.message}</Alert.Description>
            </Alert.Content>
          </Alert>
        )}

        {own.length > 0 || creation.canCreate ? (
          <OwnServersTable
            servers={own}
            publicBaseUrl={services.config.publicBaseUrl}
            searchParams={query}
            passthroughTypes={passthroughTypes}
            oauthStates={oauthStates}
            empty={
              <EmptyState
                icon={Server}
                title="You have no servers of your own yet"
                description="Connect a system you run, such as your own Proxmox host, and use it from your MCP clients. Nobody else gets access."
              >
                {createLink}
              </EmptyState>
            }
          />
        ) : null}
      </section>

      <section aria-label="Shared with you" className="space-y-4" data-testid="granted-servers">
        <PageHeader
          as="h2"
          className="pb-0"
          title="Shared with you"
          description={
            <>
              Servers an administrator gave you access to, with the tools you may call.
              {isAdmin ? ` ${ADMIN_HINT}` : ''}
            </>
          }
        />
        {granted.length === 0 && blocked.length === 0 ? (
          <EmptyState
            icon={ServerOff}
            title="No server has been shared with you"
            description={
              isAdmin ? (
                <>
                  {ADMIN_HINT} To use a server yourself, grant it to your own account on the
                  server’s Access tab.
                </>
              ) : (
                'Ask an administrator to give you or one of your groups access to a server.'
              )
            }
          />
        ) : (
          <>
            {granted.length > 0 ? <GrantedServers servers={granted} /> : null}
            <BlockedServers servers={blocked} />
          </>
        )}
      </section>
    </div>
  );
}
