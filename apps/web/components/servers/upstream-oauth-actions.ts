'use server';

import type { UpstreamOAuthStatusDto } from '@zorma/core';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';

/**
 * Upstream OAuth of one stored server, for admin-managed and user-owned servers alike: the
 * service decides by the server and the signed-in actor (administrators manage admin-managed
 * servers, the owner manages their own, everything else is `not_found`), so no role check is
 * needed here. Pages (server components) read the status with
 * `services.upstreamOAuth.getStatus(signedIn.actor, id)` directly; client components use the
 * actions below through `useWithCsrf`.
 */

const serverSchema = z.object({ id: z.uuid() });

function refresh(): void {
  revalidatePath('/servers', 'layout');
  revalidatePath('/me/servers', 'layout');
}

/**
 * Starts an authorization and returns the URL of the authorization server. The client navigates
 * there itself (`window.location.assign(authorizationUrl)`), so the call fits `useReauthRetry`:
 * it answers `reauth_required` until password and code were confirmed, and the retry returns the
 * URL. The authorization server sends the browser back to `/oauth/upstream/callback`, which
 * redirects to the server's settings page with `?oauth=authorized|denied|failed`.
 */
export const startUpstreamAuthorization = action(
  serverSchema,
  {},
  async ({ id }, ctx): Promise<{ authorizationUrl: string }> => {
    const services = await getServices();
    return unwrap(
      await services.upstreamOAuth.begin(ctx.actor, id, { reauthenticated: ctx.reauthenticated }),
    );
  },
);

/** Removes the stored authorization (taking access away needs no re-authentication). */
export const disconnectUpstreamAuthorization = action(
  serverSchema,
  {},
  async ({ id }, ctx): Promise<{ disconnected: boolean }> => {
    const services = await getServices();
    const result = unwrap(await services.upstreamOAuth.disconnect(ctx.actor, id));
    refresh();
    return result;
  },
);

/** The current OAuth status, for client components that refresh it without a page load. */
export const loadUpstreamOAuthStatus = action(
  serverSchema,
  {},
  async ({ id }, ctx): Promise<UpstreamOAuthStatusDto> => {
    const services = await getServices();
    return unwrap(await services.upstreamOAuth.getStatus(ctx.actor, id));
  },
);
