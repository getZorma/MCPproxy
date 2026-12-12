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
  /**
   * For the gateway only, never sent to the client: what kind of failure this is, so the audit
   * log can tell upstream failures from tool errors. Set by {@link toolFailure}; optional, a
   * result without it is classified by `structuredContent.code` or counts as a tool error.
   */
  failure?: ToolFailureInfo;
}

/** Gateway-side facts about a failed tool call (see {@link ToolResult.failure}). */
export interface ToolFailureInfo {
  /** The payload's `code` (see {@link classifyFailureCode}). */
  code: string;
  /** HTTP status of the upstream answer that caused the failure, when there was one. */
  upstreamStatus?: number;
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
  /**
   * HTTP status of the upstream answer, when the failure came from one. Recorded in the audit log
   * (`upstream_status`); not part of the text the model sees.
   */
  upstreamStatus?: number;
}

/**
 * Codes the gateway records as `upstream_error`: the upstream system could not be reached, was
 * unavailable, refused the connector's credential, failed the TLS check, or answered with an error
 * the connector could not attribute to the call. `timeout` is recorded as `timeout`. Every other
 * code (`invalid_argument`, `not_found`, `permission_denied`, `conflict`, …) is a `tool_error`: the
 * upstream answered, and the answer concerns this call.
 */
export const UPSTREAM_FAILURE_CODES: readonly string[] = [
  'unavailable',
  'unauthenticated',
  'tls_error',
  'upstream_error',
];

export type FailureClass = 'upstream' | 'timeout' | 'tool';

/** How the gateway audits a failure with this code (see {@link UPSTREAM_FAILURE_CODES}). */
export function classifyFailureCode(code: string | undefined): FailureClass {
  if (code === 'timeout') return 'timeout';
  if (code !== undefined && UPSTREAM_FAILURE_CODES.includes(code)) return 'upstream';
  return 'tool';
}

/**
 * Failed result with a structured payload: `{ code, message, retryable, details }` as JSON text
 * and as `structuredContent`, with `isError: true`. `code` and `upstreamStatus` also go into
 * {@link ToolResult.failure} for the gateway's audit record.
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
    failure: {
      code: payload.code,
      ...(payload.upstreamStatus !== undefined && { upstreamStatus: payload.upstreamStatus }),
    },
  };
}
