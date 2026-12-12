'use server';

import { revalidatePath } from 'next/cache';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { toProbeView, type ProbeView } from '@/lib/ui/probe';
import {
  createSchema,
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

/** The dashboard pages read live data on every request; refresh them after a change. */
function refresh(): void {
  revalidatePath('/servers', 'layout');
}

/** Tests a connection before the server exists. Nothing is stored. */
export const probeNewServer = action(
  probeNewSchema,
  { role: 'admin' },
  async (input, ctx): Promise<ProbeView> => {
    const services = await getServices();
    const result = await services.instances.probeInstance(ctx.actor, input);
    return toProbeView(unwrap(result));
  },
);

export const createServer = action(createSchema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  const instance = unwrap(
    await services.instances.createInstance(ctx.actor, {
      ...input,
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return { slug: instance.slug };
});

/** Tests a stored server with its stored secrets and records the outcome. */
export const probeServer = action(
  idSchema,
  { role: 'admin' },
  async ({ id }, ctx): Promise<ProbeView> => {
    const services = await getServices();
    const view = toProbeView(unwrap(await services.instances.probeExisting(ctx.actor, id)));
    refresh();
    return view;
  },
);

export const renameServer = action(renameSchema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.instances.updateInstance(ctx.actor, input.id, {
      displayName: input.displayName,
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return null;
});

export const updateServerConfig = action(
  updateConfigSchema,
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    unwrap(
      await services.instances.updateInstance(ctx.actor, input.id, {
        config: input.config,
        ...(input.secrets ? { secrets: input.secrets } : {}),
        reauthenticated: ctx.reauthenticated,
      }),
    );
    refresh();
    return null;
  },
);

export const rotateServerSecrets = action(rotateSchema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.instances.rotateSecrets(ctx.actor, input.id, {
      secrets: input.secrets,
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return null;
});

export const setServerTls = action(setTlsSchema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.instances.setTls(ctx.actor, input.id, {
      ...input.tls,
      reauthenticated: ctx.reauthenticated,
    }),
  );
  refresh();
  return null;
});

export const setServerEnabled = action(enabledSchema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.instances.setEnabled(ctx.actor, input.id, input.enabled, ctx.reauthenticated),
  );
  refresh();
  return { enabled: input.enabled };
});

export const setServerMaxRisk = action(maxRiskSchema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.instances.setMaxRisk(ctx.actor, input.id, input.maxRisk, ctx.reauthenticated),
  );
  refresh();
  return { maxRisk: input.maxRisk };
});

export const setServerTool = action(toolSchema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  unwrap(
    await services.instances.setToolEnabled(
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

export const setServerToolsByRisk = action(
  toolsByRiskSchema,
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    const { changed } = unwrap(
      await services.instances.setToolsEnabledByRisk(
        ctx.actor,
        input.id,
        input.risks,
        input.enabled,
        ctx.reauthenticated,
      ),
    );
    refresh();
    return { changed: changed.length };
  },
);

/** Wipes the secrets and disables the server; always needs a fresh re-authentication. */
export const deleteServer = action(
  idSchema,
  { role: 'admin', reauth: true },
  async ({ id }, ctx) => {
    const services = await getServices();
    unwrap(await services.instances.softDelete(ctx.actor, id));
    refresh();
    return null;
  },
);
