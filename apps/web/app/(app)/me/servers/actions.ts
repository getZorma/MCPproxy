'use server';

import { revalidatePath } from 'next/cache';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { toProbeView, type ProbeView } from '@/lib/ui/probe';
import {
  createOwnSchema,
  enabledSchema,
  idSchema,
  maxRiskSchema,
  probeNewSchema,
  renameSchema,
  rotateSchema,
  setTlsSchema,
  toolSchema,
  toolsByRiskSchema,
  updateConfigSchema,
} from './schemas';

/**
 * Actions on the signed-in user's own MCP servers. Any signed-in user may call them; the
 * user-instance service scopes every call to the actor's own servers and answers `not_found` for
 * everything else, so no role check is needed here.
 */

function refresh(): void {
  revalidatePath('/me/servers', 'layout');
}

/** Tests a connection before the server exists. Nothing is stored. */
export const probeNewOwnServer = action(
  probeNewSchema,
  {},
  async (input, ctx): Promise<ProbeView> => {
    const services = await getServices();
    return toProbeView(unwrap(await services.userInstances.probe(ctx.actor, input)));
  },
);

export const createOwnServer = action(createOwnSchema, {}, async (input, ctx) => {
  const services = await getServices();
  const instance = unwrap(
    await services.userInstances.create(ctx.actor, {
      ...input,
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return { slug: instance.slug };
});

/** Tests a stored server with its stored secrets and records the outcome. */
export const testOwnServer = action(idSchema, {}, async ({ id }, ctx): Promise<ProbeView> => {
  const services = await getServices();
  const view = toProbeView(unwrap(await services.userInstances.test(ctx.actor, id)));
  refresh();
  return view;
});

export const renameOwnServer = action(renameSchema, {}, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.userInstances.update(ctx.actor, input.id, {
      displayName: input.displayName,
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return null;
});

export const updateOwnServerConfig = action(updateConfigSchema, {}, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.userInstances.update(ctx.actor, input.id, {
      config: input.config,
      ...(input.secrets ? { secrets: input.secrets } : {}),
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return null;
});

export const rotateOwnServerSecrets = action(rotateSchema, {}, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.userInstances.rotateSecrets(ctx.actor, input.id, {
      secrets: input.secrets,
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return null;
});

export const setOwnServerTls = action(setTlsSchema, {}, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.userInstances.setTls(ctx.actor, input.id, {
      ...input.tls,
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return null;
});

export const setOwnServerEnabled = action(enabledSchema, {}, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.userInstances.setEnabled(
      ctx.actor,
      input.id,
      input.enabled,
      ctx.reauthenticated,
    ),
  );
  refresh();
  return { enabled: input.enabled };
});

export const setOwnServerMaxRisk = action(maxRiskSchema, {}, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.userInstances.setMaxRisk(
      ctx.actor,
      input.id,
      input.maxRisk,
      ctx.reauthenticated,
    ),
  );
  refresh();
  return { maxRisk: input.maxRisk };
});

export const setOwnServerTool = action(toolSchema, {}, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.userInstances.setToolEnabled(
      ctx.actor,
      input.id,
      input.tool,
      input.enabled,
      ctx.reauthenticated,
    ),
  );
  refresh();
  return null;
});

export const setOwnServerToolsByRisk = action(toolsByRiskSchema, {}, async (input, ctx) => {
  const services = await getServices();
  const { changed } = unwrap(
    await services.userInstances.setToolsEnabledByRisk(
      ctx.actor,
      input.id,
      input.risks,
      input.enabled,
      ctx.reauthenticated,
    ),
  );
  refresh();
  return { changed: changed.length };
});

/** Wipes the secrets and disables the server; always needs a fresh re-authentication. */
export const deleteOwnServer = action(idSchema, { reauth: true }, async ({ id }, ctx) => {
  const services = await getServices();
  unwrap(await services.userInstances.delete(ctx.actor, id));
  refresh();
  return null;
});
