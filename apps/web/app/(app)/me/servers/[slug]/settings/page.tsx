import { notFound } from 'next/navigation';
import { SettingsPanel } from '@/components/servers/settings-panel';
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import { splitFields } from '@/lib/ui/connector-form';
import { targetHint } from '@/lib/ui/own-servers';
import { formatUtc } from '@/lib/ui/server-view';
import { loadOwnLimits, loadOwnServer } from '../../loaders';

export const metadata = { title: 'Server settings' };

export default async function OwnSettingsPage({ params }: { params: Promise<{ slug: string }> }) {
  await requireUser();
  const { slug } = await params;
  const [server, limits] = await Promise.all([loadOwnServer(slug), loadOwnLimits()]);
  const services = await getServices();
  const description = services.connectors.describe(server.connectorType);
  if (!description) notFound();
  const { config, secrets } = splitFields(description.fields);

  return (
    <SettingsPanel
      scope="own"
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
