import { createTestToolContext } from '@zorma/connector-sdk/testing';
import type { ToolContext, ToolDefinition, ToolResult } from '@zorma/connector-sdk';
import type { EmailClient } from '../client.ts';

/**
 * Helpers for tool tests: call a tool the way the gateway does (arguments parsed with the tool's
 * input schema first) and read its JSON result. Never use it outside tests.
 */

// Tool results are free-form JSON in tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Data = Record<string, any>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyEmailTool = ToolDefinition<EmailClient, any>;

export interface ToolCall {
  result: ToolResult;
  /** The JSON of the first text block (`{}` when the result has none). */
  data: Data;
  isError: boolean;
  ctx: ReturnType<typeof createTestToolContext<EmailClient>>;
}

export type ContextOverrides = Partial<Omit<ToolContext<EmailClient>, 'client'>>;

/** Parses `args` with the tool's input schema (throws on invalid input) and runs the handler. */
export async function callTool(
  tool: AnyEmailTool,
  client: EmailClient,
  args: Record<string, unknown> = {},
  overrides: ContextOverrides = {},
): Promise<ToolCall> {
  const parsed: unknown = tool.input.parse(args);
  const ctx = createTestToolContext(client, overrides);
  const result = await tool.handler(parsed, ctx);
  const first = result.content.find((c) => c.type === 'text');
  const data = first ? (JSON.parse(first.text) as Data) : {};
  return { result, data, isError: result.isError === true, ctx };
}

/** Runs the tool and returns its data; throws when the result is an error. */
export async function okTool(
  tool: AnyEmailTool,
  client: EmailClient,
  args: Record<string, unknown> = {},
  overrides: ContextOverrides = {},
): Promise<Data> {
  const call = await callTool(tool, client, args, overrides);
  if (call.isError) throw new Error(`${tool.name} failed: ${JSON.stringify(call.data)}`);
  return call.data;
}

/** Runs the tool and returns the error payload; throws when the call succeeded. */
export async function failTool(
  tool: AnyEmailTool,
  client: EmailClient,
  args: Record<string, unknown> = {},
  overrides: ContextOverrides = {},
): Promise<Data> {
  const call = await callTool(tool, client, args, overrides);
  if (!call.isError) throw new Error(`${tool.name} succeeded: ${JSON.stringify(call.data)}`);
  for (const key of ['code', 'message', 'retryable']) {
    if (!(key in call.data)) throw new Error(`${tool.name} error result lacks "${key}"`);
  }
  return call.data;
}

/** Runs a two-step tool: the preview call, then the call with the confirmation token. */
export async function confirmTool(
  tool: AnyEmailTool,
  client: EmailClient,
  args: Record<string, unknown>,
  overrides: ContextOverrides = {},
): Promise<{ preview: Data; call: ToolCall }> {
  const preview = await okTool(tool, client, args, overrides);
  if (preview.confirmation_required !== true || typeof preview.confirmation_token !== 'string') {
    throw new Error(`${tool.name} did not ask for confirmation: ${JSON.stringify(preview)}`);
  }
  const call = await callTool(
    tool,
    client,
    { ...args, confirmation_token: preview.confirmation_token },
    overrides,
  );
  return { preview, call };
}
