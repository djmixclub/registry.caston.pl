/**
 * The landing page of a public repository's host (`GET /` on it; docs/spec.md, "Public
 * repositories"): the repository's name and the packages anyone may install from it, each
 * linking to its page with the configuration for this host. There is nothing to sign in to.
 */

import type { PackageSummary } from "../core/packages";
import { ecoBadge, packageHref, plural } from "./catalog";
import { dependencyToggle } from "./consumer";
import { markup } from "./html";
import { layout, type PageContext } from "./layout";

/** `GET /` of a public repository's host. */
export function publicSitePage(
  ctx: PageContext,
  all: readonly PackageSummary[],
  showDependencies = false,
): string {
  const name = ctx.site ?? ctx.host;
  const packages = showDependencies ? all : all.filter((p) => p.dependency !== true);
  const dependencies = all.length - all.filter((p) => p.dependency !== true).length;
  const rows = packages.map((p) => {
    const latest = p.versions[0];
    const version =
      latest === undefined
        ? ""
        : markup` <span class="public-version">${latest.version}${latest.yanked === true ? " (yanked)" : ""}</span>`;
    return markup`<li>${ecoBadge(p.eco)} <a href="${packageHref(p.eco, p.name)}">${p.name}</a>${version}</li>`;
  });
  const lead =
    packages.length === 0
      ? "No package is public here yet."
      : `${plural(packages.length, "package")} anyone may install without a token. Open a package for the configuration of its package manager.`;
  return layout(
    ctx,
    name,
    markup`<div class="catalog">
<h1>${name}</h1>
<p class="consumer-lead">${lead}</p>
${packages.length === 0 ? "" : markup`<ul class="public-list">${rows}</ul>`}
${dependencyToggle(dependencies, showDependencies, "/")}
</div>`,
    { page: "site" },
  );
}
