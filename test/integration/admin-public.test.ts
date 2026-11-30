import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../../src/core/auth";
import { readPublicGrants, writePublicGrants } from "../../src/core/public";
import { ORIGIN, call, credential, publishComposer } from "./helpers";

let adminCookie: string;
let readerCookie: string;

/** A form post of the panel, as a browser sends it from `origin`. */
function fetchForm(cookie: string, fields: Record<string, string>, origin: string) {
  return exports.default.fetch(
    new Request(`${ORIGIN}/admin/public/add`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual",
    }),
  );
}

beforeAll(async () => {
  await credential("adm-public-root", "admin");
  await credential("adm-public-reader", "read", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  const ci = await credential("adm-public-ci", "publish", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  for (const [name, version, require] of [
    ["acme/app", "1.0.0", { "acme/core": "^1.0" }],
    ["acme/core", "1.0.0", {}],
  ] as const) {
    const res = await publishComposer(ci, name, version, `${name}@${version}`, { require });
    expect(res.status).toBe(201);
  }
  adminCookie = `sreg_session=${await createSession(env, "adm-public-root")}`;
  readerCookie = `sreg_session=${await createSession(env, "adm-public-reader")}`;
});

describe("/admin/public", () => {
  it("is for admins only", async () => {
    expect((await call("GET", "/admin/public")).status).toBe(303);
    expect((await call("GET", "/admin/public", { headers: { cookie: readerCookie } })).status).toBe(
      403,
    );
  });

  it("shows the grants, the entry points and what the public versions depend on", async () => {
    await writePublicGrants(env, [
      { eco: "composer", package: "acme/app", versions: "*", transitive: false },
    ]);
    const res = await call("GET", "/admin/public", { headers: { cookie: adminCookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Public access is on: 1 grant");
    expect(html).toContain(`<code>${ORIGIN}/public/composer</code>`);
    expect(html).toContain('<input type="hidden" name="package" value="acme/core">');
    expect(html).toContain('<input type="hidden" name="versions" value="^1.0">');
  });

  it("adds a dependency with Add to public, once", async () => {
    await writePublicGrants(env, [
      { eco: "composer", package: "acme/app", versions: "*", transitive: false },
    ]);
    const fields = { eco: "composer", package: "acme/core", versions: "^1.0" };
    const first = await fetchForm(adminCookie, fields, ORIGIN);
    expect(first.status).toBe(303);
    expect(first.headers.get("location")).toBe("/admin/public?notice=added#public-dependencies");
    const again = await fetchForm(adminCookie, fields, ORIGIN);
    expect(again.headers.get("location")).toBe("/admin/public?notice=present#public-dependencies");
    expect(await readPublicGrants(env, { fresh: true })).toEqual([
      { eco: "composer", package: "acme/app", versions: "*", transitive: false },
      { eco: "composer", package: "acme/core", versions: "^1.0", transitive: false },
    ]);
    const page = await call("GET", "/admin/public?notice=added", {
      headers: { cookie: adminCookie },
    });
    const html = await page.text();
    expect(html).toContain("Public grant added.");
    expect(html).not.toContain('<input type="hidden" name="package" value="acme/core">');
  });

  it("refuses an invalid grant with the reason and cross-site posts", async () => {
    const bad = await fetchForm(
      adminCookie,
      { eco: "composer", package: "acme/core", versions: "not a range" },
      ORIGIN,
    );
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("not a valid composer version constraint");
    const cross = await fetchForm(
      adminCookie,
      { eco: "composer", package: "acme/core", versions: "*" },
      "https://evil.example",
    );
    expect(cross.status).toBe(403);
  });
});
