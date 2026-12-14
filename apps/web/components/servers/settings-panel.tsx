'use client';

import { Alert, Button, FieldError, Input, Label, TextField } from '@heroui/react';
import { Check, KeyRound } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import {
  ConnectionSecurityFieldset,
  DEFAULT_TLS_VALUE,
} from '@/components/forms/connection-security-fieldset';
import { SchemaForm } from '@/components/forms/schema-form';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { Section } from '@/components/ui/section';
import type { UpstreamOAuthInfo } from '@/lib/ui/upstream-oauth';
import type { ActionResult } from '@/lib/actions/action';
import type { FieldSpec, FormPayload } from '@/lib/ui/schema-form';
import { scopeView, type ServerScope } from '@/lib/ui/server-scope';
import {
  formatFingerprint,
  shouldOfferObservedFingerprint,
  validateTls,
  type TlsFormValue,
} from '@/lib/ui/tls';
import { stripFieldPrefixes, toTlsInput } from '@/lib/ui/tls-input';
import { endpointChanged, endpointNoun, upstreamHost } from '@/lib/ui/upstream';
import { RemoteMcpConnectionSection, RemoteMcpCredentialsSection } from './remote-mcp-settings';
import { useServerActions, type ServerActions } from './server-actions';
import { OAuthNotice, UpstreamAuthorizationCard } from './upstream-authorization';

export interface SettingsPanelProps {
  server: {
    id: string;
    slug: string;
    displayName: string;
    enabled: boolean;
    config: Record<string, unknown>;
    secretSet: boolean;
    /** Preformatted, e.g. "2026-12-11 20:04 UTC". */
    secretsRotatedAt: string | null;
    tls: {
      mode: TlsFormValue['mode'];
      caPem: string | null;
      fingerprintSha256: string | null;
      observedFingerprintSha256: string | null;
    };
  };
  configFields: FieldSpec[];
  secretFields: FieldSpec[];
  /** Config keys that decide where the credentials are sent. */
  endpointKeys: string[];
  /** Admin servers (default) or the signed-in user's own. */
  scope?: ServerScope;
  /** Shown under the connection form, e.g. which target addresses are allowed. */
  connectionHint?: string | null;
  /**
   * Set for a remote MCP server (the gateway only proxies it): it gets its own connection
   * form instead of the generated one, and an authorization card when it uses OAuth.
   */
  remoteMcp?: {
    redirectUri: string;
    /** `null` for token authentication. */
    oauth: UpstreamOAuthInfo | null;
    /** When the page was rendered (ISO). */
    renderedAt: string;
    /** The `?oauth=` marker of the callback redirect, if any. */
    marker: 'authorized' | 'denied' | 'failed' | null;
  };
}

interface SectionProps {
  server: SettingsPanelProps['server'];
  actions: ServerActions;
}

/** Maps a failed action to the result shape forms expect, with plain field names. */
function failure(result: Extract<ActionResult<unknown>, { ok: false }>): ActionResult<null> {
  return {
    ...result,
    ...(result.fieldErrors ? { fieldErrors: stripFieldPrefixes(result.fieldErrors) } : {}),
  };
}

function toNull(result: ActionResult<unknown>): ActionResult<null> {
  return result.ok ? { ok: true, data: null } : failure(result);
}

export function SettingsPanel({
  server,
  configFields,
  secretFields,
  endpointKeys,
  scope = 'admin',
  connectionHint = null,
  remoteMcp,
}: SettingsPanelProps) {
  const actions = useServerActions(scope, server);
  return (
    <div className="space-y-5">
      {remoteMcp?.marker ? <OAuthNotice marker={remoteMcp.marker} /> : null}
      <RenameSection server={server} actions={actions} />
      {remoteMcp ? (
        <>
          {remoteMcp.oauth ? (
            <UpstreamAuthorizationCard
              server={{ id: server.id, displayName: server.displayName }}
              info={remoteMcp.oauth}
              redirectUri={remoteMcp.redirectUri}
              renderedAt={remoteMcp.renderedAt}
            />
          ) : null}
          <RemoteMcpConnectionSection
            server={server}
            actions={actions}
            redirectUri={remoteMcp.redirectUri}
            authorization={remoteMcp.oauth?.status ?? 'none'}
            hint={connectionHint}
          />
          <RemoteMcpCredentialsSection
            server={server}
            actions={actions}
            authorization={remoteMcp.oauth?.status ?? 'none'}
          />
        </>
      ) : (
        <>
          <ConfigSection
            server={server}
            actions={actions}
            configFields={configFields}
            secretFields={secretFields}
            endpointKeys={endpointKeys}
            hint={connectionHint}
          />
          <CredentialsSection server={server} actions={actions} secretFields={secretFields} />
        </>
      )}
      <SecuritySection server={server} actions={actions} endpointKeys={endpointKeys} />
      <AvailabilitySection server={server} actions={actions} scope={scope} />
      <DeleteSection server={server} actions={actions} scope={scope} />
    </div>
  );
}

function RenameSection({ server, actions }: SectionProps) {
  const [name, setName] = useState(server.displayName);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function save() {
    if (name.trim() === '') {
      setError('Name is required.');
      return;
    }
    setPending(true);
    setError(null);
    setSaved(false);
    try {
      const result = await actions.rename(name);
      if (result.ok) setSaved(true);
      else setError(result.fieldErrors?.displayName ?? result.message);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Section title="Name" description="Shown in the dashboard. The endpoint and slug never change.">
      <form
        className="flex max-w-xl flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <TextField value={name} onChange={setName} isInvalid={Boolean(error)} autoComplete="off">
          <Label>Display name</Label>
          <Input />
          <FieldError>{error}</FieldError>
        </TextField>
        <p className="text-sm text-muted">
          Slug: <code className="font-mono">{server.slug}</code> (fixed, never reused)
        </p>
        <div className="flex items-center gap-3">
          <Button type="submit" isPending={pending}>
            Save name
          </Button>
          {saved ? (
            <span role="status" className="inline-flex items-center gap-1 text-sm text-success">
              <Check className="size-4" aria-hidden /> Saved
            </span>
          ) : null}
        </div>
      </form>
    </Section>
  );
}

function ConfigSection({
  server,
  actions,
  configFields,
  secretFields,
  endpointKeys,
  hint,
}: SectionProps &
  Pick<SettingsPanelProps, 'configFields' | 'secretFields' | 'endpointKeys'> & {
    hint: string | null;
  }) {
  const noun = endpointNoun(endpointKeys);
  const gate = useReauthRetry(
    `Changing the ${noun}, or widening what the server can reach, needs a fresh confirmation.`,
  );

  async function onSubmit(payload: FormPayload): Promise<ActionResult<null>> {
    const urlChanged = endpointChanged(server.config, payload.config, endpointKeys);
    const typed = Object.keys(payload.secrets);
    if (!urlChanged && typed.length > 0) {
      return {
        ok: false,
        code: 'validation_failed',
        message: 'Credentials are replaced under “Rotate credentials”, not here.',
        fieldErrors: Object.fromEntries(
          typed.map((name) => [name, 'Use “Rotate credentials” to replace this.']),
        ),
      };
    }
    if (urlChanged) {
      const missing = secretFields.filter((f) => f.required && !payload.secrets[f.name]);
      if (missing.length > 0) {
        return {
          ok: false,
          code: 'validation_failed',
          message: `Changing the ${noun} needs the credentials again.`,
          fieldErrors: Object.fromEntries(
            missing.map((f) => [f.name, `Re-enter this: it is required when the ${noun} changes.`]),
          ),
        };
      }
    }
    const result = await gate.run(() =>
      actions.updateConfig({
        config: payload.config,
        ...(urlChanged ? { secrets: payload.secrets } : {}),
      }),
    );
    return toNull(result);
  }

  return (
    <Section
      title="Connection"
      description={`Where the gateway connects. Changing the ${noun} means the stored credentials are no longer trusted for the new address, so you enter them again.`}
    >
      <SchemaForm
        className="max-w-xl"
        fields={[...configFields, ...secretFields]}
        initial={server.config}
        secretsSet={server.secretSet ? secretFields.map((f) => f.name) : []}
        submitLabel="Save connection"
        onSubmit={onSubmit}
      />
      {hint ? <p className="mt-3 max-w-xl text-sm text-muted">{hint}</p> : null}
      {gate.dialog}
    </Section>
  );
}

function CredentialsSection({
  server,
  actions,
  secretFields,
}: SectionProps & Pick<SettingsPanelProps, 'secretFields'>) {
  const gate = useReauthRetry('Rotating credentials needs a fresh confirmation.');
  const [open, setOpen] = useState(false);

  async function onSubmit(payload: FormPayload): Promise<ActionResult<null>> {
    const result = await gate.run(() => actions.rotateSecrets(payload.secrets));
    return toNull(result);
  }

  return (
    <Section
      title="Credentials"
      description="The new secret is tested against the server first. If the test fails, the current one stays in use."
    >
      <div className="space-y-4">
        <p className="flex items-center gap-2 text-sm">
          <KeyRound className="size-4 text-muted" aria-hidden />
          {server.secretSet ? (
            <>
              Set
              <span aria-hidden className="text-muted">
                ·
              </span>
              <span className="text-muted">
                {server.secretsRotatedAt ? `rotated ${server.secretsRotatedAt}` : 'never rotated'}
              </span>
            </>
          ) : (
            'Not set'
          )}
        </p>
        {open ? (
          <div className="max-w-xl space-y-3 rounded-lg border border-border p-4">
            <SchemaForm
              fields={secretFields.map((f) => ({ ...f, required: true }))}
              submitLabel="Test and rotate"
              onSubmit={onSubmit}
              onSuccess={() => setOpen(false)}
            />
            <Button variant="tertiary" size="sm" onPress={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button variant="secondary" onPress={() => setOpen(true)}>
            Rotate credentials…
          </Button>
        )}
      </div>
      {gate.dialog}
    </Section>
  );
}

function SecuritySection({
  server,
  actions,
  endpointKeys,
}: SectionProps & Pick<SettingsPanelProps, 'endpointKeys'>) {
  const gate = useReauthRetry(
    'Changing which certificates are trusted needs a fresh confirmation.',
  );
  const [tls, setTls] = useState<TlsFormValue>({
    ...DEFAULT_TLS_VALUE,
    mode: server.tls.mode,
    caPem: server.tls.caPem ?? '',
    fingerprintSha256: server.tls.fingerprintSha256
      ? formatFingerprint(server.tls.fingerprintSha256)
      : '',
    acknowledgedInsecure: server.tls.mode === 'insecure',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const observed = server.tls.observedFingerprintSha256;

  async function save() {
    const found = validateTls(tls);
    setErrors(found);
    setMessage(null);
    if (Object.keys(found).length > 0) return;
    setPending(true);
    try {
      const result = await gate.run(() => actions.setTls(toTlsInput(tls)));
      if (result.ok) {
        setMessage({
          ok: true,
          text: 'Saved. Run “Test now” on the overview to check the connection.',
        });
      } else {
        setErrors(stripFieldPrefixes(result.fieldErrors));
        setMessage({ ok: false, text: result.message });
      }
    } catch {
      setMessage({ ok: false, text: 'Something went wrong. Please try again.' });
    } finally {
      setPending(false);
    }
  }

  return (
    <Section
      title="TLS verification"
      description="How the gateway verifies the certificate of this server. Changes take effect on the next request."
    >
      <div className="max-w-xl space-y-4">
        {observed && shouldOfferObservedFingerprint(server.tls, observed) ? (
          <div className="rounded-lg border border-warning/40 bg-warning-soft p-3 text-sm text-warning-soft-foreground">
            <p>The last failed TLS check saw a certificate with this SHA-256 fingerprint:</p>
            <p className="mt-1 flex flex-wrap items-center gap-2">
              <code className="font-mono text-xs break-all">{formatFingerprint(observed)}</code>
              <Button
                size="sm"
                variant="secondary"
                onPress={() =>
                  setTls({
                    ...DEFAULT_TLS_VALUE,
                    mode: 'pinned',
                    fingerprintSha256: formatFingerprint(observed),
                  })
                }
              >
                Use this fingerprint
              </Button>
            </p>
          </div>
        ) : null}
        <ConnectionSecurityFieldset
          value={tls}
          onChange={(value) => {
            setTls(value);
            setErrors({});
          }}
          host={upstreamHost(server.config, endpointKeys)}
          errors={errors}
        />
        {message ? (
          <Alert status={message.ok ? 'success' : 'danger'}>
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{message.text}</Alert.Title>
            </Alert.Content>
          </Alert>
        ) : null}
        <Button isPending={pending} onPress={() => void save()}>
          Save connection security
        </Button>
      </div>
      {gate.dialog}
    </Section>
  );
}

function AvailabilitySection({ server, actions, scope }: SectionProps & { scope: ServerScope }) {
  const { copy } = scopeView(scope);
  // Enabling brings every grant back at once and needs a fresh confirmation; disabling never does.
  const gate = useReauthRetry(copy.enableReauth);
  const [enabled, setEnabled] = useState(server.enabled);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(next: boolean) {
    setPending(true);
    setError(null);
    try {
      const result = await gate.run(() => actions.setEnabled(next));
      if (result.ok) setEnabled(next);
      else setError(result.message);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Section
      title="Availability"
      description="The emergency stop. It takes effect on the next request; nothing is deleted."
    >
      <div className="space-y-3">
        <p className="text-sm" role="status">
          This server is{' '}
          <strong className={enabled ? 'font-semibold text-success' : 'font-semibold text-warning'}>
            {enabled ? 'enabled' : 'disabled'}
          </strong>
          . <span className="text-muted">{enabled ? copy.enabledHint : copy.disabledHint}</span>
        </p>
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
        {enabled ? (
          <Button variant="danger-soft" isPending={pending} onPress={() => void change(false)}>
            Disable server
          </Button>
        ) : (
          <Button isPending={pending} onPress={() => void change(true)}>
            Enable server
          </Button>
        )}
      </div>
      {gate.dialog}
    </Section>
  );
}

function DeleteSection({ server, actions, scope }: SectionProps & { scope: ServerScope }) {
  const router = useRouter();
  const { copy, listPath } = scopeView(scope);
  const gate = useReauthRetry('Deleting a server needs a fresh confirmation.');

  return (
    <Section
      title="Delete server"
      tone="danger"
      description="Removes the server from the gateway for good."
    >
      <div className="space-y-3 text-sm">
        <ul className="list-disc space-y-1 pl-5 text-muted">
          <li>{copy.deleteBullets[0]}</li>
          <li>
            The slug <code className="font-mono">{server.slug}</code> stays reserved: it can never
            be used for another server, so no client can end up talking to something different under
            the same address.
          </li>
          <li>{copy.deleteBullets[1]}</li>
        </ul>
        <ConfirmDialog
          trigger={<Button variant="danger">Delete server…</Button>}
          title={`Delete ${server.displayName}?`}
          description="This cannot be undone. The credentials are wiped and the slug stays reserved."
          confirmLabel="Delete server"
          variant="danger"
          confirmText={server.slug}
          onConfirm={async () => {
            const result = await gate.run(() => actions.remove());
            if (result.ok) router.push(listPath);
            return result;
          }}
        />
      </div>
      {gate.dialog}
    </Section>
  );
}
