/**
 * Shared set-up of the remote MCP server path tests (`remote-mcp-path.db.test.ts`,
 * `remote-mcp-oauth-path.db.test.ts`): a migrated test database, the services of the composition
 * root, the wired gateway and a few helpers to talk to it with plain `Request`s. Tests only.
 */
import { randomBytes } from 'node:crypto';
import {
  createCallRateLimiter,
  createSecretBox,
  createTokenUsageTracker,
  type CallRateLimits,
  type CreatedToken,
} from '@zorma/auth';
import { noopLogger } from '@zorma/connector-sdk';
import { syncConnectorCatalogue } from '@zorma/core';
import { auditToolCalls } from '@zorma/db';
import { createTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ClientCache, createGateway, type Gateway, type GatewayConfig } from '@zorma/gateway';
import { parseConfig, type InstanceId, type Result, type Risk, type UserId } from '@zorma/shared';
import { asc } from 'drizzle-orm';
import { createGatewayDeps } from './gateway-deps';
import { createServices, type Services, type UserActor } from './services';

export const HOST = 'mcp.example.test';
export const PUBLIC_BASE_URL = `https://${HOST}`;
export const PASSWORD = 'correct horse battery staple 42';

/** The value of a successful `Result`; anything else fails the test with the error. */
export function value<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`);
  return result.value;
}

/** The error of a failed `Result`; a success fails the test. */
export function failure<T, E>(result: Result<T, E>): E {
  if (result.ok) throw new Error(`unexpected success: ${JSON.stringify(result.value)}`);
  return result.error;
}

export function actorOf(id: UserId, username: string, role: 'admin' | 'user'): UserActor {
  return { kind: 'user', userId: id, username, role, ip: '203.0.113.9', requestId: 'e2e' };
}

export interface Stack {
  t: TestDatabase;
  services: Services;
  gateway: Gateway;
  cache: ClientCache;
  admin: UserActor;
  /** Creates an active user (invited and accepted, as in the dashboard). */
  person(username: string): Promise<UserActor>;
  /** A personal token of `actor`; `maxRisk` and `instanceIds` as in the token service. */
  mint(
    actor: UserActor,
    options?: { maxRisk?: Risk; instanceIds?: InstanceId[]; name?: string },
  ): Promise<CreatedToken>;
  close(): Promise<void>;
}

/**
 * Gateway settings of the test stack: open exchanges are checked against the access rules every
 * 100 ms instead of every minute, so a revocation ends them within the test's patience.
 */
export const TEST_GATEWAY_CONFIG: GatewayConfig = { passthroughRevalidateMs: 100 };

/** Real MySQL, the real services and the real gateway; policy caching off so changes apply at once. */
export async function createStack(
  options: {
    /** Per-token budget for requests forwarded to remote MCP servers (default: not a limit). */
    requestRateLimits?: CallRateLimits;
  } = {},
): Promise<Stack> {
  const t = await createTestDatabase();
  const services = createServices({
    config: parseConfig({
      DATABASE_URL: t.url,
      PUBLIC_BASE_URL,
      MASTER_KEY_FILE: '/not/used/in/this/test',
      TRUSTED_PROXY_HOPS: '1',
    }),
    db: t.db,
    pool: t.pool,
    secretBox: createSecretBox({ current: randomBytes(32) }),
    // The token budget is not what these tests are about.
    callRateLimiter: createCallRateLimiter({ callsPerMinute: 10_000, writeCallsPerMinute: 10_000 }),
    requestRateLimiter: createCallRateLimiter(
      options.requestRateLimits ?? { callsPerMinute: 10_000, writeCallsPerMinute: 10_000 },
    ),
    tokenUsage: createTokenUsageTracker(),
    policyCacheTtlMs: 0,
  });
  await syncConnectorCatalogue(t.db, services.connectors.list());
  const cache = new ClientCache({ drainMs: 0 });
  const gateway = createGateway(
    createGatewayDeps(services, {
      log: noopLogger,
      clientCache: cache,
      config: TEST_GATEWAY_CONFIG,
    }),
  );

  const code = value(await services.setup.issueCode()).code;
  const created = value(await services.setup.createFirstAdmin(code, 'root', PASSWORD, null));
  const admin = actorOf(created.userId, 'root', 'admin');

  return {
    t,
    services,
    gateway,
    cache,
    admin,
    async person(username) {
      const { user, invite } = value(
        await services.users.createUser(admin, { username, role: 'user', kind: 'human' }),
      );
      value(await services.users.acceptInvite(invite!.token, PASSWORD));
      return actorOf(user.id, username, 'user');
    },
    async mint(actor, options = {}) {
      return value(
        await services.tokens.create(actor, {
          name: options.name ?? 'laptop',
          ...(options.maxRisk && { maxRisk: options.maxRisk }),
          ...(options.instanceIds && { instanceIds: options.instanceIds }),
          // A token without a risk cap can use destructive tools.
          reauthenticated: true,
        }),
      );
    },
    async close() {
      await gateway.close();
      await t.drop();
    },
  };
}

export interface McpCall {
  bearer: string;
  slug: string;
  method?: 'POST' | 'GET' | 'DELETE';
  /** Serialised as JSON for a POST. */
  body?: unknown;
  /** Replace or add request headers (lower-case names win over the defaults). */
  headers?: Record<string, string>;
  /** Aborts the request, like a client that hangs up. */
  signal?: AbortSignal;
}

/** One request through `gateway.handle`, like the route handler makes it. */
export function mcp(stack: Pick<Stack, 'gateway'>, call: McpCall): Promise<Response> {
  const method = call.method ?? 'POST';
  const headers = new Headers({
    host: HOST,
    'x-forwarded-for': '198.51.100.20',
    authorization: `Bearer ${call.bearer}`,
    ...(method === 'POST' && {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }),
    ...(method === 'GET' && { accept: 'text/event-stream' }),
  });
  for (const [name, text] of Object.entries(call.headers ?? {})) headers.set(name, text);
  const request = new Request(`https://${HOST}/mcp/${call.slug}`, {
    method,
    headers,
    ...(call.signal && { signal: call.signal }),
    ...(method === 'POST' && { body: JSON.stringify(call.body) }),
  });
  return stack.gateway.handle(request, call.slug);
}

let rpcId = 0;

/** A JSON-RPC request message. */
export function rpc(method: string, params?: unknown) {
  return { jsonrpc: '2.0', id: ++rpcId, method, ...(params !== undefined && { params }) };
}

export function toolCall(name: string, args: Record<string, unknown> = {}) {
  return rpc('tools/call', { name, arguments: args });
}

/** Status and body text of a response, drained completely. */
export async function settled(response: Response): Promise<{ status: number; text: string }> {
  return { status: response.status, text: await response.text() };
}

/** Every row of `audit_tool_calls`, oldest first. */
export function auditRows(t: TestDatabase) {
  return t.db.select().from(auditToolCalls).orderBy(asc(auditToolCalls.id));
}

/**
 * Polls until `read` returns something other than `undefined` (audit rows of a streamed
 * exchange are written when the body ends, a moment after the client has read it).
 */
export async function eventually<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Waits until `audit_tool_calls` holds at least `count` rows and returns them. */
export function waitForAudit(t: TestDatabase, count: number) {
  return eventually(async () => {
    const rows = await auditRows(t);
    return rows.length >= count ? rows : undefined;
  });
}
