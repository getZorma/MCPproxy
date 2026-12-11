import type { Tool, ToolAnnotations } from '@modelcontextprotocol/server';
import type { ToolDefinition } from '@zorma/connector-sdk';
import { normalizeRisk, type Risk } from '@zorma/shared';
import { z } from 'zod';

// Tool inputs differ per tool, so connector tool lists are heterogeneous by design.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<any, any>;

/** MCP behaviour hints derived from the declared risk (an undeclared risk counts as destructive). */
export function annotationsForRisk(risk: Risk): ToolAnnotations {
  switch (risk) {
    case 'read':
      return { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
    case 'write':
      return { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
    case 'destructive':
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
  }
}

export function toolRisk(tool: AnyTool): Risk {
  return normalizeRisk(tool.risk);
}

const schemaCache = new WeakMap<object, Tool['inputSchema']>();

/** JSON Schema of the tool's input (what the client sends), cached per zod schema. */
export function inputJsonSchema(tool: AnyTool): Tool['inputSchema'] {
  const cached = schemaCache.get(tool.input);
  if (cached) return cached;
  const json = z.toJSONSchema(tool.input as z.ZodType, {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  // MCP requires an object schema at the root.
  const schema = (json.type === 'object' ? json : { type: 'object' }) as Tool['inputSchema'];
  schemaCache.set(tool.input, schema);
  return schema;
}

export function toMcpTool(tool: AnyTool): Tool {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: inputJsonSchema(tool),
    annotations: { title: tool.title, ...annotationsForRisk(toolRisk(tool)) },
  };
}

/** Deterministic order for `tools/list`: by name, code-point order. */
export function compareToolNames(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
