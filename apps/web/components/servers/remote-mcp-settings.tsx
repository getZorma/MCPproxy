'use client';

import { Alert, Button, FieldError, Form, Input, Label, TextField } from '@heroui/react';
import { ErrorCode } from '@zorma/shared';
import { Check, KeyRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { Section } from '@/components/ui/section';
import type { ActionResult } from '@/lib/actions/action';
import {
  describeChange,
  remoteMcpErrorsFrom,
  remoteMcpFromConfig,
  toRotateInput,
  toUpdateInput,
  validateRemoteMcp,
  type AuthorizationState,
  type RemoteMcpErrors,
  type RemoteMcpFormValue,
} from '@/lib/ui/remote-mcp';
import { RemoteMcpFields } from './remote-mcp-fields';
import type { ServerActions } from './server-actions';

interface SectionProps {
  server: {
    id: string;
    config: Record<string, unknown>;
    secretSet: boolean;
    /** Preformatted, e.g. "2026-12-11 20:04 UTC". */
    secretsRotatedAt: string | null;
  };
  actions: ServerActions;
}

/** Endpoint, authentication and OAuth client settings of a remote MCP server. */
export function RemoteMcpConnectionSection({
  server,
  actions,
  redirectUri,
  authorization,
  hint,
}: SectionProps & {
  redirectUri: string;
  /** The stored OAuth state; `none` for a token server. */
  authorization: AuthorizationState;
  hint: string | null;
}) {
  const gate = useReauthRetry(
    'Changing the endpoint or the credentials needs a fresh confirmation.',
  );
  const stored = useMemo(() => remoteMcpFromConfig(server.config), [server.config]);
  const [value, setValue] = useState<RemoteMcpFormValue>(stored);
  const [errors, setErrors] = useState<RemoteMcpErrors>({});
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const impact = describeChange(stored, value, authorization);
  const askAgain = impact.replacesSecrets;

  async function save(): Promise<ActionResult<null>> {
    setPending(true);
    setMessage(null);
    try {
      const result = await gate.run(() => actions.updateConfig(toUpdateInput(stored, value)));
      if (result.ok) {
        // The typed secrets were sent; keep none of them in the form.
        setValue((current) => ({ ...current, token: '', oauthClientSecret: '' }));
        setMessage({
          ok: true,
          text: impact.needsAuthorization
            ? 'Saved. Authorize the server under “Upstream authorization” before it can be used.'
            : 'Saved. Run “Test now” on the overview to check the connection.',
        });
        return { ok: true, data: null };
      }
      const { fields, other } = remoteMcpErrorsFrom(result.fieldErrors);
      setErrors(fields);
      setMessage({ ok: false, text: other[0] ?? result.message });
      return { ok: false, code: result.code, message: result.message };
    } catch {
      const text = 'Something went wrong. Please try again.';
      setMessage({ ok: false, text });
      return { ok: false, code: ErrorCode.Internal, message: text };
    } finally {
      setPending(false);
    }
  }

  function submit() {
    const found = validateRemoteMcp(value, {
      requireToken: askAgain && value.auth === 'token',
    });
    setErrors(found);
    setMessage(null);
    if (Object.keys(found).length > 0) return;
    if (impact.unchanged) {
      setMessage({ ok: true, text: 'Nothing has changed.' });
      return;
    }
    // Discarding a working authorization is confirmed first; everything else saves directly.
    if (impact.discardsAuthorization) setConfirmOpen(true);
    else void save();
  }

  return (
    <Section
      title="Connection"
      description="Where the gateway connects and how it signs in. Changing the endpoint, the authentication or the OAuth client replaces the stored secrets."
    >
      <Form
        className="flex max-w-xl flex-col gap-5"
        validationBehavior="aria"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <RemoteMcpFields
          value={value}
          onChange={(next) => {
            setValue(next);
            setErrors({});
            setMessage(null);
          }}
          errors={errors}
          redirectUri={redirectUri}
          showToken={askAgain && value.auth === 'token'}
          showClientSecret={askAgain && value.auth === 'oauth'}
          tokenRequired={askAgain}
          secretNote={
            value.auth === 'token'
              ? 'Enter the token again: a new endpoint or authentication replaces the stored one.'
              : 'Enter the client secret again if your client has one: a new endpoint, authentication or client ID replaces the stored one.'
          }
        />

        {impact.discardsAuthorization ? (
          <Alert status="warning" data-testid="discard-warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>Saving discards the stored authorization</Alert.Title>
              <Alert.Description>
                The sign-in at the remote server is bound to the endpoint, the authentication and
                the OAuth client. After saving
                {value.auth === 'oauth'
                  ? ', the server must be authorized again and nobody can use it until then.'
                  : ', the server uses the token instead.'}
              </Alert.Description>
            </Alert.Content>
          </Alert>
        ) : impact.needsAuthorization && !impact.unchanged ? (
          <p className="text-sm text-muted">
            After saving, authorize the gateway at the remote server. Until then the server cannot
            be used.
          </p>
        ) : null}
        {impact.scopesApplyLater ? (
          <p className="text-sm text-muted">
            New scopes apply the next time the server is authorized; the stored authorization keeps
            its current scope.
          </p>
        ) : null}
        {hint ? <p className="text-sm text-muted">{hint}</p> : null}
        {message ? (
          <Alert status={message.ok ? 'success' : 'danger'}>
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{message.text}</Alert.Title>
            </Alert.Content>
          </Alert>
        ) : null}
        <div>
          <Button type="submit" isPending={pending}>
            Save connection
          </Button>
        </div>
      </Form>

      <ConfirmDialog
        isOpen={confirmOpen}
        onOpenChange={setConfirmOpen}
        variant="danger"
        title="Discard the authorization and save?"
        description={
          <>
            The stored sign-in at the remote server is removed.{' '}
            <strong className="font-semibold">
              Everyone who uses this server loses access until it is authorized again.
            </strong>
          </>
        }
        confirmLabel="Discard and save"
        onConfirm={save}
      />
      {gate.dialog}
    </Section>
  );
}

/** Replaces the token (token servers) or the client secret (OAuth servers with their own client). */
export function RemoteMcpCredentialsSection({
  server,
  actions,
  authorization,
}: SectionProps & { authorization: AuthorizationState }) {
  const gate = useReauthRetry('Replacing credentials needs a fresh confirmation.');
  const oauth = server.config.auth === 'oauth';
  const clientId =
    typeof server.config.oauthClientId === 'string' ? server.config.oauthClientId : '';
  const [open, setOpen] = useState(false);
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function rotate() {
    const stored = remoteMcpFromConfig(server.config);
    const typed: RemoteMcpFormValue = oauth
      ? { ...stored, oauthClientSecret: secret }
      : { ...stored, token: secret };
    const problems = validateRemoteMcp(typed, { requireToken: true });
    const problem = oauth ? problems.oauthClientSecret : problems.token;
    if (secret.trim() === '' || problem) {
      setError(problem ?? (oauth ? 'Enter the client secret.' : 'Enter the new token.'));
      return;
    }
    setPending(true);
    setError(null);
    setSaved(null);
    try {
      const result = await gate.run(() => actions.rotateSecrets(toRotateInput(typed)));
      if (!result.ok) {
        const { fields, other } = remoteMcpErrorsFrom(result.fieldErrors);
        setError(fields.token ?? fields.oauthClientSecret ?? other[0] ?? result.message);
        return;
      }
      setSecret('');
      setOpen(false);
      setSaved(
        oauth
          ? 'Saved. The stored authorization was discarded: authorize the server again.'
          : 'The token was replaced.',
      );
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  if (oauth && clientId === '') {
    return (
      <Section title="Credentials" description="How the gateway proves who it is to the server.">
        <p className="text-sm text-muted">
          This server uses dynamic client registration: the gateway registered itself, so there is
          no client secret to manage. To use a client you registered yourself, enter its ID under
          “Connection”.
        </p>
      </Section>
    );
  }

  const label = oauth ? 'Client secret' : 'Token';
  return (
    <Section
      title="Credentials"
      description={
        oauth
          ? 'The client secret of the OAuth client you registered at the server. It is not tested; the next authorization uses it.'
          : 'The new token is tested against the server first. If the test fails, the current one stays in use.'
      }
    >
      <div className="space-y-4">
        {oauth ? null : (
          <p className="flex items-center gap-2 text-sm">
            <KeyRound className="size-4 text-muted" aria-hidden />
            {server.secretSet ? (
              <>
                Token set
                <span aria-hidden className="text-muted">
                  ·
                </span>
                <span className="text-muted">
                  {server.secretsRotatedAt ? `rotated ${server.secretsRotatedAt}` : 'never rotated'}
                </span>
              </>
            ) : (
              'Token not set'
            )}
          </p>
        )}
        {saved ? (
          <p role="status" className="inline-flex items-center gap-1 text-sm text-success">
            <Check className="size-4" aria-hidden /> {saved}
          </p>
        ) : null}
        {open ? (
          <Form
            className="flex max-w-xl flex-col gap-3 rounded-lg border border-border p-4"
            validationBehavior="aria"
            onSubmit={(event) => {
              event.preventDefault();
              void rotate();
            }}
          >
            {oauth && authorization !== 'none' && authorization !== 'not_authorized' ? (
              <Alert status="warning">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Description>
                    Replacing the client secret discards the stored authorization. The server must
                    be authorized again, and nobody can use it until then.
                  </Alert.Description>
                </Alert.Content>
              </Alert>
            ) : null}
            <TextField
              value={secret}
              onChange={(next) => {
                setSecret(next);
                setError(null);
              }}
              isInvalid={Boolean(error)}
              isRequired
              type="password"
              autoComplete="off"
            >
              <Label>{oauth ? 'New client secret' : 'New token'}</Label>
              <Input spellCheck={false} />
              <FieldError>{error}</FieldError>
            </TextField>
            <div className="flex items-center gap-2">
              <Button type="submit" isPending={pending}>
                {oauth ? 'Replace client secret' : 'Test and rotate'}
              </Button>
              <Button
                variant="tertiary"
                onPress={() => {
                  setOpen(false);
                  setSecret('');
                  setError(null);
                }}
                isDisabled={pending}
              >
                Cancel
              </Button>
            </div>
          </Form>
        ) : (
          <Button variant="secondary" onPress={() => setOpen(true)}>
            {oauth ? 'Replace client secret…' : 'Rotate token…'}
            <span className="sr-only"> ({label})</span>
          </Button>
        )}
      </div>
      {gate.dialog}
    </Section>
  );
}
