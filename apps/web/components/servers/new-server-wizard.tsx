'use client';

import { Alert, Button, FieldError, Input, Label, TextField } from '@heroui/react';
import { ArrowLeft, Server } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ConnectionSecurityFieldset,
  DEFAULT_TLS_VALUE,
} from '@/components/forms/connection-security-fieldset';
import { SchemaForm } from '@/components/forms/schema-form';
import { ProbeChecklist, type ProbeStep } from '@/components/probe-checklist';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { ProbeResult } from '@/components/servers/probe-result';
import { cn } from '@/components/ui/cn';
import { Panel } from '@/components/ui/section';
import { WizardStepper } from '@/components/wizard-stepper';
import type { ActionResult } from '@/lib/actions/action';
import type { ProbeView } from '@/lib/ui/probe';
import type { FieldSpec, FormPayload } from '@/lib/ui/schema-form';
import { slugPrefixFromName, slugPrefixProblem, slugPreview } from '@/lib/ui/own-servers';
import { scopeView, type ServerScope } from '@/lib/ui/server-scope';
import { slugFromName, slugProblem } from '@/lib/ui/slug';
import { hostOf, validateTls, type TlsFormValue } from '@/lib/ui/tls';
import { stripFieldPrefixes, toTlsInput } from '@/lib/ui/tls-input';
import { useCreateServerActions } from './server-actions';

export interface WizardConnector {
  type: string;
  displayName: string;
  version: string;
  toolCount: number;
  suggestedSlug: string;
  config: FieldSpec[];
  secrets: FieldSpec[];
}

type Step = 'connector' | 'configure' | 'test';

interface Draft {
  config: FormPayload['config'];
  /** Held in memory only, so the test and the create call can send them. Never shown again. */
  secrets: Record<string, string>;
}

const RUNNING: ProbeStep[] = [
  { id: 'dns_tcp', status: 'running' },
  { id: 'tls', status: 'pending' },
  { id: 'auth', status: 'pending' },
  { id: 'privileges', status: 'pending' },
  { id: 'version', status: 'pending' },
];

export interface NewServerWizardProps {
  connectors: WizardConnector[];
  /**
   * `admin` (default): a shared server with a slug the admin picks. `own`: a server of the
   * signed-in user; the slug is an optional prefix and the service appends a random suffix.
   */
  scope?: ServerScope;
  /** Shown under the connection form, e.g. which target addresses are allowed. */
  connectionHint?: string | null;
}

export function NewServerWizard({
  connectors,
  scope = 'admin',
  connectionHint = null,
}: NewServerWizardProps) {
  const router = useRouter();
  const actions = useCreateServerActions(scope);
  const own = scope === 'own';
  const gate = useReauthRetry(
    'Creating a server with certificate verification off needs a fresh confirmation.',
  );

  const [step, setStep] = useState<Step>('connector');
  const [connectorType, setConnectorType] = useState<string | null>(
    connectors.length === 1 ? connectors[0]!.type : null,
  );
  const connector = connectors.find((c) => c.type === connectorType) ?? null;

  const [displayName, setDisplayName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [identityErrors, setIdentityErrors] = useState<{ displayName?: string; slug?: string }>({});
  const [tls, setTls] = useState<TlsFormValue>(DEFAULT_TLS_VALUE);
  const [tlsErrors, setTlsErrors] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<Draft | null>(null);

  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeView | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const autoRun = useRef(false);

  // Own servers: an empty prefix is fine, the service then derives one from the connector type.
  const effectiveSlug = own ? slug : slug || connector?.suggestedSlug || '';

  function chooseConnector(type: string) {
    setConnectorType(type);
    setDraft(null);
    setProbe(null);
  }

  function onNameChange(value: string) {
    setDisplayName(value);
    if (!slugTouched) setSlug(own ? slugPrefixFromName(value) : slugFromName(value));
    setIdentityErrors(({ displayName: _removed, ...rest }) => rest);
  }

  /** Step 2 → 3: validate what the form cannot, keep the values, move on. */
  async function onConfigure(payload: FormPayload): Promise<ActionResult<null>> {
    const identity: { displayName?: string; slug?: string } = {};
    if (displayName.trim() === '') identity.displayName = 'Name is required.';
    const problem = own ? slugPrefixProblem(effectiveSlug) : slugProblem(effectiveSlug);
    if (problem) identity.slug = problem;
    const tlsProblems = validateTls(tls);
    setIdentityErrors(identity);
    setTlsErrors(tlsProblems);
    if (Object.keys(identity).length > 0 || Object.keys(tlsProblems).length > 0) {
      return { ok: false, code: 'validation_failed', message: 'Check the highlighted fields.' };
    }
    setDraft({ config: payload.config, secrets: { ...draft?.secrets, ...payload.secrets } });
    setSlug(effectiveSlug);
    setProbe(null);
    setProbeError(null);
    setCreateError(null);
    autoRun.current = false;
    return { ok: true, data: null };
  }

  const runProbe = useCallback(
    async (tlsValue: TlsFormValue) => {
      if (!connector || !draft) return;
      setProbing(true);
      setProbe(null);
      setProbeError(null);
      try {
        const result = await actions.probeNew({
          connectorType: connector.type,
          config: draft.config,
          secrets: draft.secrets,
          tls: toTlsInput(tlsValue),
        });
        if (result.ok) setProbe(result.data);
        else setProbeError(result.message);
      } catch {
        setProbeError('Something went wrong. Please try again.');
      } finally {
        setProbing(false);
      }
    },
    [connector, draft, actions],
  );

  // Entering the test step runs the test once.
  useEffect(() => {
    if (step !== 'test' || autoRun.current) return;
    autoRun.current = true;
    void runProbe(tls);
  }, [step, tls, runProbe]);

  function pinObservedCertificate(fingerprint: string) {
    const next: TlsFormValue = {
      ...DEFAULT_TLS_VALUE,
      mode: 'pinned',
      fingerprintSha256: fingerprint,
    };
    setTls(next);
    void runProbe(next);
  }

  function reconfigure(next?: Partial<TlsFormValue>) {
    if (next) setTls((current) => ({ ...current, ...next }));
    setStep('configure');
  }

  async function create() {
    if (!connector || !draft) return;
    setCreating(true);
    setCreateError(null);
    try {
      const result = await gate.run(() =>
        actions.create({
          connectorType: connector.type,
          slug: effectiveSlug,
          displayName: displayName.trim(),
          config: draft.config,
          secrets: draft.secrets,
          tls: toTlsInput(tls),
        }),
      );
      if (result.ok) {
        router.push(scopeView(scope).donePath(result.data.slug));
        return;
      }
      const fields = stripFieldPrefixes(result.fieldErrors);
      // A refused target address comes back on `config.baseUrl`: show it in the form.
      if (own && fields.baseUrl && !fields.slug && !fields.displayName) {
        setCreateError(`Base URL: ${fields.baseUrl}`);
        return;
      }
      if (fields.slug || fields.displayName) {
        setIdentityErrors({
          ...(fields.slug ? { slug: fields.slug } : {}),
          ...(fields.displayName ? { displayName: fields.displayName } : {}),
        });
        setStep('configure');
        return;
      }
      setCreateError(result.message);
    } catch {
      setCreateError('Something went wrong. Please try again.');
    } finally {
      setCreating(false);
    }
  }

  const host = hostOf(typeof draft?.config.baseUrl === 'string' ? draft.config.baseUrl : '');

  return (
    <div className="space-y-6">
      <WizardStepper current={step} />

      {step === 'connector' ? (
        <section aria-labelledby="connector-heading" className="space-y-4">
          <h2 id="connector-heading" className="text-base font-semibold">
            Choose a connector
          </h2>
          <ul className="grid gap-3 sm:grid-cols-2">
            {connectors.map((c) => (
              <li key={c.type}>
                <button
                  type="button"
                  aria-pressed={c.type === connectorType}
                  onClick={() => chooseConnector(c.type)}
                  className={cn(
                    'flex w-full items-start gap-3 rounded-xl border bg-surface p-4 text-left outline-none',
                    'focus-visible:ring-2 focus-visible:ring-focus',
                    c.type === connectorType
                      ? 'border-accent ring-1 ring-accent'
                      : 'border-border hover:border-muted',
                  )}
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-default text-muted">
                    <Server className="size-5" aria-hidden />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-foreground">
                      {c.displayName}
                    </span>
                    <span className="block text-xs text-muted">
                      {c.toolCount} tools · connector v{c.version}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <Button isDisabled={!connector} onPress={() => setStep('configure')}>
            Continue
          </Button>
        </section>
      ) : null}

      {step === 'configure' && connector ? (
        <section aria-labelledby="configure-heading" className="space-y-5">
          <h2 id="configure-heading" className="text-base font-semibold">
            Configure {connector.displayName}
          </h2>

          <Panel className="space-y-4">
            <TextField
              value={displayName}
              onChange={onNameChange}
              isInvalid={Boolean(identityErrors.displayName)}
              isRequired
              autoComplete="off"
            >
              <Label>Name</Label>
              <Input placeholder="Lab cluster" />
              <p className="text-xs text-muted">Shown in the dashboard. You can rename it later.</p>
              <FieldError>{identityErrors.displayName}</FieldError>
            </TextField>
            <TextField
              value={effectiveSlug}
              onChange={(value) => {
                setSlug(value);
                setSlugTouched(true);
                setIdentityErrors(({ slug: _removed, ...rest }) => rest);
              }}
              isInvalid={Boolean(identityErrors.slug)}
              isRequired={!own}
              autoComplete="off"
            >
              <Label>{own ? 'Slug prefix' : 'Slug'}</Label>
              <Input spellCheck={false} className="font-mono" />
              {own ? (
                <p className="text-xs text-muted">
                  Optional. The endpoint becomes{' '}
                  <code className="font-mono">
                    /mcp/{slugPreview(effectiveSlug, connector.type)}
                  </code>
                  , with a random suffix so nobody can guess it.{' '}
                  <strong className="font-semibold">The slug cannot be changed later.</strong>
                </p>
              ) : (
                <p className="text-xs text-muted">
                  The endpoint becomes{' '}
                  <code className="font-mono">/mcp/{effectiveSlug || '<slug>'}</code>.{' '}
                  <strong className="font-semibold">The slug cannot be changed later</strong> and is
                  never reused, even after the server is deleted.
                </p>
              )}
              <FieldError>{identityErrors.slug}</FieldError>
            </TextField>
          </Panel>

          <SchemaForm
            fields={[...connector.config, ...connector.secrets]}
            {...(draft ? { initial: draft.config } : {})}
            secretsSet={draft ? Object.keys(draft.secrets) : []}
            submitLabel="Continue to connection test"
            onSubmit={onConfigure}
            onSuccess={() => setStep('test')}
          >
            <ConnectionSecurityFieldset
              value={tls}
              onChange={(value) => {
                setTls(value);
                setTlsErrors({});
              }}
              host={hostOf(urlFromForm(draft))}
              errors={tlsErrors}
            />
            {connectionHint ? (
              <p className="text-sm text-muted" data-testid="connection-hint">
                {connectionHint}
              </p>
            ) : null}
          </SchemaForm>

          <Button variant="tertiary" onPress={() => setStep('connector')}>
            <ArrowLeft className="size-4" aria-hidden /> Back
          </Button>
        </section>
      ) : null}

      {step === 'test' && connector ? (
        <section aria-labelledby="test-heading" className="space-y-4">
          <h2 id="test-heading" className="text-base font-semibold">
            Test connection
          </h2>
          <p className="text-sm text-muted">
            The gateway connects to {host || 'the server'} with the settings you entered. Nothing is
            saved yet.
          </p>

          {probing ? <ProbeChecklist steps={RUNNING} /> : null}
          {probeError ? (
            <Alert status="danger">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>The test could not run</Alert.Title>
                <Alert.Description>{probeError}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
          {probe && !probing ? <ProbeResult view={probe} /> : null}

          {probe && !probing && probe.tlsFailure ? (
            <div className="flex flex-wrap gap-2" data-testid="tls-failure-actions">
              {probe.observedFingerprintSha256 ? (
                <Button onPress={() => pinObservedCertificate(probe.observedFingerprintSha256!)}>
                  Pin this certificate
                </Button>
              ) : null}
              <Button variant="secondary" onPress={() => reconfigure({ mode: 'custom_ca' })}>
                Use a custom CA instead
              </Button>
              <Button
                variant="danger-soft"
                onPress={() => reconfigure({ mode: 'insecure', acknowledgedInsecure: false })}
              >
                Turn off verification…
              </Button>
            </div>
          ) : null}

          {createError ? (
            <Alert status="danger">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>{createError}</Alert.Title>
              </Alert.Content>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="tertiary" onPress={() => setStep('configure')} isDisabled={creating}>
              <ArrowLeft className="size-4" aria-hidden /> Back
            </Button>
            <Button
              variant="secondary"
              isDisabled={probing || creating}
              onPress={() => void runProbe(tls)}
            >
              Test again
            </Button>
            {probe?.ok ? (
              <Button isPending={creating} onPress={() => void create()}>
                Create server
              </Button>
            ) : probe || probeError ? (
              <Button variant="outline" isPending={creating} onPress={() => void create()}>
                Create without a passing test
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}

      {gate.dialog}
    </div>
  );
}

function urlFromForm(draft: Draft | null): string {
  return typeof draft?.config.baseUrl === 'string' ? draft.config.baseUrl : '';
}
