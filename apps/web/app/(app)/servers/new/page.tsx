import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { getServices } from '@/lib/server/container';
import { upstreamRedirectUri } from '@/lib/server/server-pages';
import { requireAdmin } from '@/lib/server/session';
import { splitFields } from '@/lib/ui/connector-form';
import { NewServerWizard, type WizardConnector } from '@/components/servers/new-server-wizard';

export const metadata = { title: 'New MCP server' };

export default async function NewServerPage() {
  const { actor } = await requireAdmin();
  const services = await getServices();

  const connectors: WizardConnector[] = [];
  for (const def of services.connectors.list()) {
    const description = services.connectors.describe(def.type);
    if (!description) continue;
    const slug = await services.instances.suggestSlug(actor, def.type);
    connectors.push({
      type: def.type,
      displayName: def.displayName,
      version: def.version,
      toolCount: def.tools.length,
      passthrough: description.passthrough,
      suggestedSlug: slug.ok ? slug.value : def.type,
      endpointKeys: description.endpointKeys,
      ...splitFields(description.fields),
    });
  }
  if (connectors.length === 0) notFound();

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <PageHeader
        title="Create an MCP server"
        description="Connect a system once; every user then reaches it through its own endpoint, with the grants you give."
      />
      <NewServerWizard connectors={connectors} redirectUri={await upstreamRedirectUri()} />
    </div>
  );
}
