import { notFound } from 'next/navigation';
import { SettingsPanel } from '@/components/servers/settings-panel';
import { getServices } from '@/lib/server/container';
import { loadUpstreamOAuth, upstreamRedirectUri } from '@/lib/server/server-pages';
import { requireUser } from '@/lib/server/session';
import { splitFields } from '@/lib/ui/connector-form';
import { targetHint } from '@/lib/ui/own-servers';
import { REMOTE_MCP_TYPE } from '@/lib/ui/remote-mcp';
import type { SearchParams } from '@/lib/ui/search-params';
import { formatUtc } from '@/lib/ui/server-view';
import { parseOAuthMarker } from '@/lib/ui/upstream-oauth';
import { loadOwnLimits, loadOwnServer } from '../../loaders';

export const metadata = { title: 'Server settings' };

export default async function OwnSettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireUser();
  const { slug } = await params;
  const query = await searchParams;
  const [server, limits] = await Promise.all([loadOwnServer(slug), loadOwnLimits()]);
  const services = await getServices();
  const description = services.connectors.describe(server.connectorType);
  if (!description) notFound();
  const { config, secrets } = splitFields(description.fields);
  const remote = server.connectorType === REMOTE_MCP_TYPE;

  return (
    <SettingsPanel
      scope="own"
      {...(remote && {
        remoteMcp: {
          redirectUri: await upstreamRedirectUri(),
          oauth: await loadUpstreamOAuth(actor, server),
          renderedAt: new Date().toISOString(),
          marker: parseOAuthMarker(query.oauth),
        },
      })}
      connectionHint={targetHint(limits)}
      configFields={config}
      endpointKeys={description.endpointKeys}
      secretFields={secrets}
      server={{
        id: server.id,
        slug: server.slug,
        displayName: server.displayName,
        enabled: server.enabled,
        config: server.config,
        secretSet: server.secretSet,
        secretsRotatedAt: server.secretsRotatedAt ? formatUtc(server.secretsRotatedAt) : null,
        tls: {
          mode: server.tls.mode,
          caPem: server.tls.caPem,
          fingerprintSha256: server.tls.fingerprintSha256,
          observedFingerprintSha256: server.tls.observedFingerprintSha256,
        },
      }}
    />
  );
}
