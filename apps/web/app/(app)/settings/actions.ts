'use server';

import { AppError, ErrorCode, Result } from '@zorma/shared';
import { z } from 'zod';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { applyInDependencyOrder } from '@/lib/server/settings-apply';
import { parseSettingsForm } from '@/lib/ui/settings-parse';

const field = z.string().max(12);

const schema = z.object({
  sessionIdleMinutes: field,
  sessionAbsoluteHours: field,
  tokenDefaultDays: field,
  tokenMaxDays: field,
  auditRetentionDays: field,
  serviceTokensNoExpiry: field,
  recordToolArguments: field,
});

/**
 * Saves the settings form. Validation (ranges, rules across settings) uses the settings
 * service's own definitions; the service validates again on every write and records one
 * `settings.update` admin event per changed value. Answers `reauth_required` as soon as the
 * service does (lowering the audit retention, allowing service-account tokens without expiry, recording tool
 * arguments again), so the dialog can ask and the form can send the
 * same values again; values already written then are simply unchanged on the second attempt.
 */
export const saveSettings = action(schema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  const parsed = parseSettingsForm(input, await services.settings.getAll());
  if (!parsed.ok) {
    throw new AppError(ErrorCode.ValidationFailed, 'Some settings are invalid.', {
      details: { fieldErrors: parsed.fieldErrors },
    });
  }

  const changes = parsed.changed.map((key) => [key, parsed.values[key]] as const);
  const failure = await applyInDependencyOrder(changes, async (key, value) => {
    // Lowering the audit retention and allowing tokens without expiry need a recent
    // re-authentication; the service decides.
    const result = await services.settings.set(ctx.actor, key, value, {
      reauthenticated: ctx.reauthenticated,
    });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  });
  if (failure) unwrap(Result.err(failure));

  return { changed: parsed.changed };
});
