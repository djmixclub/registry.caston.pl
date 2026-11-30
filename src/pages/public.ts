/**
 * The public access page of the panel (`GET /admin/public`, kind `admin`; docs/spec.md, "Public
 * access"): the public grants as editable rows (saved with `PUT /api/v1/public-access` by
 * `public/app.js`), the anonymous entry point of every enabled ecosystem, and what the public
 * versions depend on, with "Add to public" (a form posted to `/admin/public/add`) for what
 * anonymous clients cannot reach yet.
 */

import { ECOS, type Eco } from "../adapters/types";
import type { Grant } from "../core/grants";
import type { PublicDependency } from "../core/public";
import { ECO_NAMES, ecoBadge, packageHref, plural } from "./catalog";
import { errorMessage } from "./components";
import { GRANTS_SCRIPT, grantTemplate, grantsFieldset } from "./credentials";
import { markup, type SafeHtml } from "./html";
import { layout, type PageContext } from "./layout";

/** Where "Add to public" posts. */
export const ADD_PUBLIC_ACTION = "/admin/public/add";

/** A dependency of the public versions with the constraints "Add to public" offers. */
export interface PublicDependencyRow extends PublicDependency {
  /** Constraints that can become a public grant and open a version not reachable yet. */
  addable: string[];
}

export interface PublicPageData {
  grants: Grant[];
  dependencies: PublicDependencyRow[];
  /** The enabled ecosystems, for the rows and the entry points. */
  ecosystems: readonly Eco[];
  /** `<PUBLIC_URL>/public`. */
  base: string;
  /** Whether the dependencies could be read (not while the bucket check fails). */
  dependenciesKnown: boolean;
  notice?: string;
  error?: string;
}

/** The URL an anonymous client of each ecosystem is configured with (docs/api.md 13.2). */
export function publicEntryPoint(eco: Eco, base: string): string {
  switch (eco) {
    case "composer":
      return `${base}/composer`;
    case "npm":
      return `${base}/npm/`;
    case "cargo":
      return `sparse+${base}/cargo/index/`;
    case "nuget":
      return `${base}/nuget/index.json`;
    case "swift":
      return `${base}/swift`;
    case "maven":
      return `${base}/maven`;
    case "generic":
      return `${base}/generic/`;
  }
}

const EMPTY_GRANT = (eco: Eco): Grant => ({ eco, package: "", versions: "*", transitive: false });

/**
 * The ecosystems a row may name: the enabled ones and those of the stored grants, so that a
 * grant of an ecosystem disabled since keeps its ecosystem when the list is saved instead of
 * silently opening a package of another one.
 */
export function rowEcosystems(data: Pick<PublicPageData, "ecosystems" | "grants">): Eco[] {
  return ECOS.filter(
    (eco) => data.ecosystems.includes(eco) || data.grants.some((g) => g.eco === eco),
  );
}

function grantsForm(data: PublicPageData): SafeHtml {
  const first = data.ecosystems[0] ?? "composer";
  const rows = data.grants.length > 0 ? data.grants : [EMPTY_GRANT(first)];
  // Back to the page itself after a save: never the URL of a refused form post or its notice.
  return markup`<form class="box" data-api-form="grants" data-api-method="PUT" data-api-url="/api/v1/public-access" data-api-next="/admin/public" data-grants-field="grants">
${grantsFieldset(rowEcosystems(data), rows, "read", "public-grants", false, { transitiveDefault: false, prefix: "" })}
<p class="error" role="alert" data-form-error hidden></p>
<div class="form-actions"><button type="submit">Save public grants</button></div>
</form>`;
}

function entryPoints(data: PublicPageData): SafeHtml {
  const rows = data.ecosystems.map(
    (eco) =>
      markup`<tr><th>${ECO_NAMES[eco]}</th><td><code>${publicEntryPoint(eco, data.base)}</code></td></tr>`,
  );
  return markup`<div class="box"><table class="kv"><tbody>${rows}</tbody></table>
<p class="hint">Anonymous clients configure these URLs without credentials; the package pages show the exact configuration to everyone. A consumer with a token keeps its private URLs and switches on "Include public packages" for its credential instead.</p></div>`;
}

function addButtons(dep: PublicDependencyRow): SafeHtml {
  return markup`${dep.addable.map(
    (constraint) => markup`<form class="inline-form" method="post" action="${ADD_PUBLIC_ACTION}">
<input type="hidden" name="eco" value="${dep.eco}">
<input type="hidden" name="package" value="${dep.name}">
<input type="hidden" name="versions" value="${constraint}">
<button type="submit" class="secondary small" aria-label="Add ${dep.name} ${constraint} to public">Add to public: <code>${constraint}</code></button>
</form>`,
  )}`;
}

function dependencyRow(dep: PublicDependencyRow): SafeHtml {
  const status =
    dep.missing.length === 0
      ? markup`<span class="badge">public</span>`
      : markup`<span class="badge warn">not public: ${dep.missing.join(", ")}</span>`;
  return markup`<tr>
<td>${ecoBadge(dep.eco)} <a href="${packageHref(dep.eco, dep.name)}">${dep.name}</a></td>
<td>${dep.requiredBy.map((by, i) => markup`${i === 0 ? "" : ", "}<a href="${packageHref(dep.eco, by)}">${by}</a>`)}</td>
<td>${dep.constraints.map((c) => markup`<code>${c}</code> `)}</td>
<td>${dep.versions.join(", ")}</td>
<td>${status}${dep.missing.length === 0 ? "" : addButtons(dep)}</td>
</tr>`;
}

function dependencies(data: PublicPageData): SafeHtml {
  if (!data.dependenciesKnown) {
    return markup`<div class="box"><p class="hint">The dependencies cannot be read while the R2 bucket is not the installation's own.</p></div>`;
  }
  if (data.dependencies.length === 0) {
    return markup`<div class="box"><p class="hint">The public versions depend on no other package of this registry.</p></div>`;
  }
  const missing = data.dependencies.filter((d) => d.missing.length > 0).length;
  const lead =
    missing === 0
      ? "Every version the public versions depend on is public too."
      : `${plural(missing, "package")} the public versions depend on ${missing === 1 ? "is" : "are"} not public yet: anonymous installs fail when the resolver picks such a version. Add them only if they may be public.`;
  return markup`<p class="hint">${lead}</p>
<div class="box table-box"><table class="credentials public-dependencies">
<thead><tr><th>Package</th><th>Required by</th><th>Constraints</th><th>Versions they admit</th><th>Anonymous access</th></tr></thead>
<tbody>${data.dependencies.map(dependencyRow)}</tbody>
</table></div>`;
}

/** `GET /admin/public`. */
export function publicAccessPage(ctx: PageContext, data: PublicPageData): string {
  const notice =
    data.notice === undefined ? "" : markup`<p class="notice" role="status">${data.notice}</p>`;
  const state =
    data.grants.length === 0
      ? "Public access is off: nothing is served under /public until a grant is added."
      : `Public access is on: ${plural(data.grants.length, "grant")} open packages to anyone, without a token.`;
  return layout(
    ctx,
    "Public access",
    markup`<div class="catalog wide">
<h1>Public access</h1>
<p class="consumer-lead">${state}</p>
${notice}${errorMessage(data.error)}
<section class="section" aria-labelledby="public-grants">
<h2 id="public-grants">Public grants</h2>
<p class="hint">Like a credential's read grants, but for everyone. A public grant opens no dependencies unless its transitive box is ticked: add the dependencies below one by one instead, so that nothing private is opened without being named. Remove every grant to turn public access off.</p>
${grantsForm(data)}
${grantTemplate(rowEcosystems(data), false)}
</section>
<section class="section" aria-labelledby="public-entry">
<h2 id="public-entry">Entry points</h2>
${entryPoints(data)}
</section>
<section class="section" aria-labelledby="public-dependencies">
<h2 id="public-dependencies">Dependencies</h2>
${dependencies(data)}
</section>
</div>`,
    { page: "public", section: "public", scripts: [GRANTS_SCRIPT] },
  );
}
