/**
 * The public access page of the panel (`GET /admin/public`, kind `admin`; docs/spec.md, "Public
 * access"): the public grants as editable rows (saved with `PUT /api/v1/public-access` by
 * `public/app.js`), the anonymous entry point of every enabled ecosystem, and what the public
 * versions depend on, with "Add to public" (a form posted to `/admin/public/add`) for what
 * anonymous clients cannot reach yet.
 */

import { ECOS, type Eco } from "../adapters/types";
import type { Grant } from "../core/grants";
import type { PublicDependency, PublicRepository } from "../core/public";
import { dangerZone } from "./admin";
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
  /** The public repositories on domains of their own. */
  repositories?: readonly PublicRepository[];
  notice?: string;
  error?: string;
}

/** Where a public repository is created and where "Add to public" posts for one. */
export const REPOSITORIES_ACTION = "/admin/public/repositories";

/** `/admin/public/repositories/<id>`. */
export function repositoryHref(id: string): string {
  return `${REPOSITORIES_ACTION}/${encodeURIComponent(id)}`;
}

/** `/api/v1/public-repositories/<id>`. */
function repositoryApi(id: string): string {
  return `/api/v1/public-repositories/${encodeURIComponent(id)}`;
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

/** Where the grants form of a page saves: the API call and the page to return to. */
interface GrantsTarget {
  method: string;
  url: string;
  next: string;
}

const MAIN_TARGET: GrantsTarget = {
  method: "PUT",
  url: "/api/v1/public-access",
  next: "/admin/public",
};

function grantsForm(
  data: Pick<PublicPageData, "ecosystems" | "grants">,
  target: GrantsTarget = MAIN_TARGET,
): SafeHtml {
  const first = data.ecosystems[0] ?? "composer";
  const rows = data.grants.length > 0 ? data.grants : [EMPTY_GRANT(first)];
  // Back to the page itself after a save: never the URL of a refused form post or its notice.
  return markup`<form class="box" data-api-form="grants" data-api-method="${target.method}" data-api-url="${target.url}" data-api-next="${target.next}" data-grants-field="grants">
${grantsFieldset(rowEcosystems(data), rows, "read", "public-grants", false, { transitiveDefault: false, prefix: "" })}
<p class="error" role="alert" data-form-error hidden></p>
<div class="form-actions"><button type="submit">Save public grants</button></div>
</form>`;
}

function entryPoints(data: Pick<PublicPageData, "ecosystems" | "base">): SafeHtml {
  const rows = data.ecosystems.map(
    (eco) =>
      markup`<tr><th>${ECO_NAMES[eco]}</th><td><code>${publicEntryPoint(eco, data.base)}</code></td></tr>`,
  );
  return markup`<div class="box"><table class="kv"><tbody>${rows}</tbody></table>
<p class="hint">Anonymous clients configure these URLs without credentials; the package pages show the exact configuration to everyone. A consumer with a token keeps its private URLs and switches on "Include public packages" for its credential instead.</p></div>`;
}

function addButtons(dep: PublicDependencyRow, action: string): SafeHtml {
  return markup`${dep.addable.map(
    (constraint) => markup`<form class="inline-form" method="post" action="${action}">
<input type="hidden" name="eco" value="${dep.eco}">
<input type="hidden" name="package" value="${dep.name}">
<input type="hidden" name="versions" value="${constraint}">
<button type="submit" class="secondary small" aria-label="Add ${dep.name} ${constraint} to public">Add to public: <code>${constraint}</code></button>
</form>`,
  )}`;
}

function dependencyRow(dep: PublicDependencyRow, action: string): SafeHtml {
  const status =
    dep.missing.length === 0
      ? markup`<span class="badge">public</span>`
      : markup`<span class="badge warn">not public: ${dep.missing.join(", ")}</span>`;
  return markup`<tr>
<td>${ecoBadge(dep.eco)} <a href="${packageHref(dep.eco, dep.name)}">${dep.name}</a></td>
<td>${dep.requiredBy.map((by, i) => markup`${i === 0 ? "" : ", "}<a href="${packageHref(dep.eco, by)}">${by}</a>`)}</td>
<td>${dep.constraints.map((c) => markup`<code>${c}</code> `)}</td>
<td>${dep.versions.join(", ")}</td>
<td>${status}${dep.missing.length === 0 ? "" : addButtons(dep, action)}</td>
</tr>`;
}

function dependencies(
  data: Pick<PublicPageData, "dependencies" | "dependenciesKnown">,
  action: string = ADD_PUBLIC_ACTION,
): SafeHtml {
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
<tbody>${data.dependencies.map((dep) => dependencyRow(dep, action))}</tbody>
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
${repositoriesSection(data.repositories ?? [])}
</div>`,
    { page: "public", section: "public", scripts: [GRANTS_SCRIPT] },
  );
}

/** The public repositories on domains of their own, and the form that adds one. */
function repositoriesSection(repositories: readonly PublicRepository[]): SafeHtml {
  const table =
    repositories.length === 0
      ? markup`<div class="box"><p class="hint">None yet.</p></div>`
      : markup`<div class="box table-box"><table class="credentials">
<thead><tr><th>Repository</th><th>Hosts</th><th>Grants</th></tr></thead>
<tbody>${repositories.map(
          (r) =>
            markup`<tr><td><a href="${repositoryHref(r.id)}">${r.name}</a> <code>${r.id}</code></td><td>${r.hosts.map((h) => markup`<code>${h}</code> `)}</td><td>${r.grants.length}</td></tr>`,
        )}</tbody>
</table></div>`;
  return markup`<section class="section" aria-labelledby="public-repositories">
<h2 id="public-repositories">Public repositories on other domains</h2>
<p class="hint">A public repository has public grants of its own and is served, without a token, at the root of its own hosts (say <code>public.example.com</code> for one project), with a page that lists its packages. Each host must be a custom domain of this Worker in the Cloudflare dashboard. The grants above stay those of <code>/public</code> on this host.</p>
${table}
<form class="box form" method="post" action="${REPOSITORIES_ACTION}">
<h3>New public repository</h3>
<label for="repository-id">Id</label>
<input id="repository-id" name="id" type="text" required pattern="[a-z0-9][a-z0-9\-]{1,62}" autocomplete="off" spellcheck="false" placeholder="e.g. acme-sdk">
<label for="repository-name">Name</label>
<input id="repository-name" name="name" type="text" maxlength="60" autocomplete="off" placeholder="e.g. Acme SDK">
<label for="repository-hosts">Hosts</label>
<textarea id="repository-hosts" name="hosts" rows="2" required spellcheck="false" placeholder="public.example.com"></textarea>
<p class="hint">One host per line. Add the grants on the repository's page once it is created.</p>
<div class="form-actions"><button type="submit">Create public repository</button></div>
</form>
</section>`;
}

export interface RepositoryPageData {
  repository: PublicRepository;
  dependencies: PublicDependencyRow[];
  /** The enabled ecosystems. */
  ecosystems: readonly Eco[];
  dependenciesKnown: boolean;
  notice?: string;
  error?: string;
}

/** `GET /admin/public/repositories/<id>`: one public repository. */
export function publicRepositoryPage(ctx: PageContext, data: RepositoryPageData): string {
  const { repository } = data;
  const href = repositoryHref(repository.id);
  const notice =
    data.notice === undefined ? "" : markup`<p class="notice" role="status">${data.notice}</p>`;
  const rows = { ecosystems: data.ecosystems, grants: repository.grants };
  const hosts = repository.hosts.map(
    (host) => markup`<section class="section" aria-label="Entry points of ${host}">
<h3><a href="https://${host}/" rel="noreferrer">${host}</a></h3>
${entryPoints({ ecosystems: data.ecosystems, base: `https://${host}` })}
</section>`,
  );
  return layout(
    ctx,
    repository.name,
    markup`<div class="catalog wide">
<p><a href="/admin/public#public-repositories">Public access</a> ›</p>
<h1>${repository.name}</h1>
<p class="consumer-lead">${
      repository.grants.length === 0
        ? "Nothing is public on its hosts until a grant is added."
        : `${plural(repository.grants.length, "grant")} open packages to anyone on its hosts.`
    }</p>
${notice}${errorMessage(data.error)}
<section class="section" aria-labelledby="repository-settings">
<h2 id="repository-settings">Name and hosts</h2>
<form class="box form" data-api-form="repository" data-api-method="PATCH" data-api-url="${repositoryApi(repository.id)}" data-api-next="${href}">
<label for="repository-name">Name</label>
<input id="repository-name" name="name" type="text" required maxlength="60" value="${repository.name}">
<label for="repository-hosts">Hosts</label>
<textarea id="repository-hosts" name="hosts" rows="3" required spellcheck="false">${repository.hosts.join("\n")}</textarea>
<p class="hint">One host per line; each must be a custom domain of this Worker in the Cloudflare dashboard.</p>
<p class="error" role="alert" data-form-error hidden></p>
<div class="form-actions"><button type="submit">Save name and hosts</button></div>
</form>
</section>
<section class="section" aria-labelledby="public-grants">
<h2 id="public-grants">Grants</h2>
<p class="hint">Like the public grants of <code>/public</code>: no dependencies unless the transitive box is ticked.</p>
${grantsForm(rows, { method: "PATCH", url: repositoryApi(repository.id), next: href })}
${grantTemplate(rowEcosystems(rows), false)}
</section>
<section class="section" aria-labelledby="public-entry">
<h2 id="public-entry">Entry points</h2>
${hosts}
</section>
<section class="section" aria-labelledby="public-dependencies">
<h2 id="public-dependencies">Dependencies</h2>
${dependencies(data, `${href}/add`)}
</section>
${dangerZone({
  title: "Delete this public repository",
  text: "Its hosts stop serving packages at once in this isolate and within about a minute everywhere; the packages themselves stay.",
  method: "DELETE",
  url: repositoryApi(repository.id),
  name: repository.id,
  button: "Delete public repository",
  next: "/admin/public#public-repositories",
})}
</div>`,
    { page: "public", section: "public", scripts: [GRANTS_SCRIPT] },
  );
}
