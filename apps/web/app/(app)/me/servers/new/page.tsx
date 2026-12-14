import { Alert } from '@heroui/react';
import { buttonVariants } from '@heroui/styles';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { NewServerWizard, type WizardConnector } from '@/components/servers/new-server-wizard';
import { PageHeader } from '@/components/ui/page-header';
import { getServices } from '@/lib/server/container';
import { upstreamRedirectUri } from '@/lib/server/server-pages';
import { requireUser } from '@/lib/server/session';
import { splitFields } from '@/lib/ui/connector-form';
import { creationState, targetHint } from '@/lib/ui/own-servers';
import { loadOwnLimits } from '../loaders';

export const metadata = { title: 'Create my own server' };

export default async function NewOwnServerPage() {
  await requireUser();
  const services = await getServices();
  const limits = await loadOwnLimits();
  const creation = creationState(limits);

  const header = (
    <PageHeader
      title="Create my own server"
      eyebrow={
        <Link href="/me/servers" className="hover:underline">
          My servers
        </Link>
      }
      description="Connect a system you run and use it from your MCP clients. Only you can see and use this server."
    />
  );

  if (!creation.canCreate) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-6">
        {header}
        <Alert status={creation.reason === 'quota' ? 'warning' : 'default'}>
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{creation.title}</Alert.Title>
            <Alert.Description>{creation.message}</Alert.Description>
          </Alert.Content>
        </Alert>
        <Link href="/me/servers" className={buttonVariants({ variant: 'secondary' })}>
          Back to my servers
        </Link>
      </div>
    );
  }

  const connectors: WizardConnector[] = [];
  for (const def of services.connectors.list()) {
    const description = services.connectors.describe(def.type);
    if (!description) continue;
    connectors.push({
      type: def.type,
      displayName: def.displayName,
      version: def.version,
      toolCount: def.tools.length,
      passthrough: description.passthrough,
      // The slug prefix is optional here; without one the service derives it from the type.
      suggestedSlug: def.type,
      endpointKeys: description.endpointKeys,
      ...splitFields(description.fields),
    });
  }
  if (connectors.length === 0) notFound();

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      {header}
      <p className="text-sm text-muted" data-testid="quota">
        {creation.summary}
      </p>
      <NewServerWizard
        scope="own"
        connectors={connectors}
        connectionHint={targetHint(limits)}
        redirectUri={await upstreamRedirectUri()}
      />
    </div>
  );
}
