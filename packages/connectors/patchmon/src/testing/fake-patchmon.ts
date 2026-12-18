import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import type { TestCertificates } from '@zorma/connector-sdk/testing';
import type { UpstreamTls } from '@zorma/connector-sdk';

/**
 * In-process, stateful fake of the PatchMon Integration API (`/api/v1/api`) over HTTPS for tests,
 * written from the PatchMon 2.x server source (`internal/middleware/api_auth.go`, `api_scope.go`,
 * `internal/handler/api_hosts.go`). It checks Basic auth (401 with PatchMon's messages), the
 * key's scopes (403 `Access denied`), an optional IP refusal, and answers in PatchMon's shapes.
 * Hosts are kept in memory; deleting removes them. Supports error injection. Never use it outside
 * tests.
 */

export interface FakePackage {
  name: string;
  description: string;
  category: string;
  current_version: string;
  available_version: string | null;
  needs_update: boolean;
  is_security_update: boolean;
}

export interface FakeHost {
  id: string;
  machine_id: string;
  friendly_name: string;
  hostname: string;
  ip: string;
  groups: { id: string; name: string }[];
  os_type: string;
  os_version: string;
  agent_version: string;
  last_update: string;
  status: 'pending' | 'active';
  reporting_state: 'reporting' | 'overdue' | 'stale';
  needs_reboot: boolean;
  reboot_reason: string;
  kernel_version: string;
  installed_kernel_version: string;
  notes: string;
  docker: boolean;
  packages: FakePackage[];
  repos: number;
}

export interface FakeErrorRule {
  method?: string;
  /** Matched against the full path, e.g. `/api/v1/api/hosts`. */
  path?: string | RegExp;
  status: number;
  /** Body of the answer (default `{ error: 'Injected error' }`). */
  body?: unknown;
  /** How many requests it applies to (default 1, `Infinity` for all). */
  times?: number;
}

export interface FakePatchMonOptions {
  tokenKey?: string;
  tokenSecret?: string;
  /** Scopes of the key (default `{ host: ['get'] }`). */
  scopes?: Record<string, string[]>;
  /** Answer every authenticated request with PatchMon's IP allowlist refusal. */
  refuseIp?: boolean;
  /** Leave out the fields PatchMon 2.0.3 added (`effective_status`, `reporting_state`, `update_state`). */
  legacy?: boolean;
  certificates?: TestCertificates;
}

export const FAKE_TOKEN_KEY = 'patchmon_ae_0123456789abcdef0123456789abcdef';
export const FAKE_TOKEN_SECRET = 'f'.repeat(16) + '0123456789abcdef'.repeat(3);

export const HOST_IDS = {
  web: '550e8400-e29b-41d4-a716-446655440001',
  db: '550e8400-e29b-41d4-a716-446655440002',
  build: '550e8400-e29b-41d4-a716-446655440003',
  old: '550e8400-e29b-41d4-a716-446655440004',
} as const;

export const GROUP_IDS = {
  production: '660e8400-e29b-41d4-a716-446655440001',
  databases: '660e8400-e29b-41d4-a716-446655440002',
  development: '660e8400-e29b-41d4-a716-446655440003',
} as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(JSON.stringify(body));
    this.status = status;
    this.body = body;
  }
}
const fail = (status: number, error: string) => new HttpError(status, { error });

function pkg(
  name: string,
  current: string,
  available: string | null = null,
  security = false,
): FakePackage {
  return {
    name,
    description: `The ${name} package`,
    category: security ? 'security' : 'utils',
    current_version: current,
    available_version: available,
    needs_update: available !== null,
    is_security_update: security,
  };
}

function filler(n: number): FakePackage[] {
  return Array.from({ length: n }, (_, i) =>
    pkg(`lib-filler-${String(i).padStart(3, '0')}`, '1.0-1'),
  );
}

function ago(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export class FakePatchMon {
  readonly certificates: TestCertificates;
  readonly tokenKey: string;
  readonly tokenSecret: string;
  scopes: Record<string, string[]>;
  refuseIp: boolean;
  legacy: boolean;
  readonly hosts = new Map<string, FakeHost>();
  /** Every request seen: method, path and query. Never credentials. */
  readonly requests: { method: string; path: string; query: Record<string, string> }[] = [];
  #rules: FakeErrorRule[] = [];
  #server: Server;
  #url = '';

  constructor(options: FakePatchMonOptions = {}) {
    this.certificates =
      options.certificates ?? createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
    this.tokenKey = options.tokenKey ?? FAKE_TOKEN_KEY;
    this.tokenSecret = options.tokenSecret ?? FAKE_TOKEN_SECRET;
    this.scopes = options.scopes ?? { host: ['get'] };
    this.refuseIp = options.refuseIp ?? false;
    this.legacy = options.legacy ?? false;
    this.#seed();
    this.#server = createServer(
      { cert: this.certificates.leaf.certPem, key: this.certificates.leaf.keyPem },
      (req, res) => void this.#handle(req, res),
    );
  }

  #seed() {
    const prod = { id: GROUP_IDS.production, name: 'Production' };
    const dbs = { id: GROUP_IDS.databases, name: 'Databases' };
    const dev = { id: GROUP_IDS.development, name: 'Development' };
    this.addHost({
      id: HOST_IDS.web,
      friendly_name: 'web-01',
      hostname: 'web01.example.com',
      ip: '192.168.1.10',
      groups: [prod],
      os_type: 'Ubuntu',
      os_version: '24.04 LTS',
      needs_reboot: true,
      reboot_reason: 'Kernel update pending',
      installed_kernel_version: '6.8.0-50-generic',
      notes: 'Public web server. Patch window: Sunday 02:00.',
      docker: true,
      packages: [
        pkg('openssl', '3.0.2-0ubuntu1.14', '3.0.2-0ubuntu1.18', true),
        pkg('libssl3', '3.0.2-0ubuntu1.14', '3.0.2-0ubuntu1.18', true),
        pkg('sudo', '1.9.15p5-3ubuntu5', '1.9.15p5-3ubuntu5.1', true),
        pkg('nginx', '1.24.0-2ubuntu7', '1.24.0-2ubuntu7.1'),
        pkg('curl', '8.5.0-2ubuntu10.4', '8.5.0-2ubuntu10.5'),
        pkg('bash', '5.2.21-2ubuntu4'),
        ...filler(300),
      ],
    });
    this.addHost({
      id: HOST_IDS.db,
      friendly_name: 'db-01',
      hostname: 'db01.example.com',
      ip: '192.168.1.20',
      groups: [prod, dbs],
      os_type: 'Debian',
      os_version: '12',
      packages: [pkg('postgresql-16', '16.4-1'), ...filler(20)],
    });
    this.addHost({
      id: HOST_IDS.build,
      friendly_name: 'build-01',
      hostname: 'build01.dev.example.com',
      ip: '10.0.0.5',
      groups: [dev],
      os_type: 'Rocky Linux',
      os_version: '9.4',
      last_update: ago(90),
      reporting_state: 'overdue',
      packages: [
        pkg('git', '2.43.5-1.el9', '2.43.5-2.el9'),
        pkg('make', '4.3-8.el9', '4.3-9.el9'),
        ...filler(10),
      ],
    });
    this.addHost({
      id: HOST_IDS.old,
      friendly_name: 'old-01',
      hostname: 'old01.example.com',
      ip: '10.0.0.99',
      groups: [],
      os_type: 'Ubuntu',
      os_version: '20.04 LTS',
      last_update: ago(60 * 24 * 30),
      reporting_state: 'stale',
      packages: [
        pkg('openssh-server', '8.2p1-4ubuntu0.5', '8.2p1-4ubuntu0.11', true),
        pkg('vim', '8.1.2269-1ubuntu5', '8.1.2269-1ubuntu5.20'),
      ],
    });
  }

  addHost(seed: Partial<FakeHost> & { id: string; friendly_name: string }): FakeHost {
    const host: FakeHost = {
      machine_id: seed.id.replace(/-/g, '').slice(0, 16),
      hostname: seed.friendly_name,
      ip: '',
      groups: [],
      os_type: 'Debian',
      os_version: '12',
      agent_version: '2.1.4',
      last_update: ago(5),
      status: 'active',
      reporting_state: 'reporting',
      needs_reboot: false,
      reboot_reason: '',
      kernel_version: '6.8.0-45-generic',
      installed_kernel_version: '6.8.0-45-generic',
      notes: '',
      docker: false,
      packages: [],
      repos: 4,
      ...seed,
    };
    this.hosts.set(host.id, host);
    return host;
  }

  /** `https://127.0.0.1:<port>` */
  get url(): string {
    return this.#url;
  }

  get caPem(): string {
    return this.certificates.ca.certPem;
  }

  get fingerprintSha256(): string {
    return this.certificates.leaf.fingerprintSha256;
  }

  /** `UpstreamTls` that trusts this server in the given mode. */
  tls(mode: UpstreamTls['mode'] = 'custom_ca'): UpstreamTls {
    if (mode === 'custom_ca') return { mode, caPem: this.caPem };
    if (mode === 'pinned') return { mode, fingerprintSha256: this.fingerprintSha256 };
    return { mode };
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.#url = `https://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  injectError(rule: FakeErrorRule): void {
    this.#rules.push({ times: 1, ...rule });
  }

  /** Requests that changed or tried to change something (everything but GET). */
  get writes() {
    return this.requests.filter((r) => r.method !== 'GET');
  }

  #stats(h: FakeHost) {
    const outdated = h.packages.filter((p) => p.needs_update).length;
    const security = h.packages.filter((p) => p.needs_update && p.is_security_update).length;
    return { total: h.packages.length, outdated, security };
  }

  #host(id: string): FakeHost {
    const h = this.hosts.get(id.toLowerCase());
    if (!h) throw fail(404, 'Host not found');
    return h;
  }

  #need(action: string) {
    const actions = this.scopes.host;
    if (!actions) {
      throw new HttpError(403, {
        error: 'Access denied',
        message: 'This API key does not have access to host',
      });
    }
    if (!actions.includes(action)) {
      throw new HttpError(403, {
        error: 'Access denied',
        message: `This API key does not have permission to ${action} host`,
      });
    }
  }

  #authenticate(header: string | undefined) {
    if (!header?.startsWith('Basic ')) throw fail(401, 'Missing or invalid authorization header');
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon <= 0 || colon === decoded.length - 1) throw fail(401, 'Invalid credentials format');
    if (decoded.slice(0, colon) !== this.tokenKey) throw fail(401, 'Invalid API key');
    if (decoded.slice(colon + 1) !== this.tokenSecret) throw fail(401, 'Invalid API secret');
    if (this.refuseIp) throw fail(403, 'IP address not allowed');
  }

  #listHosts(query: URLSearchParams) {
    const include = (query.get('include') ?? '').split(',').map((s) => s.trim().toLowerCase());
    const stats = include.includes('stats');
    const hostgroup = query.get('hostgroup') ?? '';
    const filteredBy = hostgroup
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    let hosts = [...this.hosts.values()];
    if (filteredBy.length > 0) {
      const all = new Map<string, string>();
      for (const h of this.hosts.values()) for (const g of h.groups) all.set(g.name, g.id);
      const ids = filteredBy
        .map((v) => (UUID_RE.test(v) ? v : all.get(v)))
        .filter((v): v is string => v !== undefined);
      if (ids.length === 0) return { hosts: [], total: 0, filtered_by_groups: filteredBy };
      hosts = hosts.filter((h) => h.groups.some((g) => ids.includes(g.id)));
    }
    const out = hosts.map((h) => {
      const item: Record<string, unknown> = {
        id: h.id,
        friendly_name: h.friendly_name,
        hostname: h.hostname,
        ip: h.ip,
        host_groups: h.groups.map((g) => ({ id: g.id, name: g.name })),
      };
      if (stats) {
        const s = this.#stats(h);
        Object.assign(item, {
          os_type: h.os_type,
          os_version: h.os_version,
          last_update: h.last_update,
          status: h.status,
          needs_reboot: h.needs_reboot,
          updates_count: s.outdated,
          security_updates_count: s.security,
          total_packages: s.total,
        });
        if (!this.legacy) {
          Object.assign(item, {
            effective_status:
              h.status === 'active' && h.reporting_state === 'stale' ? 'inactive' : h.status,
            reporting_state: h.reporting_state,
            update_state:
              s.security > 0
                ? 'security_required'
                : s.outdated > 0
                  ? 'updates_pending'
                  : 'up_to_date',
          });
        }
      }
      return item;
    });
    return {
      hosts: out,
      total: out.length,
      ...(filteredBy.length > 0 ? { filtered_by_groups: filteredBy } : {}),
    };
  }

  #sub(h: FakeHost, sub: string, query: URLSearchParams): unknown {
    const limit = (() => {
      const n = Number(query.get('limit'));
      return Number.isInteger(n) && n > 0 && n <= 100 ? n : 10;
    })();
    const s = this.#stats(h);
    switch (sub) {
      case 'stats':
        return {
          host_id: h.id,
          total_installed_packages: s.total,
          outdated_packages: s.outdated,
          security_updates: s.security,
          total_repos: h.repos,
        };
      case 'info':
        return {
          id: h.id,
          machine_id: h.machine_id,
          friendly_name: h.friendly_name,
          hostname: h.hostname,
          ip: h.ip,
          os_type: h.os_type,
          os_version: h.os_version,
          agent_version: h.agent_version,
          config_version: h.agent_version,
          host_groups: h.groups.map((g) => ({ id: g.id, name: g.name })),
        };
      case 'network':
        return {
          id: h.id,
          ip: h.ip,
          gateway_ip: '192.168.1.1',
          dns_servers: ['192.168.1.1'],
          network_interfaces: [{ name: 'eth0', ip: h.ip, mac: '00:11:22:33:44:55' }],
        };
      case 'system':
        return {
          id: h.id,
          architecture: 'x86_64',
          kernel_version: h.kernel_version,
          installed_kernel_version: h.installed_kernel_version,
          selinux_status: '',
          system_uptime: '15 days, 3:22:10',
          boot_time: '2026-12-02T09:00:00Z',
          cpu_model: h.status === 'pending' ? '' : 'Intel Xeon E5-2680 v4',
          cpu_cores: h.status === 'pending' ? 0 : 4,
          ram_installed: h.status === 'pending' ? 0 : 8192,
          swap_size: h.status === 'pending' ? 0 : 2048,
          load_average: { '1min': 0.5, '5min': 0.3, '15min': 0.2 },
          disk_details: [
            {
              filesystem: '/dev/sda1',
              size: '50G',
              used: '22G',
              available: '28G',
              use_percent: '44%',
              mounted_on: '/',
            },
          ],
          needs_reboot: h.needs_reboot,
          reboot_reason: h.reboot_reason,
        };
      case 'packages': {
        const updatesOnly = query.get('updates_only') === 'true';
        const sorted = [...h.packages].sort(
          (a, b) =>
            Number(b.is_security_update && b.needs_update) -
              Number(a.is_security_update && a.needs_update) ||
            Number(b.needs_update) - Number(a.needs_update) ||
            a.name.localeCompare(b.name),
        );
        const packages = sorted
          .filter((p) => !updatesOnly || p.needs_update)
          .map((p, i) => ({
            id: `${h.id.slice(0, 24)}${String(i).padStart(12, '0')}`,
            ...p,
            last_checked: h.last_update,
          }));
        return {
          host: { id: h.id, hostname: h.hostname, friendly_name: h.friendly_name },
          packages,
          total: packages.length,
        };
      }
      case 'package_reports': {
        const reports = Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
          id: `report-${i}`,
          status: i === 2 ? 'error' : 'success',
          date: ago(60 * (i + 1)),
          total_packages: s.total,
          outdated_packages: s.outdated,
          security_updates: s.security,
          payload_kb: 12.5,
          execution_time_seconds: 4.2,
          error_message: i === 2 ? 'apt-get update failed' : null,
        }));
        return { host_id: h.id, reports, total: reports.length };
      }
      case 'agent_queue': {
        const jobs = [
          {
            id: 'job-history-1',
            job_id: 'job-1',
            job_name: 'report_now',
            status: 'completed',
            attempt: 1,
            created_at: ago(30),
            completed_at: ago(29),
            error_message: null,
            output: { log: 'x'.repeat(5_000) },
          },
          {
            id: 'job-history-2',
            job_id: 'job-2',
            job_name: 'update_agent',
            status: 'failed',
            attempt: 3,
            created_at: ago(120),
            completed_at: null,
            error_message: 'agent offline',
            output: null,
          },
        ].slice(0, limit);
        return {
          host_id: h.id,
          queue_status: { waiting: 0, active: 1, delayed: 0, failed: 1 },
          job_history: jobs,
          total_jobs: jobs.length,
        };
      }
      case 'notes':
        return { host_id: h.id, notes: h.notes };
      case 'integrations':
        return {
          host_id: h.id,
          integrations: {
            docker: {
              enabled: h.docker,
              description: 'Monitor Docker containers, images, volumes, and networks.',
              ...(h.docker ? { containers_count: 12, volumes_count: 5, networks_count: 3 } : {}),
            },
          },
        };
      default:
        throw fail(404, 'Not found');
    }
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://fake');
    const method = req.method ?? 'GET';
    for await (const _ of req) {
      // drain
    }
    this.requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams) });

    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    try {
      const prefix = '/api/v1/api';
      if (!url.pathname.startsWith(`${prefix}/`)) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>PatchMon</title>');
        return;
      }
      this.#authenticate(req.headers.authorization);
      for (const [i, rule] of this.#rules.entries()) {
        if (rule.method && rule.method !== method) continue;
        if (typeof rule.path === 'string' && rule.path !== url.pathname) continue;
        if (rule.path instanceof RegExp && !rule.path.test(url.pathname)) continue;
        rule.times = (rule.times ?? 1) - 1;
        if (rule.times <= 0) this.#rules.splice(i, 1);
        throw new HttpError(rule.status, rule.body ?? { error: 'Injected error' });
      }
      const parts = url.pathname.slice(prefix.length + 1).split('/');
      if (parts[0] !== 'hosts' || parts.length > 3) throw fail(404, 'Not found');
      if (parts.length === 1) {
        if (method !== 'GET') throw fail(405, 'Method not allowed');
        this.#need('get');
        send(200, this.#listHosts(url.searchParams));
        return;
      }
      const id = decodeURIComponent(parts[1]!);
      if (parts.length === 2) {
        if (method !== 'DELETE') throw fail(405, 'Method not allowed');
        this.#need('delete');
        if (!UUID_RE.test(id)) throw fail(400, 'Invalid host ID format');
        const h = this.#host(id);
        this.hosts.delete(h.id);
        send(200, {
          message: 'Host deleted successfully',
          deleted: { id: h.id, friendly_name: h.friendly_name, hostname: h.hostname },
        });
        return;
      }
      if (method !== 'GET') throw fail(405, 'Method not allowed');
      this.#need('get');
      send(200, this.#sub(this.#host(id), parts[2]!, url.searchParams));
    } catch (err) {
      if (err instanceof HttpError) send(err.status, err.body);
      else send(500, { error: 'Internal server error' });
    }
  }
}

/** Starts a fake PatchMon server on an ephemeral port on 127.0.0.1. Call `close()` when done. */
export async function startFakePatchMon(options: FakePatchMonOptions = {}): Promise<FakePatchMon> {
  return new FakePatchMon(options).listen();
}
