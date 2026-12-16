/**
 * Regression tests for legacy constraints with numeric identifiers above 2^53 - 1. 0.5.0
 * compared two such NuGet prerelease identifiers with `Number()`, so different identifiers
 * could compare equal; the current comparator is exact. A translation must therefore refuse
 * such bounds (`unsupported`) instead of widening access or calling a different set
 * `equivalent`. The reference is the frozen 0.5.0 code in `test/fixtures/v050`.
 */

import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import { translateLegacyGrant } from "../../src/core/grantMigration";
import { compileGrants } from "../../src/core/grants";
import { v050Allows, v050ValidRange } from "../fixtures/v050/oracle";

const LOW = "1.0.0-9007199254740992";
const HIGH = "1.0.0-9007199254740993";

function translate(eco: Eco, versions: string) {
  return translateLegacyGrant({ eco, package: "sdk", versions }, ADAPTERS[eco]);
}

function allowsAfter(eco: Eco, versions: string, version: string): boolean {
  const converted = translate(eco, versions);
  return (
    converted.grant !== null &&
    compileGrants([converted.grant], ADAPTERS[eco]).allows("sdk", version)
  );
}

/** The never-widen guarantee for one constraint and version, against the 0.5.0 code. */
function expectFaithful(eco: Eco, versions: string, version: string): void {
  expect(ADAPTERS[eco].validateVersion(version), `${version} is a valid version`).toBe(true);
  expect(v050ValidRange(eco, versions), `${versions} was valid in 0.5.0`).toBe(true);
  const before = v050Allows(eco, version, versions);
  const after = allowsAfter(eco, versions, version);
  const converted = translate(eco, versions);
  const context = JSON.stringify({
    before,
    after,
    status: converted.status,
    rule: converted.grant,
  });
  if (converted.status === "equivalent") expect(after, context).toBe(before);
  else if (!before) expect(after, context).toBe(false);
}

describe("legacy NuGet bounds that 0.5.0 compared inexactly", () => {
  it.each([
    [`(${LOW},)`, HIGH],
    [`(,${HIGH})`, LOW],
    [`[${LOW}]`, HIGH],
  ])("the review case %s with %s is refused", (versions, version) => {
    // 0.5.0 really compared the two identifiers as equal.
    expect(v050Allows("nuget", LOW, `[${HIGH}]`)).toBe(true);
    expectFaithful("nuget", versions, version);
    const converted = translate("nuget", versions);
    expect(converted.status).toBe("unsupported");
    expect(converted.grant).toBeNull();
    expect(converted.reason).toContain("2^53 - 1");
  });

  it.each([
    ["(1.0.0-9007199254740992,)", "1.0.0-9007199254740993"],
    ["(,1.0.0-9007199254740993)", "1.0.0-9007199254740992"],
    ["[1.0.0-9007199254740992]", "1.0.0-9007199254740993"],
    ["1-9007199254740992.beta", "1.0.0.0-9007199254740993.18446744073709551617.1"],
    ["[1-9007199254740992.9007199254740992,1.2-rc]", "1.0-9007199254740993.11"],
    ["[1-9007199254740993]", "1.0.0-9007199254740992"],
    ["[1.0.0-9007199254740992.rc]", "01.0.0-9007199254740993.rc"],
    ["[1.0.0-9007199254740993,1.0.0-9007199254740992]", "1.0.0-9007199254740992"],
  ])("the audit counterexample %s with %s is refused", (versions, version) => {
    expectFaithful("nuget", versions, version);
    expect(translate("nuget", versions).status).toBe("unsupported");
  });

  it("refuses 2^53 itself, the first identifier that is not exact", () => {
    expect(translate("nuget", "[1.0.0-9007199254740992]").status).toBe("unsupported");
    expect(translate("nuget", "(1.0.0-18446744073709551617,)").status).toBe("unsupported");
    expect(translate("nuget", "[1.0.0-123456789012345678901234567890,2.0.0)").status).toBe(
      "unsupported",
    );
  });

  it("still translates bounds up to 2^53 - 1, whatever the versions", () => {
    for (const versions of [
      "[1.0.0-9007199254740991]",
      "(1.0.0-9007199254740990,)",
      "(,1.0.0-9007199254740991]",
      "[1.0.0-9007199254740990,1.0.0-9007199254740991)",
    ]) {
      expect(translate("nuget", versions).status, versions).not.toBe("unsupported");
      for (const version of [
        "1.0.0-9007199254740990",
        "1.0.0-9007199254740991",
        LOW,
        HIGH,
        "1.0.0-18446744073709551617",
        "1.0.0-9007199254740991.rc",
        "1.0.0-9007199254740993.9007199254740992",
        "2.0.0",
      ]) {
        expectFaithful("nuget", versions, version);
      }
    }
  });

  it("does not refuse a huge id in a version, a release part or a numeric float", () => {
    expect(translate("nuget", "[1.0.0,2.0.0)").status).not.toBe("unsupported");
    expect(translate("nuget", "1.0.0-beta*").status).not.toBe("unsupported");
    expect(translate("nuget", "1.*").status).toBe("equivalent");
    expect(translate("nuget", "[1.0.0-beta9007199254740993]").status).not.toBe("unsupported");
    expect(translate("nuget", "(1.0.0-0,)").status).not.toBe("unsupported");
    expectFaithful("nuget", "[1.0.0,2.0.0)", "1.5.0");
    expectFaithful("nuget", "[1.0.0,2.0.0)", "1.5.0-9007199254740993");
    expectFaithful("nuget", "(1.0.0-1,)", "1.0.0-9007199254740993");
  });
});

describe("other ecosystems with numbers above 2^53 - 1 (the audit)", () => {
  it("composer: a huge label number is unsupported, never widened", () => {
    for (const versions of [
      "<1.0.0-beta9007199254740993",
      ">=1.0.0-beta9007199254740993",
      "1.0.0-beta9007199254740993",
      "<=1.0.0-beta9007199254740992 || 2.0.0",
    ]) {
      expect(v050ValidRange("composer", versions), versions).toBe(true);
      const converted = translate("composer", versions);
      expect(converted.status, versions).toBe("unsupported");
      expect(converted.grant, versions).toBeNull();
    }
  });

  it("npm, cargo, generic and swift: huge numbers are not a valid range in 0.5.0 either", () => {
    for (const eco of ["npm", "cargo", "generic", "swift"] as const) {
      for (const versions of ["<1.0.0-9007199254740993", ">=9007199254740993.0.0"]) {
        expect(v050ValidRange(eco, versions), `${eco} ${versions}`).toBe(false);
      }
    }
    expect(translate("npm", ">1.0.0-9007199254740993").status).toBe("unsupported");
  });

  it("maven: huge numbers compare exactly in 0.5.0 and now, and never widen", () => {
    for (const [versions, version] of [
      ["[9007199254740993]", "9007199254740992"],
      ["[9007199254740993]", "9007199254740993"],
      ["(,9007199254740992)", "9007199254740993"],
      ["[1.9007199254740992,1.9007199254740993)", "1.9007199254740993"],
      ["[1.9007199254740992,1.9007199254740993)", "1.9007199254740992"],
    ] as const) {
      expectFaithful("maven", versions, version);
    }
  });
});
