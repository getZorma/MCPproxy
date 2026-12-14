/**
 * Copy-paste client configuration for one MCP endpoint. Pure functions: they never see a real
 * token unless the caller passes one, and default to a visible placeholder.
 *
 * Syntax checked against the clients' documentation (2026-12): Claude Code `claude mcp add
 * --transport http … --header`, VS Code `.vscode/mcp.json` (`servers`, `type: "http"`, `inputs`),
 * Cursor `mcp.json` (`mcpServers`, `url`, `headers`) and mcp-remote's `--header` / `--transport`.
 */

export const TOKEN_PLACEHOLDER = '<YOUR_TOKEN>';

export interface SnippetInput {
  /** Server name used as the client-side label; usually the instance slug. */
  name: string;
  /** Absolute endpoint URL, `https://<host>/mcp/<slug>`. */
  url: string;
  /** Token text to embed. Leave unset to show a placeholder. */
  token?: string;
  /**
   * The endpoint proxies a remote MCP server. The client still sends the gateway token; only the
   * hint that explains a failure changes.
   */
  passthrough?: boolean;
}

export type SnippetClientId = 'claude-code' | 'cursor' | 'vscode' | 'claude-desktop' | 'curl';

export interface ClientSnippet {
  id: SnippetClientId;
  label: string;
  language: 'bash' | 'json';
  /** Where the content goes, e.g. `.vscode/mcp.json`. */
  target: string;
  code: string;
  /** One or two sentences of guidance shown under the code. */
  hint: string;
}

function tokenOf(input: SnippetInput): string {
  return input.token?.trim() || TOKEN_PLACEHOLDER;
}

/** POSIX single-quote quoting, for values that are not obviously safe. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Escapes a value for use inside a double-quoted shell string. */
function doubleQuoteEscape(value: string): string {
  return value.replace(/(["\\$`])/g, '\\$1');
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function claudeCodeSnippet(input: SnippetInput): ClientSnippet {
  const header = doubleQuoteEscape(`Authorization: Bearer ${tokenOf(input)}`);
  return {
    id: 'claude-code',
    label: 'Claude Code',
    language: 'bash',
    target: 'Terminal',
    code: `claude mcp add --transport http ${shellQuote(input.name)} ${shellQuote(input.url)} --header "${header}"`,
    hint: 'Add --scope user to make the server available in every project. Run /mcp inside Claude Code to check the connection.',
  };
}

export function cursorSnippet(input: SnippetInput): ClientSnippet {
  return {
    id: 'cursor',
    label: 'Cursor',
    language: 'json',
    target: '.cursor/mcp.json or ~/.cursor/mcp.json',
    code: json({
      mcpServers: {
        [input.name]: {
          url: input.url,
          headers: { Authorization: `Bearer ${tokenOf(input)}` },
        },
      },
    }),
    hint: 'Use "Bearer ${env:ZORMA_TOKEN}" instead of the literal token to keep it out of the file.',
  };
}

export function vscodeSnippet(input: SnippetInput): ClientSnippet {
  const inputId = `${input.name}-token`;
  return {
    id: 'vscode',
    label: 'VS Code',
    language: 'json',
    target: '.vscode/mcp.json',
    code: json({
      inputs: [
        {
          type: 'promptString',
          id: inputId,
          description: `Token for the ${input.name} MCP server`,
          password: true,
        },
      ],
      servers: {
        [input.name]: {
          type: 'http',
          url: input.url,
          headers: { Authorization: `Bearer \${input:${inputId}}` },
        },
      },
    }),
    hint: 'VS Code asks for the token the first time the server starts and keeps it out of the file. Paste your token when prompted.',
  };
}

export function claudeDesktopSnippet(input: SnippetInput): ClientSnippet {
  const args = ['-y', 'mcp-remote', input.url];
  if (input.url.startsWith('http://')) args.push('--allow-http');
  args.push('--transport', 'http-only', '--header', 'Authorization:${AUTH_HEADER}');
  return {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    language: 'json',
    target: 'claude_desktop_config.json',
    code: json({
      mcpServers: {
        [input.name]: {
          command: 'npx',
          args,
          env: { AUTH_HEADER: `Bearer ${tokenOf(input)}` },
        },
      },
    }),
    hint: 'Needs Node.js. The header value lives in env because spaces inside args are not escaped on Windows. Restart Claude Desktop after saving.',
  };
}

export function curlSnippet(input: SnippetInput): ClientSnippet {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const header = doubleQuoteEscape(`Authorization: Bearer ${tokenOf(input)}`);
  return {
    id: 'curl',
    label: 'curl',
    language: 'bash',
    target: 'Terminal',
    code: [
      `curl -sS -X POST ${shellQuote(input.url)} \\`,
      `  -H "${header}" \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -H 'Accept: application/json, text/event-stream' \\`,
      `  -d '${body}'`,
    ].join('\n'),
    hint: input.passthrough
      ? 'Lists the tools of the remote server through the gateway. A 401 means the gateway token is wrong or expired; a 404 means this server is not available to you, or not to this token: a token limited to read or write cannot use a passed-through server.'
      : 'Lists the tools your token may use. A 401 means the token is wrong or expired; a 404 means this server is not available to you.',
  };
}

export function allSnippets(input: SnippetInput): ClientSnippet[] {
  return [
    claudeCodeSnippet(input),
    cursorSnippet(input),
    vscodeSnippet(input),
    claudeDesktopSnippet(input),
    curlSnippet(input),
  ];
}
