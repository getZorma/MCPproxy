import type { Actor } from '@zorma/core';
import { clientIp, getConfig, newId, type UserId, type UserRole } from '@zorma/shared';
import { headers } from 'next/headers';
import { cache } from 'react';
import { REQUEST_ID_HEADER } from './request-id';

export interface RequestMeta {
  /** Client IP from `X-Forwarded-For` and `TRUSTED_PROXY_HOPS`; `null` when unknown. */
  ip: string | null;
  userAgent: string | null;
  /** Correlates log lines and audit rows of one request. */
  requestId: string;
}

/** Client IP, user agent and request id of the current request (deduplicated per request). */
export const getRequestMeta = cache(async (): Promise<RequestMeta> => {
  const h = await headers();
  const id = h.get(REQUEST_ID_HEADER);
  return {
    ip: clientIp(h, getConfig().trustedProxyHops),
    userAgent: h.get('user-agent'),
    requestId: id && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : newId(),
  };
});

/** The `Actor` for service calls made on behalf of a signed-in user. */
export function actorFor(
  user: { id: string; username: string; role: UserRole },
  meta: Pick<RequestMeta, 'ip' | 'requestId'>,
): Extract<Actor, { kind: 'user' }> {
  return {
    kind: 'user',
    userId: user.id as UserId,
    username: user.username,
    role: user.role,
    ip: meta.ip,
    requestId: meta.requestId,
  };
}
