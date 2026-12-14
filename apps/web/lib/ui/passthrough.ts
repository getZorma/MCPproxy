/**
 * Wording and small rules for passthrough servers (a remote MCP server the gateway only
 * proxies). Their tools cannot be listed, filtered or classified, and a tool without a risk
 * counts as destructive, so access is all-or-nothing: see `decideFullAccess` in `@zorma/auth`.
 */

/** The `fullAccess` decision `explainAccess` reports per instance. */
export interface FullAccess {
  allowed: boolean;
  denyReason?: string | undefined;
  grantIds?: readonly string[] | undefined;
}

/** One sentence for tooltips and the intro of every place that explains the rule. */
export const PASSTHROUGH_RULE =
  'The tools of a passed-through server are served by the remote server, so the gateway cannot tell them apart. Every tool counts as destructive: using the server takes a whole-server grant (or the destructive level), a server risk cap of “destructive” and a token without a lower risk limit.';

/** The rule for the owner of a server of their own: no grants are involved. */
export const PASSTHROUGH_RULE_OWN =
  'The tools of a passed-through server are served by the remote server, so the gateway cannot tell them apart. Every tool counts as destructive: using the server takes a risk cap of “destructive” and a token without a lower risk limit.';

/** What the Tools tab says in place of a catalogue. */
export function passthroughToolsText(own: boolean): string {
  return `The tools of this server are served by the remote MCP server and passed through unchanged. The gateway does not list, switch or classify them. ${
    own
      ? 'Every call still needs one of your tokens'
      : 'Every call is still checked against the grants'
  }, and is written to the activity log as “unclassified”.`;
}

/** A token's risk limit below destructive cannot use a passed-through server. */
export const PASSTHROUGH_TOKEN_TEXT =
  'A token limited to read or write cannot use a passed-through server: its tools cannot be classified, so they count as destructive.';

/** Said wherever a client is configured for such a server. */
export const GATEWAY_TOKEN_NOTE =
  'Use your gateway token here, never the credential of the remote server. The gateway adds that itself and never shows it.';

/** The access text for the server list chips and cards. */
export const FULL_ACCESS_TEXT = 'full access, passed through';

export type Audience = 'you' | 'user';

/** Why a passed-through server is closed to someone, or `null` when it is open. */
export function fullAccessProblem(access: FullAccess, audience: Audience): string | null {
  if (access.allowed) return null;
  switch (access.denyReason) {
    case 'instance_unavailable':
      return 'The server is switched off.';
    case 'instance_max_risk':
      return audience === 'you'
        ? 'An administrator limited this server below “destructive”. A passed-through server cannot be limited, so nobody can use it until that is lifted.'
        : 'The risk cap of this server is below “destructive”. A passed-through server cannot be limited, so nobody can use it until the cap is reset.';
    case 'no_grant':
      return audience === 'you'
        ? 'Your grants here are narrower than the whole server (a read or write level, or single tools). A passed-through server needs a whole-server grant, because its tools cannot be told apart. Ask an administrator for full access.'
        : 'None of the grants of this user covers the whole server. Read and write levels and single tools give nothing on a passed-through server.';
    default:
      return 'The server cannot be used right now.';
  }
}

/** Whether a stored grant scope gives anything on a passed-through server. */
export function grantReachesPassthrough(scope: StoredGrantScope): boolean {
  return scope.kind === 'instance' || (scope.kind === 'risk' && scope.maxRisk === 'destructive');
}

/** A stored grant scope (structural copy of `StoredScope` in `access.ts`, to avoid a cycle). */
export type StoredGrantScope =
  { kind: 'instance' } | { kind: 'risk'; maxRisk: string } | { kind: 'tool'; toolName: string };

export interface GrantEffect {
  effective: boolean;
  /** Short text for the table: what the grant does on this server. */
  text: string;
  /** Why it does nothing, when it does not. */
  reason?: string;
}

/** What one stored grant is worth on a passed-through server. */
export function passthroughGrantEffect(scope: StoredGrantScope): GrantEffect {
  if (grantReachesPassthrough(scope)) {
    return {
      effective: true,
      text:
        scope.kind === 'instance'
          ? 'Full access, passed through'
          : 'Full access (same as the whole server)',
    };
  }
  return {
    effective: false,
    text: 'No effect',
    reason:
      scope.kind === 'tool'
        ? 'A named-tool grant gives nothing here: the tools of a passed-through server are not known to the gateway.'
        : 'A risk level below destructive gives nothing here: the tools of a passed-through server count as destructive.',
  };
}
