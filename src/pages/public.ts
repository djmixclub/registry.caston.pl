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

/** The grants column of the list: how many, or "off" without any. */
function grantsCell(grants: number): SafeHtml {
  return grants === 0 ? markup`<span class="badge">off</span>` : markup`${plural(grants, "grant")}`;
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
<td><a href="${DEFAULT_REGISTRY_HREF}">Default</a></td>
<td><code>${defaultRegistry.base}</code></td>
<td>${grantsCell(defaultRegistry.grants)}</td>
</tr>`,
    ...data.repositories.map(
      (r) => markup`<tr>
<td><a href="${repositoryHref(r.id)}">${r.name}</a></td>
<td>${r.hosts.map((h, i) => markup`${i === 0 ? "" : " "}<code>https://${h}</code>`)}</td>
<td>${grantsCell(r.grants.length)}</td>
</tr>`,
    ),
  ];
  return layout(
    ctx,
    "Public registries",
    markup`<div class="catalog wide">
<h1>Public registries</h1>
<p class="consumer-lead">Each serves the packages its grants open to anyone, without a token: the default one under <code>/public</code> on this host, the others on hosts of their own.</p>
${notice}
${addRegistryForm(data)}
<div class="box table-box"><table class="credentials public-registries">
<thead><tr><th>Registry</th><th>Address</th><th>Grants</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</div>`,
    { page: "public", section: "public" },
  );
}

// ---------------------------------------------------------------------------------------------
// One registry
// ---------------------------------------------------------------------------------------------

/** The tabs of a registry's page (`?tab=`); `settings` only for a repository. */
export const REGISTRY_TABS = ["grants", "entry", "settings", "danger"] as const;

export type RegistryTab = (typeof REGISTRY_TABS)[number];

const REGISTRY_TAB_TITLES: Readonly<Record<RegistryTab, string>> = {
  grants: "Grants",
  entry: "Entry points",
  settings: "Settings",
  danger: "Danger zone",
};

/** The tab named by `?tab=`; the grants for anything else. */
export function registryTab(value: string | null): RegistryTab {
  return REGISTRY_TABS.find((tab) => tab === value) ?? "grants";
}

export interface RegistryPageData {
  /** The repository shown, or none for the default registry. */
  repository?: PublicRepository;
  /** The tab shown; default `grants`. */
  tab?: RegistryTab;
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

/**
 * The entry points of the first base, once; the other hosts of a repository serve the same,
 * so they are only named.
 */
function entryPoints(ecosystems: readonly Eco[], bases: readonly string[]): SafeHtml {
  const [base = "", ...others] = bases;
  const rows = ecosystems.map(
    (eco) =>
      markup`<tr><th>${ECO_NAMES[eco]}</th><td><code>${publicEntryPoint(eco, base)}</code></td></tr>`,
  );
  const also =
    others.length === 0
      ? ""
      : markup`<p class="hint">Also served on ${others.map((o, i) => markup`${i === 0 ? "" : ", "}<code>${o}</code>`)}.</p>`;
  return markup`<p class="hint">Anonymous clients configure these URLs without credentials; each package page shows the exact configuration.</p>
<div class="box"><table class="kv"><tbody>${rows}</tbody></table></div>
${also}`;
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

/** What the public versions depend on, under the grants; nothing when there is nothing. */
function dependencies(data: RegistryPageData, action: string): SafeHtml {
  if (!data.dependenciesKnown) {
    return markup`<section class="section" aria-labelledby="public-dependencies">
<h2 id="public-dependencies">Dependencies</h2>
<div class="box"><p class="hint">The dependencies cannot be read while the R2 bucket is not the installation's own.</p></div>
</section>`;
  }
  if (data.dependencies.length === 0) return markup``;
  const missing = data.dependencies.filter((d) => d.missing.length > 0).length;
  const lead =
    missing === 0
      ? "Every version the public versions depend on is public too."
      : `${plural(missing, "package")} the public versions depend on ${missing === 1 ? "is" : "are"} not public yet, so anonymous installs can fail. Grants open no dependencies unless "transitive" is ticked: "Add to public" opens one dependency at a time, as a dependency grant.`;
  return markup`<section class="section" aria-labelledby="public-dependencies">
<h2 id="public-dependencies">Dependencies</h2>
<p class="hint">${lead}</p>
<div class="box table-box"><table class="credentials public-dependencies">
<thead><tr><th>Package</th><th>Required by</th><th>Constraints</th><th>Versions they admit</th><th>Anonymous access</th></tr></thead>
<tbody>${data.dependencies.map((dep) => dependencyRow(dep, action))}</tbody>
</table></div>
</section>`;
}

function settingsForm(repository: PublicRepository, href: string): SafeHtml {
  return markup`<section class="section" aria-label="Settings">
<form class="box form" data-api-form="repository" data-api-method="PATCH" data-api-url="${repositoryApi(repository.id)}" data-api-next="${href}?tab=settings">
<label for="registry-name">Name</label>
<input id="registry-name" name="name" type="text" required maxlength="60" value="${repository.name}">
<label for="registry-hosts">Hosts</label>
<input id="registry-hosts" name="hosts" type="text" required spellcheck="false" value="${repository.hosts.join(" ")}">
<p class="hint">Separated by spaces or commas; each must be a custom domain of this Worker in the Cloudflare dashboard.</p>
<p class="error" role="alert" data-form-error hidden></p>
<div class="form-actions"><button type="submit">Save</button></div>
</form>
</section>`;
}

/** The tab bar of a registry's page: plain links, the current one marked. */
function registryTabBar(
  tabs: readonly RegistryTab[],
  href: string,
  current: RegistryTab,
  grants: number,
): SafeHtml {
  const links = tabs.map((tab) => {
    const count = tab === "grants" ? markup` <span class="tab-count">${grants}</span>` : "";
    return markup`<a href="${href}?tab=${tab}"${tab === current ? markup` aria-current="page"` : ""}>${REGISTRY_TAB_TITLES[tab]}${count}</a>`;
  });
  return markup`<nav class="tabs" aria-label="Public registry">${links}</nav>`;
}

/**
 * `GET /admin/public/default` and `GET /admin/public/repositories/<id>`: one public registry in
 * tabs (`?tab=`): Grants (with the dependency review), Entry points, Settings (a repository's
 * name and hosts) and Danger zone (not for the default registry while it is off).
 */
export function publicRegistryPage(ctx: PageContext, data: RegistryPageData): string {
  const { repository } = data;
  const title = repository?.name ?? "Default";
  const href = repository === undefined ? DEFAULT_REGISTRY_HREF : repositoryHref(repository.id);
  const off = data.grants.length === 0;
  const tabs = REGISTRY_TABS.filter(
    (tab) =>
      (tab !== "settings" || repository !== undefined) &&
      (tab !== "danger" || repository !== undefined || !off),
  );
  const requested = data.tab ?? "grants";
  const tab = tabs.includes(requested) ? requested : "grants";
  const notice =
    data.notice === undefined ? "" : markup`<p class="notice" role="status">${data.notice}</p>`;
  const target: GrantsTarget =
    repository === undefined
      ? { method: "PUT", url: "/api/v1/public-access", next: href }
      : { method: "PATCH", url: repositoryApi(repository.id), next: href };
  const rows = { ecosystems: data.ecosystems, grants: data.grants };
  let body: SafeHtml;
  switch (tab) {
    case "grants":
      body = markup`${off ? markup`<p class="hint">Off until a grant is added.</p>` : ""}
${grantsForm(rows, target)}
${grantTemplate(rowEcosystems(rows), false)}
${dependencies(data, repository === undefined ? ADD_PUBLIC_ACTION : `${href}/add`)}`;
      break;
    case "entry":
      body = entryPoints(data.ecosystems, data.bases);
      break;
    case "settings":
      body = repository === undefined ? markup`` : settingsForm(repository, href);
      break;
    case "danger":
      body =
        repository === undefined
          ? dangerZone({
              title: "Remove all grants",
              text: "Turns the default registry off: nothing is served under /public any more, and its packages leave the lists of credentials with “Include public packages” unless another public registry opens them. The other public registries stay.",
              method: "DELETE",
              url: "/api/v1/public-access",
              name: "default",
              button: "Turn off",
              next: `${REGISTRIES_HREF}?notice=off`,
            })
          : dangerZone({
              title: "Delete this public registry",
              text: "Its hosts stop serving packages within about a minute; the packages themselves stay. Remove its custom domains from the Worker too.",
              method: "DELETE",
              url: repositoryApi(repository.id),
              name: repository.id,
              button: "Delete public registry",
              next: `${REGISTRIES_HREF}?notice=deleted`,
            });
      break;
  }
  return layout(
    ctx,
    `${title} · ${REGISTRY_TAB_TITLES[tab]}`,
    markup`<div class="catalog wide">
${breadcrumbs([{ label: "Public registries", href: REGISTRIES_HREF }, { label: title }])}
<header class="pkg-header credential-header">
<h1>${title} ${stateBadge(data.grants.length)}</h1>
</header>
${registryTabBar(tabs, href, tab, data.grants.length)}
<div class="tab-panel">
${notice}${errorMessage(data.error)}
${body}
</div>
</div>`,
    { page: "public", section: "public", scripts: tab === "grants" ? [GRANTS_SCRIPT] : [] },
  );
}
