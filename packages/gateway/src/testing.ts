/**
 * In-memory fakes for every `GatewayDeps` member, a demo connector and a one-call test harness.
 * For tests and the development streaming spike only; never wire these in production.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type {
  Authenticator,
  PolicyDecision,
  PolicyEngine,
  Principal,
  SealedSecret,
  SecretBox,
  ToolPolicy,
  ToolRef,
} from '@zorma/auth';
import { remoteMcpConnector } from '@zorma/connector-remote-mcp';
import {
  type AnyConnectorDefinition,
  defineConnector,
  defineTool,
  type Logger,
  noopLogger,
  ok,
  toolError,
  toolFailure,
  type UpstreamAccessTokenSource,
  type UpstreamTls,
  type UpstreamTokenBinding,
} from '@zorma/connector-sdk';
import { instanceSecretAad, MemoryAuditSink } from '@zorma/core';
import {
  type ApiTokenId,
  type GrantId,
  type InstanceId,
  newId,
  type Risk,
  riskWithin,
  type UserId,
} from '@zorma/shared';
import { z } from 'zod';
import { ClientCache } from './client-cache.ts';
import { createGateway } from './gateway.ts';
import type {
  ConnectorRegistry,
  Gateway,
  GatewayConfig,
  GatewayDeps,
  GatewayInstance,
  GatewayRateLimiter,
  HttpGuards,
  InstanceSource,
} from './types.ts';

// ---------------------------------------------------------------------------------------------
// Authentication

/** Accepts exactly the registered tokens; everything else is `invalid_token`. */
export class FakeAuthenticator implements Authenticator {
  private readonly tokens = new Map<string, Principal>();
  readonly calls: { token: string; ip: string | null }[] = [];

  add(token: string, principal: Principal): this {
    this.tokens.set(token, principal);
    return this;
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }

  async authenticate(token: string, ctx: { ip: string | null }) {
    this.calls.push({ token, ip: ctx.ip });
    const principal = this.tokens.get(token);
    return principal
      ? ({ ok: true, principal } as const)
      : ({ ok: false, error: 'invalid_token' } as const);
  }
}

export function testPrincipal(overrides: Partial<Principal> = {}): Principal {
  return {
    userId: newId<UserId>(),
    username: 'alice',
    role: 'user',
    tokenId: newId<ApiTokenId>(),
    tokenMaxRisk: null,
    tokenInstanceIds: null,
    policyEpoch: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// Authorization

export type FakeGrantScope =
  { kind: 'instance' } | { kind: 'risk'; risk: Risk } | { kind: 'tool'; name: string };

export interface FakeGrant {
  id?: GrantId;
  userId: UserId;
  instanceId: InstanceId;
  scope: FakeGrantScope;
  /** Epoch milliseconds; expired grants never match. */
  expiresAt?: number;
}

/**
 * Reference implementation of the policy semantics from docs/architecture.md: default deny,
 * union of grants, caps win. Checks in the documented order after the gateway's own checks:
 * tool enabled → instance `max_risk` → token `max_risk` → a matching, unexpired grant.
 */
export class FakePolicyEngine implements PolicyEngine {
  readonly grants: (FakeGrant & { id: GrantId })[] = [];
  readonly instanceMaxRisk = new Map<InstanceId, Risk>();
  readonly disabledTools = new Map<InstanceId, Set<string>>();
  /**
   * User-owned instances and their owners. The owner needs no grant; nobody else gets a policy,
   * whatever grants were registered.
   */
  readonly owners = new Map<InstanceId, UserId>();
  readonly calls: { userId: UserId; instanceId: InstanceId }[] = [];
  now: () => number = Date.now;

  grant(grant: FakeGrant): GrantId {
    const id = grant.id ?? newId<GrantId>();
    this.grants.push({ ...grant, id });
    return id;
  }

  revokeAll(userId: UserId): void {
    for (let i = this.grants.length - 1; i >= 0; i--) {
      if (this.grants[i]!.userId === userId) this.grants.splice(i, 1);
    }
  }

  async forInstance(principal: Principal, instanceId: InstanceId): Promise<ToolPolicy | null> {
    this.calls.push({ userId: principal.userId, instanceId });
    if (principal.tokenInstanceIds !== null && !principal.tokenInstanceIds.includes(instanceId)) {
      return null;
    }
    const now = this.now();
    const owner = this.owners.get(instanceId);
    if (owner !== undefined && owner !== principal.userId) return null;
    const owned = owner !== undefined;
    const grants = owned
      ? []
      : this.grants.filter(
          (g) =>
            g.userId === principal.userId &&
            g.instanceId === instanceId &&
            (g.expiresAt === undefined || g.expiresAt > now),
        );
    if (!owned && grants.length === 0) return null;
    const instanceCap = this.instanceMaxRisk.get(instanceId);
    const disabled = this.disabledTools.get(instanceId) ?? new Set<string>();
    const decide = (tool: ToolRef): PolicyDecision => {
      const deny = (denyReason: PolicyDecision['denyReason']): PolicyDecision => ({
        allowed: false,
        ...(denyReason !== undefined && { denyReason }),
        matchedGrantIds: [],
      });
      if (disabled.has(tool.name)) return deny('tool_disabled');
      if (!riskWithin(tool.risk, instanceCap)) return deny('instance_max_risk');
      if (!riskWithin(tool.risk, principal.tokenMaxRisk)) return deny('token_max_risk');
      if (owned) return { allowed: true, matchedGrantIds: [] };
      const matched = grants.filter(
        (g) =>
          g.scope.kind === 'instance' ||
          (g.scope.kind === 'risk' && riskWithin(tool.risk, g.scope.risk)) ||
          (g.scope.kind === 'tool' && g.scope.name === tool.name),
      );
      if (matched.length === 0) return deny('no_grant');
      return { allowed: true, matchedGrantIds: matched.map((g) => g.id) };
    };
    return { instanceId, allows: (tool) => decide(tool).allowed, decide };
  }
}

// ---------------------------------------------------------------------------------------------
// Secrets

/** Real AES-256-GCM with a random in-memory key, so AAD mismatches fail like production. */
export class FakeSecretBox implements SecretBox {
  private readonly key = randomBytes(32);
  readonly opened: string[] = [];

  async seal(plaintext: Uint8Array, aad: string): Promise<SealedSecret> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(aad));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { keyId: 'test', ciphertext: Buffer.concat([iv, cipher.getAuthTag(), body]) };
  }

  async open(sealed: SealedSecret, aad: string): Promise<Buffer> {
    this.opened.push(aad);
    const iv = sealed.ciphertext.subarray(0, 12);
    const tag = sealed.ciphertext.subarray(12, 28);
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(sealed.ciphertext.subarray(28)), decipher.final()]);
  }

  /** Seals a secrets object the way the instance service does (JSON, `instanceSecretAad(id)`). */
  sealJson(instanceId: string, secrets: Record<string, unknown>): Promise<SealedSecret> {
    return this.seal(Buffer.from(JSON.stringify(secrets)), instanceSecretAad(instanceId));
  }
}

// ---------------------------------------------------------------------------------------------
// Instances, connectors, HTTP guards, rate limiting

export class MemoryInstanceSource implements InstanceSource {
  private readonly bySlug = new Map<string, GatewayInstance>();
  lookups = 0;

  put(instance: GatewayInstance): void {
    this.bySlug.set(instance.slug, instance);
  }

  /** Applies a change; config or secret changes should also bump `revision`. */
  update(slug: string, patch: Partial<GatewayInstance>): GatewayInstance {
    const current = this.bySlug.get(slug);
    if (!current) throw new Error(`no instance ${slug}`);
    const next = { ...current, ...patch };
    this.bySlug.set(slug, next);
    return next;
  }

  async getBySlug(slug: string): Promise<GatewayInstance | null> {
    this.lookups++;
    return this.bySlug.get(slug) ?? null;
  }
}

export function connectorRegistry(...connectors: AnyConnectorDefinition[]): ConnectorRegistry {
  const map = new Map(connectors.map((c) => [c.type, c]));
  return { get: (type) => map.get(type) };
}

export interface StaticHttpGuardOptions {
  /** Allowed `Host` values (host[:port]); omitted = any host. */
  hosts?: readonly string[];
  /** Allowed `Origin` values; default none. */
  origins?: readonly string[];
  /** Fixed client IP; default `127.0.0.1`. */
  ip?: string | null;
}

export function staticHttpGuards(options: StaticHttpGuardOptions = {}): HttpGuards {
  return {
    clientIp: () => (options.ip === undefined ? '127.0.0.1' : options.ip),
    hostAllowed: (req) => {
      if (!options.hosts) return true;
      const host = req.headers.get('host') ?? new URL(req.url).host;
      return options.hosts.includes(host);
    },
    originAllowed: (req) => (options.origins ?? []).includes(req.headers.get('origin') ?? ''),
  };
}

/** Fixed budgets that never refill. */
export class FakeRateLimiter implements GatewayRateLimiter {
  authFailures = 0;
  calls = 0;
  requests = 0;
  authFailureBudget: number;
  callBudget: number;
  requestBudget: number;
  /** The risk every `takeCall` was made with, in order. */
  readonly callRisks: Risk[] = [];
  /** Token of every `takeRequest`, in order. */
  readonly requestTokens: ApiTokenId[] = [];

  constructor(authFailureBudget = Infinity, callBudget = Infinity, requestBudget = Infinity) {
    this.authFailureBudget = authFailureBudget;
    this.callBudget = callBudget;
    this.requestBudget = requestBudget;
  }

  takeAuthFailure(): boolean {
    this.authFailures++;
    return this.authFailures <= this.authFailureBudget;
  }

  takeCall(_tokenId: ApiTokenId, risk: Risk): boolean {
    this.calls++;
    this.callRisks.push(risk);
    return this.calls <= this.callBudget;
  }

  takeRequest(tokenId: ApiTokenId): boolean {
    this.requests++;
    this.requestTokens.push(tokenId);
    return this.requests <= this.requestBudget;
  }
}

// ---------------------------------------------------------------------------------------------
// Demo connector

export interface DemoClient {
  label: string;
  revision: number;
  disposed: boolean;
}

export interface DemoEvents {
  created: DemoClient[];
  disposed: DemoClient[];
  /** One entry per `demo_slow` run that observed its signal abort. */
  aborts: { step: number; reason: string }[];
}

/**
 * A connector without upstream: `demo_echo` (read), `demo_slow` (read, emits progress and honours
 * the abort signal), `demo_update` (write), `demo_delete` (destructive), `demo_throw` (throws an
 * error with a secret-looking message), `demo_error` (returns an error result) and `demo_failure`
 * (returns a structured `toolFailure` with the given code and upstream status).
 */
export function createDemoConnector(
  events: DemoEvents = { created: [], disposed: [], aborts: [] },
) {
  const config = z.object({ label: z.string(), revision: z.number().int().default(1) });
  const secrets = z.object({ apiToken: z.string().min(1) });
  type C = DemoClient;

  const connector = defineConnector({
    type: 'demo',
    displayName: 'Demo',
    version: '1.0.0',
    configSchema: config,
    secretSchema: secrets,
    createClient: async (cfg) => {
      const client: C = { label: cfg.label, revision: cfg.revision, disposed: false };
      events.created.push(client);
      return client;
    },
    disposeClient: async (client) => {
      client.disposed = true;
      events.disposed.push(client);
    },
    testConnection: async () => ({ ok: true }),
    tools: [
      defineTool<C, z.ZodObject<{ text: z.ZodString }>>({
        name: 'demo_echo',
        title: 'Echo',
        description: 'Returns the text, prefixed with the instance label.',
        risk: 'read',
        input: z.object({ text: z.string().max(1000) }),
        handler: async (args, ctx) => ok(`${ctx.client.label}: ${args.text}`),
      }),
      defineTool<
        C,
        z.ZodObject<{ steps: z.ZodDefault<z.ZodNumber>; intervalMs: z.ZodDefault<z.ZodNumber> }>
      >({
        name: 'demo_slow',
        title: 'Slow task',
        description: 'Emits one progress notification per step, then returns.',
        risk: 'read',
        input: z.object({
          steps: z.number().int().min(1).max(100).default(5),
          intervalMs: z.number().int().min(0).max(10_000).default(1000),
        }),
        handler: async (args, ctx) => {
          for (let step = 1; step <= args.steps; step++) {
            try {
              await sleep(args.intervalMs, ctx.signal);
            } catch {
              const reason =
                ctx.signal.reason instanceof Error
                  ? ctx.signal.reason.name
                  : String(ctx.signal.reason);
              events.aborts.push({ step, reason });
              ctx.log.warn('demo_slow aborted', { step, reason });
              throw ctx.signal.reason;
            }
            ctx.progress({
              progress: step,
              total: args.steps,
              message: `step ${step}/${args.steps}`,
            });
          }
          return ok({ steps: args.steps, revision: ctx.client.revision });
        },
      }),
      defineTool<C, z.ZodObject<{ name: z.ZodString }>>({
        name: 'demo_update',
        title: 'Update',
        description: 'Pretends to change something.',
        risk: 'write',
        input: z.object({ name: z.string() }),
        handler: async (args) => ok(`updated ${args.name}`),
      }),
      defineTool<C, z.ZodObject<{ to: z.ZodString; body: z.ZodString }>>({
        name: 'demo_note',
        title: 'Note',
        description: 'Pretends to send a note; its audit view keeps the body out of the log.',
        risk: 'write',
        input: z.object({ to: z.string(), body: z.string().max(100) }),
        redactForAudit: (args) => {
          if (args.to === 'boom') throw new Error('hook failed');
          return { to: args.to, body: `${args.body.length} chars` };
        },
        handler: async (args) => ok(`noted for ${args.to}`),
      }),
      defineTool<C, z.ZodObject<{ id: z.ZodNumber }>>({
        name: 'demo_delete',
        title: 'Delete',
        description: 'Pretends to delete something.',
        risk: 'destructive',
        input: z.object({ id: z.number().int() }),
        handler: async (args) => ok(`deleted ${args.id}`),
      }),
      defineTool<C, z.ZodObject<Record<string, never>>>({
        name: 'demo_throw',
        title: 'Throw',
        description: 'Throws an internal error.',
        risk: 'read',
        input: z.object({}),
        handler: async () => {
          throw new Error('connect ECONNREFUSED 10.0.0.1:8006 token=PVEAPIToken=leak');
        },
      }),
      defineTool<C, z.ZodObject<Record<string, never>>>({
        name: 'demo_error',
        title: 'Error result',
        description: 'Returns an error result.',
        risk: 'read',
        input: z.object({}),
        handler: async () => toolError('upstream said no'),
      }),
      defineTool<C, z.ZodObject<{ code: z.ZodString; status: z.ZodOptional<z.ZodNumber> }>>({
        name: 'demo_failure',
        title: 'Structured failure',
        description: 'Returns a structured failure with the given code and upstream status.',
        risk: 'read',
        input: z.object({ code: z.string(), status: z.number().int().optional() }),
        handler: async ({ code, status }) =>
          toolFailure({
            code,
            message: `failed with ${code}`,
            retryable: false,
            ...(status !== undefined && { upstreamStatus: status }),
          }),
      }),
    ],
  });
  return { connector, events };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------------------------
// Harness

export interface TestGatewayOptions {
  config?: GatewayConfig;
  rateLimiter?: GatewayRateLimiter;
  http?: HttpGuards;
  log?: Logger;
  /** Connector client cache options (drain/idle timings). */
  cache?: ConstructorParameters<typeof ClientCache>[0];
  /** `GatewayDeps.accessTokens` (OAuth access tokens of passthrough instances). */
  accessTokens?: (
    instanceId: InstanceId,
    binding?: UpstreamTokenBinding,
  ) => UpstreamAccessTokenSource;
}

/**
 * A gateway wired to fakes with one enabled demo instance `demo-main` and one user (`aliceToken`)
 * holding an instance-wide grant on it. The registry knows the demo connector and the remote MCP
 * passthrough connector (`remote-mcp`); add passthrough instances with {@link addPassthroughInstance}.
 */
export async function createTestGateway(options: TestGatewayOptions = {}) {
  const authenticator = new FakeAuthenticator();
  const policyEngine = new FakePolicyEngine();
  const secretBox = new FakeSecretBox();
  const audit = new MemoryAuditSink();
  const instances = new MemoryInstanceSource();
  const demo = createDemoConnector();
  const clientCache = new ClientCache(options.cache);

  const instanceId = newId<InstanceId>();
  const instance: GatewayInstance = {
    id: instanceId,
    slug: 'demo-main',
    ownerUserId: null,
    connectorType: 'demo',
    enabled: true,
    deleted: false,
    revision: 1,
    config: { label: 'main', revision: 1 },
    sealedSecrets: await secretBox.sealJson(instanceId, { apiToken: 'secret-value' }),
    tls: { mode: 'system' },
  };
  instances.put(instance);

  const alice = testPrincipal({ username: 'alice' });
  const aliceToken = 'zt_alice_0123456789';
  authenticator.add(aliceToken, alice);
  const aliceGrant = policyEngine.grant({
    userId: alice.userId,
    instanceId,
    scope: { kind: 'instance' },
  });

  const deps: GatewayDeps = {
    authenticator,
    policyEngine,
    secretBox,
    audit,
    instances,
    connectors: connectorRegistry(demo.connector, remoteMcpConnector),
    http: options.http ?? staticHttpGuards(),
    clientCache,
    log: options.log ?? noopLogger,
    ...(options.rateLimiter && { rateLimiter: options.rateLimiter }),
    ...(options.config && { config: options.config }),
    ...(options.accessTokens && { accessTokens: options.accessTokens }),
  };
  const gateway: Gateway = createGateway(deps);

  return {
    gateway,
    deps,
    authenticator,
    policyEngine,
    secretBox,
    audit,
    instances,
    clientCache,
    connector: demo.connector,
    events: demo.events,
    instance,
    alice,
    aliceToken,
    aliceGrant,
  };
}

export interface PassthroughInstanceOptions {
  slug?: string;
  /** Endpoint and credential settings: the `remote-mcp` config (`baseUrl`, `auth`, `headerName`, …). */
  config: Record<string, unknown>;
  /** Plaintext `remote-mcp` secrets (`{ token }`), sealed like the instance service does. */
  secrets?: Record<string, unknown>;
  tls: UpstreamTls;
  ownerUserId?: UserId | null;
  enabled?: boolean;
  revision?: number;
}

/**
 * Adds a `remote-mcp` passthrough instance to a {@link createTestGateway} harness (for example
 * pointing at `startFakeRemoteMcp()` from `@zorma/connector-remote-mcp/testing`, with
 * `fakeRemoteInstance(fake)` for config, secrets and TLS). Grants are up to the test.
 */
export async function addPassthroughInstance(
  h: Pick<Awaited<ReturnType<typeof createTestGateway>>, 'instances' | 'secretBox'>,
  options: PassthroughInstanceOptions,
): Promise<GatewayInstance> {
  const id = newId<InstanceId>();
  const instance: GatewayInstance = {
    id,
    slug: options.slug ?? 'remote-main',
    ownerUserId: options.ownerUserId ?? null,
    connectorType: remoteMcpConnector.type,
    enabled: options.enabled ?? true,
    deleted: false,
    revision: options.revision ?? 1,
    config: options.config,
    sealedSecrets: await h.secretBox.sealJson(id, options.secrets ?? {}),
    tls: options.tls,
  };
  h.instances.put(instance);
  return instance;
}
