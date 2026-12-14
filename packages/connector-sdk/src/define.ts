import type { z } from 'zod';
import type { AnyConnectorDefinition, ConnectorDefinition, ToolDefinition } from './types.ts';

const TYPE_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,127}$/;

/**
 * Declares a connector. Identity at runtime apart from structural checks that would otherwise
 * surface only when the registry syncs `connector_types`/`connector_tools`.
 */
export function defineConnector<Cfg extends z.ZodObject, Sec extends z.ZodObject, C>(
  def: ConnectorDefinition<Cfg, Sec, C>,
): ConnectorDefinition<Cfg, Sec, C> {
  if (!TYPE_RE.test(def.type)) throw new Error(`Invalid connector type "${def.type}"`);
  if (def.passthrough === true && def.tools.length > 0) {
    // The gateway forwards everything to a passthrough upstream and never serves these tools.
    throw new Error(`Passthrough connector "${def.type}" must not declare tools`);
  }
  const seen = new Set<string>();
  for (const tool of def.tools) {
    if (!TOOL_NAME_RE.test(tool.name)) {
      throw new Error(`Invalid tool name "${tool.name}" in connector "${def.type}"`);
    }
    if (seen.has(tool.name)) {
      throw new Error(`Duplicate tool "${tool.name}" in connector "${def.type}"`);
    }
    seen.add(tool.name);
  }
  for (const key of def.endpointKeys ?? []) {
    if (!(key in def.configSchema.shape)) {
      throw new Error(`Endpoint key "${key}" is not in the config schema of "${def.type}"`);
    }
  }
  return def;
}

const DEFAULT_ENDPOINT_KEYS: readonly string[] = ['baseUrl'];

/** The config keys that decide where a connector sends its stored secrets. */
export function connectorEndpointKeys(
  def: Pick<AnyConnectorDefinition, 'endpointKeys'>,
): readonly string[] {
  return def.endpointKeys ?? DEFAULT_ENDPOINT_KEYS;
}

/** Declares one tool with its handler arguments inferred from `input`. */
export function defineTool<C, I extends z.ZodType>(
  tool: ToolDefinition<C, I>,
): ToolDefinition<C, I> {
  return tool;
}
