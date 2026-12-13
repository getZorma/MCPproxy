export { createInstanceService, type InstanceService } from './service.ts';
export {
  instanceSecretAad,
  TARGET_NOT_ALLOWED_MESSAGE,
  type InstanceServiceDeps,
  type UserInstanceAction,
  type UserInstanceSettings,
} from './internal.ts';
export type {
  CreateInstanceInput,
  RotateSecretsInput,
  SetTlsInput,
  UpdateInstanceInput,
} from './mutations.ts';
export type { ProbeInstanceInput } from './probes.ts';
export type { ToolSwitchResult } from './tools.ts';
export { isHealthCheckDue, type HealthCheckCandidate } from './health.ts';
export { DEFAULT_PROBE_TIMEOUT_MS } from './probe.ts';
export { validateSlug } from './slug.ts';
export type * from './types.ts';
