import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/errors";
import {
  PUBLIC_ACCESS_KEY,
  PUBLIC_PROJECT,
  normalizePublicGrants,
  parsePublicAccessBody,
  publicIdentity,
  readPublicGrants,
  validatePublicGrant,
  validatePublicGrants,
  writePublicGrants,
} from "../../src/core/public";
import { SLUG_RE } from "../../src/core/auth";

function refused(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe("invalid_request");
    return (err as ValidationError).message;
  }
  throw new Error("expected a ValidationError");
}

describe("public grant validation", () => {
  it("defaults transitive to false, unlike a credential grant", () => {
    expect(validatePublicGrant({ eco: "npm", package: "@acme/sdk" })).toEqual({
      eco: "npm",
      package: "@acme/sdk",
      versions: "*",
      transitive: false,
    });
  });

  it("keeps an explicit transitive", () => {
    expect(
      validatePublicGrant({ eco: "cargo", package: "acme-*", versions: "^1", transitive: true }),
    ).toEqual({ eco: "cargo", package: "acme-*", versions: "^1", transitive: true });
  });

  it("rejects what credential grants reject", () => {
    refused(() => validatePublicGrant({ eco: "pip", package: "x" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "a*b" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "x", versions: "not a range" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "x", transitive: "yes" }));
    refused(() => validatePublicGrant("npm:x"));
    expect(refused(() => validatePublicGrants({}))).toContain("array");
  });
});

describe("stored public grants", () => {
  it("reads a missing or unreadable value as no grants", async () => {
    await env.AUTH.delete(PUBLIC_ACCESS_KEY);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([]);
    await env.AUTH.put(PUBLIC_ACCESS_KEY, "{not json");
    expect(await readPublicGrants(env, { fresh: true })).toEqual([]);
  });

  it("drops invalid entries and reads an absent transitive as false", () => {
    expect(
      normalizePublicGrants({
        grants: [
          { eco: "composer", package: "acme/sdk", versions: "*" },
          { eco: "nope", package: "x" },
          { eco: "npm", package: "@acme/*", versions: "*", transitive: true },
        ],
      }),
    ).toEqual([
      { eco: "composer", package: "acme/sdk", versions: "*", transitive: false },
      { eco: "npm", package: "@acme/*", versions: "*", transitive: true },
    ]);
    expect(normalizePublicGrants(null)).toEqual([]);
    expect(normalizePublicGrants({ grants: "x" })).toEqual([]);
  });

  it("writes transitive explicitly and serves the write from the isolate cache", async () => {
    await writePublicGrants(env, [{ eco: "generic", package: "acme/tool", versions: "*" }]);
    const stored = await env.AUTH.get(PUBLIC_ACCESS_KEY, "json");
    expect(stored).toEqual({
      grants: [{ eco: "generic", package: "acme/tool", versions: "*", transitive: false }],
    });
    // A change made elsewhere shows only once the cached copy expires (or when read fresh).
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [] }));
    expect(await readPublicGrants(env)).toHaveLength(1);
    expect(await readPublicGrants(env, { now: Date.now() + 61_000 })).toEqual([]);
  });
});

describe("the anonymous identity", () => {
  it("reads with the public grants under a project no credential can have", () => {
    const grants = [
      { eco: "npm" as const, package: "@acme/sdk", versions: "*", transitive: false },
    ];
    const identity = publicIdentity(grants);
    expect(identity.roles).toEqual(["read"]);
    expect(identity.grants.read).toEqual(grants);
    expect(identity.grants.publish).toEqual([]);
    expect(identity.project).toBe(PUBLIC_PROJECT);
    expect(SLUG_RE.test(PUBLIC_PROJECT)).toBe(false);
  });
});

describe("the PUT body", () => {
  it("requires grants, ignores dependencies and refuses other fields", () => {
    expect(
      parsePublicAccessBody({ grants: [{ eco: "npm", package: "x" }], dependencies: [{}] }),
    ).toEqual([{ eco: "npm", package: "x", versions: "*", transitive: false }]);
    expect(refused(() => parsePublicAccessBody({}))).toContain("required");
    expect(refused(() => parsePublicAccessBody({ grants: [], extra: 1 }))).toContain("extra");
  });
});
