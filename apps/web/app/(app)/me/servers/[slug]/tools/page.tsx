import { notFound } from 'next/navigation';
import { PassthroughToolsPanel } from '@/components/servers/passthrough-tools-panel';
import { ToolsPanel } from '@/components/servers/tools-panel';
import { getServices } from '@/lib/server/container';
import { isPassthroughType } from '@/lib/server/server-pages';
import { requireUser } from '@/lib/server/session';
import { loadOwnServer } from '../../loaders';

export const metadata = { title: 'Server tools' };

export default async function OwnToolsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { actor } = await requireUser();
  const { slug } = await params;
  const server = await loadOwnServer(slug);
  if (await isPassthroughType(server.connectorType)) {
    return (
      <PassthroughToolsPanel
        scope="own"
        server={{ id: server.id, slug: server.slug }}
        maxRisk={server.maxRisk}
      />
    );
  }
  const services = await getServices();
  const tools = await services.userInstances.listTools(actor, server.id);
  if (!tools.ok) notFound();
  return (
    <ToolsPanel
      scope="own"
      server={{ id: server.id, slug: server.slug }}
      maxRisk={server.maxRisk}
      tools={tools.value}
    />
  );
}
