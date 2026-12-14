import { describe, expect, it } from 'vitest';
import { passthroughRequestHeaders, passthroughResponseHeaders } from './passthrough.ts';

describe('passthrough header allow-lists', () => {
  it('forwards only allow-listed and mcp-* request headers', () => {
    const headers = new Headers({
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'Mcp-Session-Id': 's1',
      'MCP-Protocol-Version': '2025-11-25',
      'Last-Event-ID': '7',
      'User-Agent': 'client/1',
      'Accept-Language': 'de',
      Authorization: 'Bearer zt_gateway_token',
      'Proxy-Authorization': 'Basic eDp5',
      Cookie: 'session=1',
      Host: 'gateway.example.com',
      Origin: 'https://app.example.com',
      'X-Forwarded-For': '203.0.113.9',
      Forwarded: 'for=203.0.113.9',
      'CF-Connecting-IP': '203.0.113.9',
      'X-Auth-Request-Email': 'a@example.com',
      'Accept-Encoding': 'gzip',
    });
    expect(passthroughRequestHeaders(headers)).toEqual({
      accept: 'application/json, text/event-stream',
      'accept-language': 'de',
      'content-type': 'application/json',
      'last-event-id': '7',
      'mcp-protocol-version': '2025-11-25',
      'mcp-session-id': 's1',
      'user-agent': 'client/1',
    });
  });

  it("forwards only allow-listed and mcp-* response headers, never the upstream's caching or security headers", () => {
    expect(
      passthroughResponseHeaders({
        'content-type': 'text/event-stream',
        'cache-control': 'public, max-age=31536000',
        'x-content-type-options': 'sniff',
        'content-security-policy': 'default-src *',
        'retry-after': '5',
        allow: 'GET, POST',
        'mcp-session-id': 's1',
        'set-cookie': 'a=b',
        'www-authenticate': 'Bearer',
        location: 'https://elsewhere.example.com/',
        'content-length': '10',
        'x-powered-by': 'x',
      }),
    ).toEqual({
      'content-type': 'text/event-stream',
      'retry-after': '5',
      allow: 'GET, POST',
      'mcp-session-id': 's1',
    });
  });
});
