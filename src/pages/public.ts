/**
 * The public registries of the panel (kind `admin`; docs/spec.md, "Public access"):
 *
 * - `GET /admin/public`: one list of them, the default one first (this registry's own host,
 *   under `/public`), then the public repositories on hosts of their own, with the form that
 *   adds one (posted to `/admin/public/repositories`);
 * - `GET /admin/public/default` and `GET /admin/public/repositories/<id>`: one registry on a
 *   page of the same shape: its name and hosts (repositories only), its grants as editable
 *   rows (saved through `/api/v1` by `public/app.js`), its entry points, what its public
 *   versions depend on with "Add to public", and a danger zone that turns the default registry
 *   off or deletes a repository.
 */

import { ECOS, type Eco } from "../adapters/types";
import type { Grant } from "../core/grants";
import type { PublicDependency, PublicRepository } from "../core/public";
import { dangerZone } from "./admin";
import { ECO_NAMES, breadcrumbs, ecoBadge, packageHref, plural } from "./catalog";
import { errorMessage } from "./components";
import { GRANTS_SCRIPT, grantTemplate, grantsFieldset } from "./credentials";
import { markup, type SafeHtml } from "./html";
import { layout, type PageContext } from "./layout";

/** The list of public registries. */
export const REGISTRIES_HREF = "/admin/public";

/** The page of the default public registry. */
export const DEFAULT_REGISTRY_HREF = "/admin/public/default";

/** Where "Add to public" posts for the default registry. */
export const ADD_PUBLIC_ACTION = "/admin/public/add";

/** Where a public repository is created; its page is under it. */
export const REPOSITORIES_ACTION = "/admin/public/repositories";

/** `/admin/public/repositories/<id>`. */
export function repositoryHref(id: string): string {
  return `${REPOSITORIES_ACTION}/${encodeURIComponent(id)}`;
}

/** `/api/v1/public-repositories/<id>`. */
function repositoryApi(id: string): string {
  return `/api/v1/public-repositories/${encodeURIComponent(id)}`;
}

/** A dependency of the public versions with the constraints "Add to public" offers. */
export interface PublicDependencyRow extends PublicDependency {
  /** Constraints that can become a public grant and open a version not reachable yet. */
  addable: string[];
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

/**
 * The ecosystems a row may name: the enabled ones and those of the stored grants, so that a
 * grant of an ecosystem disabled since keeps its ecosystem when the list is saved instead of
 * silently opening a package of another one.
 */
export function rowEcosystems(data: {
  ecosystems: readonly Eco[];
  grants: readonly Grant[];
}): Eco[] {
  return ECOS.filter(
    (eco) => data.ecosystems.includes(eco) || data.grants.some((g) => g.eco === eco),
  );
}

function stateBadge(grants: number): SafeHtml {
  return grants === 0
    ? markup`<span class="badge">off</span>`
    : markup`<span class="badge public-badge">on</span>`;
}

// ---------------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------------

export interface RegistriesPageData {
  /** The default registry: how many grants it has and its base, `<PUBLIC_URL>/public`. */
  defaultRegistry: { grants: number; base: string };
  repositories: readonly PublicRepository[];
  /** The values of the form that adds a repository, shown again (open) after an error. */
  adding?: { id: string; name: string; hosts: string };
  notice?: string;
  error?: string;
}

function addRegistryForm(data: RegistriesPageData): SafeHtml {
  const values = data.adding ?? { id: "", name: "", hosts: "" };
  return markup`<details class="add-secret" id="add-registry"${data.adding === undefined ? "" : markup` open`}>
<summary class="button"><span class="when-closed">New public registry</span><span class="when-open">Close the form</span></summary>
<form class="box form" method="post" action="${REPOSITORIES_ACTION}" aria-label="New public registry">
${errorMessage(data.error)}
<label for="registry-id">Id</label>
<input id="registry-id" name="id" type="text" required pattern="[a-z0-9][a-z0-9\\-]{1,62}" autocomplete="off" spellcheck="false" placeholder="e.g. acme-sdk" value="${values.id}">
<p class="hint">Lower-case letters, digits and dashes; it names the registry in the panel and the API.</p>
<label for="registry-name">Name</label>
<input id="registry-name" name="name" type="text" maxlength="60" autocomplete="off" placeholder="e.g. Acme SDK" value="${values.name}">
<p class="hint">Shown on the registry's landing page; the id when empty.</p>
<label for="registry-hosts">Hosts</label>
<input id="registry-hosts" name="hosts" type="text" required autocomplete="off" spellcheck="false" placeholder="e.g. public.example.com" value="${values.hosts}">
<p class="hint">One or more hosts, separated by spaces or commas. Add each as a custom domain of this Worker in the Cloudflare dashboard.</p>
<div class="form-actions"><button type="submit">Create public registry</button></div>
</form>
</details>`;
}

/** `GET /admin/public`: every public registry, the default one first. */
export function publicRegistriesPage(ctx: PageContext, data: RegistriesPageData): string {
  const notice =
    data.notice === undefined ? "" : markup`<p class="notice" role="status">${data.notice}</p>`;
  const { defaultRegistry } = data;
  const rows = [
    markup`<tr>
<td><a href="${DEFAULT_REGISTRY_HREF}">Default</a> <span class="hint">this host</span></td>
<td><code>${defaultRegistry.base}</code></td>
<td>${defaultRegistry.grants}</td>
<td>${stateBadge(defaultRegistry.grants)}</td>
</tr>`,
    ...data.repositories.map(
      (r) => markup`<tr>
<td><a href="${repositoryHref(r.id)}">${r.name}</a> <code>${r.id}</code></td>
<td>${r.hosts.map((h, i) => markup`${i === 0 ? "" : " "}<code>https://${h}</code>`)}</td>
<td>${r.grants.length}</td>
<td>${stateBadge(r.grants.length)}</td>
</tr>`,
    ),
  ];
  return layout(
    ctx,
    "Public registries",
    markup`<div class="catalog wide">
<h1>Public registries</h1>
<p class="consumer-lead">A public registry serves the packages its grants open to anyone, without a token. The default one is on this registry's own host, under <code>/public</code>; the others have hosts of their own (one per project, say). A registry without grants is off.</p>
${notice}
${addRegistryForm(data)}
<div class="box table-box"><table class="credentials public-registries">
<thead><tr><th>Registry</th><th>Address</th><th>Grants</th><th>State</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</div>`,
    { page: "public", section: "public" },
  );
}

// ---------------------------------------------------------------------------------------------
// One registry
// ---------------------------------------------------------------------------------------------

export interface RegistryPageData {
  /** The repository shown, or none for the default registry. */
  repository?: PublicRepository;
  grants: Grant[];
  dependencies: PublicDependencyRow[];
  /** The enabled ecosystems, for the rows and the entry points. */
  ecosystems: readonly Eco[];
  /** The bases of its entry points: `<PUBLIC_URL>/public`, or `https://<host>` per host. */
  bases: readonly string[];
  /** Whether the dependencies could be read (not while the bucket check fails). */
  dependenciesKnown: boolean;
  notice?: string;
  error?: string;
}

const EMPTY_GRANT = (eco: Eco): Grant => ({ eco, package: "", versions: "*", transitive: false });

/** Where the grants form of a page saves: the API call and the page to return to. */
interface GrantsTarget {
  method: string;
  url: string;
  next: string;
}

function grantsForm(
  data: { ecosystems: readonly Eco[]; grants: readonly Grant[] },
  target: GrantsTarget,
): SafeHtml {
  const first = data.ecosystems[0] ?? "composer";
  const rows = data.grants.length > 0 ? data.grants : [EMPTY_GRANT(first)];
  // Back to the page itself after a save: never the URL of a refused form post or its notice.
  return markup`<form class="box" data-api-form="grants" data-api-method="${target.method}" data-api-url="${target.url}" data-api-next="${target.next}" data-grants-field="grants">
${grantsFieldset(rowEcosystems(data), rows, "read", "public-grants", false, { transitiveDefault: false, prefix: "" })}
<p class="error" role="alert" data-form-error hidden></p>
<div class="form-actions"><button type="submit">Save grants</button></div>
</form>`;
}

function entryPoints(ecosystems: readonly Eco[], base: string): SafeHtml {
  const rows = ecosystems.map(
    (eco) =>
      markup`<tr><th>${ECO_NAMES[eco]}</th><td><code>${publicEntryPoint(eco, base)}</code></td></tr>`,
  );
  return markup`<div class="box"><table class="kv"><tbody>${rows}</tbody></table></div>`;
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

function dependencies(data: RegistryPageData, action: string): SafeHtml {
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
      : `${plural(missing, "package")} the public versions depend on ${missing === 1 ? "is" : "are"} not public yet: anonymous installs fail when the resolver picks such a version. "Add to public" adds a dependency grant, listed under the package that needs it.`;
  return markup`<p class="hint">${lead}</p>
<div class="box table-box"><table class="credentials public-dependencies">
<thead><tr><th>Package</th><th>Required by</th><th>Constraints</th><th>Versions they admit</th><th>Anonymous access</th></tr></thead>
<tbody>${data.dependencies.map((dep) => dependencyRow(dep, action))}</tbody>
</table></div>`;
}

function settingsForm(repository: PublicRepository, href: string): SafeHtml {
  return markup`<section class="section" aria-labelledby="registry-settings">
<h2 id="registry-settings">Name and hosts</h2>
<form class="box form" data-api-form="repository" data-api-method="PATCH" data-api-url="${repositoryApi(repository.id)}" data-api-next="${href}">
<label for="registry-name">Name</label>
<input id="registry-name" name="name" type="text" required maxlength="60" value="${repository.name}">
<label for="registry-hosts">Hosts</label>
<input id="registry-hosts" name="hosts" type="text" required spellcheck="false" value="${repository.hosts.join(" ")}">
<p class="hint">Separated by spaces or commas; each must be a custom domain of this Worker in the Cloudflare dashboard.</p>
<p class="error" role="alert" data-form-error hidden></p>
<div class="form-actions"><button type="submit">Save name and hosts</button></div>
</form>
</section>`;
}

/**
 * `GET /admin/public/default` and `GET /admin/public/repositories/<id>`: one public registry,
 * with the same sections for both.
 */
export function publicRegistryPage(ctx: PageContext, data: RegistryPageData): string {
  const { repository } = data;
  const title = repository?.name ?? "Default";
  const href = repository === undefined ? DEFAULT_REGISTRY_HREF : repositoryHref(repository.id);
  const notice =
    data.notice === undefined ? "" : markup`<p class="notice" role="status">${data.notice}</p>`;
  const where =
    repository === undefined
      ? markup`on this registry's own host, under <code>/public</code>`
      : markup`on ${repository.hosts.length === 1 ? "a host" : `${repository.hosts.length} hosts`} of its own`;
  const state =
    data.grants.length === 0
      ? markup`Off: nothing is served ${where} until a grant is added.`
      : markup`On: ${plural(data.grants.length, "grant")} open packages to anyone ${where}.`;
  const target: GrantsTarget =
    repository === undefined
      ? { method: "PUT", url: "/api/v1/public-access", next: href }
      : { method: "PATCH", url: repositoryApi(repository.id), next: href };
  const rows = { ecosystems: data.ecosystems, grants: data.grants };
  const entries = data.bases.map((base) =>
    data.bases.length === 1
      ? entryPoints(data.ecosystems, base)
      : markup`<h3><code>${base}</code></h3>
${entryPoints(data.ecosystems, base)}`,
  );
  const danger =
    repository === undefined
      ? dangerZone({
          title: "Turn the default registry off",
          text: "Removes every grant of the default registry: nothing is served under /public any more, and its packages leave the lists of credentials with “Include public packages”. The other public registries stay.",
          method: "DELETE",
          url: "/api/v1/public-access",
          name: "default",
          button: "Turn off",
          next: REGISTRIES_HREF,
        })
      : dangerZone({
          title: "Delete this public registry",
          text: "Its hosts stop serving packages within about a minute; the packages themselves stay. Remove its custom domains from the Worker too.",
          method: "DELETE",
          url: repositoryApi(repository.id),
          name: repository.id,
          button: "Delete public registry",
          next: REGISTRIES_HREF,
        });
  return layout(
    ctx,
    `${title} · Public registries`,
    markup`<div class="catalog wide">
${breadcrumbs([{ label: "Public registries", href: REGISTRIES_HREF }, { label: title }])}
<h1>${title}</h1>
<p class="consumer-lead">${state}</p>
${notice}${errorMessage(data.error)}
${repository === undefined ? "" : settingsForm(repository, href)}
<section class="section" aria-labelledby="public-grants">
<h2 id="public-grants">Grants</h2>
<p class="hint">Like a credential's read grants, but for everyone. A grant opens no dependencies unless its transitive box is ticked: add the dependencies below one by one instead, so that nothing private is opened without being named.</p>
${grantsForm(rows, target)}
${grantTemplate(rowEcosystems(rows), false)}
</section>
<section class="section" aria-labelledby="public-entry">
<h2 id="public-entry">Entry points</h2>
<p class="hint">Anonymous clients configure these URLs without credentials; the package pages show the exact configuration to everyone. A consumer with a token keeps its private URLs and switches on "Include public packages" for its credential instead.</p>
${entries}
</section>
<section class="section" aria-labelledby="public-dependencies">
<h2 id="public-dependencies">Dependencies</h2>
${dependencies(data, repository === undefined ? ADD_PUBLIC_ACTION : `${href}/add`)}
</section>
${danger}
</div>`,
    { page: "public", section: "public", scripts: [GRANTS_SCRIPT] },
  );
}
