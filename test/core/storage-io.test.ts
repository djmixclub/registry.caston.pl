import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Manifest } from "../../src/adapters/types";
import { manifestKey, readManifest, writeManifest } from "../../src/core/storage";

let counter = 0;
const unique = () => `acme/storageio${(counter += 1)}`;

function manifestOf(name: string, version: string): Manifest {
  return {
    eco: "composer",
    name,
    version,
    files: [{ name: "a.zip", size: 3, sha256: "a".repeat(64), role: "archive" }],
    published: "2026-10-01T00:00:00Z",
    publishedBy: "ci-acme",
    yanked: false,
    native: { name },
  };
}

describe("readManifest", () => {
  it("throws when the body cannot be read", async () => {
    const name = unique();
    await writeManifest(env, manifestOf(name, "1.0.0"));
    const key = manifestKey("composer", name, "1.0.0");
    const broken = {
      ...env,
      R2_BUCKET: new Proxy(env.R2_BUCKET, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (typeof value !== "function") return value;
          const call = (value as (...a: unknown[]) => unknown).bind(target);
          if (prop !== "get") return call;
          return async (k: string, ...rest: unknown[]) => {
            const object = (await call(k, ...rest)) as R2ObjectBody | null;
            if (object === null || k !== key) return object;
            return new Proxy(object, {
              get(o, p) {
                if (p === "text") return () => Promise.reject(new Error("body lost"));
                const v = Reflect.get(o, p, o) as unknown;
                return typeof v === "function" ? (v as () => unknown).bind(o) : v;
              },
            });
          };
        },
      }),
    };
    await expect(readManifest(broken, "composer", name, "1.0.0")).rejects.toThrow("body lost");
  });

  it("returns null for a body that is not JSON", async () => {
    const name = unique();
    await env.R2_BUCKET.put(manifestKey("composer", name, "1.0.0"), "not json{");
    expect(await readManifest(env, "composer", name, "1.0.0")).toBeNull();
  });
});
