'use server';

import { AppError, ErrorCode, Result } from '@zorma/shared';
import { z } from 'zod';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { applyInDependencyOrder } from '@/lib/server/settings-apply';
import { parseUserInstancesForm } from './user-instances-parse';

const field = z.string().max(12);

/**
 * Saves the "User-owned servers" section. The settings service validates every value again,
 * records one `settings.update` admin event per changed value and answers `reauth_required` for
 * changes that widen reach (allowing private upstream targets), so the dialog can ask and the
 * form can send the same values again.
 */
export const saveUserInstanceSettings = action(
  z.object({ enabled: field, maxPerUser: field, allowPrivateTargets: field }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    const parsed = parseUserInstancesForm(input, await services.settings.getAll());
    if (!parsed.ok) {
      throw new AppError(ErrorCode.ValidationFailed, 'Some settings are invalid.', {
        details: { fieldErrors: parsed.fieldErrors },
      });
    }

    const changes = parsed.changed.map((key) => [key, parsed.values[key]] as const);
    const failure = await applyInDependencyOrder(changes, async (key, value) => {
      const result = await services.settings.set(ctx.actor, key, value, {
        reauthenticated: ctx.reauthenticated,
      });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    });
    if (failure) unwrap(Result.err(failure));

    return { changed: parsed.changed };
  },
);
