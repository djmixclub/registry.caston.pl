/**
 * How grants sit in KV (docs/spec.md, "Grants"): every container written by 0.6.0 (`cred:*`,
 * `public-access`, `public-repositories`) carries `"grantSyntax": 2` and, when something needs
 * the admin's attention, `migrationIssues`. A container without the marker is a 0.5.0 value whose
 * `versions` are in the ecosystem's native syntax: the read funnels translate it in memory with
 * `migrateLegacyGrants`, and the migration persists the same translation. Nothing here ever
 * hands legacy text to the shared parser.
 */

import { isEco } from "../adapters/types";
import { normalizeGrant, type Grant } from "./grants";
import {
  migrateLegacyGrants,
  type LegacyGrantLists,
  type MigratedGrants,
  type MigrationIssue,
} from "./grantMigration";

/** The value of `grantSyntax` in a container whose grants are in the shared syntax. */
export const GRANT_SYNTAX = 2;

const ROLES: readonly unknown[] = ["read", "publish", "yank", "delete"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a stored container is marked as holding grants in the shared syntax. */
export function hasGrantSyntax(value: unknown): boolean {
  return isRecord(value) && value.grantSyntax === GRANT_SYNTAX;
}

function isGrantLike(value: unknown): value is Grant {
  return (
    isRecord(value) &&
    isEco(value.eco) &&
    typeof value.package === "string" &&
    typeof value.versions === "string"
  );
}

/** The migration issues of a marked container; unreadable entries are left out. */
export function readMigrationIssues(value: unknown): MigrationIssue[] {
  if (!Array.isArray(value)) return [];
  const issues: MigrationIssue[] = [];
  for (const entry of value) {
    if (
      isRecord(entry) &&
      typeof entry.id === "string" &&
      ROLES.includes(entry.role) &&
      (entry.status === "narrowed" || entry.status === "unsupported") &&
      typeof entry.reason === "string" &&
      isGrantLike(entry.original) &&
      (entry.result === null || isGrantLike(entry.result))
    ) {
      issues.push(entry as unknown as MigrationIssue);
    }
  }
  return issues;
}

/** `{ migrationIssues }` when there are any, else nothing: how a container stores them. */
export function storedIssues(issues: readonly MigrationIssue[]): {
  migrationIssues?: MigrationIssue[];
} {
  return issues.length === 0 ? {} : { migrationIssues: [...issues] };
}

/**
 * Translates the role lists of a 0.5.0 container; the active grants and the `result` of every
 * issue read with `transitive` explicit like every stored grant (`original` stays as stored).
 */
export function migrateStoredLists(lists: LegacyGrantLists): MigratedGrants {
  const migrated = migrateLegacyGrants(lists);
  const normalize = (list: Grant[]) => list.map(normalizeGrant);
  return {
    grants: {
      read: normalize(migrated.grants.read),
      publish: normalize(migrated.grants.publish),
      yank: normalize(migrated.grants.yank),
      delete: normalize(migrated.grants.delete),
    },
    issues: migrated.issues.map((issue) =>
      issue.result === null ? issue : { ...issue, result: normalizeGrant(issue.result) },
    ),
  };
}
