'use client';

import {
  Alert,
  Button,
  Description,
  Input,
  Label,
  Radio,
  RadioGroup,
  Tabs,
  TextField,
} from '@heroui/react';
import { KeyRound } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useWithCsrf } from '@/components/csrf';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { PlainCode } from '@/components/ui/plain-code';
import { Section } from '@/components/ui/section';
import { allSnippets, TOKEN_PLACEHOLDER, type SnippetClientId } from '@/lib/snippets';
import { GATEWAY_TOKEN_NOTE, PASSTHROUGH_TOKEN_TEXT } from '@/lib/ui/passthrough';
import type { ExpiryChoice } from '@/lib/ui/token-time';
import { createTokenAction } from '../tokens/actions';

export interface ConnectServer {
  instanceId: string;
  slug: string;
  name: string;
  endpoint: string;
  /** The user's own server rather than one a grant gives access to. */
  owned?: boolean;
  /** A remote MCP server the gateway only proxies. */
  passthrough?: boolean;
}

export interface ConnectWizardProps {
  servers: ConnectServer[];
  /** Server preselected through `?server=`. */
  initialSlug?: string;
  expiry: ExpiryChoice;
  maxLifetimeDays: number;
}

const CLIENT_LABEL: Record<SnippetClientId, string> = {
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  vscode: 'VS Code',
  'claude-desktop': 'Claude Desktop',
  curl: 'curl',
};

/** Pick a server and a client, optionally mint a token, copy the ready-made configuration. */
export function ConnectWizard({
  servers,
  initialSlug,
  expiry,
  maxLifetimeDays,
}: ConnectWizardProps) {
  const withCsrf = useWithCsrf();
  const { run, dialog } = useReauthRetry(
    'A token without a risk limit can use destructive tools. Confirm your password and code to create it.',
  );

  const [slug, setSlug] = useState(
    servers.find((s) => s.slug === initialSlug)?.slug ?? servers[0]?.slug ?? '',
  );
  const [client, setClient] = useState<SnippetClientId>('claude-code');
  const [fresh, setFresh] = useState<{ slug: string; token: string } | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState('');
  const [expiresOn, setExpiresOn] = useState(expiry.defaultOn);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const server = servers.find((s) => s.slug === slug);
  if (!server) return null;
  const token = fresh?.slug === slug ? fresh.token : undefined;
  const snippets = allSnippets({
    name: server.slug,
    url: server.endpoint,
    ...(token && { token }),
    ...(server.passthrough && { passthrough: true }),
  });

  async function createToken(event: FormEvent) {
    event.preventDefault();
    if (!server) return;
    const tokenName = name.trim() || `${CLIENT_LABEL[client]} · ${server.slug}`;
    setPending(true);
    setError(null);
    try {
      const result = await run(() =>
        createTokenAction(
          withCsrf({
            name: tokenName,
            expiresOn: expiresOn || null,
            instanceIds: [server.instanceId],
          }),
        ),
      );
      if (!result.ok) {
        setError(result.fieldErrors?.expiresOn ?? result.fieldErrors?.name ?? result.message);
        return;
      }
      setFresh({ slug: server.slug, token: result.data.plaintext });
      setFormOpen(false);
      setName('');
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-5">
      <Section title="1. Choose a server">
        <RadioGroup aria-label="Server" value={slug} onChange={setSlug} className="gap-2">
          {servers.map((s) => (
            <Radio key={s.slug} value={s.slug}>
              <Radio.Content>
                <Radio.Control>
                  <Radio.Indicator />
                </Radio.Control>
                <span className="font-medium">{s.name}</span>
                {s.owned ? (
                  <span className="rounded-full bg-default px-2 py-0.5 text-xs text-muted">
                    Yours
                  </span>
                ) : null}
                {s.passthrough ? (
                  <span className="rounded-full bg-default px-2 py-0.5 text-xs text-muted">
                    Passed through
                  </span>
                ) : null}
              </Radio.Content>
              <Description className="ml-6 font-mono break-all">{s.endpoint}</Description>
            </Radio>
          ))}
        </RadioGroup>
      </Section>

      <Section
        title="2. Get a token"
        description="Your client sends a personal access token with every request. The token only works for this server."
      >
        {server.passthrough ? (
          <div className="mb-4 space-y-1 text-sm text-muted" data-testid="passthrough-token-note">
            <p>{GATEWAY_TOKEN_NOTE}</p>
            <p>{PASSTHROUGH_TOKEN_TEXT}</p>
          </div>
        ) : null}
        {token ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>Your new token is in the configuration below</Alert.Title>
              <Alert.Description>
                Copy the configuration now. This is the only time the token is shown; it is gone
                once you leave this page or press the button.
              </Alert.Description>
              <div className="mt-3">
                <Button size="sm" variant="secondary" onPress={() => setFresh(null)}>
                  I have copied it
                </Button>
              </div>
            </Alert.Content>
          </Alert>
        ) : formOpen ? (
          <form className="max-w-md space-y-4" noValidate onSubmit={createToken}>
            <TextField value={name} onChange={setName} autoComplete="off">
              <Label>Name</Label>
              <Input placeholder={`${CLIENT_LABEL[client]} · ${server.slug}`} maxLength={128} />
            </TextField>
            <TextField type="date" value={expiresOn} onChange={setExpiresOn}>
              <Label>Expires</Label>
              <Input min={expiry.minOn} max={expiry.maxOn} />
              <Description>
                Last day, in UTC. At most {maxLifetimeDays} days from today.
              </Description>
            </TextField>
            {error ? (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button type="submit" isPending={pending}>
                Create token
              </Button>
              <Button variant="tertiary" onPress={() => setFormOpen(false)} isDisabled={pending}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="secondary" onPress={() => setFormOpen(true)}>
              <KeyRound className="size-4" aria-hidden />
              Create a token for this server
            </Button>
            <p className="text-sm text-muted">
              Or use a token you already have: replace{' '}
              <code className="font-mono text-xs">{TOKEN_PLACEHOLDER}</code> below.
            </p>
          </div>
        )}
      </Section>

      <Section title="3. Configure your client">
        {server.passthrough ? (
          <p className="mb-3 text-sm text-muted">
            Your client talks to the remote server through the gateway and sees the tools the remote
            server offers.
          </p>
        ) : null}
        <Tabs selectedKey={client} onSelectionChange={(key) => setClient(key as SnippetClientId)}>
          <Tabs.ListContainer>
            <Tabs.List aria-label="MCP client">
              {snippets.map((snippet) => (
                <Tabs.Tab key={snippet.id} id={snippet.id}>
                  {snippet.label}
                  <Tabs.Indicator />
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </Tabs.ListContainer>
          {snippets.map((snippet) => (
            <Tabs.Panel key={snippet.id} id={snippet.id} className="pt-3">
              <div className="space-y-3">
                <PlainCode code={snippet.code} title={snippet.target} />
                <p className="text-sm text-muted">{snippet.hint}</p>
              </div>
            </Tabs.Panel>
          ))}
        </Tabs>
      </Section>
      {dialog}
    </div>
  );
}
