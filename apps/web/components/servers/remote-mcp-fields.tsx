'use client';

import { Description, FieldError, Input, Label, Radio, RadioGroup, TextField } from '@heroui/react';
import { useState } from 'react';
import { CopyButton } from '@/components/ui/copy-button';
import {
  DEFAULT_HEADER_NAME,
  DEFAULT_HEADER_SCHEME,
  headerExample,
  isPlainHttpUrl,
  type RemoteMcpAuth,
  type RemoteMcpErrors,
  type RemoteMcpFormValue,
} from '@/lib/ui/remote-mcp';

export interface RemoteMcpFieldsProps {
  value: RemoteMcpFormValue;
  onChange: (value: RemoteMcpFormValue) => void;
  errors: RemoteMcpErrors;
  /** `<PUBLIC_BASE_URL>/oauth/upstream/callback`, for providers that need it registered. */
  redirectUri: string;
  /** Show the token input (token authentication). */
  showToken: boolean;
  /** Show the client secret input (OAuth with a pre-registered client). */
  showClientSecret: boolean;
  /** Explains why a secret is asked for again when editing. */
  secretNote?: string | null;
  /** The token is required (a new server, or a change that replaces the stored secrets). */
  tokenRequired?: boolean;
  /** Notes under the form, e.g. what the OAuth flow does next. */
  authorizeNote?: string | null;
}

const AUTH_OPTIONS: { id: RemoteMcpAuth; label: string; hint: string }[] = [
  {
    id: 'token',
    label: 'Access token',
    hint: 'A static token that the gateway sends in a header with every request.',
  },
  {
    id: 'oauth',
    label: 'OAuth 2',
    hint: 'The gateway signs in at the server once, with OAuth. Authorize it after creating the server.',
  },
];

/**
 * The fields of a remote MCP server: endpoint, how the gateway authenticates and the settings
 * of that mode. The caller owns the form element and the submit button.
 */
export function RemoteMcpFields({
  value,
  onChange,
  errors,
  redirectUri,
  showToken,
  showClientSecret,
  secretNote = null,
  tokenRequired = true,
  authorizeNote = null,
}: RemoteMcpFieldsProps) {
  const set = (patch: Partial<RemoteMcpFormValue>) => onChange({ ...value, ...patch });
  const customHeader =
    value.headerName !== DEFAULT_HEADER_NAME || value.headerScheme !== DEFAULT_HEADER_SCHEME;
  const [advanced, setAdvanced] = useState(customHeader);
  const headerError = Boolean(errors.headerName || errors.headerScheme);

  return (
    <div className="flex flex-col gap-5">
      <TextField
        value={value.baseUrl}
        onChange={(baseUrl) => set({ baseUrl })}
        isInvalid={Boolean(errors.baseUrl)}
        isRequired
        type="url"
        name="baseUrl"
      >
        <Label>MCP endpoint URL</Label>
        <Input placeholder="https://mcp.example.com/mcp" inputMode="url" spellCheck={false} />
        <p className="text-xs text-muted">
          The full address of the remote MCP server (Streamable HTTP), including the path. Use
          https; plain http works with token authentication only.
        </p>
        {isPlainHttpUrl(value.baseUrl) && (
          <p className="text-xs text-warning" data-testid="remote-plain-http">
            Plain http: requests, answers and the token travel unencrypted. Use it only on a trusted
            network.
          </p>
        )}
        <FieldError>{errors.baseUrl}</FieldError>
      </TextField>

      <RadioGroup
        aria-label="Authentication"
        value={value.auth}
        onChange={(auth) => set({ auth: auth as RemoteMcpAuth })}
        className="gap-2"
      >
        <Label>Authentication</Label>
        {AUTH_OPTIONS.map((option) => (
          <Radio key={option.id} value={option.id}>
            <Radio.Content>
              <Radio.Control>
                <Radio.Indicator />
              </Radio.Control>
              <span className="font-medium">{option.label}</span>
            </Radio.Content>
            <Description className="ml-6">{option.hint}</Description>
          </Radio>
        ))}
      </RadioGroup>

      {value.auth === 'token' ? (
        <>
          {showToken ? (
            <TextField
              value={value.token}
              onChange={(token) => set({ token })}
              isInvalid={Boolean(errors.token)}
              isRequired={tokenRequired}
              type="password"
              name="token"
              autoComplete="off"
            >
              <Label>Token</Label>
              <Input spellCheck={false} />
              <p className="text-xs text-muted">
                {secretNote ??
                  'The token of the remote server. It is stored encrypted and never shown again.'}
              </p>
              <FieldError>{errors.token}</FieldError>
            </TextField>
          ) : null}

          <details
            open={advanced || headerError}
            onToggle={(event) => setAdvanced(event.currentTarget.open)}
            className="rounded-lg border border-border px-3 py-2"
          >
            <summary className="cursor-pointer text-sm font-medium">
              Advanced: header name and scheme
            </summary>
            <div className="mt-3 flex flex-col gap-4">
              <p className="text-sm text-muted">
                Most servers expect the defaults. Change them only if the server reads its token
                from another header or without a scheme.
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                <TextField
                  value={value.headerName}
                  onChange={(headerName) => set({ headerName })}
                  isInvalid={Boolean(errors.headerName)}
                  name="headerName"
                  autoComplete="off"
                >
                  <Label>Header name</Label>
                  <Input spellCheck={false} className="font-mono" />
                  <FieldError>{errors.headerName}</FieldError>
                </TextField>
                <TextField
                  value={value.headerScheme}
                  onChange={(headerScheme) => set({ headerScheme })}
                  isInvalid={Boolean(errors.headerScheme)}
                  name="headerScheme"
                  autoComplete="off"
                >
                  <Label>Scheme</Label>
                  <Input spellCheck={false} className="font-mono" />
                  <p className="text-xs text-muted">Leave empty to send the token on its own.</p>
                  <FieldError>{errors.headerScheme}</FieldError>
                </TextField>
              </div>
              <p className="text-sm">
                <span className="text-muted">The gateway will send </span>
                <code className="font-mono text-xs break-all" data-testid="header-example">
                  {headerExample(value)}
                </code>
              </p>
            </div>
          </details>
        </>
      ) : (
        <>
          <TextField
            value={value.oauthClientId}
            onChange={(oauthClientId) => set({ oauthClientId })}
            isInvalid={Boolean(errors.oauthClientId)}
            name="oauthClientId"
            autoComplete="off"
          >
            <Label>Client ID (optional)</Label>
            <Input spellCheck={false} />
            <p className="text-xs text-muted">
              Leave empty and the gateway registers itself at the server (dynamic client
              registration), if the server supports that. Otherwise enter the client you registered
              there.
            </p>
            <FieldError>{errors.oauthClientId}</FieldError>
          </TextField>

          {showClientSecret ? (
            <TextField
              value={value.oauthClientSecret}
              onChange={(oauthClientSecret) => set({ oauthClientSecret })}
              isInvalid={Boolean(errors.oauthClientSecret)}
              type="password"
              name="oauthClientSecret"
              autoComplete="off"
            >
              <Label>Client secret (optional)</Label>
              <Input spellCheck={false} />
              <p className="text-xs text-muted">
                {secretNote ??
                  'Only for a pre-registered client that has a secret. Stored encrypted and never shown again.'}
              </p>
              <FieldError>{errors.oauthClientSecret}</FieldError>
            </TextField>
          ) : null}

          <TextField
            value={value.oauthScopes}
            onChange={(oauthScopes) => set({ oauthScopes })}
            isInvalid={Boolean(errors.oauthScopes)}
            name="oauthScopes"
            autoComplete="off"
          >
            <Label>Scopes (optional)</Label>
            <Input spellCheck={false} className="font-mono" />
            <p className="text-xs text-muted">
              Separated by spaces. Leave empty for the scopes the server asks for.
            </p>
            <FieldError>{errors.oauthScopes}</FieldError>
          </TextField>

          <div className="space-y-1 rounded-lg border border-border bg-background-secondary px-3 py-2.5 text-sm">
            <p className="font-medium text-foreground">Redirect URI</p>
            <p className="flex flex-wrap items-center gap-1">
              <code className="font-mono text-xs break-all" data-testid="redirect-uri">
                {redirectUri}
              </code>
              <CopyButton value={redirectUri} label="Copy redirect URI" />
            </p>
            <p className="text-xs text-muted">
              If you registered a client at the server yourself, allow this address there. With
              dynamic registration nothing needs to be done.
            </p>
          </div>

          {authorizeNote ? <p className="text-sm text-muted">{authorizeNote}</p> : null}
        </>
      )}
    </div>
  );
}
