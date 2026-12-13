// Client-safe: no imports from the services. Parsing and validation live in user-instances-parse.ts.

/** Form fields of the "User-owned servers" settings section; values are sent as strings. */
export interface UserInstancesFormInput {
  /** `'true'` or `'false'`: `user_instances.enabled`. */
  enabled: string;
  /** Whole number: `user_instances.max_per_user`. */
  maxPerUser: string;
  /** `'true'` or `'false'`: `user_instances.allow_private_targets`. */
  allowPrivateTargets: string;
}

/** Allowed range of the per-user limit, taken from the settings definitions on the server. */
export interface PerUserRange {
  min: number;
  max: number;
}
