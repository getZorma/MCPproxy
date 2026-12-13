'use server';

import {
  AppError,
  ErrorCode,
  riskSchema,
  uuidSchema,
  type ApiTokenId,
  type InstanceId,
} from '@zorma/shared';
import { z } from 'zod';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { expiryFromDate } from '@/lib/ui/token-time';
import { reachableInstanceIds } from './load-token-servers';

const dayOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date.');

/** A new token. The plaintext is in this response only and is never stored. */
export const createTokenAction = action(
  z.object({
    name: z.string().trim().min(1, 'Enter a name.').max(128, 'Use at most 128 characters.'),
    /** Last day (UTC); empty = the default lifetime from the settings. */
    expiresOn: dayOnly.nullish(),
    /**
     * Servers the token may be used on (granted or own); empty or missing = every server the user
     * can use.
     */
    instanceIds: z.array(uuidSchema).max(100).nullish(),
    /** Highest risk the token may use; empty = no cap beyond the user's grants. */
    maxRisk: riskSchema.nullish(),
  }),
  {},
  async (input, ctx) => {
    const services = await getServices();

    let instanceIds: string[] | undefined;
    if (input.instanceIds && input.instanceIds.length > 0) {
      // Servers a grant reaches, and the user's own servers (no grant involved).
      const reachable = await reachableInstanceIds(services, ctx.actor);
      if (!input.instanceIds.every((id) => reachable.has(id))) {
        throw new AppError(ErrorCode.ValidationFailed, 'Choose servers you have access to.', {
          details: { fieldErrors: { instanceIds: 'Choose servers you have access to.' } },
        });
      }
      instanceIds = input.instanceIds;
    }

    const settings = await services.tokens.expirySettings();
    const expiresAt = input.expiresOn
      ? expiryFromDate(input.expiresOn, settings.maxLifetimeDays, new Date())
      : null;
    if (input.expiresOn && !expiresAt) {
      throw new AppError(ErrorCode.ValidationFailed, 'Choose a valid expiry date.', {
        details: { fieldErrors: { expiresOn: 'Choose a valid date.' } },
      });
    }

    const created = unwrap(
      await services.tokens.create(ctx.actor, {
        name: input.name,
        ...(expiresAt && { expiresAt }),
        ...(input.maxRisk && { maxRisk: input.maxRisk }),
        ...(instanceIds && { instanceIds: instanceIds as InstanceId[] }),
        // The token service decides whether this token needs a fresh confirmation.
        reauthenticated: ctx.reauthenticated,
      }),
    );
    return { plaintext: created.plaintext, expiresAt: created.expiresAt?.toISOString() ?? null };
  },
);

/**
 * Replaces an active token with a new secret (same name, caps, servers and expiry). Like creating one,
 * a token that can use destructive tools needs a fresh confirmation (`reauth_required`).
 */
export const rotateTokenAction = action(z.object({ id: uuidSchema }), {}, async ({ id }, ctx) => {
  const services = await getServices();
  const rotated = unwrap(
    await services.tokens.rotate(ctx.actor, id as ApiTokenId, {
      reauthenticated: ctx.reauthenticated,
    }),
  );
  return { plaintext: rotated.plaintext, expiresAt: rotated.expiresAt?.toISOString() ?? null };
});

export const revokeTokenAction = action(z.object({ id: uuidSchema }), {}, async ({ id }, ctx) => {
  const services = await getServices();
  unwrap(await services.tokens.revoke(ctx.actor, id as ApiTokenId));
  return { revoked: true as const };
});
