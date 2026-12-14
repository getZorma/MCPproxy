import { describe, expect, it } from 'vitest';
import {
  allSnippets,
  claudeCodeSnippet,
  claudeDesktopSnippet,
  curlSnippet,
  cursorSnippet,
  shellQuote,
  vscodeSnippet,
} from './index.ts';

const input = { name: 'proxmox-lab', url: 'https://mcp.example.test/mcp/proxmox-lab' };

describe('client snippets', () => {
  it('claude code uses the documented flags', () => {
    expect(claudeCodeSnippet(input).code).toBe(
      'claude mcp add --transport http proxmox-lab https://mcp.example.test/mcp/proxmox-lab --header "Authorization: Bearer <YOUR_TOKEN>"',
    );
  });

  it('embeds a given token and escapes shell metacharacters', () => {
    const code = claudeCodeSnippet({ ...input, token: 'a"b$c' }).code;
    expect(code).toContain('--header "Authorization: Bearer a\\"b\\$c"');
  });

  it('cursor uses url and headers under mcpServers', () => {
    expect(JSON.parse(cursorSnippet(input).code)).toEqual({
      mcpServers: {
        'proxmox-lab': {
          url: input.url,
          headers: { Authorization: 'Bearer <YOUR_TOKEN>' },
        },
      },
    });
  });

  it('vscode prompts for the token instead of embedding it', () => {
    const parsed = JSON.parse(vscodeSnippet({ ...input, token: 'zm_secret' }).code);
    expect(parsed.inputs[0]).toMatchObject({
      type: 'promptString',
      password: true,
      id: 'proxmox-lab-token',
    });
    expect(parsed.servers['proxmox-lab']).toEqual({
      type: 'http',
      url: input.url,
      headers: { Authorization: 'Bearer ${input:proxmox-lab-token}' },
    });
    expect(vscodeSnippet({ ...input, token: 'zm_secret' }).code).not.toContain('zm_secret');
  });

  it('claude desktop goes through mcp-remote with the header in env', () => {
    const parsed = JSON.parse(claudeDesktopSnippet(input).code);
    const server = parsed.mcpServers['proxmox-lab'];
    expect(server.command).toBe('npx');
    expect(server.args).toEqual([
      '-y',
      'mcp-remote',
      input.url,
      '--transport',
      'http-only',
      '--header',
      'Authorization:${AUTH_HEADER}',
    ]);
    expect(server.env).toEqual({ AUTH_HEADER: 'Bearer <YOUR_TOKEN>' });
  });

  it('claude desktop allows plain http only when the url is http', () => {
    const args = JSON.parse(
      claudeDesktopSnippet({ ...input, url: 'http://localhost:3107/mcp/x' }).code,
    ).mcpServers['proxmox-lab'].args as string[];
    expect(args).toContain('--allow-http');
  });

  it('curl posts a JSON-RPC request with both accept types', () => {
    const code = curlSnippet(input).code;
    expect(code).toContain('-X POST https://mcp.example.test/mcp/proxmox-lab');
    expect(code).toContain('"Authorization: Bearer <YOUR_TOKEN>"');
    expect(code).toContain('Accept: application/json, text/event-stream');
    expect(code).toContain('"method":"tools/list"');
  });

  it('sends the gateway token to a passed-through server too, and explains failures for it', () => {
    const remote = { ...input, passthrough: true };
    expect(claudeCodeSnippet(remote).code).toBe(claudeCodeSnippet(input).code);
    expect(curlSnippet(remote).code).toBe(curlSnippet(input).code);
    expect(curlSnippet(remote).hint).toContain('remote server');
    expect(curlSnippet(remote).hint).toContain('gateway token');
    expect(curlSnippet(input).hint).not.toContain('remote server');
  });

  it('lists all five clients', () => {
    expect(allSnippets(input).map((s) => s.id)).toEqual([
      'claude-code',
      'cursor',
      'vscode',
      'claude-desktop',
      'curl',
    ]);
  });

  it('quotes unsafe shell words', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote('https://a.test/x?y=1&z=2')).toBe("'https://a.test/x?y=1&z=2'");
  });
});
