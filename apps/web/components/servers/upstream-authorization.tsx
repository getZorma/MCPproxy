'use client';

import { Alert, Button } from '@heroui/react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useWithCsrf } from '@/components/csrf';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { CopyButton } from '@/components/ui/copy-button';
import { DescriptionList, Section } from '@/components/ui/section';
import {
  accessTokenText,
  clientText,
  formatInstant,
  isFollowableUrl,
  markerMessage,
  presentStatus,
  scopeList,
  type OAuthMarker,
  type UpstreamOAuthInfo,
} from '@/lib/ui/upstream-oauth';
import { StatusBadge } from './upstream-status';
import {
  disconnectUpstreamAuthorization,
  startUpstreamAuthorization,
} from './upstream-oauth-actions';

export interface AuthorizeButtonProps {
  /** Id of the stored server (admin-managed or the user's own). */
  serverId: string;
  label?: string;
  variant?: 'primary' | 'secondary';
  size?: 'sm' | 'md';
  /** Called with a message when the authorization could not be started. */
  onError?: (message: string | null) => void;
}

/**
 * Starts an authorization and sends the browser to the remote server's sign-in page. Needs a
 * fresh confirmation (password and code), asked for by the usual dialog.
 */
export function AuthorizeButton({
  serverId,
  label = 'Authorize',
  variant = 'primary',
  size = 'md',
  onError,
}: AuthorizeButtonProps) {
  const withCsrf = useWithCsrf();
  const { run, dialog } = useReauthRetry(
    'Signing in at the remote server on behalf of this gateway needs a fresh confirmation.',
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function report(message: string | null) {
    setError(message);
    onError?.(message);
  }

  async function start() {
    setPending(true);
    report(null);
    try {
      const result = await run(() => startUpstreamAuthorization(withCsrf({ id: serverId })));
      if (!result.ok) {
        report(result.message);
        setPending(false);
        return;
      }
      const url = result.data.authorizationUrl;
      if (!isFollowableUrl(url)) {
        report('The remote server sent an address the dashboard will not open.');
        setPending(false);
        return;
      }
      // Stay pending: the browser leaves for the remote server's sign-in page.
      window.location.assign(url);
    } catch {
      report('Something went wrong. Please try again.');
      setPending(false);
    }
  }

  return (
    <>
      <Button variant={variant} size={size} isPending={pending} onPress={() => void start()}>
        <ShieldCheck className="size-4" aria-hidden />
        {label}
      </Button>
      {error && !onError ? (
        <p role="alert" className="basis-full text-sm text-danger">
          {error}
        </p>
      ) : null}
      {dialog}
    </>
  );
}

export interface UpstreamAuthorizationCardProps {
  server: { id: string; displayName: string };
  info: UpstreamOAuthInfo;
  /** Where the remote server's authorization server must send the browser back to. */
  redirectUri: string;
  /** When the page was rendered (ISO), so token expiry reads the same on server and client. */
  renderedAt: string;
}

/** Status of the gateway's sign-in at the remote server, with Authorize and Disconnect. */
export function UpstreamAuthorizationCard({
  server,
  info,
  redirectUri,
  renderedAt,
}: UpstreamAuthorizationCardProps) {
  const router = useRouter();
  const withCsrf = useWithCsrf();
  const [error, setError] = useState<string | null>(null);
  const status = presentStatus(info.status);
  const scopes = scopeList(info.scope);
  const authorizedAt = formatInstant(info.authorizedAt);
  const lastRefresh = formatInstant(info.lastRefreshAt);

  const items = [
    ...(info.status === 'not_authorized'
      ? []
      : [
          { term: 'Issuer', description: info.issuer ?? 'Not known' },
          { term: 'Client', description: <span className="break-all">{clientText(info)}</span> },
          {
            term: 'Scope',
            description:
              scopes.length > 0 ? (
                <code className="font-mono text-xs break-all">{scopes.join(' ')}</code>
              ) : (
                'Not reported'
              ),
          },
          {
            term: 'Authorized by',
            description: info.authorizedBy
              ? `${info.authorizedBy}${authorizedAt ? `, ${authorizedAt}` : ''}`
              : (authorizedAt ?? 'Not known'),
          },
          {
            term: 'Access token',
            description: accessTokenText(info, new Date(renderedAt)),
          },
          { term: 'Last refresh', description: lastRefresh ?? 'Never' },
        ]),
    ...(info.lastError
      ? [
          {
            term: 'Last error',
            description: <span className="text-danger break-words">{info.lastError}</span>,
          },
        ]
      : []),
  ];

  return (
    <Section
      title="Upstream authorization"
      description="One sign-in at the remote server, shared by everyone who uses this server."
      actions={
        <>
          <AuthorizeButton
            serverId={server.id}
            label={status.actionLabel}
            variant={status.needsAction ? 'primary' : 'secondary'}
            size="sm"
            onError={setError}
          />
          {status.canDisconnect ? (
            <ConfirmDialog
              trigger={
                <Button size="sm" variant="danger-soft">
                  Disconnect
                </Button>
              }
              variant="danger"
              title={`Disconnect ${server.displayName}?`}
              description={
                <>
                  The stored authorization is removed (and revoked at the remote server where it
                  supports that).{' '}
                  <strong className="font-semibold">
                    Everyone who uses this server loses access until it is authorized again.
                  </strong>
                </>
              }
              confirmLabel="Disconnect"
              onConfirm={async () => {
                const result = await disconnectUpstreamAuthorization(withCsrf({ id: server.id }));
                router.refresh();
                return result;
              }}
            />
          ) : null}
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={info.status} />
          <span className="text-sm text-muted">{status.summary}</span>
        </div>
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
        {items.length > 0 ? <DescriptionList items={items} /> : null}
        {info.hasRefreshToken || info.status === 'not_authorized' ? null : (
          <p className="text-sm text-muted">
            The remote server issued no refresh token, so this authorization ends when the access
            token runs out; authorize again then.
          </p>
        )}
        <div className="space-y-1 border-t border-separator pt-3 text-sm">
          <p className="flex items-center gap-1.5 text-muted">
            <KeyRound className="size-4 shrink-0" aria-hidden />
            Redirect URI to allow at the remote server:
          </p>
          <p className="flex flex-wrap items-center gap-1">
            <code className="font-mono text-xs break-all" data-testid="redirect-uri">
              {redirectUri}
            </code>
            <CopyButton value={redirectUri} label="Copy redirect URI" />
          </p>
        </div>
      </div>
    </Section>
  );
}

const ALERT_STATUS = { success: 'success', warning: 'warning', danger: 'danger' } as const;

export interface OAuthNoticeProps {
  /** The `?oauth=` marker the callback added. */
  marker: OAuthMarker;
  /** A server's settings page, or a list page (no server known). */
  place?: 'server' | 'list';
}

/**
 * The outcome of an authorization, shown once and dismissible. The marker is removed from the
 * address right away, without a navigation, so a reload does not repeat the message.
 */
export function OAuthNotice({ marker, place = 'server' }: OAuthNoticeProps) {
  const [open, setOpen] = useState(true);
  const message = markerMessage(marker, place);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('oauth')) return;
    url.searchParams.delete('oauth');
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, []);

  if (!open) return null;
  return (
    <Alert status={ALERT_STATUS[message.tone]} data-testid="oauth-notice">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{message.title}</Alert.Title>
        <Alert.Description>{message.description}</Alert.Description>
        <div className="mt-3">
          <Button size="sm" variant="secondary" onPress={() => setOpen(false)}>
            Dismiss
          </Button>
        </div>
      </Alert.Content>
    </Alert>
  );
}
