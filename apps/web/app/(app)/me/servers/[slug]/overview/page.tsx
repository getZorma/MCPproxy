import { ClientSnippets } from '@/components/client-snippets';
import {
  AuthorizationCallout,
  passthroughOverviewItems,
} from '@/components/servers/passthrough-overview';
import { TestNow } from '@/components/servers/test-now';
import { CopyButton } from '@/components/ui/copy-button';
import { DescriptionList, Section } from '@/components/ui/section';
import { StatusDot } from '@/components/ui/status-dot';
import { getServices } from '@/lib/server/container';
import { isPassthroughType, loadUpstreamOAuth } from '@/lib/server/server-pages';
import { requireUser } from '@/lib/server/session';
import { endpointUrl } from '@/lib/ui/my-servers';
import { RISK_CAP_TEXT, formatUtc, healthStatus } from '@/lib/ui/server-view';
import { TLS_MODE_LABELS } from '@/lib/ui/tls';
import { loadOwnServer } from '../../loaders';

export const metadata = { title: 'Server overview' };

export default async function OwnOverviewPage({ params }: { params: Promise<{ slug: string }> }) {
  const { actor } = await requireUser();
  const { slug } = await params;
  const server = await loadOwnServer(slug);
  const services = await getServices();
  const endpoint = endpointUrl(services.config.publicBaseUrl, server.slug);
  const passthrough = await isPassthroughType(server.connectorType);
  const oauth = passthrough ? await loadUpstreamOAuth(actor, server) : null;
  const tools = passthrough ? null : await services.userInstances.listTools(actor, server.id);
  const toolList = tools?.ok ? tools.value : [];
  const enabledTools = toolList.filter((t) => t.enabled).length;
  const baseUrl = typeof server.config.baseUrl === 'string' ? server.config.baseUrl : null;
  const serverPath = `/me/servers/${server.slug}`;

  return (
    <div className="space-y-5">
      {passthrough ? (
        <AuthorizationCallout
          server={{ id: server.id, displayName: server.displayName }}
          oauth={oauth}
          serverPath={serverPath}
        />
      ) : null}
      <div className="grid gap-5 lg:grid-cols-2">
        <Section title="Endpoint">
          <div className="space-y-4">
            <p className="flex flex-wrap items-center gap-1">
              <code className="font-mono text-sm break-all" data-testid="endpoint">
                {endpoint}
              </code>
              <CopyButton value={endpoint} label="Copy endpoint" />
            </p>
            <DescriptionList
              items={
                passthrough
                  ? passthroughOverviewItems({
                      server,
                      oauth,
                      serverPath,
                      extra: [{ term: 'Access', description: 'Only you' }],
                    })
                  : [
                      { term: 'Connector', description: server.connectorDisplayName },
                      ...(baseUrl
                        ? [
                            {
                              term: 'Upstream',
                              description: <code className="font-mono text-xs">{baseUrl}</code>,
                            },
                          ]
                        : []),
                      { term: 'Certificate', description: TLS_MODE_LABELS[server.tls.mode] },
                      { term: 'State', description: server.enabled ? 'Enabled' : 'Disabled' },
                      {
                        term: 'Tools',
                        description: `${enabledTools} of ${toolList.length} enabled`,
                      },
                      { term: 'Risk cap', description: RISK_CAP_TEXT[server.maxRisk].label },
                      { term: 'Access', description: 'Only you' },
                      { term: 'Created', description: formatUtc(server.createdAt) },
                    ]
              }
            />
          </div>
        </Section>

        <Section
          title="Health"
          description="The gateway tests your server regularly and whenever you ask."
        >
          <div className="space-y-4">
            <div className="space-y-1">
              <StatusDot status={healthStatus(server)} />
              {server.lastTest ? (
                <p className="text-sm text-muted">
                  Last test {formatUtc(server.lastTest.at)}:{' '}
                  {server.lastTest.ok ? 'passed' : 'failed'}
                </p>
              ) : (
                <p className="text-sm text-muted">No test has run yet.</p>
              )}
              {server.lastTest && !server.lastTest.ok && server.lastTest.error ? (
                <p className="rounded-lg bg-danger-soft px-3 py-2 text-sm break-words text-danger-soft-foreground">
                  {server.lastTest.error}
                </p>
              ) : null}
            </div>
            <TestNow scope="own" server={{ id: server.id, slug: server.slug }} />
          </div>
        </Section>
      </div>

      <Section
        title="Connect a client"
        description="Add this to your MCP client with one of your tokens (shown as a placeholder here)."
      >
        <ClientSnippets name={server.slug} url={endpoint} passthrough={passthrough} />
      </Section>
    </div>
  );
}
