import { settings as settingsTable, type Database } from '@zorma/db';
import { getRuntime, Result } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import type { AuditSink } from '../audit.ts';
import {
  changeNeedsReauth,
  checkConsistency,
  defaultSettings,
  isSettingKey,
  SETTING_DEFINITIONS,
  type SettingKey,
  type Settings,
  type SettingValue,
} from './definitions.ts';

export interface SettingsFailure {
  code: 'forbidden' | 'validation_failed' | 'reauth_required';
  message: string;
}

export interface SetSettingOptions {
  /** The caller verified password and TOTP recently; needed to weaken a protection. */
  reauthenticated?: boolean;
}

export interface SettingChange<K extends SettingKey = SettingKey> {
  key: K;
  before: SettingValue<K>;
  after: SettingValue<K>;
  /** False if the value was already set; nothing is written or audited then. */
  changed: boolean;
}

export interface SettingsServiceOptions {
  /** How long a loaded snapshot is reused (default 5 s). Writes through any instance reset it. */
  cacheTtlMs?: number;
  now?: () => number;
}

interface CacheEntry {
  settings: Settings;
  expiresAt: number;
}

declare module '@zorma/shared' {
  interface ZormaRuntime {
    /** Settings snapshots per database handle; shared by duplicate module instances. */
    settingsCache?: WeakMap<object, CacheEntry>;
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Typed application settings stored as JSON rows in `settings`. Missing or invalid rows fall
 * back to the default, so a bad row can never lock the dashboard out. Changes are admin only.
 */
export class SettingsService {
  readonly #db: Database;
  readonly #audit: AuditSink;
  readonly #ttl: number;
  readonly #now: () => number;

  constructor(db: Database, audit: AuditSink, options: SettingsServiceOptions = {}) {
    this.#db = db;
    this.#audit = audit;
    this.#ttl = options.cacheTtlMs ?? 5000;
    this.#now = options.now ?? Date.now;
  }

  async get<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
    return (await this.getAll())[key];
  }

  async getAll(): Promise<Settings> {
    const caches = (getRuntime().settingsCache ??= new WeakMap());
    const cached = caches.get(this.#db);
    if (cached && cached.expiresAt > this.#now()) return { ...cached.settings };
    const loaded = await this.#load(this.#db);
    caches.set(this.#db, { settings: loaded, expiresAt: this.#now() + this.#ttl });
    return { ...loaded };
  }

  /**
   * Validates and stores one setting. Admin (or system) only; recorded as `settings.update` in the
   * same transaction. Changes that weaken a protection need `reauthenticated` (see
   * `changeNeedsReauth`): lowering `audit.retention_days`, allowing service-account tokens
   * without expiry, allowing private targets for user-owned instances.
   */
  async set<K extends SettingKey>(
    actor: Actor,
    key: K,
    value: unknown,
    options: SetSettingOptions = {},
  ): Promise<Result<SettingChange<K>, SettingsFailure>> {
    if (actor.kind === 'user' && actor.role !== 'admin') {
      return Result.err({ code: 'forbidden', message: 'Administrator access required' });
    }
    if (!isSettingKey(key)) {
      return Result.err({ code: 'validation_failed', message: `Unknown setting "${String(key)}"` });
    }
    const parsed = SETTING_DEFINITIONS[key].schema.safeParse(value);
    if (!parsed.success) {
      return Result.err({
        code: 'validation_failed',
        message: `Invalid value for ${key}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      });
    }
    const next = parsed.data as SettingValue<K>;

    const outcome = await this.#db.transaction(async (tx) => {
      // Lock the row (if any) so concurrent changes serialize and "before" is accurate.
      await tx.select().from(settingsTable).where(eq(settingsTable.name, key)).for('update');
      const current = await this.#load(tx);
      const before = current[key] as SettingValue<K>;
      const consistency = checkConsistency({ ...current, [key]: next });
      if (consistency)
        return Result.err({ code: 'validation_failed', message: consistency } as const);
      if (sameValue(before, next)) return Result.ok({ key, before, after: next, changed: false });
      if (changeNeedsReauth(key, before, next) && !options.reauthenticated) {
        return Result.err({
          code: 'reauth_required',
          message: `Re-authentication required to change ${key}`,
        } as const);
      }

      await tx
        .insert(settingsTable)
        .values({
          name: key,
          value: next,
          updatedBy: actor.kind === 'user' ? actor.userId : null,
        })
        .onDuplicateKeyUpdate({
          set: { value: next, updatedBy: actor.kind === 'user' ? actor.userId : null },
        });
      // Same transaction: a failed audit write rolls the change back.
      await this.#audit.recordAdminEvent(
        {
          actor,
          action: 'settings.update',
          targetType: 'setting',
          targetId: key,
          targetLabel: key,
          diff: { before, after: next },
        },
        tx,
      );
      return Result.ok({ key, before, after: next, changed: true });
    });

    if (outcome.ok && outcome.value.changed) getRuntime().settingsCache?.delete(this.#db);
    return outcome;
  }

  async #load(db: Pick<Database, 'select'>): Promise<Settings> {
    const result = defaultSettings();
    const rows = await db.select().from(settingsTable);
    for (const row of rows) {
      if (!isSettingKey(row.name)) continue;
      const parsed = SETTING_DEFINITIONS[row.name].schema.safeParse(row.value);
      if (parsed.success) (result as Record<SettingKey, unknown>)[row.name] = parsed.data;
    }
    return result;
  }
}
