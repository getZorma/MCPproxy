import { Alert } from '@heroui/react';
import { buttonVariants } from '@heroui/styles';
import Link from 'next/link';
import { cn } from '@/components/ui/cn';
import type { DescriptionItem } from '@/components/ui/section';
import { authSummary } from '@/lib/ui/remote-mcp';
import { formatUtc, RISK_CAP_TEXT } from '@/lib/ui/server-view';
import { TLS_MODE_LABELS } from '@/lib/ui/tls';
import { presentStatus, type UpstreamOAuthInfo } from '@/lib/ui/upstream-oauth';
import type { Risk, TlsMode } from '@zorma/shared';
import { StatusBadge } from './upstream-status';
import { AuthorizeButton } from './upstream-authorization';

interface ServerFacts {
  displayName: string;
  enabled: boolean;
  config: Record<string, unknown>;
  maxRisk: Risk;
  tls: { mode: TlsMode };
  createdAt: Date;
}

/**
 * Rows of the overview's description list for a remote MCP server: what is proxied, how the
 * gateway signs in, and no tool counts (there is no catalogue).
 */
export function passthroughOverviewItems({
  server,
  oauth,
  serverPath,
  extra = [],
}: {
  server: ServerFacts;
  oauth: UpstreamOAuthInfo | null;
  /** `/servers/<slug>` or `/me/servers/<slug>`, for the links into the tabs. */
  serverPath: string;
  /** Rows placed before "Created", e.g. "Access: Only you". */
  extra?: DescriptionItem[];
}): DescriptionItem[] {
  const baseUrl = typeof server.config.baseUrl === 'string' ? server.config.baseUrl : null;
  const link = 'text-accent underline-offset-2 hover:underline';
  return [
    { term: 'Connector', description: 'Remote MCP server · passed through' },
    ...(baseUrl
      ? [{ term: 'Upstream', description: <code className="font-mono text-xs">{baseUrl}</code> }]
      : []),
    { term: 'Authentication', description: authSummary(server.config) },
    ...(oauth
      ? [
          {
            term: 'Authorization',
            description: (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <StatusBadge status={oauth.status} />
                {presentStatus(oauth.status).needsAction ? (
                  <Link href={`${serverPath}/settings`} className={link}>
                    Open the authorization
                  </Link>
                ) : null}
              </span>
            ),
          },
        ]
      : []),
    { term: 'Certificate', description: TLS_MODE_LABELS[server.tls.mode] },
    { term: 'State', description: server.enabled ? 'Enabled' : 'Disabled' },
    { term: 'Tools', description: 'Served by the remote server, not listed here' },
    ...(server.maxRisk === 'destructive'
      ? []
      : [
          {
            term: 'Risk cap',
            description: (
              <span className="text-warning">
                {RISK_CAP_TEXT[server.maxRisk].label}: blocks everybody.{' '}
                <Link href={`${serverPath}/tools`} className={link}>
                  Reset it
                </Link>
              </span>
            ),
          },
        ]),
    ...extra,
    { term: 'Created', description: formatUtc(server.createdAt) },
  ];
}

/**
 * Shown above the overview of an OAuth server that cannot be used yet: the call to authorize it.
 * Renders nothing for an authorized server.
 */
export function AuthorizationCallout({
  server,
  oauth,
  serverPath,
}: {
  server: { id: string; displayName: string };
  oauth: UpstreamOAuthInfo | null;
  serverPath: string;
}) {
  if (!oauth) return null;
  const status = presentStatus(oauth.status);
  if (!status.needsAction) return null;
  return (
    <Alert
      status={oauth.status === 'not_authorized' ? 'warning' : 'danger'}
      data-testid="authorize-callout"
    >
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>
          {oauth.status === 'not_authorized'
            ? `${server.displayName} is not authorized yet`
            : `${server.displayName} needs to be authorized again`}
        </Alert.Title>
        <Alert.Description>
          {status.summary} Authorizing signs the gateway in at the remote server once; everyone who
          may use this server then reaches it through that sign-in.
        </Alert.Description>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <AuthorizeButton serverId={server.id} label={status.actionLabel} size="sm" />
          <Link
            href={`${serverPath}/settings`}
            className={cn(buttonVariants({ variant: 'tertiary', size: 'sm' }))}
          >
            Authorization details
          </Link>
        </div>
      </Alert.Content>
    </Alert>
  );
}
