import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from './config.ts';

const base = {
  DATABASE_URL: 'mysql://user:s3cret@db.internal:3306/zorma',
  PUBLIC_BASE_URL: 'https://mcp.example.com',
  MASTER_KEY_FILE: '/run/secrets/master_key',
  NODE_ENV: 'production',
};

function problems(env: Record<string, string | undefined>): string[] {
  try {
    parseConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return [...(error as ConfigError).problems];
  }
  throw new Error('expected parseConfig to throw');
}

describe('parseConfig', () => {
  it('applies defaults', () => {
    const config = parseConfig(base);
    expect(config).toMatchObject({
      databaseUrl: base.DATABASE_URL,
      publicBaseUrl: 'https://mcp.example.com',
      publicHost: 'mcp.example.com',
      secureCookies: true,
      masterKeyFile: '/run/secrets/master_key',
      trustedProxyHops: 1,
      mcpAllowedOrigins: [],
      adminAllowedCidrs: null,
      production: true,
    });
  });

  it('parses lists, hops and normalises the base URL', () => {
    const config = parseConfig({
      ...base,
      PUBLIC_BASE_URL: 'https://MCP.example.com:443/',
      TRUSTED_PROXY_HOPS: '2',
      MCP_ALLOWED_ORIGINS:
        'https://app.example.com/, HTTP://localhost:5173 ,https://app.example.com',
      ADMIN_ALLOWED_CIDRS: '10.0.0.0/8, 2001:db8::/32',
    });
    expect(config.publicBaseUrl).toBe('https://mcp.example.com');
    expect(config.trustedProxyHops).toBe(2);
    expect(config.mcpAllowedOrigins).toEqual(['https://app.example.com', 'http://localhost:5173']);
    expect(config.adminAllowedCidrs).toEqual(['10.0.0.0/8', '2001:db8::/32']);
  });

  it('treats empty values as unset', () => {
    const config = parseConfig({
      ...base,
      TRUSTED_PROXY_HOPS: '',
      MCP_ALLOWED_ORIGINS: '',
      ADMIN_ALLOWED_CIDRS: ' ',
    });
    expect(config.trustedProxyHops).toBe(1);
    expect(config.adminAllowedCidrs).toBeNull();
  });

  it('allows 0 trusted hops', () => {
    expect(parseConfig({ ...base, TRUSTED_PROXY_HOPS: '0' }).trustedProxyHops).toBe(0);
  });

  it('is deeply read-only', () => {
    const config = parseConfig(base);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.mcpAllowedOrigins)).toBe(true);
  });

  describe('PUBLIC_BASE_URL', () => {
    it('must be https in production', () => {
      const found = problems({ ...base, PUBLIC_BASE_URL: 'http://mcp.example.com' });
      expect(found).toHaveLength(1);
      // The message says what to do, not only what is wrong.
      expect(found[0]).toMatch(
        /^PUBLIC_BASE_URL: must be https:\/\/ when NODE_ENV=production \(got http:\/\/mcp\.example\.com\)\./,
      );
      expect(found[0]).toMatch(/set PUBLIC_BASE_URL to the https:\/\/ origin/);
      expect(found[0]).toMatch(/use `pnpm dev`/);
    });

    it('may be http outside production, and cookies then lose Secure', () => {
      for (const NODE_ENV of [undefined, 'development', 'test']) {
        const config = parseConfig({ ...base, PUBLIC_BASE_URL: 'http://localhost:3000', NODE_ENV });
        expect(config.secureCookies).toBe(false);
        expect(config.production).toBe(false);
      }
    });

    it('derives the Secure flag from the scheme of the URL', () => {
      expect(
        parseConfig({ ...base, PUBLIC_BASE_URL: 'https://localhost:3000', NODE_ENV: 'development' })
          .secureCookies,
      ).toBe(true);
    });

    it.each([
      'mcp.example.com',
      'ftp://mcp.example.com',
      'https://',
      'https://user:pw@mcp.example.com',
      'https://mcp.example.com/base',
      'https://mcp.example.com/?x=1',
      'https://mcp.example.com/#x',
    ])('rejects %j', (PUBLIC_BASE_URL) => {
      expect(problems({ ...base, PUBLIC_BASE_URL })).toHaveLength(1);
    });
  });

  describe('errors', () => {
    it('reports every missing required variable at once', () => {
      expect(problems({})).toEqual([
        'DATABASE_URL: is required',
        'PUBLIC_BASE_URL: is required',
        'MASTER_KEY_FILE: is required',
      ]);
    });

    it('has a readable message', () => {
      try {
        parseConfig({ NODE_ENV: 'production' });
      } catch (error) {
        expect((error as Error).message).toContain('Invalid configuration:');
        expect((error as Error).message).toContain('  - PUBLIC_BASE_URL: is required');
        expect((error as Error).message).toContain('docs/deployment.md');
      }
    });

    it('never echoes the database URL', () => {
      const secretUrl = 'postgres://user:topsecretpw@db.internal/zorma';
      const list = problems({ ...base, DATABASE_URL: secretUrl });
      expect(list).toHaveLength(1);
      expect(list.join()).not.toContain('topsecretpw');
      expect(list.join()).toContain('DATABASE_URL');
      expect(
        problems({ ...base, DATABASE_URL: 'mysql://user:topsecretpw@db.internal' }).join(),
      ).not.toContain('topsecretpw');
    });

    it.each(['-1', '1.5', 'two', '11', '1e1'])(
      'rejects TRUSTED_PROXY_HOPS=%s',
      (TRUSTED_PROXY_HOPS) => {
        expect(problems({ ...base, TRUSTED_PROXY_HOPS })).toEqual([
          'TRUSTED_PROXY_HOPS: must be an integer between 0 and 10',
        ]);
      },
    );

    it('rejects bad origins and CIDRs, naming them', () => {
      const list = problems({
        ...base,
        MCP_ALLOWED_ORIGINS:
          'https://ok.example.com,*,app.example.com,https://x.example.com/path,null',
        ADMIN_ALLOWED_CIDRS: '10.0.0.0/8,10.0.0.0/33,bogus',
      });
      expect(list).toHaveLength(6);
      expect(list.join('\n')).toContain('"*"');
      expect(list.join('\n')).toContain('"bogus"');
      expect(list.join('\n')).toContain('"10.0.0.0/33"');
    });

    it('refuses a relative master key path, naming it', () => {
      for (const path of ['./.data/master.key', '.data/master.key', 'master.key', '~/key']) {
        expect(problems({ ...base, MASTER_KEY_FILE: path })).toEqual([
          `MASTER_KEY_FILE: must be an absolute path, got "${path}" (the server changes its working directory, so a relative path would point elsewhere)`,
        ]);
      }
    });

    it('accepts absolute master key paths, also on Windows', () => {
      for (const path of ['/run/secrets/master_key', 'C:\\zorma\\master.key', 'D:/keys/m.key']) {
        expect(parseConfig({ ...base, MASTER_KEY_FILE: path }).masterKeyFile).toBe(path);
      }
    });

    it('collects problems across variables', () => {
      expect(
        problems({
          ...base,
          PUBLIC_BASE_URL: 'http://x.example.com',
          TRUSTED_PROXY_HOPS: 'x',
          ADMIN_ALLOWED_CIDRS: 'x',
        }),
      ).toHaveLength(3);
    });
  });

  describe('syslog', () => {
    it('is off without SYSLOG_HOST, whatever the other variables say', () => {
      expect(parseConfig(base).syslog).toBeNull();
      expect(parseConfig({ ...base, SYSLOG_HOST: '', SYSLOG_PORT: 'nonsense' }).syslog).toBeNull();
    });

    it('applies defaults', () => {
      expect(parseConfig({ ...base, SYSLOG_HOST: 'Graylog.Internal' }).syslog).toEqual({
        host: 'graylog.internal',
        port: 514,
        facility: 'local0',
        appName: 'zorma',
      });
    });

    it('parses every variable and normalises IP addresses', () => {
      expect(
        parseConfig({
          ...base,
          SYSLOG_HOST: '[2001:DB8::0:1]',
          SYSLOG_PORT: '1514',
          SYSLOG_FACILITY: 'AUTHPRIV',
          SYSLOG_APP_NAME: 'mcp-gateway',
        }).syslog,
      ).toEqual({
        host: '2001:db8::1',
        port: 1514,
        facility: 'authpriv',
        appName: 'mcp-gateway',
      });
      expect(parseConfig({ ...base, SYSLOG_HOST: '10.0.0.5' }).syslog?.host).toBe('10.0.0.5');
    });

    it('names every bad variable', () => {
      expect(
        problems({
          ...base,
          SYSLOG_HOST: 'graylog:514',
          SYSLOG_PORT: '70000',
          SYSLOG_FACILITY: 'local9',
          SYSLOG_APP_NAME: 'has space',
        }).map((problem) => problem.split(':')[0]),
      ).toEqual(['SYSLOG_HOST', 'SYSLOG_PORT', 'SYSLOG_FACILITY', 'SYSLOG_APP_NAME']);
    });
  });
});
