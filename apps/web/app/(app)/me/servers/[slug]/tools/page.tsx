import { notFound } from 'next/navigation';
import { ToolsPanel } from '@/components/servers/tools-panel';
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import { loadOwnServer } from '../../loaders';

export const metadata = { title: 'Server tools' };

export default async function OwnToolsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { actor } = await requireUser();
  const { slug } = await params;
  const server = await loadOwnServer(slug);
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
