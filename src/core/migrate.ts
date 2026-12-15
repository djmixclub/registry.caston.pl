/**
 * Data migrations (see "Deployment, configuration and updates" in docs/spec.md). KV holds the
 * data schema version in `schema_version`; on the first request after a deploy the Worker runs
 * every migration above the stored version, in order. Migrations are small and idempotent, so
 * running one twice (two isolates racing past the best-effort lock) is harmless.
 */

import { ADAPTERS } from "../adapters/index";
import { ECOS } from "../adapters/types";
import type { Env } from "../env";
import { SCHEMA_VERSION } from "../version";
import { listCredentials } from "./auth";
import { rebuildGhRepoIndex } from "./ghindex";
import { PACKAGES_META_KEY, rebuildDepsGraph, rebuildPackagesMeta } from "./storage";

export type MigrateEnv = Pick<Env, "AUTH" | "R2_BUCKET">;

/** KV key of the data schema version (an integer; missing = 0). */
export const SCHEMA_VERSION_KEY = "schema_version";
/** KV key of the best-effort lock held while migrations run. */
export const MIGRATE_LOCK_KEY = "migrate:lock";
/** Lifetime of the lock in seconds, so a crashed run never blocks migrations for long. */
export const MIGRATE_LOCK_TTL = 60;

/**
 * What a migration's `run` reports besides finishing: `"incomplete"` means it did a bounded part
 * of its work and must be called again; the schema version is then not stamped.
 */
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- most migrations return nothing
export type MigrationOutcome = void | "incomplete";

/** One step that brings the data to schema version `to`. */
export interface Migration {
  to: number;
  run(env: MigrateEnv): Promise<MigrationOutcome>;
}

/** Every migration, in ascending `to` order. */
export const MIGRATIONS: readonly Migration[] = [
  {
    // 1: `_meta/packages.json` exists (rebuilt from the manifests when missing).
    to: 1,
    async run(env) {
      if ((await env.R2_BUCKET.head(PACKAGES_META_KEY)) === null) await rebuildPackagesMeta(env);
    },
  },
  {
    // 2: the `gh-repo:` index of `gh` entries (docs/api.md 2.5) covers every credential.
    to: 2,
    async run(env) {
      await rebuildGhRepoIndex(env, await listCredentials(env));
    },
  },
  {
    // 3: `_meta/deps/<eco>.json` holds the dependency graph of every ecosystem (transitive
    // grants, docs/api.md 5.3), built from the manifests with each adapter's `dependencies`.
    // Disabled ecosystems are included, so enabling one later finds its graph in place.
    to: 3,
    async run(env) {
      for (const eco of ECOS) {
        const adapter = ADAPTERS[eco];
        await rebuildDepsGraph(env, eco, (m) => adapter.dependencies(m));
      }
    },
  },
  {
    // 4: credential records hold `roles` and `grants: { read, publish }` (docs/spec.md
    // "Credentials"). A no-op: `toCredentialRecord` reads every stored shape (`kind` + a flat
    // `grants` list, records without `scope`) in the current form, and the record is stored in
    // that form by its next normal write. Nothing is rewritten here on purpose: KV has no atomic
    // lock and no compare-and-swap, so a run that lost the lock could put a stale copy over
    // newer data (a revoked grant, a one-time-code step).
    to: 4,
    run: () => Promise.resolve(),
  },
  {
    // 5: grants hold `versions` in the shared syntax (docs/spec.md "Grants"). A no-op for the
    // same reason as 4: records without the `grantSyntax` marker are translated on every read
    // (`toCredentialRecord`, the `public-access` / `public-repositories` readers), including the
    // reported `migrationIssues`, and the converted form is persisted by the next normal write
    // of the record (an edit, a secret change, a recorded one-time-code step, the cleanup).
    // The entry stays so that `schema_version` advances to 5 and the numbering is stable.
    to: 5,
    run: () => Promise.resolve(),
  },
];

/** The stored schema version; 0 when missing or not a non-negative integer. */
export async function readSchemaVersion(env: Pick<Env, "AUTH">): Promise<number> {
  const raw = (await env.AUTH.get(SCHEMA_VERSION_KEY, "text"))?.trim() ?? "";
  const value = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(value) ? value : 0;
}

export interface MigrationResult {
  /**
   * `current`: nothing to do; `migrated`: migrations ran; `locked`: another run holds the lock;
   * `incomplete`: a migration did part of its work and the next call continues (`to` is the last
   * version stamped).
   */
  status: "current" | "migrated" | "locked" | "incomplete";
  from: number;
  to: number;
  /** The `to` of every migration that ran. */
  ran: number[];
}

/**
 * Runs the migrations above the stored schema version up to `target` (default
 * {@link SCHEMA_VERSION}), storing the version after each step. A stored version above the
 * target (an older Worker deployed over newer data) is left alone. The version is read again
 * once the lock is held: if another isolate finished in between, nothing runs and the result is
 * `current`.
 */
export async function runMigrations(
  env: MigrateEnv,
  options: { migrations?: readonly Migration[]; target?: number } = {},
): Promise<MigrationResult> {
  const migrations = [...(options.migrations ?? MIGRATIONS)].sort((a, b) => a.to - b.to);
  const target = options.target ?? SCHEMA_VERSION;
  const first = await readSchemaVersion(env);
  if (first >= target) return { status: "current", from: first, to: first, ran: [] };

  if ((await env.AUTH.get(MIGRATE_LOCK_KEY)) !== null) {
    return { status: "locked", from: first, to: first, ran: [] };
  }
  const token = crypto.randomUUID();
  await env.AUTH.put(MIGRATE_LOCK_KEY, token, { expirationTtl: MIGRATE_LOCK_TTL });

  const ran: number[] = [];
  let incomplete = false;
  let from: number;
  try {
    from = await readSchemaVersion(env);
    if (from >= target) return { status: "current", from, to: from, ran: [] };
    for (const migration of migrations) {
      if (migration.to <= from || migration.to > target) continue;
      if ((await migration.run(env)) === "incomplete") {
        incomplete = true;
        break;
      }
      await env.AUTH.put(SCHEMA_VERSION_KEY, String(migration.to));
      ran.push(migration.to);
    }
    if (!incomplete && (ran.at(-1) ?? from) < target) {
      await env.AUTH.put(SCHEMA_VERSION_KEY, String(target));
    }
  } finally {
    if ((await env.AUTH.get(MIGRATE_LOCK_KEY)) === token) await env.AUTH.delete(MIGRATE_LOCK_KEY);
  }
  if (incomplete) return { status: "incomplete", from, to: ran.at(-1) ?? from, ran };
  return { status: "migrated", from, to: target, ran };
}

let migrated = false;
let pending: Promise<void> | null = null;

/**
 * Runs the migrations once per isolate, blocking the first request(s) until they finish;
 * concurrent requests share one run. A failed run is retried on the next request, and so is one
 * skipped because another isolate holds the lock or one that stopped `incomplete` (each call
 * continues where the last stopped). Resolves to whether this isolate is migrated; while it is
 * not, the Worker answers `503 migration_in_progress`.
 */
export async function ensureMigrated(env: MigrateEnv): Promise<boolean> {
  if (migrated) return true;
  pending ??= runMigrations(env).then(
    (result) => {
      migrated = result.status === "current" || result.status === "migrated";
      pending = null;
    },
    (err: unknown) => {
      pending = null;
      throw err;
    },
  );
  await pending;
  return migrated;
}

/**
 * Whether the data is at this Worker's schema, without running anything (the bucket is not the
 * installation's own, so no migration may run): this isolate migrated, or KV says so.
 */
export async function isSchemaCurrent(env: Pick<Env, "AUTH">): Promise<boolean> {
  return migrated || (await readSchemaVersion(env)) >= SCHEMA_VERSION;
}

/** Forgets that this isolate has migrated (for tests). */
export function resetMigrationState(): void {
  migrated = false;
  pending = null;
}
