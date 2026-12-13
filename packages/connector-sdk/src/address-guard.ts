import { AsyncLocalStorage } from 'node:async_hooks';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { getRuntime, isPublicIp } from '@zorma/shared';
import type { UpstreamTargets } from './types.ts';

/**
 * Target-address guard for upstream connections (protection against server-side request forgery).
 *
 * A base URL entered by an ordinary user is untrusted: without a guard it could point the gateway
 * at its own loopback interface, the cloud metadata service or any host of the internal network.
 * With `targets = 'public'` a connection is only ever opened to an address for which
 * `isPublicIp()` holds:
 *
 * - an IP literal in the URL is checked before connecting;
 * - a host name is resolved by {@link publicOnlyLookup}, which refuses the name unless *every*
 *   resolved address is public and hands exactly those checked addresses to the socket, so there
 *   is no second resolution an attacker could answer differently (DNS rebinding);
 * - the address the socket really connected to is checked once more ({@link socketIsPublic}).
 *
 * Redirects are never followed by `upstreamFetch`, so a public host cannot bounce the request to
 * an internal one. `targets = 'any'` (the default, used for instances administrators create)
 * changes nothing.
 */

export const ADDRESS_NOT_ALLOWED_CODE = 'ADDRESS_NOT_ALLOWED';

/** The one message for a refused or unresolvable target; deliberately does not say which. */
export const ADDRESS_NOT_ALLOWED_MESSAGE =
  'The upstream address is not allowed or could not be resolved';

/**
 * A target address the guard refused, or a host name that did not resolve. Both look the same on
 * purpose: telling them apart would let a user probe which names exist in the internal DNS.
 */
export class AddressNotAllowedError extends Error {
  readonly code = ADDRESS_NOT_ALLOWED_CODE;
  constructor() {
    super(ADDRESS_NOT_ALLOWED_MESSAGE);
    this.name = 'AddressNotAllowedError';
  }
}

export function isAddressNotAllowed(value: unknown): value is AddressNotAllowedError {
  return (
    value instanceof AddressNotAllowedError ||
    (value instanceof Error && (value as { code?: unknown }).code === ADDRESS_NOT_ALLOWED_CODE)
  );
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Resolves a host name to all its addresses. `family` 4 or 6 restricts the answer; 0 = both. */
export type HostResolver = (hostname: string, family: number) => Promise<ResolvedAddress[]>;

const systemResolver: HostResolver = (hostname, family) =>
  dnsLookup(hostname, { all: true, family: family === 4 || family === 6 ? family : 0 });

declare module '@zorma/shared' {
  interface ZormaRuntime {
    /** Ambient target policy of the current async call chain; see `withUpstreamTargets`. */
    upstreamTargets?: AsyncLocalStorage<UpstreamTargets>;
  }
}

function ambient(): AsyncLocalStorage<UpstreamTargets> {
  // On the runtime object: Next.js may evaluate this module more than once, and two storages
  // would not see each other's context.
  return (getRuntime().upstreamTargets ??= new AsyncLocalStorage<UpstreamTargets>());
}

/**
 * Runs `fn` with an ambient target policy. The gateway and the connection tests wrap everything
 * they run for a guarded instance in it (building the client, the probe, every tool handler), so
 * the SDK helpers that receive no `UpstreamTls` (`inspectPeerCertificate`) and a dispatcher a
 * connector builds without passing `targets` on are guarded as well. Never loosens: inside a
 * `'public'` context a nested `'any'` stays `'public'`.
 */
export function withUpstreamTargets<T>(targets: UpstreamTargets, fn: () => T): T {
  // Unrestricted work needs no context of its own; whatever is ambient stays in force.
  if (targets !== 'public') return fn();
  return ambient().run('public', fn);
}

/** The stricter of the explicit setting and the ambient one (`'public'` wins). */
export function effectiveTargets(explicit?: UpstreamTargets): UpstreamTargets {
  return explicit === 'public' || ambient().getStore() === 'public' ? 'public' : 'any';
}

/** URL host names carry IPv6 literals in brackets; sockets and `isIP` want them bare. */
export function bareHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * The addresses a host stands for, all of them public: the literal itself, or every address the
 * name resolves to. Throws {@link AddressNotAllowedError} when one of them is not public, when the
 * name does not resolve, or when it resolves to nothing.
 */
export async function resolvePublicAddresses(
  hostname: string,
  options: { family?: number; resolve?: HostResolver } = {},
): Promise<ResolvedAddress[]> {
  const host = bareHost(hostname);
  const literal = isIP(host);
  if (literal !== 0) {
    if (!isPublicIp(host)) throw new AddressNotAllowedError();
    return [{ address: host, family: literal }];
  }
  let resolved: ResolvedAddress[];
  try {
    resolved = await (options.resolve ?? systemResolver)(host, options.family ?? 0);
  } catch {
    throw new AddressNotAllowedError();
  }
  if (resolved.length === 0) throw new AddressNotAllowedError();
  // One private address among public ones is refused as a whole: the socket may pick any of them.
  if (!resolved.every((entry) => isPublicIp(entry.address))) throw new AddressNotAllowedError();
  return resolved.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 || isIP(entry.address) === 6 ? 6 : 4,
  }));
}

/** Throws {@link AddressNotAllowedError} if `hostname` is an IP literal that is not public. */
export function assertPublicLiteral(hostname: string): void {
  const host = bareHost(hostname);
  if (isIP(host) !== 0 && !isPublicIp(host)) throw new AddressNotAllowedError();
}

/**
 * A `lookup` function for `net.connect` / `tls.connect` that only ever yields public addresses.
 * The socket connects to the addresses returned here and resolves nothing itself, which pins the
 * connection to what was checked.
 */
export function publicOnlyLookup(resolve?: HostResolver): LookupFunction {
  return (hostname, options, callback) => {
    const family = typeof options === 'object' && options !== null ? Number(options.family) : 0;
    const all = typeof options === 'object' && options !== null && options.all === true;
    resolvePublicAddresses(hostname, {
      family: family === 4 || family === 6 ? family : 0,
      ...(resolve && { resolve }),
    }).then(
      (addresses) => {
        if (all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      },
      (error: unknown) => {
        const failure = isAddressNotAllowed(error) ? error : new AddressNotAllowedError();
        if (all) callback(failure, []);
        else callback(failure, '', 0);
      },
    );
  };
}

/** Last line of defence: the peer address of an established socket must be public as well. */
export function socketIsPublic(socket: { remoteAddress?: string | undefined }): boolean {
  return isPublicIp(socket.remoteAddress);
}
