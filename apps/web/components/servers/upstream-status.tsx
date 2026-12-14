import { CircleCheck, CircleX, ShieldQuestionMark, Waypoints } from 'lucide-react';
import { cn } from '@/components/ui/cn';
import { presentStatus, type StatusTone, type UpstreamOAuthState } from '@/lib/ui/upstream-oauth';

const TONE: Record<StatusTone, string> = {
  success: 'bg-success-soft text-success-soft-foreground',
  warning: 'bg-warning-soft text-warning-soft-foreground',
  danger: 'bg-danger-soft text-danger-soft-foreground',
  default: 'bg-default text-default-foreground',
};

const ICON: Record<UpstreamOAuthState, typeof CircleCheck> = {
  authorized: CircleCheck,
  not_authorized: ShieldQuestionMark,
  reauthorization_required: CircleX,
};

const CHIP = 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium';

/** "Authorized", "Not authorized" or "Authorization required again": icon, colour and text. */
export function StatusBadge({
  status,
  className,
}: {
  status: UpstreamOAuthState;
  className?: string;
}) {
  const { label, tone } = presentStatus(status);
  const Icon = ICON[status];
  return (
    <span className={cn(CHIP, TONE[tone], className)}>
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {label}
    </span>
  );
}

/** Marks a remote MCP server the gateway only proxies. */
export function PassthroughBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(CHIP, TONE.default, className)}
      title="The tools are served by the remote MCP server; the gateway passes them through."
    >
      <Waypoints className="size-3.5 shrink-0" aria-hidden />
      Passed through
    </span>
  );
}

/**
 * The line under a server's name in lists: its connector, and for a remote MCP server that it is
 * passed through, how it authenticates, and whether OAuth still needs an authorization.
 */
export function ServerKindLine({
  connectorDisplayName,
  passthrough,
  config,
  oauthState,
}: {
  connectorDisplayName: string;
  passthrough: boolean;
  config: Record<string, unknown>;
  /** OAuth state of an OAuth server; `undefined` for token servers and other connectors. */
  oauthState?: UpstreamOAuthState | undefined;
}) {
  if (!passthrough) return <p className="text-xs text-muted">{connectorDisplayName}</p>;
  const auth = config.auth === 'oauth' ? 'OAuth 2' : 'access token';
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <p className="text-xs text-muted">
        {connectorDisplayName} · passed through · {auth}
      </p>
      {oauthState && oauthState !== 'authorized' ? <StatusBadge status={oauthState} /> : null}
    </div>
  );
}
