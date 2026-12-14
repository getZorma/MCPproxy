import { notFound } from 'next/navigation';
import { PassthroughToolsPanel } from '@/components/servers/passthrough-tools-panel';
import { ToolsPanel } from '@/components/servers/tools-panel';
import { getServices } from '@/lib/server/container';
import { isPassthroughType, loadServer } from '@/lib/server/server-pages';
import { requireAdmin } from '@/lib/server/session';

export const metadata = { title: 'Server tools' };

export default async function ToolsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { actor } = await requireAdmin();
  const { slug } = await params;
  const server = await loadServer(slug);
  if (await isPassthroughType(server.connectorType)) {
    return (
      <PassthroughToolsPanel
        server={{ id: server.id, slug: server.slug }}
        maxRisk={server.maxRisk}
      />
    );
  }
  const services = await getServices();
  const tools = await services.instances.listInstanceTools(actor, server.id);
  if (!tools.ok) notFound();
  return (
    <ToolsPanel
      server={{ id: server.id, slug: server.slug }}
      maxRisk={server.maxRisk}
      tools={tools.value}
    />
  );
}
