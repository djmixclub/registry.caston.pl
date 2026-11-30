import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import { PUBLIC_ACCESS_KEY, resetPublicCache } from "../../src/core/public";
import { ORIGIN, credential, publishComposer, setPublicGrants } from "./helpers";

let admin: string;

const GRANTS = [{ eco: "composer", package: "acme/open", versions: "^1" }];

/** A browser request without a session. */
function visit(path: string): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual" }));
}

async function expectSignIn(path: string): Promise<void> {
  const res = await visit(path);
  expect(res.status, path).toBe(303);
  expect(res.headers.get("location"), path).toBe("/");
}

beforeAll(async () => {
  admin = await credential("pages-admin", "admin");
  const ci = await credential("pages-ci", "publish", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  for (const [name, version] of [
    ["acme/open", "1.0.0"],
    ["acme/open", "2.0.0"],
    ["acme/secret", "1.0.0"],
  ] as const) {
    expect((await publishComposer(ci, name, version)).status).toBe(201);
  }
  await setPublicGrants(admin, GRANTS);
});

describe("the public package pages", () => {
  it("lists the public packages on the sign-in page", async () => {
    const res = await visit("/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in");
    expect(html).toContain('<a href="/packages/composer/acme%2Fopen">acme/open</a>');
    expect(html).toContain('<span class="public-version">1.0.0</span>');
    expect(html).not.toContain("acme/secret");
  });

  it("shows a public package to anyone, with configuration for /public and no token", async () => {
    const res = await visit("/packages/composer/acme%2Fopen");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`composer config repositories.sreg composer ${ORIGIN}/public/composer`);
    expect(html).not.toContain("&lt;token&gt;");
    expect(html).not.toContain("2.0.0");
    expect(html).toContain('<a class="signed-in" href="/">Sign in</a>');
    expect(html).not.toContain("Yank");
  });

  it("shows public versions and downloads them", async () => {
    expect((await visit("/packages/composer/acme%2Fopen/1.0.0")).status).toBe(200);
    const file = await visit("/packages/composer/acme%2Fopen/1.0.0/files/acme-open-1.0.0.zip");
    expect(file.status).toBe(302);
    expect(file.headers.get("location")).toContain("X-Amz-Signature");
  });

  it("asks to sign in for everything else, whether it exists or not", async () => {
    await expectSignIn("/packages/composer/acme%2Fsecret");
    await expectSignIn("/packages/composer/acme%2Fnone");
    await expectSignIn("/packages/composer/acme%2Fopen/2.0.0");
    await expectSignIn("/packages/composer/acme%2Fopen/2.0.0/files/acme-open-2.0.0.zip");
    await expectSignIn("/packages/composer/acme%2Fsecret/1.0.0/files/acme-secret-1.0.0.zip");
    await expectSignIn("/admin/public");
  });

  it("is gone while public access is off", async () => {
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [] }));
    resetPublicCache();
    try {
      const home = await (await visit("/")).text();
      expect(home).not.toContain("public-packages");
      await expectSignIn("/packages/composer/acme%2Fopen");
    } finally {
      await setPublicGrants(admin, GRANTS);
    }
  });

  it("offers only the sign-in while the bucket is not the installation's own", async () => {
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      const home = await (await visit("/")).text();
      expect(home).not.toContain("public-packages");
      await expectSignIn("/packages/composer/acme%2Fopen");
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
  });
});
