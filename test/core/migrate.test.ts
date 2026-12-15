import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MIGRATE_LOCK_KEY,
  MIGRATIONS,
  SCHEMA_VERSION_KEY,
  ensureMigrated,
  readSchemaVersion,
  resetMigrationState,
  runMigrations,
  type Migration,
} from "../../src/core/migrate";
import {
  PACKAGES_META_KEY,
  addPackageToMeta,
  depsGraphKey,
  readDepsGraph,
  readPackagesMeta,
  writeManifest,
} from "../../src/core/storage";
import { clearCredentialCache, getCredential, putCredential } from "../../src/core/auth";
import {
  GRANT_MIGRATION_CURSOR_KEY,
  MIGRATE_LOCK_TTL,
  grantMigrationLimits,
} from "../../src/core/migrate";
import type { MigrationIssue } from "../../src/core/grantMigration";
import { parseGrantVersions } from "../../src/core/grantVersions";
import { ADAPTERS } from "../../src/adapters/index";
import { isEco } from "../../src/adapters/types";
import {
  PUBLIC_ACCESS_KEY,
  PUBLIC_REPOSITORIES_KEY,
  parsePublicAccess,
  readPublicAccess,
  readPublicRepositories,
  resetPublicCache,
  resetPublicRepositoriesCache,
} from "../../src/core/public";
import type { Grant } from "../../src/core/grants";
import { SCHEMA_VERSION } from "../../src/version";
import { legacy } from "../records";

beforeEach(async () => {
  resetMigrationState();
  await env.AUTH.delete(SCHEMA_VERSION_KEY);
  await env.AUTH.delete(MIGRATE_LOCK_KEY);
  await env.R2_BUCKET.delete(PACKAGES_META_KEY);
});

function recorder(): { migrations: Migration[]; log: number[] } {
  const log: number[] = [];
  const migrations = [3, 1, 2].map((to) => ({
    to,
    async run() {
      expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).not.toBeNull();
      log.push(to);
    },
  }));
  return { migrations, log };
}

describe("readSchemaVersion", () => {
  it.each([
    [null, 0],
    ["1", 1],
    [" 7 ", 7],
    ["x", 0],
    ["-1", 0],
    ["1.5", 0],
  ])("reads %j as %j", async (stored, expected) => {
    if (stored !== null) await env.AUTH.put(SCHEMA_VERSION_KEY, stored);
    expect(await readSchemaVersion(env)).toBe(expected);
  });
});

describe("runMigrations", () => {
  it("runs the pending migrations in order and stores the version", async () => {
    await env.AUTH.put(SCHEMA_VERSION_KEY, "1");
    const { migrations, log } = recorder();

    const result = await runMigrations(env, { migrations, target: 3 });

    expect(result).toEqual({ status: "migrated", from: 1, to: 3, ran: [2, 3] });
    expect(log).toEqual([2, 3]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("3");
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
  });

  it("does nothing when the data is current or newer", async () => {
    const { migrations, log } = recorder();
    await env.AUTH.put(SCHEMA_VERSION_KEY, "5");
    expect(await runMigrations(env, { migrations, target: 3 })).toEqual({
      status: "current",
      from: 5,
      to: 5,
      ran: [],
    });
    expect(log).toEqual([]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
  });

  it("stops at the target and records the target without a migration for it", async () => {
    const { migrations, log } = recorder();
    expect((await runMigrations(env, { migrations, target: 2 })).ran).toEqual([1, 2]);
    expect(log).toEqual([1, 2]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("2");

    expect((await runMigrations(env, { migrations: [], target: 4 })).ran).toEqual([]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
  });

  it("skips while another run holds the lock", async () => {
    await env.AUTH.put(MIGRATE_LOCK_KEY, "someone-else", { expirationTtl: 300 });
    const { migrations, log } = recorder();
    expect((await runMigrations(env, { migrations, target: 3 })).status).toBe("locked");
    expect(log).toEqual([]);
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBe("someone-else");
  });

  it("runs nothing when another isolate finished before the lock was taken", async () => {
    const racing = {
      AUTH: new Proxy(env.AUTH, {
        get(target, prop) {
          if (prop === "put") {
            return async (key: string, value: string, options?: KVNamespacePutOptions) => {
              await target.put(key, value, options);
              if (key === MIGRATE_LOCK_KEY) await target.put(SCHEMA_VERSION_KEY, "3");
            };
          }
          const member = Reflect.get(target, prop, target) as unknown;
          return typeof member === "function" ? member.bind(target) : member;
        },
      }),
      R2_BUCKET: env.R2_BUCKET,
    } as unknown as typeof env;
    const { migrations, log } = recorder();
    expect(await runMigrations(racing, { migrations, target: 3 })).toEqual({
      status: "current",
      from: 3,
      to: 3,
      ran: [],
    });
    expect(log).toEqual([]);
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("3");
  });

  it("keeps the progress of a failing run and releases the lock", async () => {
    const migrations: Migration[] = [
      { to: 1, run: async () => undefined },
      {
        to: 2,
        run: async () => {
          throw new Error("boom");
        },
      },
    ];
    await expect(runMigrations(env, { migrations, target: 2 })).rejects.toThrow("boom");
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("1");
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
  });
});

describe("migration 1", () => {
  it("creates _meta/packages.json from the manifests when missing", async () => {
    await writeManifest(env, {
      eco: "cargo",
      name: "acme-core",
      version: "1.0.0",
      files: [{ name: "acme-core-1.0.0.crate", size: 1, sha256: "0".repeat(64) }],
      published: "2026-10-28T10:12:00Z",
      publishedBy: "ci-acme",
      yanked: false,
      native: {},
    });

    expect((await runMigrations(env, { target: 1 })).ran).toEqual([1]);

    expect(await env.R2_BUCKET.head(PACKAGES_META_KEY)).not.toBeNull();
    expect(Object.keys((await readPackagesMeta(env)).cargo)).toEqual(["acme-core"]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("1");
  });

  it("leaves an existing _meta/packages.json alone", async () => {
    const entry = { versions: 3, updated: "2026-10-28T10:12:00Z" };
    await addPackageToMeta(env, "npm", "@acme/sdk", entry);
    await runMigrations(env);
    expect((await readPackagesMeta(env)).npm).toEqual({ "@acme/sdk": entry });
  });
});

describe("migration 2", () => {
  it("rebuilds the gh-repo index from every credential", async () => {
    const gh = (repository: string) => ({
      type: "gh" as const,
      repository,
      ref: null,
      workflow: null,
      created: "2026-10-28T09:00:00Z",
      expires: null,
    });
    await putCredential(
      env,
      legacy({
        project: "mig-ci",
        kind: "publish",
        auth: [gh("Acme/SDK"), gh("acme/*")],
        grants: [],
      }),
    );
    await putCredential(
      env,
      legacy({
        project: "mig-read",
        kind: "read",
        auth: [gh("acme/sdk")],
        grants: [],
      }),
    );
    await env.AUTH.put("gh-repo:old/repo", JSON.stringify(["gone"]));
    await env.AUTH.put(SCHEMA_VERSION_KEY, "1");

    expect((await runMigrations(env, { target: 2 })).ran).toEqual([2]);

    expect(await env.AUTH.get("gh-repo:acme/sdk", "json")).toEqual(["mig-ci", "mig-read"]);
    expect(await env.AUTH.get("gh-repo:acme/*", "json")).toEqual(["mig-ci"]);
    expect(await env.AUTH.get("gh-repo:old/repo")).toBeNull();
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("2");
  });
});

describe("migration 3", () => {
  it("is the current schema version", () => {
    expect(SCHEMA_VERSION).toBe(5);
    expect(MIGRATIONS.map((m) => m.to)).toEqual([1, 2, 3, 4, 5]);
  });

  it("builds the dependency graph of every ecosystem from the manifests", async () => {
    const manifest = (
      eco: "composer" | "npm",
      name: string,
      version: string,
      native: Record<string, unknown>,
      yanked = false,
    ) =>
      writeManifest(env, {
        eco,
        name,
        version,
        files: [{ name: "a.zip", size: 1, sha256: "0".repeat(64), role: "archive" }],
        published: "2026-10-28T10:12:00Z",
        publishedBy: "ci-acme",
        yanked,
        native,
      });
    await manifest("composer", "mig/app", "1.0.0", {
      name: "mig/app",
      require: { php: "^8.1", "mig/lib": "^1.0" },
      "require-dev": { "mig/lib": "^1.2" },
    });
    await manifest("composer", "mig/lib", "1.2.0", { name: "mig/lib" }, true);
    await manifest("npm", "@mig/sdk", "2.0.0", {
      name: "@mig/sdk",
      version: "2.0.0",
      dependencies: { "@mig/core": "^1.0" },
    });
    await env.R2_BUCKET.put(depsGraphKey("composer"), JSON.stringify({ "mig/gone": {} }));
    await env.AUTH.put(SCHEMA_VERSION_KEY, "2");

    expect((await runMigrations(env, { target: 3 })).ran).toEqual([3]);

    expect(await readDepsGraph(env, "composer")).toEqual({
      "mig/app": { "1.0.0": { "mig/lib": ["^1.0", "^1.2"] } },
      "mig/lib": { "1.2.0": {} },
    });
    expect(await readDepsGraph(env, "npm")).toEqual({
      "@mig/sdk": { "2.0.0": { "@mig/core": "^1.0" } },
    });
    expect(await env.R2_BUCKET.head(depsGraphKey("generic"))).not.toBeNull();
    expect(await readDepsGraph(env, "generic")).toEqual({});
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("3");
  });
});

describe("ensureMigrated", () => {
  it("migrates once per isolate and shares a concurrent run", async () => {
    await Promise.all([ensureMigrated(env), ensureMigrated(env)]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe(String(SCHEMA_VERSION));

    // Once migrated, the isolate no longer looks at KV.
    await env.AUTH.put(SCHEMA_VERSION_KEY, "0");
    await ensureMigrated(env);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("0");
  });

  it("tries again on the next call while another isolate holds the lock", async () => {
    await env.AUTH.put(MIGRATE_LOCK_KEY, "someone-else", { expirationTtl: 300 });
    await ensureMigrated(env);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBeNull();

    await env.AUTH.delete(MIGRATE_LOCK_KEY);
    await ensureMigrated(env);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe(String(SCHEMA_VERSION));
  });
});

describe("migration 4", () => {
  async function stored(project: string): Promise<unknown> {
    return env.AUTH.get(`cred:${project}`, "json");
  }

  it("rewrites kind and flat grants into roles and per-role grants", async () => {
    const key = { type: "key", hash: "sha256:00", created: "2026-01-01", expires: null };
    const grants = [{ eco: "npm", package: "@acme/*", versions: "*", transitive: true }];
    await env.AUTH.put(
      "cred:m4-read",
      JSON.stringify({ project: "m4-read", kind: "read", auth: [key], grants }),
    );
    await env.AUTH.put(
      "cred:m4-pub",
      JSON.stringify({
        project: "m4-pub",
        kind: "publish",
        auth: [key],
        grants: [{ eco: "npm", package: "@acme/sdk", versions: "*" }],
      }),
    );
    await env.AUTH.put(
      "cred:m4-admin",
      JSON.stringify({ project: "m4-admin", kind: "admin", auth: [key], grants: [] }),
    );
    await env.AUTH.put(SCHEMA_VERSION_KEY, "3");

    expect((await runMigrations(env, { target: 4 })).ran).toEqual([4]);

    expect(await stored("m4-read")).toEqual({
      project: "m4-read",
      roles: ["read"],
      auth: [key],
      grants: { read: grants, publish: [], yank: [], delete: [] },
      grantSyntax: 2,
    });
    expect(await stored("m4-pub")).toMatchObject({
      roles: ["publish"],
      grants: {
        read: [],
        publish: [{ eco: "npm", package: "@acme/sdk", versions: "*", transitive: true }],
      },
    });
    expect(await stored("m4-admin")).toMatchObject({
      roles: ["admin"],
      grants: { read: [], publish: [] },
    });
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
  });

  it("is idempotent and leaves current records alone", async () => {
    await putCredential(env, legacy({ project: "m4-twice", kind: "read", auth: [], grants: [] }));
    const before = await env.AUTH.get("cred:m4-twice");
    await env.AUTH.put(SCHEMA_VERSION_KEY, "3");
    await runMigrations(env, { target: 4 });
    await env.AUTH.put(SCHEMA_VERSION_KEY, "3");
    await runMigrations(env, { target: 4 });
    expect(await env.AUTH.get("cred:m4-twice")).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------
// Migration 5: grants in the shared version syntax
// ---------------------------------------------------------------------------------------------

const KEY_ENTRY = {
  type: "key",
  hash: "sha256:" + "0".repeat(64),
  created: "2026-01-01",
  expires: null,
};
const EXPECTED_ALL_ROLES_ISSUES = [
  ["read-1", "unsupported"],
  ["yank-0", "narrowed"],
  ["delete-1", "narrowed"],
];
const EXPECTED_MAVEN = ">=1.0 <2.0";
const EXPECTED_ACCESS_ISSUES = [
  ["read-1", "read", "unsupported"],
  ["read-2", "read", "narrowed"],
];
const DEFAULT_LIMITS = { ...grantMigrationLimits };

const OLD_GRANTS = {
  npm: { eco: "npm", package: "@acme/a", versions: "^2.0", transitive: true },
  nugetNarrowed: { eco: "nuget", package: "Acme.Core", versions: "[1.0,2.0)", transitive: false },
  composerUnsupported: { eco: "composer", package: "acme/c", versions: "!=1.5.0" },
  all: { eco: "npm", package: "@acme/all", versions: "*", transitive: true },
  cargo: { eco: "cargo", package: "acme-core", versions: ">=1.4, <2", transitive: true },
  generic: { eco: "generic", package: "tool", versions: "1.2.*", transitive: true },
  swift: { eco: "swift", package: "acme.kit", versions: "1.0.0", transitive: false },
  maven: { eco: "maven", package: "com.acme:sdk", versions: "[1.0,2.0)", transitive: true },
};

/** The raw 0.5.0 values: `cred:*` (all shapes), `public-access` and `public-repositories`. */
function rawSeed(): Record<string, unknown> {
  const o = OLD_GRANTS;
  const roles = (
    read: unknown[],
    publish: unknown[] = [],
    yank: unknown[] = [],
    del: unknown[] = [],
  ) => ({
    read,
    publish,
    yank,
    delete: del,
  });
  const seed: Record<string, unknown> = {
    "cred:flat-read": {
      project: "flat-read",
      kind: "read",
      auth: [KEY_ENTRY],
      grants: [o.npm, o.nugetNarrowed],
    },
    "cred:flat-publish": {
      project: "flat-publish",
      kind: "publish",
      auth: [KEY_ENTRY],
      grants: [o.cargo, o.composerUnsupported],
    },
    "cred:flat-admin": { project: "flat-admin", kind: "admin", auth: [KEY_ENTRY], grants: [] },
    "cred:all-roles": {
      project: "all-roles",
      roles: ["read", "publish", "yank", "delete"],
      auth: [KEY_ENTRY],
      grants: roles(
        [o.npm, o.composerUnsupported, o.all],
        [o.cargo],
        [o.nugetNarrowed, o.generic],
        [o.swift, o.maven],
      ),
      include_public: true,
    },
    "cred:no-yank": {
      project: "no-yank",
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: { read: [o.generic, o.swift, o.maven], publish: [] },
    },
    "cred:equivalent": {
      project: "equivalent",
      roles: ["publish"],
      auth: [KEY_ENTRY],
      grants: roles([], [o.all, o.generic]),
    },
    "cred:empty": { project: "empty", roles: ["read"], auth: [], grants: roles([]) },
    // Not credentials: left untouched.
    "cred:broken": "not json at all {",
    "cred:wrong-project": {
      project: "someone-else",
      roles: ["read"],
      auth: [],
      grants: roles([o.npm]),
    },
    "cred:no-grants": { project: "no-grants", roles: ["read"], auth: [] },
  };
  for (let i = 0; i < 9; i++) {
    const project = `bulk-${String(i).padStart(2, "0")}`;
    seed[`cred:${project}`] = {
      project,
      roles: ["read", "publish"],
      auth: [KEY_ENTRY],
      grants: roles([o.npm, i % 2 === 0 ? o.nugetNarrowed : o.composerUnsupported], [o.cargo]),
    };
  }
  seed[PUBLIC_ACCESS_KEY] = {
    grants: [o.npm, o.composerUnsupported, o.maven, { eco: "bogus", package: "x", versions: "1" }],
  };
  seed[PUBLIC_REPOSITORIES_KEY] = {
    repositories: [
      {
        id: "sdk",
        name: "SDK",
        hosts: ["sdk.example.com"],
        grants: [o.nugetNarrowed, o.composerUnsupported, o.generic],
      },
      { id: "docs", name: "Docs", hosts: ["docs.example.com"], grants: [o.all] },
    ],
  };
  return seed;
}

async function wipe(): Promise<void> {
  for (const prefix of ["cred:", "public-", "migrate:"]) {
    for (const key of (await env.AUTH.list({ prefix })).keys) await env.AUTH.delete(key.name);
  }
  clearCredentialCache();
  resetPublicCache();
  resetPublicRepositoriesCache();
}

async function seedRaw(seed: Record<string, unknown>): Promise<void> {
  await wipe();
  for (const [key, value] of Object.entries(seed)) {
    await env.AUTH.put(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
}

/** Every migration-relevant KV entry as raw text, by key. */
async function dump(): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const prefix of ["cred:", "public-", "migrate:5"]) {
    for (const key of (await env.AUTH.list({ prefix })).keys) {
      out[key.name] = await env.AUTH.get(key.name, "text");
    }
  }
  return out;
}

/** An env whose `AUTH.put` calls are counted by key. */
function countingEnv(): { env: Pick<typeof env, "AUTH" | "R2_BUCKET">; puts: Map<string, number> } {
  const puts = new Map<string, number>();
  const AUTH = new Proxy(env.AUTH, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "put") {
        return (key: string, ...rest: unknown[]) => {
          puts.set(key, (puts.get(key) ?? 0) + 1);
          return (value as (...a: unknown[]) => Promise<void>).call(target, key, ...rest);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
  return { env: { AUTH, R2_BUCKET: env.R2_BUCKET }, puts };
}

/** Runs migration 5 until it reports done; returns the status of every call. */
async function runUntilDone(e: Pick<typeof env, "AUTH" | "R2_BUCKET">): Promise<string[]> {
  const statuses: string[] = [];
  for (let i = 0; i < 100; i++) {
    clearCredentialCache();
    const result = await runMigrations(e);
    statuses.push(result.status);
    if (result.status === "migrated") return statuses;
  }
  throw new Error("migration 5 never finished");
}

/** A stored credential or public value, as far as the assertions look at it. */
interface Stored {
  grantSyntax?: number;
  include_public?: boolean;
  kind?: string;
  grants: Record<"read" | "publish" | "yank" | "delete", Grant[]> & Grant[];
  migrationIssues: MigrationIssue[];
  repositories: (Stored & { id: string })[];
  [key: string]: unknown;
}

const repositoryOf = (repos: Stored, id: string): Stored => {
  const found = repos.repositories.find((r) => r.id === id);
  if (found === undefined) throw new Error(`no repository ${id}`);
  return found;
};

const stored = async (key: string) => (await env.AUTH.get(key, "json")) as Stored;

describe("migration 5", () => {
  beforeEach(async () => {
    resetMigrationState();
    await env.AUTH.delete(MIGRATE_LOCK_KEY);
    // Most tests want one pass; the ones about the limits set their own.
    Object.assign(grantMigrationLimits, { pageSize: 100, budget: 1000 });
  });
  afterEach(async () => {
    Object.assign(grantMigrationLimits, DEFAULT_LIMITS);
    await wipe();
    await env.AUTH.delete(SCHEMA_VERSION_KEY);
  });

  it("has a one minute lock", () => {
    expect(MIGRATE_LOCK_TTL).toBe(60);
    expect(DEFAULT_LIMITS).toEqual({ pageSize: 10, budget: 10 });
  });

  it("marks and translates every credential and reports narrowed and unsupported grants", async () => {
    const seed = rawSeed();
    await seedRaw(seed);
    expect((await runMigrations(env)).ran).toEqual([5]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
    expect(await env.AUTH.get(GRANT_MIGRATION_CURSOR_KEY)).toBeNull();

    // Legacy kind + flat grants: roles, per-role lists, translated versions, explicit transitive.
    const flatRead = await stored("cred:flat-read");
    expect(flatRead).toMatchObject({ project: "flat-read", roles: ["read"], grantSyntax: 2 });
    expect(flatRead.kind).toBeUndefined();
    expect(flatRead.grants).toEqual({
      read: [
        { eco: "npm", package: "@acme/a", versions: "2.*", transitive: true },
        { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <2.0", transitive: false },
      ],
      publish: [],
      yank: [],
      delete: [],
    });
    expect(flatRead.migrationIssues).toHaveLength(1);
    expect(flatRead.migrationIssues[0]).toMatchObject({
      id: "read-1",
      role: "read",
      status: "narrowed",
      original: { eco: "nuget", package: "Acme.Core", versions: "[1.0,2.0)" },
      result: { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <2.0", transitive: false },
    });
    expect(flatRead.migrationIssues[0]?.reason).not.toBe("");

    const flatPublish = await stored("cred:flat-publish");
    expect(flatPublish.grants.publish).toEqual([
      { eco: "cargo", package: "acme-core", versions: ">=1.4.0 <2.0.0", transitive: true },
    ]);
    expect(flatPublish.migrationIssues).toMatchObject([
      {
        id: "publish-1",
        role: "publish",
        status: "unsupported",
        result: null,
        original: { eco: "composer", package: "acme/c", versions: "!=1.5.0" },
      },
    ]);

    const admin = await stored("cred:flat-admin");
    expect(admin).toMatchObject({ roles: ["admin"], grantSyntax: 2 });
    expect(admin.migrationIssues).toBeUndefined();

    // All four roles, include_public kept, ids index the role's own 0.5.0 list.
    const all = await stored("cred:all-roles");
    expect(all.include_public).toBe(true);
    expect(all.grants.read.map((g: Grant) => g.versions)).toEqual(["2.*", "*"]);
    expect(all.grants.yank.map((g: Grant) => g.versions)).toEqual([">=1.0 <2.0", "1.2.*"]);
    expect(
      all.migrationIssues.map((i: { id: string; status: string }) => [i.id, i.status]),
    ).toEqual(EXPECTED_ALL_ROLES_ISSUES);

    // Every stored grant of every ecosystem is valid in the new syntax.
    for (const key of Object.keys(seed).filter((k) => k.startsWith("cred:"))) {
      let record: Stored;
      try {
        record = JSON.parse((await env.AUTH.get(key, "text")) ?? "null") as Stored;
      } catch {
        continue;
      }
      if (record?.grantSyntax !== 2) continue;
      for (const list of [
        record.grants.read,
        record.grants.publish,
        record.grants.yank,
        record.grants.delete,
      ]) {
        for (const g of list) {
          expect(isEco(g.eco)).toBe(true);
          expect(() => parseGrantVersions(g.versions, ADAPTERS[g.eco])).not.toThrow();
        }
      }
    }

    // Equivalent translations leave no issue.
    expect((await stored("cred:equivalent")).migrationIssues).toBeUndefined();
    expect((await stored("cred:no-yank")).grants.yank).toEqual([]);
  });

  it("leaves what is no credential untouched", async () => {
    const seed = rawSeed();
    await seedRaw(seed);
    const before = await dump();
    await runMigrations(env);
    const after = await dump();
    for (const key of ["cred:broken", "cred:wrong-project", "cred:no-grants"]) {
      expect(after[key]).toBe(before[key]);
    }
    expect(await getCredential(env, "broken", { fresh: true })).toBeNull();
  });

  it("converts public-access and public-repositories from their raw values", async () => {
    await seedRaw(rawSeed());
    await runMigrations(env);

    const access = await stored(PUBLIC_ACCESS_KEY);
    expect(access.grantSyntax).toBe(2);
    expect(access.grants.map((g: Grant) => g.versions)).toEqual(["2.*", EXPECTED_MAVEN]);
    expect(access.grants[0]).toEqual({
      eco: "npm",
      package: "@acme/a",
      versions: "2.*",
      transitive: true,
    });
    const byStatus = access.migrationIssues.map(
      (i: { id: string; role: string; status: string }) => [i.id, i.role, i.status],
    );
    expect(byStatus).toEqual(EXPECTED_ACCESS_ISSUES);
    for (const issue of access.migrationIssues) expect(issue.original).toBeDefined();

    const repos = await stored(PUBLIC_REPOSITORIES_KEY);
    expect(repos.grantSyntax).toBe(2);
    expect(repos.repositories.map((r: { id: string }) => r.id)).toEqual(["docs", "sdk"]);
    const sdk = repositoryOf(repos, "sdk");
    expect(sdk.grants.map((g: Grant) => g.versions)).toEqual([">=1.0 <2.0", "1.2.*"]);
    expect(
      sdk.migrationIssues.map((i: { id: string; status: string }) => [i.id, i.status]),
    ).toEqual([
      ["read-0", "narrowed"],
      ["read-1", "unsupported"],
    ]);
    const docs = repositoryOf(repos, "docs");
    expect(docs.migrationIssues).toBeUndefined();
    expect(docs.grants).toEqual([
      { eco: "npm", package: "@acme/all", versions: "*", transitive: true },
    ]);

    // What the funnels now read equals what they translated before the migration.
    resetPublicCache();
    expect((await readPublicAccess(env, { fresh: true })).grants).toEqual(
      parsePublicAccess({ grants: seedAccessGrants() }).grants,
    );
  });

  it("is a cheap no-op on an empty namespace", async () => {
    await wipe();
    await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
    const counted = countingEnv();
    expect((await runMigrations(counted.env)).ran).toEqual([5]);
    const keys = [...counted.puts.keys()].filter(
      (k) => k !== MIGRATE_LOCK_KEY && k !== SCHEMA_VERSION_KEY,
    );
    expect(keys).toEqual([]);
    expect(await env.AUTH.get(GRANT_MIGRATION_CURSOR_KEY)).toBeNull();
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
  });

  it("does not stamp 5 while incomplete and resumes to exactly the uninterrupted result", async () => {
    await seedRaw(rawSeed());
    expect(await runUntilDone(env)).toEqual(["migrated"]);
    const uninterrupted = await dump();

    await seedRaw(rawSeed());
    grantMigrationLimits.pageSize = 2;
    grantMigrationLimits.budget = 3;
    const first = await runMigrations(env);
    expect(first).toMatchObject({ status: "incomplete", from: 4, to: 4, ran: [] });
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
    expect(await env.AUTH.get(GRANT_MIGRATION_CURSOR_KEY)).not.toBeNull();

    const statuses = await runUntilDone(env);
    expect(statuses.length).toBeGreaterThan(2);
    expect(statuses.slice(0, -1).every((s) => s === "incomplete")).toBe(true);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
    expect(await env.AUTH.get(GRANT_MIGRATION_CURSOR_KEY)).toBeNull();
    expect(await dump()).toEqual(uninterrupted);
  });

  // The Nth `AUTH.put` of the first run fails once: 1 is the lock, then the records and cursor
  // puts of the pages (pageSize 3), the last ones the public-access and repositories puts.
  it.each([1, 2, 3, 5, 8, 11, 13, 17, 21])(
    "resumes to the uninterrupted result after the KV put number %i failed",
    async (n) => {
      grantMigrationLimits.pageSize = 3;
      await seedRaw(rawSeed());
      expect(await runUntilDone(env)).toEqual(["migrated"]);
      const uninterrupted = await dump();

      await seedRaw(rawSeed());
      let puts = 0;
      const failing = new Proxy(env.AUTH, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (typeof value !== "function") return value;
          if (prop === "put") {
            return (...args: unknown[]) => {
              if (++puts === n) return Promise.reject(new Error("KV write failed"));
              return (value as (...a: unknown[]) => Promise<void>).apply(target, args);
            };
          }
          return (value as (...a: unknown[]) => unknown).bind(target);
        },
      });
      clearCredentialCache();
      await expect(runMigrations({ ...env, AUTH: failing } as typeof env)).rejects.toThrow(
        "KV write failed",
      );
      expect(puts).toBeGreaterThanOrEqual(n);
      expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
      // The run releases its own lock; a crashed isolate would leave it until its TTL expires,
      // which is simulated by deleting it (a held lock makes runMigrations answer "locked").
      await env.AUTH.delete(MIGRATE_LOCK_KEY);

      await runUntilDone(env);
      expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
      expect(await env.AUTH.get(GRANT_MIGRATION_CURSOR_KEY)).toBeNull();
      expect(await dump()).toEqual(uninterrupted);
    },
  );

  it("drops a saved cursor the KV list rejects and restarts the listing", async () => {
    await seedRaw(rawSeed());
    await env.AUTH.put(GRANT_MIGRATION_CURSOR_KEY, "stale-cursor");
    const auth = env.AUTH;
    const stub = new Proxy(auth, {
      get(target, prop) {
        if (prop === "list") {
          return (opts: KVNamespaceListOptions) => {
            if (opts.cursor === "stale-cursor") throw new Error("invalid cursor");
            return target.list(opts);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const stubbed = { ...env, AUTH: stub } as typeof env;
    expect((await runMigrations(stubbed)).ran).toEqual([5]);
    expect(await env.AUTH.get(GRANT_MIGRATION_CURSOR_KEY)).toBeNull();
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
  });

  it("restarts at most once when the listing hands back the cursor it rejects", async () => {
    await seedRaw(rawSeed());
    await env.AUTH.put(GRANT_MIGRATION_CURSOR_KEY, "stale-cursor");
    let lists = 0;
    const stub = new Proxy(env.AUTH, {
      get(target, prop) {
        if (prop === "list") {
          return (opts: KVNamespaceListOptions) => {
            lists++;
            if (opts.cursor === "stale-cursor") return Promise.reject(new Error("invalid cursor"));
            // The first page from the start leads straight back to the rejected cursor.
            return Promise.resolve({ keys: [], list_complete: false, cursor: "stale-cursor" });
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(runMigrations({ ...env, AUTH: stub } as typeof env)).rejects.toThrow(
      "invalid cursor",
    );
    expect(lists).toBe(3);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
  });

  it("propagates a list failure when there is no saved cursor", async () => {
    await seedRaw(rawSeed());
    const stub = new Proxy(env.AUTH, {
      get(target, prop) {
        if (prop === "list") return () => Promise.reject(new Error("boom"));
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(runMigrations({ ...env, AUTH: stub } as typeof env)).rejects.toThrow("boom");
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
  });

  it("writes each unmarked record once and never rewrites marked ones", async () => {
    const seed = rawSeed();
    await seedRaw(seed);
    // Two records are already in the new format (written by a 0.6.0 writer).
    await putCredential(env, {
      project: "bulk-00",
      roles: ["read"],
      auth: [],
      grants: {
        read: [{ eco: "npm", package: "@x/y", versions: "1.*", transitive: true }],
        publish: [],
        yank: [],
        delete: [],
      },
      migrationIssues: [],
    });
    await putCredential(env, {
      project: "aaa-first",
      roles: ["read"],
      auth: [],
      grants: { read: [], publish: [], yank: [], delete: [] },
      migrationIssues: [],
    });
    const marked = {
      "cred:bulk-00": await env.AUTH.get("cred:bulk-00"),
      "cred:aaa-first": await env.AUTH.get("cred:aaa-first"),
    };

    grantMigrationLimits.pageSize = 3;
    grantMigrationLimits.budget = 4;
    const counted = countingEnv();
    await runUntilDone(counted.env);

    for (const key of Object.keys(marked)) {
      expect(counted.puts.get(key)).toBeUndefined();
      expect(await env.AUTH.get(key)).toBe(marked[key as keyof typeof marked]);
    }
    const written = (key: string) => counted.puts.get(key) ?? 0;
    for (const key of ["cred:flat-read", "cred:all-roles", "cred:bulk-01", "cred:bulk-08"]) {
      expect(written(key), key).toBe(1);
    }
    for (const key of ["cred:broken", "cred:wrong-project", "cred:no-grants"]) {
      expect(written(key), key).toBe(0);
    }
    expect(written(PUBLIC_ACCESS_KEY)).toBe(1);
    expect(written(PUBLIC_REPOSITORIES_KEY)).toBe(1);
  });

  it("keeps one invocation within the 50 subrequests of the free plan", async () => {
    for (let i = 0; i < 60; i++) {
      const project = `free-${String(i).padStart(2, "0")}`;
      await env.AUTH.put(
        `cred:${project}`,
        JSON.stringify({
          project,
          kind: "read",
          auth: [KEY_ENTRY],
          grants: [OLD_GRANTS.npm, OLD_GRANTS.nugetNarrowed],
        }),
      );
    }
    let calls = 0;
    const AUTH = new Proxy(env.AUTH, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    Object.assign(grantMigrationLimits, DEFAULT_LIMITS);
    await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
    clearCredentialCache();
    const result = await runMigrations({ AUTH, R2_BUCKET: env.R2_BUCKET });
    expect(result.status).toBe("incomplete");
    expect(calls).toBeLessThanOrEqual(45);
  });

  it("does not overwrite a record a 0.6.0 writer marked between pages", async () => {
    await seedRaw(rawSeed());
    grantMigrationLimits.pageSize = 4;
    grantMigrationLimits.budget = 4;
    expect((await runMigrations(env)).status).toBe("incomplete");

    // `bulk-08` has not been visited yet (keys are listed in byte order).
    expect((await stored("cred:bulk-08")).grantSyntax).toBeUndefined();
    clearCredentialCache();
    await putCredential(env, {
      project: "bulk-08",
      roles: ["read"],
      auth: [],
      grants: {
        read: [{ eco: "npm", package: "@new/pkg", versions: "3.*", transitive: true }],
        publish: [],
        yank: [],
        delete: [],
      },
      migrationIssues: [],
    });
    const written = await env.AUTH.get("cred:bulk-08");

    await runUntilDone(env);
    expect(await env.AUTH.get("cred:bulk-08")).toBe(written);
  });

  it("still reads a 0.5.0 record written after the migration through translation", async () => {
    await seedRaw(rawSeed());
    await runMigrations(env);

    // A stray 0.5.0 Worker writes the old format after the migration.
    await env.AUTH.put(
      "cred:stray",
      JSON.stringify({
        project: "stray",
        roles: ["read"],
        auth: [KEY_ENTRY],
        grants: {
          read: [OLD_GRANTS.npm, OLD_GRANTS.nugetNarrowed, OLD_GRANTS.composerUnsupported],
          publish: [],
          yank: [],
          delete: [],
        },
      }),
    );
    await env.AUTH.put(
      PUBLIC_ACCESS_KEY,
      JSON.stringify({ grants: [OLD_GRANTS.npm, OLD_GRANTS.composerUnsupported] }),
    );
    clearCredentialCache();
    resetPublicCache();

    const record = await getCredential(env, "stray");
    expect(record?.grants.read.map((g) => g.versions)).toEqual(["2.*", ">=1.0 <2.0"]);
    expect(record?.migrationIssues.map((i) => i.status)).toEqual(["narrowed", "unsupported"]);
    const access = await readPublicAccess(env, { fresh: true });
    expect(access.grants.map((g) => g.versions)).toEqual(["2.*"]);
    expect(access.migrationIssues).toHaveLength(1);
    // The stray record is not rewritten by merely reading it.
    expect((await stored("cred:stray")).grantSyntax).toBeUndefined();
  });

  it("refreshes the isolate's caches after it ran the migration", async () => {
    await seedRaw(rawSeed());
    // Caches primed before the migration, as `publicSiteFor` does.
    await readPublicRepositories(env, { fresh: true });
    await readPublicAccess(env, { fresh: true });
    await getCredential(env, "flat-read", { fresh: true });

    // Meanwhile the migration (here: another isolate's writes) leaves different values behind.
    await env.AUTH.put(
      PUBLIC_REPOSITORIES_KEY,
      JSON.stringify({
        repositories: [{ id: "later", name: "Later", hosts: ["later.example.com"], grants: [] }],
        grantSyntax: 2,
      }),
    );
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [], grantSyntax: 2 }));

    await ensureMigrated(env);

    expect((await readPublicRepositories(env)).map((r) => r.id)).toEqual(["later"]);
    expect((await readPublicAccess(env)).grants).toEqual([]);
    expect((await getCredential(env, "flat-read"))?.grants.read).toHaveLength(2);
  });
});

function seedAccessGrants(): unknown[] {
  return (rawSeed()[PUBLIC_ACCESS_KEY] as { grants: unknown[] }).grants;
}

describe("runMigrations with an incomplete migration", () => {
  it("does not stamp its version, releases the lock and continues on the next call", async () => {
    await env.AUTH.put(SCHEMA_VERSION_KEY, "1");
    let calls = 0;
    const migrations: Migration[] = [
      {
        to: 2,
        async run() {
          calls++;
          return calls < 3 ? "incomplete" : undefined;
        },
      },
      { to: 3, run: () => Promise.resolve() },
    ];
    const first = await runMigrations(env, { migrations, target: 3 });
    expect(first).toEqual({ status: "incomplete", from: 1, to: 1, ran: [] });
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("1");
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
    expect((await runMigrations(env, { migrations, target: 3 })).status).toBe("incomplete");
    expect(await runMigrations(env, { migrations, target: 3 })).toEqual({
      status: "migrated",
      from: 1,
      to: 3,
      ran: [2, 3],
    });
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("3");
  });

  it("leaves an isolate unmigrated while incomplete", async () => {
    await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
    await wipe();
    await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
    resetMigrationState();
    await env.AUTH.put(
      "cred:z1",
      JSON.stringify({ project: "z1", kind: "read", auth: [], grants: [] }),
    );
    await env.AUTH.put(
      "cred:z2",
      JSON.stringify({ project: "z2", kind: "read", auth: [], grants: [] }),
    );
    grantMigrationLimits.pageSize = 1;
    grantMigrationLimits.budget = 1;
    try {
      expect(await ensureMigrated(env)).toBe(false);
      expect(await ensureMigrated(env)).toBe(true);
      expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
    } finally {
      Object.assign(grantMigrationLimits, DEFAULT_LIMITS);
      await wipe();
    }
  });
});
