import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../../src/core/auth";
import { call, credential, publishComposer, setPublicGrants } from "./helpers";

let admin: string;
let reader: string;
let readerCookie: string;

interface Listed {
  name: string;
  dependency?: boolean;
  dependencies?: { name: string; versions: string[] }[];
}

beforeAll(async () => {
  admin = await credential("deps-admin", "admin");
  const ci = await credential("deps-ci", "publish", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  expect((await publishComposer(ci, "acme/core", "1.0.0")).status).toBe(201);
  expect((await publishComposer(ci, "acme/core", "2.0.0")).status).toBe(201);
  const app = await publishComposer(ci, "acme/app", "1.0.0", "app", {
    require: { "acme/core": "^1.0" },
  });
  expect(app.status).toBe(201);
  // acme/top -> acme/hidden (private) -> acme/leaf: nothing is learnt through acme/hidden.
  expect((await publishComposer(ci, "acme/leaf", "1.0.0")).status).toBe(201);
  const hidden = await publishComposer(ci, "acme/hidden", "1.0.0", "hidden", {
    require: { "acme/leaf": "^1.0" },
  });
  expect(hidden.status).toBe(201);
  const top = await publishComposer(ci, "acme/top", "1.0.0", "top", {
    require: { "acme/hidden": "^1.0" },
  });
  expect(top.status).toBe(201);
  reader = await credential("deps-reader", "read", [
    { eco: "composer", package: "acme/app", versions: "*", transitive: false },
    { eco: "composer", package: "acme/core", versions: "*", transitive: false, dependency: true },
    { eco: "composer", package: "acme/top", versions: "*", transitive: false },
    { eco: "composer", package: "acme/leaf", versions: "*", transitive: false, dependency: true },
  ]);
  readerCookie = `sreg_session=${await createSession(env, "deps-reader")}`;
  await setPublicGrants(admin, [
    { eco: "composer", package: "acme/app" },
    { eco: "composer", package: "acme/core", versions: "^1.0", dependency: true },
  ]);
});

describe("a credential's dependency grants", () => {
  it("open the package and list it as a dependency of what needs it", async () => {
    const res = await call("GET", "/api/v1/packages", { token: reader });
    const packages = (await res.json<{ packages: Listed[] }>()).packages;
    const core = packages.find((p) => p.name === "acme/core");
    const app = packages.find((p) => p.name === "acme/app");
    expect(core?.dependency).toBe(true);
    expect(app?.dependency).toBeUndefined();
    expect(app?.dependencies).toEqual([
      { name: "acme/core", constraints: ["^1.0"], versions: ["1.0.0"] },
    ]);
    expect((await call("GET", "/composer/p2/acme/core.json", { token: reader })).status).toBe(200);
  });

  it("are hidden from the panel's list until asked for", async () => {
    const home = await (await call("GET", "/", { headers: { cookie: readerCookie } })).text();
    expect(home).toContain(">acme/app<");
    expect(home).not.toContain(">acme/core<");
    expect(home).toContain('href="/?dependencies=1"');
    const all = await (
      await call("GET", "/?dependencies=1", { headers: { cookie: readerCookie } })
    ).text();
    expect(all).toContain(">acme/core<");
    expect(all).toMatch(/acme\/core<\/span> <span class="badge"[^>]*>dependency/);
    const page = await (
      await call("GET", "/packages/composer/acme%2Fapp", { headers: { cookie: readerCookie } })
    ).text();
    expect(page).toContain("acme/core");
  });
});

describe("public dependency grants", () => {
  it("are left out of the public list, and listed under the public package", async () => {
    const home = await (await call("GET", "/")).text();
    expect(home).toContain(">acme/app<");
    expect(home).not.toContain(">acme/core<");
    expect(home).toContain("granted only as a dependency");
    const page = await (await call("GET", "/packages/composer/acme%2Fapp")).text();
    expect(page).toContain('href="/packages/composer/acme%2Fcore"');
    expect((await call("GET", "/packages/composer/acme%2Fcore")).status).toBe(200);
  });
});

describe("the dependencies of a package", () => {
  it("never go through a package the caller cannot read", async () => {
    const res = await call("GET", "/api/v1/packages/composer/acme%2Ftop", { token: reader });
    const top = await res.json<Listed>();
    expect(top.dependencies).toEqual([]);
  });

  it("are not marked for an admin", async () => {
    const res = await call("GET", "/api/v1/packages", { token: admin });
    const packages = (await res.json<{ packages: Listed[] }>()).packages;
    expect(packages.every((p) => p.dependency === undefined)).toBe(true);
  });
});
