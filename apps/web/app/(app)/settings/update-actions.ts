'use server';

import { UpdaterError } from '@zorma/core';
import { AppError, ErrorCode } from '@zorma/shared';
import { z } from 'zod';
import { action } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { getUpdateOverview, getUpdates, type UpdateOverview } from '@/lib/server/updates';

/** These actions take no input; the loose object lets the client pass the CSRF token along. */
const noInput = z.looseObject({});

/** Looks for a new release now (GitHub is asked at most every 30 seconds). */
export const checkForUpdates = action(
  noInput,
  { role: 'admin' },
  async (): Promise<UpdateOverview> => getUpdateOverview(true),
);

/**
 * Starts the update to the newest release. Installing new code on the server is as powerful as it
 * gets, so it needs a fresh password and code. The target is never taken from the browser: the
 * updater only knows "newest", and the version recorded in the audit log is the one just checked.
 */
export const startUpdate = action(noInput, { role: 'admin', reauth: true }, async (_input, ctx) => {
  const { checker, updater } = getUpdates();
  if (!updater) {
    throw new AppError(
      ErrorCode.Conflict,
      'This installation has no updater service. Update on the server with "./setup.sh update".',
    );
  }
  const info = await checker.get(true);
  if (!info.available || !info.latest) {
    throw new AppError(ErrorCode.Conflict, info.error ?? 'There is no newer version available.');
  }

  // Recorded before the start: if the audit row cannot be written, nothing is updated.
  const { audit } = await getServices();
  await audit.recordAdminEvent({
    actor: ctx.actor,
    action: 'system.update',
    targetType: 'system',
    targetId: null,
    targetLabel: 'zorma-mcptools',
    diff: { before: info.current, after: info.latest },
  });

  try {
    await updater.apply();
  } catch (err) {
    // The row above says the update was requested; this one says it did not start.
    await audit
      .recordAdminEvent({
        actor: ctx.actor,
        action: 'system.update_failed',
        targetType: 'system',
        targetId: null,
        targetLabel: 'zorma-mcptools',
        diff: { before: info.current, after: info.latest },
      })
      .catch(() => undefined);
    if (err instanceof UpdaterError) {
      throw new AppError(
        err.status === 409 ? ErrorCode.Conflict : ErrorCode.UpstreamError,
        err.message,
      );
    }
    throw err;
  }
  return { target: info.latest, from: info.current };
});
