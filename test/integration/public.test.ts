import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import { PUBLIC_ACCESS_KEY, resetPublicCache } from "../../src/core/public";
import { publicEcoOf } from "../../src/native";
import { pomFor } from "../fixtures/maven/pom";
import { ORIGIN, call, credential, publishFiles, setPublicGrants, type ErrorBody } from "./helpers";

let admin: string;
let reader: string;

const bytes = (text: string) => new TextEncoder().encode(text);

function cargoLine(name: string, version: string): Record<string, unknown> {
  return { name, vers: version, deps: [], features: { default: [] } };
}

async function publishCargo(token: string, name: string, version: string): Promise<void> {
  const res = await publishFiles(
    token,
    { eco: "cargo", name, version, manifest: cargoLine(name, version) },
    [{ name: `${name}-${version}.crate`, bytes: bytes(`${name}@${version}`) }],
  );
  expect(res.status).toBe(201);
}

async function publishMaven(token: string, artifactId: string, version: string): Promise<void> {
  const res = await publishFiles(
    token,
    {
      eco: "maven",
      name: `com.acme:${artifactId}`,
      version,
      manifest: {
        groupId: "com.acme",
        artifactId,
        version,
        packaging: "jar",
        pom: pomFor("com.acme", artifactId, version),
        dependencies: [],
      },
    },
    [
      { name: `${artifactId}-${version}.pom`, bytes: bytes(`${artifactId}-${version}.pom`) },
      { name: `${artifactId}-${version}.jar`, bytes: bytes(`jar of ${artifactId}`) },
    ],
  );
  expect(res.status).toBe(201);
}

/** A request without credentials, or with the given `Authorization` header. */
function anonymous(path: string, authorization?: string, method = "GET"): Promise<Response> {
  const headers: Record<string, string> = {};
  if (authorization !== undefined) headers.authorization = authorization;
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, redirect: "manual" }),
  );
}

async function expectNotFound(res: Response, what: string): Promise<void> {
  expect(res.status, what).toBe(404);
  expect(res.headers.get("www-authenticate"), what).toBeNull();
  expect(res.headers.get("cache-control"), what).toBe("private, no-store");
}

beforeAll(async () => {
  admin = await credential("public-mode-admin", "admin");
  reader = await credential("public-mode-reader", "read", [
    { eco: "cargo", package: "acme-*", versions: "*" },
  ]);
  const ci = await credential("public-mode-ci", "publish", [
    { eco: "cargo", package: "acme-*", versions: "*" },
    { eco: "maven", package: "com.acme:*", versions: "*" },
  ]);
  await publishCargo(ci, "acme-open", "1.0.0");
  await publishCargo(ci, "acme-open", "2.0.0");
  await publishCargo(ci, "acme-secret", "1.0.0");
  await publishMaven(ci, "open", "1.0.0");
  await publishMaven(ci, "secret", "1.0.0");
  await setPublicGrants(admin, [
    { eco: "cargo", package: "acme-open", versions: "^1" },
    { eco: "maven", package: "com.acme:open" },
  ]);
});

describe("publicEcoOf", () => {
  it("names the ecosystem segment of a path under /public", () => {
    expect(publicEcoOf("/public/npm/@a%2fb")).toBe("npm");
    expect(publicEcoOf("/public/cargo")).toBe("cargo");
    expect(publicEcoOf("/public/")).toBe("");
    expect(publicEcoOf("/public")).toBeNull();
    expect(publicEcoOf("/publicity/npm")).toBeNull();
    expect(publicEcoOf("/npm/public")).toBeNull();
  });
});

describe("the /public entry point while public access is off", () => {
  it("answers 404 everywhere, whatever the credential", async () => {
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [] }));
    resetPublicCache();
    try {
      await expectNotFound(await anonymous("/public/cargo/index/config.json"), "config");
      await expectNotFound(
        await anonymous("/public/cargo/index/config.json", `Bearer ${admin}`),
        "admin token",
      );
    } finally {
      await setPublicGrants(admin, [
        { eco: "cargo", package: "acme-open", versions: "^1" },
        { eco: "maven", package: "com.acme:open" },
      ]);
    }
  });
});

describe("the /public entry point", () => {
  it("answers 404 outside the enabled ecosystems", async () => {
    for (const path of [
      "/public",
      "/public/",
      "/public/pip/x",
      "/public/cargo",
      "/public/api/v1/version",
    ]) {
      await expectNotFound(await anonymous(path), path);
    }
  });

  it("tells cargo that no token is needed, with URLs under /public", async () => {
    const res = await anonymous("/public/cargo/index/config.json");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      dl: `${ORIGIN}/public/cargo/dl/{crate}/{version}`,
      api: `${ORIGIN}/public/cargo`,
      "auth-required": false,
    });
    // The private index is unchanged.
    expect((await anonymous("/cargo/index/config.json")).status).toBe(401);
    const priv = await call("GET", "/cargo/index/config.json", { token: reader });
    expect(((await priv.json()) as Record<string, unknown>)["auth-required"]).toBe(true);
  });

  it("serves the public versions of a public crate only", async () => {
    const res = await anonymous("/public/cargo/index/ac/me/acme-open");
    expect(res.status).toBe(200);
    const lines = (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { vers: string });
    expect(lines.map((l) => l.vers)).toEqual(["1.0.0"]);
    await expectNotFound(await anonymous("/public/cargo/index/ac/me/acme-secret"), "secret");
    await expectNotFound(await anonymous("/public/cargo/index/ac/me/acme-none"), "missing");
  });

  it("redirects downloads of public versions and hides the rest", async () => {
    const ok = await anonymous("/public/cargo/dl/acme-open/1.0.0");
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toContain("acme-open-1.0.0.crate");
    await expectNotFound(await anonymous("/public/cargo/dl/acme-open/2.0.0"), "not public");
    await expectNotFound(await anonymous("/public/cargo/dl/acme-secret/1.0.0"), "secret");
  });

  it("never authenticates: a valid, invalid or publish token changes nothing", async () => {
    for (const authorization of [`Bearer ${admin}`, "Bearer nope:nope", "Basic Zm9vOmJhcg=="]) {
      const open = await anonymous("/public/cargo/index/ac/me/acme-open", authorization);
      expect(open.status, authorization).toBe(200);
      await expectNotFound(
        await anonymous("/public/cargo/index/ac/me/acme-secret", authorization),
        authorization,
      );
    }
  });

  it("serves Maven metadata and files of public artifacts", async () => {
    const meta = await anonymous("/public/maven/com/acme/open/maven-metadata.xml");
    expect(meta.status).toBe(200);
    expect(await meta.text()).toContain("<version>1.0.0</version>");
    const jar = await anonymous("/public/maven/com/acme/open/1.0.0/open-1.0.0.jar");
    expect(jar.status).toBe(302);
    await expectNotFound(
      await anonymous("/public/maven/com/acme/secret/maven-metadata.xml"),
      "secret metadata",
    );
    await expectNotFound(
      await anonymous("/public/maven/com/acme/secret/1.0.0/secret-1.0.0.jar"),
      "secret jar",
    );
    // The private repository still challenges.
    const challenged = await anonymous("/maven/com/acme/open/maven-metadata.xml");
    expect(challenged.status).toBe(401);
    expect(challenged.headers.get("www-authenticate")).toContain("Basic");
  });

  it("answers npm whoami with 404 and ping as usual", async () => {
    await expectNotFound(await anonymous("/public/npm/-/whoami"), "whoami");
    expect((await anonymous("/public/npm/-/ping")).status).toBe(200);
  });

  it("points the NuGet service index under /public", async () => {
    const res = await anonymous("/public/nuget/index.json");
    expect(res.status).toBe(200);
    const body = await res.json<{ resources: { "@id": string }[] }>();
    for (const resource of body.resources) {
      expect(resource["@id"].startsWith(`${ORIGIN}/public/nuget/`)).toBe(true);
    }
  });

  it("formats a Swift 404 as problem details without a challenge", async () => {
    const res = await anonymous("/public/swift/acme/secret");
    await expectNotFound(res, "swift");
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.headers.get("content-version")).toBe("1");
  });

  it("answers the bucket check like the native routes", async () => {
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      const res = await anonymous("/public/cargo/index/config.json");
      expect(res.status).toBe(503);
      expect((await res.json<ErrorBody>()).error).toBe("bucket_mismatch");
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
  });
});
