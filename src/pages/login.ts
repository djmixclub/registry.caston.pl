/**
 * The login page (`GET /` without a session), in the centred card: a pill switch between one
 * "token" field and "login / password" fields, and the "Sign in" button; a failed login shows
 * its error above the switch. The switch is two radios (`mode`) styled by CSS; `public/app.js`
 * shows only the chosen fields and disables the others, and without scripts both sets stay
 * visible (the server reads the fields of the chosen mode). The form posts to `/login` as
 * `application/x-www-form-urlencoded`.
 */

import type { PackageSummary } from "../core/packages";
import { ecoBadge, packageHref, plural } from "./catalog";
import { errorMessage, revealable, segmented } from "./components";
import { dependencyToggle } from "./consumer";
import { markup, type SafeHtml } from "./html";
import { centredLayout, type PageContext } from "./layout";

/** How the user signs in: with the login and password of a `login` secret, or a token. */
export type LoginMode = "token" | "password";

export interface LoginOptions {
  /** Shown after a failed login. */
  error?: string;
  /** The mode selected when the page is shown; default `token`. */
  mode?: LoginMode;
  /** The login to prefill in password mode (never the token or password). */
  login?: string;
  /** With public access on: the public packages, listed under the card for anyone. */
  publicPackages?: readonly PackageSummary[];
  /** List the public packages that are public only as dependencies too. */
  showDependencies?: boolean;
}

/** How many public packages the sign-in page lists at most. */
export const PUBLIC_LIST_LIMIT = 50;

/**
 * The public packages under the sign-in card (docs/spec.md, Public access): each with its
 * ecosystem, its latest public version and a link to its page, which anyone may open.
 */
export function publicPackagesList(
  all: readonly PackageSummary[],
  showDependencies = false,
): SafeHtml {
  // Packages made public as dependencies of others are listed on request only.
  const packages = showDependencies ? all : all.filter((p) => p.dependency !== true);
  const dependencies = all.length - all.filter((p) => p.dependency !== true).length;
  if (all.length === 0) return markup``;
  const shown = packages.slice(0, PUBLIC_LIST_LIMIT);
  const more = packages.length - shown.length;
  const rows = shown.map((p) => {
    // Highest first, as the package lists have them.
    const latest = p.versions[0];
    const version =
      latest === undefined
        ? ""
        : markup` <span class="public-version">${latest.version}${latest.yanked === true ? " (yanked)" : ""}</span>`;
    return markup`<li>${ecoBadge(p.eco)} <a href="${packageHref(p.eco, p.name)}">${p.name}</a>${version}</li>`;
  });
  return markup`<section class="public-packages" aria-labelledby="public-packages">
<h2 id="public-packages">Public packages</h2>
<p class="sub">${plural(packages.length, "package")} anyone may install without a token.</p>
<ul class="public-list">${rows}</ul>
${more > 0 ? markup`<p class="sub">And ${plural(more, "more package")}.</p>` : ""}
${dependencyToggle(dependencies, showDependencies, "/")}
</section>`;
}

/** The login page. */
export function loginPage(ctx: PageContext, options: LoginOptions = {}): string {
  const mode = options.mode ?? "password";
  const modes = [
    { value: "password", label: "Login & password" },
    { value: "token", label: "Token" },
  ];
  return centredLayout(
    ctx,
    "Sign in",
    markup`<h1>Sign in</h1>
<p class="sub">Use a credential issued by an administrator.</p>
${errorMessage(options.error)}
<form method="post" action="/login" class="login" data-login>
${segmented("mode", "Sign in with", modes, mode)}
<div class="pane" data-login-mode="password">
<label for="login">Login</label>
<input id="login" name="login" type="text" autocomplete="username" spellcheck="false" placeholder="project" value="${options.login ?? ""}">
<label for="password">Password</label>
${revealable(markup`<input id="password" name="password" type="password" autocomplete="current-password" spellcheck="false">`, "password")}
</div>
<div class="pane" data-login-mode="token">
<label for="token">Token</label>
${revealable(markup`<input id="token" name="token" type="password" class="mono" autocomplete="current-password" spellcheck="false" placeholder="project:secret">`, "token")}
</div>
<button type="submit" class="block">Sign in</button>
</form>`,
    {
      page: "login",
      ...(options.publicPackages === undefined
        ? {}
        : { after: publicPackagesList(options.publicPackages, options.showDependencies) }),
    },
  );
}

/** What the one-time code page of the panel login shows. */
export interface LoginCodeOptions {
  error?: string;
  /** The project whose password was right. */
  project: string;
}

/**
 * The second step of the panel login (`GET /login/code`): the password was right and the
 * login has a one-time code. The password is not carried over; the step is bound to a
 * short-lived cookie.
 */
export function loginCodePage(ctx: PageContext, options: LoginCodeOptions): string {
  return centredLayout(
    ctx,
    "One-time code",
    markup`<h1>One-time code</h1>
<p class="sub">Enter the code from your authenticator app to sign in as <strong>${options.project}</strong>.</p>
${errorMessage(options.error)}
<form method="post" action="/login/code" class="login">
<label for="code">One-time code</label>
<input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="8" spellcheck="false" required autofocus>
<button type="submit" class="block">Verify</button>
</form>
<div class="card-foot"><a href="/">Start over</a></div>`,
    { page: "login-code" },
  );
}
