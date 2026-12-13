import type { Risk, TlsMode } from '@zorma/shared';
import type { z } from 'zod';
import type { Logger } from './logger.ts';
import type { ToolResult } from './tool-result.ts';

/**
 * Which addresses an upstream connection may reach. `'any'` (default): no restriction, for
 * instances an administrator set up. `'public'`: only addresses on the public internet; loopback,
 * link-local, private, CGNAT, unique-local and similar targets are refused, for base URLs that
 * come from an ordinary user (see `address-guard.ts`).
 */
export type UpstreamTargets = 'any' | 'public';

/**
 * Gateway-level TLS settings for gateway → upstream connections. Not part of a connector's
 * own config schema. Plain `http://` upstreams are refused by the gateway.
 */
export interface UpstreamTls {
  mode: TlsMode;
  /** PEM bundle, set when `mode === 'custom_ca'`. */
  caPem?: string;
  /** Lowercase hex SHA-256 of the leaf certificate (no colons), set when `mode === 'pinned'`. */
  fingerprintSha256?: string;
  /**
   * Target-address policy, set by the gateway (never by a connector's own config). A connector
   * only has to hand this object to `createUpstreamDispatcher` unchanged, which enforces it on
   * every connection. Absent = `'any'`.
   */
  targets?: UpstreamTargets;
}

export type ProbeFailureKind = 'network' | 'tls' | 'auth' | 'timeout' | 'unexpected';

/** One step of a connection test, in execution order. */
export interface ProbeStep {
  /** Stable identifier, e.g. `version`, `permissions`. */
  name: string;
  status: 'ok' | 'failed' | 'skipped';
  durationMs?: number;
  message?: string;
}

/** Something the admin should look at even though the test passed (e.g. an over-privileged token). */
export interface ProbeWarning {
  code: string;
  message: string;
}

/** Whether the configured credentials can run one tool of the connector's catalogue. */
export interface ProbeCapability {
  tool: string;
  /** `partial`: allowed on some objects only (e.g. a few VMs or one pool). */
  status: 'allowed' | 'partial' | 'denied';
  /** Privileges that are missing, in the upstream's terms. */
  missing?: string[];
}

/** Certificate the upstream presented (see `ObservedCertificate`). */
export interface ProbeCertificate {
  fingerprintSha256: string;
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  selfIssued: boolean;
}

/** Optional detail shared by both probe outcomes. All fields are safe to show in the dashboard. */
export interface ProbeDetails {
  steps?: ProbeStep[];
  warnings?: ProbeWarning[];
  capabilities?: ProbeCapability[];
  /** Small facts such as node count, keyed by a stable name. */
  facts?: Record<string, string | number | boolean | null>;
  certificate?: ProbeCertificate;
}

/** Result of `testConnection`. Messages are shown in the dashboard and must not contain secrets. */
export type ProbeResult =
  | ({ ok: true; message?: string; version?: string } & ProbeDetails)
  | ({
      ok: false;
      kind: ProbeFailureKind;
      message: string;
      /** Lowercase hex SHA-256 of the certificate the upstream presented, for TLS failures. */
      observedFingerprintSha256?: string;
    } & ProbeDetails);

export interface ToolProgress {
  progress: number;
  total?: number;
  message?: string;
}

export interface ToolContext<C> {
  /** Built from this instance's config + secrets. */
  client: C;
  instance: { id: string; slug: string };
  /** For audit only; connectors never authorize. */
  principal: { id: string; label: string };
  signal: AbortSignal;
  progress(p: ToolProgress): void;
  log: Logger;
}

export interface ToolDefinition<C, I extends z.ZodType = z.ZodType> {
  /** Stable; grants reference it. Never rename. */
  name: string;
  title: string;
  description: string;
  risk: Risk;
  /** zod → JSON Schema. */
  input: I;
  handler(args: z.infer<I>, ctx: ToolContext<C>): Promise<ToolResult>;
}

export interface ConnectorDefinition<Cfg extends z.ZodObject, Sec extends z.ZodObject, C> {
  type: string;
  displayName: string;
  version: string;
  /** Non-secret; rendered as the dashboard form via `.meta()`. */
  configSchema: Cfg;
  /** Encrypted; write-only in the dashboard. */
  secretSchema: Sec;
  /**
   * Config keys that determine where the stored secrets are sent. Changing any of them requires
   * re-authentication and re-entering the secrets, so a config edit can never redirect a stored
   * credential to another server. Each must be a key of `configSchema`. Default `['baseUrl']`.
   */
  endpointKeys?: readonly string[];
  /**
   * Called with the stored config and the config an admin wants to save. Returns a short phrase
   * (for example "loosen the allowed recipients") when the change widens what the connector may
   * do with the stored credentials, and `undefined` otherwise. The gateway then requires
   * re-authentication for the change, as it does for an endpoint key. It must not throw; the
   * gateway treats a throw as "loosened". Both configs may be hand-edited, so it must tolerate
   * values that do not parse.
   */
  configLoosening?(before: Record<string, unknown>, after: z.infer<Cfg>): string | undefined;
  /**
   * Shortest pause between two automatic health checks of one instance, in milliseconds. Set it
   * when every connection test is a login the upstream may throttle (a mail server, for example);
   * unset, an instance is tested on every run of the health-check job. Tests an admin starts and
   * the test on saving are not affected.
   */
  healthCheckIntervalMs?: number;
  createClient(cfg: z.infer<Cfg>, secrets: z.infer<Sec>, tls: UpstreamTls): Promise<C>;
  disposeClient?(c: C): Promise<void>;
  testConnection(c: C, signal: AbortSignal): Promise<ProbeResult>;
  // Tool inputs differ per tool, so the list is heterogeneous by design.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: ToolDefinition<C, any>[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyConnectorDefinition = ConnectorDefinition<z.ZodObject, z.ZodObject, any>;
