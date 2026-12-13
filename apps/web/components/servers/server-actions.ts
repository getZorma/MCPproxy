'use client';

import type { Risk } from '@zorma/shared';
import { useMemo } from 'react';
import type { z } from 'zod';
import * as admin from '@/app/(app)/servers/actions';
import type { createSchema, probeNewSchema, tlsSchema } from '@/app/(app)/servers/schemas';
import * as own from '@/app/(app)/me/servers/actions';
import { useWithCsrf } from '@/components/csrf';
import type { ActionResult } from '@/lib/actions/action';
import type { ProbeView } from '@/lib/ui/probe';
import type { ServerScope } from '@/lib/ui/server-scope';

export type ProbeNewInput = z.infer<typeof probeNewSchema>;
export type CreateServerInput = z.infer<typeof createSchema>;
export type TlsActionInput = z.infer<typeof tlsSchema>;

/** Identifies a stored server. The actions address it by id; the slug builds links. */
export interface ServerRef {
  id: string;
  slug: string;
}

/** What the create wizard calls. */
export interface CreateServerActions {
  probeNew(input: ProbeNewInput): Promise<ActionResult<ProbeView>>;
  create(input: CreateServerInput): Promise<ActionResult<{ slug: string }>>;
}

/**
 * What the settings, tools and test components call for one stored server, with the CSRF token
 * already attached.
 */
export interface ServerActions {
  probe(): Promise<ActionResult<ProbeView>>;
  rename(displayName: string): Promise<ActionResult<null>>;
  updateConfig(input: {
    config: ProbeNewInput['config'];
    secrets?: ProbeNewInput['secrets'];
  }): Promise<ActionResult<null>>;
  rotateSecrets(secrets: ProbeNewInput['secrets']): Promise<ActionResult<null>>;
  setTls(tls: TlsActionInput): Promise<ActionResult<null>>;
  setEnabled(enabled: boolean): Promise<ActionResult<{ enabled: boolean }>>;
  setMaxRisk(maxRisk: Risk): Promise<ActionResult<{ maxRisk: Risk }>>;
  setTool(tool: string, enabled: boolean): Promise<ActionResult<null>>;
  setToolsByRisk(risks: Risk[], enabled: boolean): Promise<ActionResult<{ changed: number }>>;
  remove(): Promise<ActionResult<null>>;
}

type WithCsrf = ReturnType<typeof useWithCsrf>;

function adminServerActions(withCsrf: WithCsrf, { id }: ServerRef): ServerActions {
  return {
    probe: () => admin.probeServer(withCsrf({ id })),
    rename: (displayName) => admin.renameServer(withCsrf({ id, displayName })),
    updateConfig: (input) => admin.updateServerConfig(withCsrf({ id, ...input })),
    rotateSecrets: (secrets) => admin.rotateServerSecrets(withCsrf({ id, secrets })),
    setTls: (tls) => admin.setServerTls(withCsrf({ id, tls })),
    setEnabled: (enabled) => admin.setServerEnabled(withCsrf({ id, enabled })),
    setMaxRisk: (maxRisk) => admin.setServerMaxRisk(withCsrf({ id, maxRisk })),
    setTool: (tool, enabled) => admin.setServerTool(withCsrf({ id, tool, enabled })),
    setToolsByRisk: (risks, enabled) =>
      admin.setServerToolsByRisk(withCsrf({ id, risks, enabled })),
    remove: () => admin.deleteServer(withCsrf({ id })),
  };
}

function ownServerActions(withCsrf: WithCsrf, { id }: ServerRef): ServerActions {
  return {
    probe: () => own.testOwnServer(withCsrf({ id })),
    rename: (displayName) => own.renameOwnServer(withCsrf({ id, displayName })),
    updateConfig: (input) => own.updateOwnServerConfig(withCsrf({ id, ...input })),
    rotateSecrets: (secrets) => own.rotateOwnServerSecrets(withCsrf({ id, secrets })),
    setTls: (tls) => own.setOwnServerTls(withCsrf({ id, tls })),
    setEnabled: (enabled) => own.setOwnServerEnabled(withCsrf({ id, enabled })),
    setMaxRisk: (maxRisk) => own.setOwnServerMaxRisk(withCsrf({ id, maxRisk })),
    setTool: (tool, enabled) => own.setOwnServerTool(withCsrf({ id, tool, enabled })),
    setToolsByRisk: (risks, enabled) =>
      own.setOwnServerToolsByRisk(withCsrf({ id, risks, enabled })),
    remove: () => own.deleteOwnServer(withCsrf({ id })),
  };
}

/** The actions for one stored server in the given scope. */
export function useServerActions(scope: ServerScope, server: ServerRef): ServerActions {
  const withCsrf = useWithCsrf();
  const { id, slug } = server;
  return useMemo(
    () =>
      scope === 'own'
        ? ownServerActions(withCsrf, { id, slug })
        : adminServerActions(withCsrf, { id, slug }),
    [scope, withCsrf, id, slug],
  );
}

/** The actions of the create wizard in the given scope. */
export function useCreateServerActions(scope: ServerScope): CreateServerActions {
  const withCsrf = useWithCsrf();
  return useMemo(
    () =>
      scope === 'own'
        ? {
            probeNew: (input) => own.probeNewOwnServer(withCsrf(input)),
            // The slug is only a prefix here; the service appends a random suffix.
            create: ({ slug, ...input }) =>
              own.createOwnServer(withCsrf({ ...input, ...(slug ? { slug } : {}) })),
          }
        : {
            probeNew: (input) => admin.probeNewServer(withCsrf(input)),
            create: (input) => admin.createServer(withCsrf(input)),
          },
    [scope, withCsrf],
  );
}
