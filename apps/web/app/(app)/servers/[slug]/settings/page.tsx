import { notFound } from 'next/navigation';
import { SettingsPanel } from '@/components/servers/settings-panel';
import { getServices } from '@/lib/server/container';
import { loadServer } from '@/lib/server/server-pages';
import { requireAdmin } from '@/lib/server/session';
import { splitFields } from '@/lib/ui/connector-form';
import { formatUtc } from '@/lib/ui/server-view';

export const metadata = { title: 'Server settings' };

export default async function SettingsPage({ params }: { params: Promise<{ slug: string }> }) {
  await requireAdmin();
  const { slug } = await params;
  const server = await loadServer(slug);
  const services = await getServices();
  const description = services.connectors.describe(server.connectorType);
  if (!description) notFound();
  const { config, secrets } = splitFields(description.fields);

  return (
    <SettingsPanel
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
