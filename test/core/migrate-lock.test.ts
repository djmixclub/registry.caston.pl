import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MIGRATE_LOCK_KEY,
  MIGRATE_LOCK_TTL,
  SCHEMA_VERSION_KEY,
  resetMigrationState,
  runMigrations,
  type Migration,
} from "../../src/core/migrate";

beforeEach(async () => {
  resetMigrationState();
  await env.AUTH.delete(SCHEMA_VERSION_KEY);
  await env.AUTH.delete(MIGRATE_LOCK_KEY);
});

/** Records every write of the lock key (value and TTL) with the injected clock's time. */
function recorder() {
  const clock = { t: 1_000_000 };
  const lockPuts: { at: number; value: string; ttl: number | undefined }[] = [];
  const AUTH = new Proxy(env.AUTH, {
    get(target, prop) {
      const member = Reflect.get(target, prop, target) as unknown;
      if (typeof member !== "function") return member;
      const fn = member as (...a: unknown[]) => Promise<unknown>;
      if (prop === "put") {
        return (key: string, value: string, opts?: { expirationTtl?: number }) => {
          if (key === MIGRATE_LOCK_KEY) {
            lockPuts.push({ at: clock.t, value, ttl: opts?.expirationTtl });
          }
          return fn.call(target, key, value, opts);
        };
      }
      return fn.bind(target);
    },
  });
  return {
    clock,
    lockPuts,
    env: { AUTH, R2_BUCKET: env.R2_BUCKET },
    options: {
      now: () => clock.t,
      sleep: (ms: number) => {
        clock.t += ms;
        return Promise.resolve();
      },
    },
  };
}

/** A migration that takes `ms` of the injected clock. */
const slow = (to: number, ms: number, clock: { t: number }, seen?: string[]): Migration => ({
  to,
  async run(e) {
    seen?.push((await e.AUTH.get(MIGRATE_LOCK_KEY)) ?? "");
    clock.t += ms;
  },
});

describe("migration lock lifetime", () => {
  it("covers one step", () => {
    expect(MIGRATE_LOCK_TTL).toBe(300);
  });

  it("is refreshed before each later step, so a long run keeps the lock", async () => {
    const r = recorder();
    const seen: string[] = [];
    const migrations = [
      slow(1, 200_000, r.clock, seen),
      slow(2, 200_000, r.clock, seen),
      slow(3, 200_000, r.clock, seen),
    ];
    await runMigrations(r.env, { migrations, target: 3, ...r.options });
    // acquisition + a refresh before step 2 and step 3
    expect(r.lockPuts).toHaveLength(3);
    expect(new Set(r.lockPuts.map((p) => p.value)).size).toBe(1);
    expect(r.lockPuts.every((p) => p.ttl === MIGRATE_LOCK_TTL)).toBe(true);
    expect(r.lockPuts.map((p) => p.at)).toEqual([1_000_000, 1_200_000, 1_400_000]);
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
  });

  it("does not write the lock more than once per second", async () => {
    const r = recorder();
    const migrations = [
      slow(1, 10, r.clock),
      slow(2, 10, r.clock),
      slow(3, 1000, r.clock),
      slow(4, 0, r.clock),
    ];
    await runMigrations(r.env, { migrations, target: 4, ...r.options });
    const times = r.lockPuts.map((p) => p.at);
    for (const [i, at] of times.entries()) {
      if (i > 0) expect(at - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(1000);
    }
    // quick steps: no refresh before step 2 or 3 (under a second), one before step 4
    expect(r.lockPuts).toHaveLength(2);
  });

  it("stops without writing when another run owns the lock by then", async () => {
    const r = recorder();
    let ran = 0;
    const migrations: Migration[] = [
      {
        to: 1,
        async run(e) {
          r.clock.t += 5000;
          await e.AUTH.put(MIGRATE_LOCK_KEY, "someone-else", { expirationTtl: 300 });
          ran++;
        },
      },
      {
        to: 2,
        run() {
          ran++;
          return Promise.resolve();
        },
      },
    ];
    await expect(runMigrations(r.env, { migrations, target: 2, ...r.options })).rejects.toThrow(
      /lock/i,
    );
    expect(ran).toBe(1);
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBe("someone-else");
  });
});
