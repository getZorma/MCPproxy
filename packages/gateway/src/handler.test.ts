import { describe, expect, it } from 'vitest';
import { handleMcpRequest } from './index.ts';

function post(headers: Record<string, string> = {}) {
  return new Request('http://localhost/mcp/pve-main', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
}

describe('handleMcpRequest', () => {
  it('returns 401 with WWW-Authenticate when the bearer token is missing', async () => {
    const cases: Record<string, string>[] = [
      {},
      { authorization: 'Basic eDp5' },
      { authorization: 'Bearer ' },
    ];
    for (const headers of cases) {
      const res = await handleMcpRequest(post(headers), 'pve-main');
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    }
  });

  it('returns 501 for authenticated requests until implemented', async () => {
    const res = await handleMcpRequest(post({ authorization: 'Bearer zt_abc' }), 'pve-main');
    expect(res.status).toBe(501);
  });

  it('rejects non-POST methods', async () => {
    const res = await handleMcpRequest(new Request('http://localhost/mcp/x'), 'x');
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});
