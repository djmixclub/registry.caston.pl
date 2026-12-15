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
import {
  CRED_PREFIX,
  clearCredentialCache,
  toCredentialRecord,
  listCredentials,
  putCredential,
} from "./auth";
import { hasGrantSyntax } from "./grantStorage";
import { rebuildGhRepoIndex } from "./ghindex";
import {
  PUBLIC_ACCESS_KEY,
  PUBLIC_REPOSITORIES_KEY,
  readPublicAccess,
  readPublicRepositories,
  resetPublicCache,
  resetPublicRepositoriesCache,
  upgradePublicAccessValue,
  upgradePublicRepositoriesValue,
} from "./public";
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

/** KV key holding the `cred:` listing cursor of migration 5 between invocations. */
export const GRANT_MIGRATION_CURSOR_KEY = "migrate:5:cursor";

/** Page size and per-invocation budget of migration 5; mutable so that tests can shrink them. */
export const grantMigrationLimits = {
  /**
   * Keys per `AUTH.list` page. An unmarked record costs two KV operations (read, write), so a
   * page stays within the 50 subrequests of one free-plan invocation.
   */
  pageSize: 10,
  /** Credential records visited per invocation before migration 5 reports `"incomplete"`. */
  budget: 10,
};

/** Rewrites a raw `public-access` / `public-repositories` value in the shared syntax, if needed. */
async function convertPublicValue(
  env: MigrateEnv,
  key: string,
  upgrade: (raw: unknown) => unknown,
): Promise<void> {
  const text = await env.AUTH.get(key, "text");
  if (text === null) return;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return;
  }
  const upgraded = upgrade(raw);
  if (upgraded !== null) await env.AUTH.put(key, JSON.stringify(upgraded));
}

/**
 * Migration 5 (grants in the shared version syntax, docs/spec.md "Grants"): walks the raw
 * `cred:` keys page by page, persisting the listing cursor, and writes every unmarked record back
 * through `putCredential` (the read translates it). Records already marked are skipped and ones
 * that are no credential are left alone. After the last page it converts `public-access` and
 * `public-repositories` from their raw values. Stops with `"incomplete"` after the budget.
 */
async function migrateGrantSyntax(env: MigrateEnv): Promise<MigrationOutcome> {
  const { pageSize, budget } = grantMigrationLimits;
  const saved = await env.AUTH.get(GRANT_MIGRATION_CURSOR_KEY, "text");
  let cursor: string | undefined = saved === null || saved === "" ? undefined : saved;
  let visited = 0;
  let persisted = saved !== null;
  let restarted = false;
  for (;;) {
    let page: KVNamespaceListResult<unknown>;
    try {
      page = await env.AUTH.list({ prefix: CRED_PREFIX, limit: pageSize, cursor });
    } catch (error) {
      // A saved cursor KV no longer accepts must not wedge the migration: drop it and restart the
      // listing (marked records are skipped), once. Without a saved cursor the failure propagates.
      if (cursor === undefined || cursor !== saved || restarted) throw error;
      restarted = true;
      await env.AUTH.delete(GRANT_MIGRATION_CURSOR_KEY);
      persisted = false;
      cursor = undefined;
      continue;
    }
    for (const key of page.keys) {
      visited++;
      const text = await env.AUTH.get(key.name, "text");
      if (text === null) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        continue;
      }
      if (hasGrantSyntax(raw)) continue;
      // `null` (not a credential record) stays as it is; it grants nothing in 0.5.0 either.
      // The value just read is converted, so a record costs one read and one write.
      const record = toCredentialRecord(raw, key.name.slice(CRED_PREFIX.length));
      if (record !== null) await putCredential(env, record);
    }
    if (page.list_complete) break;
    cursor = page.cursor;
    await env.AUTH.put(GRANT_MIGRATION_CURSOR_KEY, cursor);
    persisted = true;
    if (visited >= budget) return "incomplete";
  }
  await convertPublicValue(env, PUBLIC_ACCESS_KEY, upgradePublicAccessValue);
  await convertPublicValue(env, PUBLIC_REPOSITORIES_KEY, upgradePublicRepositoriesValue);
  if (persisted) await env.AUTH.delete(GRANT_MIGRATION_CURSOR_KEY);
  return undefined;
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
    // "Credentials"). Records are read in the current shape whatever is stored, so writing
    // each one back converts `kind` + a flat `grants` list; secrets keep no `scope` (all roles).
    to: 4,
    async run(env) {
      for (const record of await listCredentials(env)) await putCredential(env, record);
    },
  },
  {
    // 5: grants hold `versions` in the shared syntax (docs/spec.md "Grants"): records are marked
    // `grantSyntax: 2`, translated 0.5.0 grants that narrowed or could not be carried over are
    // reported in `migrationIssues`. Resumable: see `migrateGrantSyntax`.
    to: 5,
    run: migrateGrantSyntax,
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
  if (ran.includes(5)) await refreshGrantCaches(env);
  return { status: "migrated", from, to: target, ran };
}

/**
 * After this isolate ran migration 5: forgets the credential and public caches, which may hold
 * values read before the migration (`publicSiteFor` primes the repositories before it runs), and
 * reads both public keys fresh.
 */
async function refreshGrantCaches(env: MigrateEnv): Promise<void> {
  clearCredentialCache();
  resetPublicCache();
  resetPublicRepositoriesCache();
  await Promise.all([
    readPublicAccess(env, { fresh: true }),
    readPublicRepositories(env, { fresh: true }),
  ]);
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
