import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { commit, init } from "../../src/core/publish";
import { repairPackages } from "../../src/core/settle";
import {
  encodePackageName,
  manifestKey,
  readIndex,
  readManifest,
  readStagingResult,
  stagingKey,
} from "../../src/core/storage";
import { identityOf } from "../records";

const NOW = new Date("2026-10-28T10:12:00Z");
const T1 = new Date("2026-11-01T10:00:00Z");
const BASE = "https://packages.example.com";

let counter = 0;
const unique = () => `acme/record${(counter += 1)}`;

interface Hooks {
  put?: (key: string) => Promise<void>;
}

/** The real bucket with a hook that runs before a `put`. */
function hooked(hooks: Hooks): typeof env {
  const bucket = new Proxy(env.R2_BUCKET, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const call = (value as (...a: unknown[]) => unknown).bind(target);
      if (prop === "put") {
        return async (key: string, ...rest: unknown[]) => {
          await hooks.put?.(key);
          return call(key, ...rest);
        };
      }
      return call;
    },
  });
  return { ...env, R2_BUCKET: bucket };
}

const publisher = () =>
  identityOf("ci-acme", "publish", [{ eco: "composer", package: "acme/*", versions: "*" }]);

const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function prepare(name: string, version: string) {
  const bytes = new TextEncoder().encode(`zip ${version}`);
  const sha = hex(await crypto.subtle.digest("SHA-256", bytes));
  const sha1 = hex(await crypto.subtle.digest("SHA-1", bytes));
  const started = await init(
    env,
    publisher(),
    {
      eco: "composer",
      name,
      version,
      files: [{ name: "lib.zip", size: bytes.length, sha256: sha }],
      manifest: { name, type: "library" },
    },
    NOW,
  );
  await env.R2_BUCKET.put(stagingKey(started.uploadId, "lib.zip"), bytes, { sha256: sha });
  return { uploadId: started.uploadId, sha1 };
}

async function offered(name: string): Promise<{ version?: string; shasum?: string }[]> {
  const stored = await readIndex(env, `composer/index/p2/${name}.json`);
  if (stored === null) return [];
  const body = JSON.parse(stored.body) as {
    packages: Record<string, { version?: string; dist?: { shasum?: string } }[]>;
  };
  return (body.packages[name] ?? []).map((v) => ({
    ...(v.version === undefined ? {} : { version: v.version }),
    ...(v.dist?.shasum === undefined ? {} : { shasum: v.dist.shasum }),
  }));
}

const resultKey = (uploadId: string) => stagingKey(uploadId, "result.json");

/** Throws on the first `put` of `key`; `skip` earlier puts of it are let through. */
function failing(match: (key: string) => boolean, skip = 0) {
  let seen = 0;
  let thrown = false;
  return async (key: string): Promise<void> => {
    if (!match(key) || thrown) return;
    if (seen < skip) {
      seen += 1;
      return;
    }
    thrown = true;
    throw new Error("R2 down");
  };
}

async function repairKeys(name: string): Promise<string[]> {
  const prefix = `_meta/repair/composer/${encodePackageName(name)}/`;
  return (await env.R2_BUCKET.list({ prefix })).objects.map((o) => o.key);
}

describe("recording a commit once its files are stored", () => {
  it("survives a failed first write of the result", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const flaky = hooked({ put: failing((k) => k === resultKey(uploadId)) });
    const res = await commit(flaky, publisher(), { uploadId }, NOW, BASE);
    expect(res.version).toBe("1.0.0");
    expect((await offered(name)).map((v) => v.version)).toEqual(["1.0.0"]);
    const stored = await readStagingResult(env, uploadId);
    expect(stored?.settled).toBeUndefined();
    expect(stored?.response).toEqual({ ...res });
  });

  it("a commit that failed recording its digests is finished by a retry", async () => {
    const name = unique();
    const { uploadId, sha1 } = await prepare(name, "1.0.0");
    // The first put of the manifest creates it, the second records the digests.
    const flaky = hooked({
      put: failing((k) => k === manifestKey("composer", name, "1.0.0"), 1),
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const pending = await readStagingResult(env, uploadId);
    expect(pending?.settled).toBe(false);
    expect(pending?.digests).toEqual({ "lib.zip": expect.objectContaining({ sha1 }) });

    // A repair marker covers a client that never retries.
    expect(await repairKeys(name)).toHaveLength(1);
    expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T1)).toBeGreaterThan(0);
    expect(await offered(name)).toEqual([{ version: "1.0.0" }]);

    const retry = await commit(env, publisher(), { uploadId }, T1, BASE);
    expect(retry).toEqual(pending?.response);
    const manifest = await readManifest(env, "composer", name, "1.0.0");
    expect(manifest?.files[0]?.digests?.sha1).toBe(sha1);
    expect(await offered(name)).toEqual([{ version: "1.0.0", shasum: sha1 }]);
    const settled = await readStagingResult(env, uploadId);
    expect(settled?.settled).toBeUndefined();
    expect(settled?.digests).toBeUndefined();
  });

  it("leaves a repair marker when neither the result nor the digests were recorded", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const manifestPut = failing((k) => k === manifestKey("composer", name, "1.0.0"), 1);
    const resultPut = failing((k) => k === resultKey(uploadId));
    const flaky = hooked({
      put: async (key) => {
        await resultPut(key);
        await manifestPut(key);
      },
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    expect(await readStagingResult(env, uploadId)).toBeNull();
    expect(await repairKeys(name)).toHaveLength(1);
    expect(await offered(name)).toEqual([]);

    expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T1)).toBeGreaterThan(0);
    // Degraded: indexed without the digests.
    expect(await offered(name)).toEqual([{ version: "1.0.0" }]);
    expect(await repairKeys(name)).toEqual([]);
  });

  it("returns the response when only the final result write fails", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    // The first put of the result is the pending record, the second the settled one.
    const flaky = hooked({ put: failing((k) => k === resultKey(uploadId), 1) });
    const res = await commit(flaky, publisher(), { uploadId }, NOW, BASE);
    expect(res.version).toBe("1.0.0");
    expect((await offered(name)).map((v) => v.version)).toEqual(["1.0.0"]);
    const stored = await readStagingResult(env, uploadId);
    expect(stored?.settled).toBe(false);
    expect(await commit(env, publisher(), { uploadId }, T1, BASE)).toEqual(res);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
  });
});
