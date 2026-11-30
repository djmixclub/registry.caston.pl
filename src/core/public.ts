/**
 * Public access (docs/spec.md, "Public access"; docs/api.md 6.24–6.25 and 13): installation-wide
 * public grants in KV (`public-access`), in the shape of `read` grants but with `transitive`
 * off unless it is set, read through the isolate cache like the package groups. They are the
 * `read` grants of the anonymous identity that serves `/public/<eco>/…`, and the grants that
 * `include_public` adds to a credential's own. An empty list means public access is off.
 */

import { ADAPTERS, enabledAdapters, validateRange } from "../adapters/index";
import type { Adapter, Eco } from "../adapters/types";
import type { Env } from "../env";
import { emptyGrants, hasRole, includesPublicGrants, type CredentialRecord } from "./auth";
import {
  closureOf,
  DependencyGraph,
  walkDependencies,
  type AccessIdentity,
  type VersionRef,
} from "./closure";
import { ValidationError } from "./errors";
import { foldCase, isAllowed, validateGrant, type Grant } from "./grants";
import { IsolateCache } from "./isolatecache";

/** KV key of the public grants. */
export const PUBLIC_ACCESS_KEY = "public-access";

/**
 * The project of the anonymous identity: outside the slug syntax (`[a-z0-9][a-z0-9-]{1,62}`), so
 * its cached closure can never be shared with a credential's.
 */
export const PUBLIC_PROJECT = "~public";

/** What a public version depends on (docs/api.md 6.24). */
export interface PublicDependency {
  eco: Eco;
  /**
   * The stored name (lower case for NuGet and Swift) of a package of this registry that a
   * public version depends on, directly or not.
   */
  name: string;
  /** The distinct declared constraints that lead to it, as written. */
  constraints: string[];
  /** The versions those constraints admit, highest first; never empty. */
  versions: string[];
  /** The subset anonymous clients cannot reach, highest first; `[]` = all public. */
  missing: string[];
  /**
   * The public packages (as stored) whose public versions lead to it, directly or not, sorted:
   * what makes the dependency appear here.
   */
  requiredBy: string[];
}

/** `GET /api/v1/public-access`. */
export interface PublicAccessView {
  grants: Grant[];
  dependencies: PublicDependency[];
}

export type PublicEnv = Pick<Env, "AUTH">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates one public grant: as a credential grant (docs/api.md 5.1), except that an absent
 * `transitive` means `false`. Throws `400 invalid_request`.
 */
export function validatePublicGrant(value: unknown): Grant {
  if (isRecord(value) && value.transitive === undefined) {
    return validateGrant({ ...value, transitive: false }, validateRange);
  }
  return validateGrant(value, validateRange);
}

/** Validates a list of public grants; throws `400 invalid_request`. */
export function validatePublicGrants(value: unknown): Grant[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("invalid_request", "`grants` must be an array.");
  }
  return value.map(validatePublicGrant);
}

/**
 * The public grants of a stored value: the valid entries, each with `transitive` explicit (an
 * absent one reads as `false`); anything unreadable is dropped rather than opened.
 */
export function normalizePublicGrants(value: unknown): Grant[] {
  if (!isRecord(value) || !Array.isArray(value.grants)) return [];
  const grants: Grant[] = [];
  for (const entry of value.grants) {
    try {
      grants.push(validatePublicGrant(entry));
    } catch {
      // A grant that no longer validates (an unknown ecosystem, say) opens nothing.
    }
  }
  return grants;
}

const publicCache = new IsolateCache<Grant[]>();

/** Forgets the isolate's copy of the public grants (tests). */
export function resetPublicCache(): void {
  publicCache.clear();
}

export interface ReadPublicOptions {
  /** Current time in ms since the epoch, for the cache's TTL. */
  now?: number;
  /** Skip the isolate cache (the admin's view); the result is cached again. */
  fresh?: boolean;
}

/**
 * The public grants; `[]` (public access off) when the value is missing or unreadable. Served
 * from the isolate cache for up to 60 seconds unless `fresh`; {@link writePublicGrants} updates
 * it.
 */
export async function readPublicGrants(
  env: PublicEnv,
  options: ReadPublicOptions = {},
): Promise<Grant[]> {
  const now = options.now ?? Date.now();
  const cached = options.fresh ? undefined : publicCache.get(PUBLIC_ACCESS_KEY, now);
  if (cached !== undefined) return cached;
  const text = await env.AUTH.get(PUBLIC_ACCESS_KEY, "text");
  let grants: Grant[] = [];
  if (text !== null) {
    try {
      grants = normalizePublicGrants(JSON.parse(text));
    } catch {
      grants = [];
    }
  }
  publicCache.set(PUBLIC_ACCESS_KEY, grants, now);
  return grants;
}

/** Writes the public grants (no TTL) and caches them in this isolate. */
export async function writePublicGrants(
  env: PublicEnv,
  grants: readonly Grant[],
  now: number = Date.now(),
): Promise<void> {
  const stored = grants.map((g) => ({ ...g, transitive: g.transitive === true }));
  await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: stored }));
  publicCache.set(PUBLIC_ACCESS_KEY, stored, now);
}

/** The anonymous identity whose `read` grants are the public grants. */
export function publicIdentity(grants: readonly Grant[]): AccessIdentity {
  return {
    project: PUBLIC_PROJECT,
    roles: ["read"],
    grants: { ...emptyGrants(), read: [...grants] },
  };
}

/**
 * The identity a request reads with (docs/api.md 2.4): when its credential has
 * `include_public` and the request may use `read`, its `read` grants followed by the public
 * grants, as stored; otherwise the identity itself. An `admin` sees everything anyway. Only
 * reading uses the result: `whoami` and the credentials API show the credential's own grants.
 */
export async function withPublicGrants<
  T extends AccessIdentity & { record?: Pick<CredentialRecord, "roles" | "include_public"> },
>(env: PublicEnv, identity: T): Promise<T> {
  if (!hasRole(identity, "read") || hasRole(identity, "admin")) return identity;
  // The anonymous identity has no credential: its grants are the public ones already.
  if (identity.record === undefined || !includesPublicGrants(identity.record)) return identity;
  const grants = await readPublicGrants(env);
  if (grants.length === 0) return identity;
  return {
    ...identity,
    grants: { ...identity.grants, read: [...identity.grants.read, ...grants] },
  };
}

/**
 * The package summaries with `public` set on each package a public grant covers in one of its
 * listed versions, for the "public" badge of the panel's lists (a package opened only through
 * the dependencies of a transitive public grant is not marked). The list unchanged when the
 * public grants cannot be read.
 */
export async function markPublic<
  T extends { eco: Eco; name: string; versions: readonly { version: string }[] },
>(env: PublicEnv, packages: readonly T[]): Promise<(T & { public?: boolean })[]> {
  let grants: Grant[];
  try {
    grants = await publicGrantsAnywhere(env);
  } catch {
    return [...packages];
  }
  if (grants.length === 0) return [...packages];
  return packages.map((p) => {
    const { satisfies } = ADAPTERS[p.eco];
    const open = p.versions.some((v) => isAllowed(grants, p.eco, p.name, v.version, satisfies));
    return open ? { ...p, public: true } : p;
  });
}

/** Every public grant: those of `/public`. */
async function publicGrantsAnywhere(env: PublicEnv): Promise<Grant[]> {
  return readPublicGrants(env);
}

function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** {@link PublicDependency} entries of one ecosystem, sorted by name. */
function ecosystemDependencies(
  graph: DependencyGraph,
  grants: readonly Grant[],
): PublicDependency[] {
  const { adapter } = graph;
  const eco = adapter.eco;
  const own = grants.filter((g) => g.eco === eco);
  const covered = (name: string, version: string) =>
    isAllowed(own, eco, name, version, adapter.satisfies);
  const sources: VersionRef[] = Object.keys(graph.graph).flatMap((name) =>
    graph
      .versions(name)
      .filter((version) => covered(name, version))
      .map((version) => ({ name, version })),
  );
  if (sources.length === 0) return [];
  const closure = closureOf(graph, publicIdentity(own));
  const reachable = (name: string, version: string) =>
    covered(name, version) || (closure.get(name)?.has(version) ?? false);
  const highestFirst = (a: string, b: string) => adapter.compareVersions(b, a);
  // Which public package leads to which dependency: one walk per package of the sources.
  const requiredBy = new Map<string, Set<string>>();
  for (const source of new Set(sources.map((s) => s.name))) {
    const own = sources.filter((s) => s.name === source);
    for (const [name, entry] of walkDependencies(graph, own)) {
      if (name === source || entry.versions.size === 0) continue;
      let by = requiredBy.get(name);
      if (by === undefined) requiredBy.set(name, (by = new Set()));
      by.add(source);
    }
  }
  return [...walkDependencies(graph, sources).entries()]
    .filter(([, entry]) => entry.versions.size > 0)
    .sort(([a], [b]) => byteOrder(a, b))
    .map(([name, entry]) => {
      const versions = [...entry.versions].sort(highestFirst);
      return {
        eco,
        name,
        constraints: entry.constraints,
        versions,
        missing: versions.filter((version) => !reachable(name, version)),
        requiredBy: [...(requiredBy.get(name) ?? [])].sort(byteOrder),
      };
    });
}

/**
 * What the versions the public grants cover explicitly depend on, in every enabled ecosystem,
 * whatever the grants' `transitive` says (docs/api.md 6.24): sorted by ecosystem and name.
 */
export async function publicDependencies(
  env: Pick<Env, "R2_BUCKET" | "ECOSYSTEMS">,
  grants: readonly Grant[],
): Promise<PublicDependency[]> {
  const adapters: Adapter[] = enabledAdapters(env)
    .filter((adapter) => grants.some((g) => g.eco === adapter.eco))
    .sort((a, b) => byteOrder(a.eco, b.eco));
  const lists = await Promise.all(
    adapters.map(async (adapter) =>
      ecosystemDependencies(await DependencyGraph.load(env, adapter), grants),
    ),
  );
  return lists.flat();
}

/** Whether a constraint means every version (`*` or empty), as grants read it. */
function allVersions(constraint: string): boolean {
  const c = constraint.trim();
  return c === "*" || c === "";
}

/** Whether the list holds a grant for exactly this package and constraint. */
function hasGrant(grants: readonly Grant[], eco: Eco, name: string, versions: string): boolean {
  return grants.some(
    (g) =>
      g.eco === eco &&
      foldCase(eco, g.package) === foldCase(eco, name) &&
      g.versions.trim() === versions.trim(),
  );
}

/**
 * The constraints of a dependency that "Add to public" offers (docs/spec.md, `/admin/public`):
 * those that are valid grant constraints of the ecosystem, admit a version anonymous clients
 * cannot reach yet and are not a public grant of the package already.
 */
export function addableConstraints(dep: PublicDependency, grants: readonly Grant[]): string[] {
  const adapter = ADAPTERS[dep.eco];
  // A constraint for every version becomes the grant `*`, offered once.
  const candidates = [...new Set(dep.constraints.map((c) => (allVersions(c) ? "*" : c.trim())))];
  return candidates.filter((constraint) => {
    const every = constraint === "*";
    if (!every && !adapter.validateRange(constraint)) return false;
    if (!dep.missing.some((v) => every || adapter.satisfies(v, constraint))) return false;
    return !hasGrant(grants, dep.eco, dep.name, constraint);
  });
}

/**
 * Adds one public grant (`transitive: false`) unless the same package and constraint is a
 * public grant already; returns whether it was added. Throws `400 invalid_request` for a grant
 * that does not validate. The list is read from KV, not the isolate cache, so that two quick
 * additions do not undo each other here.
 */
export async function addPublicGrant(
  env: PublicEnv,
  eco: string,
  name: string,
  versions: string,
): Promise<boolean> {
  const grant = validatePublicGrant({ eco, package: name, versions, transitive: false });
  const grants = await readPublicGrants(env, { fresh: true });
  if (hasGrant(grants, grant.eco, grant.package, grant.versions)) return false;
  await writePublicGrants(env, [...grants, grant]);
  return true;
}

/** Fields `PUT /api/v1/public-access` accepts; `dependencies` is ignored (docs/api.md 6.25). */
const PUT_FIELDS = new Set(["grants", "dependencies"]);

/** Validates the body of `PUT /api/v1/public-access` and returns the new grants. */
export function parsePublicAccessBody(body: Record<string, unknown>): Grant[] {
  for (const key of Object.keys(body)) {
    if (!PUT_FIELDS.has(key)) {
      throw new ValidationError("invalid_request", `Unknown field \`${key}\`.`);
    }
  }
  if (body.grants === undefined) {
    throw new ValidationError("invalid_request", "`grants` is required.");
  }
  return validatePublicGrants(body.grants);
}
