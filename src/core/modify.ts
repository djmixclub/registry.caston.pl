/**
 * Who may yank, unyank or delete (docs/api.md 2.4, 6.8–6.10): an `admin` anything, a credential
 * with the `yank` (also for unyank) or `delete` role only what its grants of that role cover.
 */

import { getAdapter } from "../adapters/index";
import type { Env } from "../env";
import { opRole, type AdminOp, type Identity, type Kind, type RoleGrants } from "./auth";
import { compileGrants } from "./grants";

/**
 * Whether roles and grants allow one yank, unyank or delete. `admin` may do all of them anywhere.
 * Otherwise the role of the operation (`opRole`: `yank` for an unyank) is needed and one of its
 * grants must cover the version; deleting a whole package (`version` absent) needs a grant for
 * all versions (`versions: *`).
 */
export function mayModify(
  env: Pick<Env, "ECOSYSTEMS">,
  roles: readonly Kind[],
  grants: RoleGrants,
  op: Pick<AdminOp, "op" | "eco" | "package" | "version">,
): boolean {
  if (roles.includes("admin")) return true;
  const role = opRole(op.op);
  if (!roles.includes(role)) return false;
  const adapter = getAdapter(env, op.eco);
  if (adapter === null) return false;
  const granted = compileGrants(grants[role], adapter);
  // `op.version` may be raw (a path segment): the exact `=` form compares stored identities.
  return op.version === undefined
    ? granted.coversAll(op.package)
    : granted.allows(op.package, op.version);
}

/**
 * Whether the caller of a yank, unyank or delete route may perform it. Every caller is checked
 * against its CURRENT grants, a login token (`ops`) included: it was approved against the grants
 * of that moment, and the router only checks that the operation is one it was approved for, so a
 * grant narrowed in between still refuses it. A token carrying `admin` may do anything.
 */
export function identityMayModify(
  env: Pick<Env, "ECOSYSTEMS">,
  identity: Pick<Identity, "roles" | "grants">,
  op: Pick<AdminOp, "op" | "eco" | "package" | "version">,
): boolean {
  return mayModify(env, identity.roles, identity.grants, op);
}
