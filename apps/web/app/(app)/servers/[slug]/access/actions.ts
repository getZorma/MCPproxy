'use server';

import { riskSchema, uuidSchema, AppError, ErrorCode, type Risk } from '@zorma/shared';
import { z } from 'zod';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { endOfDayUtc, planScopeChange, type StoredScope } from '@/lib/ui/access';
import type { GrantPreview } from '@/lib/ui/grants';

const subjectSchema = z.object({ kind: z.enum(['user', 'group']), id: uuidSchema });
const scopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('full') }),
  z.object({ kind: z.literal('risk'), risk: riskSchema }),
  z.object({ kind: z.literal('tools'), tools: z.array(z.string().min(1).max(128)).max(500) }),
]);
const dayOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date.');

const coreSubject = (subject: z.infer<typeof subjectSchema>) =>
  subject.kind === 'user'
    ? ({ kind: 'user', userId: subject.id } as const)
    : ({ kind: 'group', groupId: subject.id } as const);

/** What a grant would give and how many users it reaches; writes nothing. */
export const previewGrantAction = action(
  z.object({ instanceId: uuidSchema, subject: subjectSchema, scope: scopeSchema }),
  { role: 'admin' },
  async (input, ctx): Promise<GrantPreview> => {
    const { grants } = await getServices();
    // A custom list is one grant per tool: the effect is the sum of the single-tool previews.
    // An empty list still needs a preview to learn how many users the subject reaches.
    const targets: StoredScope[] =
      input.scope.kind === 'full'
        ? [{ kind: 'instance' }]
        : input.scope.kind === 'risk'
          ? [{ kind: 'risk', maxRisk: input.scope.risk }]
          : [...new Set(input.scope.tools)].map((toolName) => ({ kind: 'tool', toolName }));
    const probes = targets.length > 0 ? targets : [{ kind: 'risk', maxRisk: 'read' } as const];
    const results = await Promise.all(
      probes.map(async (scope) =>
        unwrap(
          await grants.previewGrant(ctx.actor, {
            instanceId: input.instanceId,
            subject: coreSubject(input.subject),
            scope: scope,
          }),
        ),
      ),
    );
    const byRisk: Record<Risk, number> = { read: 0, write: 0, destructive: 0 };
    if (targets.length > 0) {
      for (const result of results) {
        for (const risk of ['read', 'write', 'destructive'] as const) {
          byRisk[risk] += result.toolsByRisk[risk];
        }
      }
    }
    return {
      toolCount: byRisk.read + byRisk.write + byRisk.destructive,
      byRisk,
      affectedUsers: results[0]?.affectedUsers ?? 0,
    };
  },
);

/**
 * Adds a grant, or edits one: with `replaceGrantId` the new scope is written first and the old
 * grant is removed afterwards unless the new scope still contains it, so a refused write (re-auth,
 * typed slug) never takes access away. The grant service decides about re-auth and the slug.
 */
export const saveGrantAction = action(
  z.object({
    instanceId: uuidSchema,
    subject: subjectSchema,
    scope: scopeSchema,
    expiresOn: dayOnly.nullable(),
    confirmSlug: z.string().max(128).optional(),
    replaceGrantId: uuidSchema.optional(),
  }),
  { role: 'admin' },
  async (input, ctx) => {
    const { grants } = await getServices();
    const expiresAt = input.expiresOn === null ? null : endOfDayUtc(input.expiresOn);
    if (input.expiresOn !== null && expiresAt === null) {
      throw new AppError(ErrorCode.ValidationFailed, 'Choose a valid expiry date.', {
        details: { fieldErrors: { expiresOn: 'Choose a valid date.' } },
      });
    }

    let old: StoredScope | null = null;
    if (input.replaceGrantId) {
      const existing = unwrap(await grants.listGrantsForInstance(ctx.actor, input.instanceId));
      const grant = existing.find((g) => g.id === input.replaceGrantId);
      if (!grant) throw new AppError(ErrorCode.NotFound, 'This grant no longer exists.');
      old = grant.scope;
    }

    const plan = planScopeChange(old, input.scope);
    if (plan.create.length === 0) {
      throw new AppError(ErrorCode.ValidationFailed, 'Choose at least one tool.');
    }
    for (const scope of plan.create) {
      unwrap(
        await grants.createGrant(ctx.actor, {
          instanceId: input.instanceId,
          subject: coreSubject(input.subject),
          scope: scope,
          expiresAt,
          reauthenticated: ctx.reauthenticated,
          ...(input.confirmSlug !== undefined && { confirmSlug: input.confirmSlug }),
        }),
      );
    }
    if (plan.removeOld && input.replaceGrantId) {
      unwrap(await grants.deleteGrant(ctx.actor, input.replaceGrantId));
    }
    return { written: plan.create.length };
  },
);

/** Removing a grant only takes access away, so it never needs re-authentication. */
export const deleteGrantAction = action(
  z.object({ grantId: uuidSchema }),
  { role: 'admin' },
  async ({ grantId }, ctx) => {
    const { grants } = await getServices();
    unwrap(await grants.deleteGrant(ctx.actor, grantId));
    return { removed: true as const };
  },
);
