/** Content block of a tool result (subset of the MCP `CallToolResult` content types). */
export type ToolContent =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/**
 * Result of a tool handler. Mirrors MCP `CallToolResult` without importing the MCP SDK
 * (only `@zorma/gateway` may do that). Validation and upstream failures are results with
 * `isError: true`, not thrown exceptions.
 */
export interface ToolResult {
  content: ToolContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * Successful result. Strings become a text block; other values are serialised as JSON text,
 * and plain objects are additionally returned as `structuredContent`.
 */
export function ok(data: unknown): ToolResult {
  if (typeof data === 'string') return { content: [{ type: 'text', text: data }] };
  const text = JSON.stringify(data, null, 2) ?? 'null';
  const result: ToolResult = { content: [{ type: 'text', text }] };
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    result.structuredContent = data as Record<string, unknown>;
  }
  return result;
}

/** Failed result shown to the model. The message must not contain secrets. */
export function toolError(message: string, details?: Record<string, unknown>): ToolResult {
  const text = details === undefined ? message : `${message}\n${JSON.stringify(details, null, 2)}`;
  return { content: [{ type: 'text', text }], isError: true };
}

/** Machine-readable error payload of a failed tool call. */
export interface ToolErrorPayload {
  /** Stable, snake_case, e.g. `invalid_argument`, `permission_denied`, `not_found`, `conflict`. */
  code: string;
  /** Safe to show to the model and the user; never contains secrets. */
  message: string;
  /** Whether repeating the same call later can succeed. */
  retryable: boolean;
  details?: Record<string, unknown>;
}

/**
 * Failed result with a structured payload: `{ code, message, retryable, details }` as JSON text
 * and as `structuredContent`, with `isError: true`.
 */
export function toolFailure(payload: ToolErrorPayload): ToolResult {
  const body: Record<string, unknown> = {
    code: payload.code,
    message: payload.message,
    retryable: payload.retryable,
  };
  if (payload.details !== undefined) body.details = payload.details;
  return {
    content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
    structuredContent: body,
    isError: true,
  };
}
