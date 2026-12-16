import { ADAPTERS } from "../adapters/index";
import { isEco, type Eco } from "../adapters/types";
import type { GrantRole } from "./auth";
import { ValidationError } from "./errors";
import {
  compileGrantVersions,
  describeGrantVersionsError,
  formatGrantVersions,
  isAllVersions,
  matchesGrantVersions,
  parseGrantVersions,
  type GrantVersions,
  type GrantVersionScheme,
} from "./grantVersions";

/** What a credential may install (`read`) or release (`publish`); docs/api.md 5.1. */
export interface Grant {
  eco: Eco;
  /** Exact package name, or a pattern whose only `*` is its last character. */
  package: string;
  /**
   * Version expression in the shared grant syntax (docs/api.md 5.1), stored in its canonical
   * form; `*` = all versions, prereleases included.
   */
  versions: string;
  /**
   * For `read`: whether the grant also opens the package's dependencies in this registry
   * (docs/api.md 5.3). Absent means `true`; {@link validateGrant} and {@link normalizeGrant}
   * always set it. Accepted for every kind, meaningful only for `read`.
   */
  transitive?: boolean;
  /**
   * For `read` and the public grants: the package is granted as a dependency of other packages
   * (docs/api.md 5.1). It opens exactly what it says, but the panel's package lists leave the
   * package out and show it under the dependencies of the packages that need it. Stored only
   * when `true`.
   */
  dependency?: boolean;
}

/** Whether a grant opens dependencies transitively (absent = `true`). */
export function isTransitive(grant: Grant): boolean {
  return grant.transitive !== false;
}

/** A stored grant with `transitive` made explicit (`true` when it was absent). */
export function normalizeGrant(grant: Grant): Grant {
  return { ...grant, transitive: isTransitive(grant) };
}

/**
 * npm and Composer package names, NuGet ids and Swift package identifiers are
 * case-insensitive; cargo, generic and Maven names are compared as written.
 */
export function foldCase(eco: Eco | undefined, value: string): string {
  return eco === "npm" || eco === "composer" || eco === "nuget" || eco === "swift"
    ? value.toLowerCase()
    : value;
}

/**
 * Whether a grant pattern matches a package name. `*` alone matches every package; otherwise
 * a trailing `*` matches any sequence of characters without `/`. Every other character,
 * `.` and `:` included (Swift `scope.name`, Maven `group:artifact`), is literal. Pass `eco` to
 * compare npm, Composer and Swift names and NuGet ids case-insensitively.
 */
export function matchesPackage(pattern: string, name: string, eco?: Eco): boolean {
  if (pattern === "*") return true;
  const p = foldCase(eco, pattern);
  const n = foldCase(eco, name);
  if (!p.endsWith("*")) return p === n;
  const prefix = p.slice(0, -1);
  return n.startsWith(prefix) && !n.slice(prefix.length).includes("/");
}

/** A grant whose `versions` parsed, ready to be matched against many versions. */
interface CompiledGrant {
  grant: Grant;
  versions: GrantVersions;
}

/**
 * The grants of one ecosystem with their version expressions parsed once, for loops over many
 * versions (a listing, an index, a dependency graph). A grant whose `versions` does not parse
 * (stored data is validated on write, so this means damage) opens nothing.
 */
export interface CompiledGrants {
  /** Whether a grant covers the package and version (`version` as stored or as requested). */
  allows(name: string, version: string): boolean;
  /** Whether a grant covers every version of the package: its `versions` is exactly `*`. */
  coversAll(name: string): boolean;
  /** Whether a grant covers the package, whatever the version. */
  packageGranted(name: string): boolean;
  /**
   * Whether the package is granted only as a dependency (docs/api.md 5.1): at least one grant
   * covers one of `versions`, and every grant that does is a dependency grant.
   */
  dependencyOnly(name: string, versions: readonly string[]): boolean;
}

/**
 * Parses the grants of `scheme.eco` once (grants of other ecosystems are ignored). The
 * expressions are evaluated by `matchesGrantVersions`; the ecosystem's native `satisfies` plays
 * no part in grants.
 */
export function compileGrants(
  grants: readonly Grant[],
  scheme: GrantVersionScheme,
): CompiledGrants {
  const eco = scheme.eco;
  const compiled: CompiledGrant[] = [];
  for (const grant of grants) {
    if (grant.eco !== eco) continue;
    const versions = compileGrantVersions(grant.versions, scheme);
    if (versions !== null) compiled.push({ grant, versions });
  }
  const byName = new Map<string, CompiledGrant[]>();
  const forPackage = (name: string): CompiledGrant[] => {
    let hit = byName.get(name);
    if (hit === undefined) {
      hit = compiled.filter((c) => matchesPackage(c.grant.package, name, eco));
      byName.set(name, hit);
    }
    return hit;
  };
  const covers = (c: CompiledGrant, version: string) =>
    matchesGrantVersions(c.versions, version, scheme);
  return {
    allows: (name, version) => forPackage(name).some((c) => covers(c, version)),
    coversAll: (name) => forPackage(name).some((c) => isAllVersions(c.versions)),
    packageGranted: (name) => forPackage(name).length > 0,
    dependencyOnly: (name, versions) => {
      const covering = forPackage(name).filter((c) => versions.some((v) => covers(c, v)));
      return covering.length > 0 && covering.every((c) => c.grant.dependency === true);
    },
  };
}

/**
 * Whether any grant of the ecosystem covers the package and version. A grant whose `versions`
 * is `*` covers every version, including prereleases. For loops over many versions use
 * {@link compileGrants}.
 */
export function isAllowed(
  grants: readonly Grant[],
  eco: Eco,
  name: string,
  version: string,
  scheme: GrantVersionScheme,
): boolean {
  return eco === scheme.eco && compileGrants(grants, scheme).allows(name, version);
}

/**
 * Whether a grant of the ecosystem covers every version of the package (its `versions` is
 * exactly `*`, or blank). A narrower expression, a union of intervals included, is not enough:
 * it would not cover versions published later.
 */
export function coversAllVersions(
  grants: readonly Grant[],
  eco: Eco,
  name: string,
  scheme: GrantVersionScheme,
): boolean {
  return eco === scheme.eco && compileGrants(grants, scheme).coversAll(name);
}

/** Whether any grant of the ecosystem covers the package, whatever the version. */
export function isPackageAllowed(grants: readonly Grant[], eco: Eco, name: string): boolean {
  return grants.some((g) => g.eco === eco && matchesPackage(g.package, name, eco));
}

/** The distinct package patterns granted for an ecosystem, in grant order. */
export function allowedPackages(grants: readonly Grant[], eco: Eco): string[] {
  return [...new Set(grants.filter((g) => g.eco === eco).map((g) => g.package))];
}

/** Whether a package pattern is well formed: no whitespace, `*` only as the last character. */
export function isValidPackagePattern(pattern: string): boolean {
  if (pattern === "" || pattern.length > 214 || /\s/.test(pattern)) return false;
  const star = pattern.indexOf("*");
  return star === -1 || star === pattern.length - 1;
}

/**
 * Validates one grant from a request body; throws `400 invalid_request`. `versions` (default
 * `*`; blank means `*`) is parsed in the shared grant syntax for the grant's ecosystem, enabled
 * or not, and returned in its canonical text. An invalid expression is reported with the clause
 * number, the reason and an example (`details`: `clause`, `reason`, `example`).
 */
export function validateGrant(value: unknown): Grant {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("invalid_request", "A grant must be an object.");
  }
  const {
    eco,
    package: pkg,
    versions = "*",
    transitive = true,
    dependency = false,
  } = value as Record<string, unknown>;
  if (!isEco(eco)) {
    throw new ValidationError(
      "invalid_request",
      "Grant `eco` must be composer, npm, cargo, generic, nuget, swift or maven.",
    );
  }
  if (typeof pkg !== "string" || !isValidPackagePattern(pkg)) {
    throw new ValidationError(
      "invalid_request",
      "Grant `package` must be a package name or a pattern with `*` as its last character.",
    );
  }
  if (typeof versions !== "string") {
    throw new ValidationError("invalid_request", "Grant `versions` must be a string.");
  }
  const parsed = parseGrantVersions(versions, ADAPTERS[eco]);
  if (!parsed.ok) {
    const { clause, reason, example } = parsed.error;
    throw new ValidationError("invalid_request", describeGrantVersionsError(parsed.error), {
      clause,
      reason,
      example,
    });
  }
  if (typeof transitive !== "boolean") {
    throw new ValidationError("invalid_request", "Grant `transitive` must be a boolean.");
  }
  if (typeof dependency !== "boolean") {
    throw new ValidationError("invalid_request", "Grant `dependency` must be a boolean.");
  }
  return {
    eco,
    package: pkg,
    versions: formatGrantVersions(parsed.value),
    transitive,
    ...(dependency ? { dependency: true } : {}),
  };
}

/**
 * Whether the package is granted only as a dependency (docs/api.md 5.1): at least one grant
 * covers one of `versions`, and every grant that does is a dependency grant.
 */
export function isDependencyOnly(
  grants: readonly Grant[],
  eco: Eco,
  name: string,
  versions: readonly string[],
  scheme: GrantVersionScheme,
): boolean {
  return eco === scheme.eco && compileGrants(grants, scheme).dependencyOnly(name, versions);
}

/**
 * Validates a list of grants from a request body; throws `400 invalid_request`. A grant with an
 * invalid `versions` is named by its 1-based position, ecosystem and package (and the `role`
 * list it belongs to, when given): "`publish` grant 2 (npm:@acme/sdk): Grant `versions` is
 * invalid: …", with `details` `role`, `grant`, `clause`, `reason` and `example`.
 */
export function validateGrants(value: unknown, role?: GrantRole): Grant[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("invalid_request", "`grants` must be an array.");
  }
  return value.map((grant, index) => {
    try {
      return validateGrant(grant);
    } catch (error) {
      if (!(error instanceof ValidationError) || error.details?.reason === undefined) throw error;
      const { eco, package: pkg } = grant as Record<string, unknown>;
      const label = role === undefined ? "Grant" : `\`${role}\` grant`;
      throw new ValidationError(
        "invalid_request",
        `${label} ${index + 1} (\`${String(eco)}:${String(pkg)}\`): ${error.message}`,
        { ...(role === undefined ? {} : { role }), grant: index + 1, ...error.details },
      );
    }
  });
}

/**
 * Parses the CLI shorthand `eco:package[:versions[:transitive]][:dependency]`, split at the first two `:`
 * (for maven, whose names are `group:artifact`, at the first three; `versions` defaults to
 * `*`). When the rest after the second `:` ends with `:true` or
 * `:false`, that suffix is `transitive` (default `true`), so expressions, which never contain
 * `:`, stay intact. Throws `400 invalid_request` when invalid.
 */
export function parseGrantShorthand(shorthand: string): Grant {
  const first = shorthand.indexOf(":");
  if (first === -1) {
    throw new ValidationError(
      "invalid_request",
      "A grant must look like eco:package[:versions[:transitive]].",
    );
  }
  // Maven package names contain one `:` themselves (`com.acme:sdk`).
  const nameColon =
    shorthand.slice(0, first) === "maven" ? shorthand.indexOf(":", first + 1) : first;
  const second = nameColon === -1 ? -1 : shorthand.indexOf(":", nameColon + 1);
  const eco = shorthand.slice(0, first);
  const pkg = second === -1 ? shorthand.slice(first + 1) : shorthand.slice(first + 1, second);
  let versions = second === -1 ? "*" : shorthand.slice(second + 1);
  let transitive = true;
  let dependency = false;
  const marker = /(?:^|:)dependency$/.exec(versions);
  if (marker !== null) {
    dependency = true;
    versions = versions.slice(0, marker.index);
  }
  const suffix = /:(true|false)$/.exec(versions);
  if (suffix !== null) {
    transitive = suffix[1] === "true";
    versions = versions.slice(0, suffix.index);
  }
  return validateGrant({ eco, package: pkg, versions, transitive, dependency });
}
