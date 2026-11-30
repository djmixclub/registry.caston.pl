import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../../src/core/auth";
import { call, credential, publishFiles, setPublicGrants } from "./helpers";

let admin: string;
let open: string;
let closed: string;
let ci: string;

const bytes = (text: string) => new TextEncoder().encode(text);

async function publishCargo(name: string, version: string): Promise<void> {
  const res = await publishFiles(
    ci,
    {
      eco: "cargo",
      name,
      version,
      manifest: { name, vers: version, deps: [], features: { default: [] } },
    },
    [{ name: `${name}-${version}.crate`, bytes: bytes(`${name}@${version}`) }],
  );
  expect(res.status).toBe(201);
}

/** A read credential created through the API, with or without include_public. */
async function reader(project: string, includePublic: boolean): Promise<string> {
  const res = await call("POST", "/api/v1/credentials", {
    token: admin,
    body: {
      project,
      roles: ["read"],
      read_grants: [{ eco: "cargo", package: "acme-own", versions: "*" }],
      include_public: includePublic,
    },
  });
  expect(res.status).toBe(201);
  return (await res.json<{ token: string }>()).token;
}

beforeAll(async () => {
  admin = await credential("incl-admin", "admin");
  ci = await credential("incl-ci", "publish", [{ eco: "cargo", package: "acme-*", versions: "*" }]);
  await publishCargo("acme-own", "1.0.0");
  await publishCargo("acme-open", "1.0.0");
  await publishCargo("acme-secret", "1.0.0");
  await setPublicGrants(admin, [{ eco: "cargo", package: "acme-open" }]);
  open = await reader("incl-open", true);
  closed = await reader("incl-closed", false);
});

describe("a read credential with include_public", () => {
  it("reads the public packages on the private routes too", async () => {
    expect((await call("GET", "/cargo/index/ac/me/acme-open", { token: open })).status).toBe(200);
    expect((await call("GET", "/cargo/dl/acme-open/1.0.0", { token: open })).status).toBe(302);
    expect((await call("GET", "/cargo/index/ac/me/acme-own", { token: open })).status).toBe(200);
    expect((await call("GET", "/cargo/index/ac/me/acme-secret", { token: open })).status).toBe(404);
  });

  it("lists them as its own packages in the API", async () => {
    const res = await call("GET", "/api/v1/packages", { token: open });
    const names = (await res.json<{ packages: { name: string }[] }>()).packages.map((p) => p.name);
    expect(names).toEqual(["acme-open", "acme-own"]);
    const one = await call("GET", "/api/v1/packages/cargo/acme-open", { token: open });
    expect(one.status).toBe(200);
  });

  it("shows them in the panel: the home list, the package page and downloads", async () => {
    const cookie = `sreg_session=${await createSession(env, "incl-open")}`;
    const home = await call("GET", "/", { headers: { cookie } });
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain("acme-open");
    expect(html).not.toContain("acme-secret");
    const page = await call("GET", "/packages/cargo/acme-open", { headers: { cookie } });
    expect(page.status).toBe(200);
    const file = await call("GET", "/packages/cargo/acme-open/1.0.0/files/acme-open-1.0.0.crate", {
      headers: { cookie },
    });
    expect(file.status).toBe(302);
  });

  it("reports the flag in whoami but only its own grants", async () => {
    const res = await call("GET", "/api/v1/whoami", { token: open });
    const body = await res.json<{ include_public: boolean; access: { read: unknown[] } }>();
    expect(body.include_public).toBe(true);
    expect(body.access.read).toEqual([
      { eco: "cargo", package: "acme-own", versions: "*", transitive: true },
    ]);
  });

  it("stops reading them once the flag is off", async () => {
    const res = await call("PATCH", "/api/v1/credentials/incl-open", {
      token: admin,
      body: { include_public: false },
    });
    expect(res.status).toBe(200);
    expect((await res.json<{ include_public: boolean }>()).include_public).toBe(false);
    expect((await call("GET", "/cargo/index/ac/me/acme-open", { token: open })).status).toBe(404);
    await call("PATCH", "/api/v1/credentials/incl-open", {
      token: admin,
      body: { include_public: true },
    });
  });
});

describe("a read credential without include_public", () => {
  it("sees only its own grants", async () => {
    expect((await call("GET", "/cargo/index/ac/me/acme-open", { token: closed })).status).toBe(404);
    const res = await call("GET", "/api/v1/packages", { token: closed });
    const names = (await res.json<{ packages: { name: string }[] }>()).packages.map((p) => p.name);
    expect(names).toEqual(["acme-own"]);
    const who = await call("GET", "/api/v1/whoami", { token: closed });
    expect((await who.json<{ include_public: boolean }>()).include_public).toBe(false);
  });
});
