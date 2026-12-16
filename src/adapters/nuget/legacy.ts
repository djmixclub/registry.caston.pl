/**
 * Translation of 0.5.0 NuGet grant constraints into the shared grant syntax (docs/spec.md,
 * "Grants"). A 0.5.0 interval admitted every version inside its bounds, prereleases included;
 * the new syntax admits prereleases only through `@pre`, a prerelease bound or a prerelease
 * pattern, so the translation is `equivalent` only where those reproduce the old set exactly
 * and `narrowed` (stable versions only, or fewer prereleases) elsewhere. It never widens.
 */

import {
  combineAlternatives,
  equivalentAlternative,
  narrowedAlternative,
  unparsableTranslation,
  unsupportedAlternative,
  isUnsafeNumericId,
  type LegacyAlternative,
} from "../../core/legacyRanges";
import type { LegacyVersionsTranslation } from "../types";
import {
  compareNuGetVersions,
  isNuGetPrerelease,
  isValidNuGetVersion,
  parseNuGetRange,
  type NuGetRange,
  type NuGetVersion,
} from "./version";

/** A channel of the grant syntax: one identifier starting with a letter. */
const CHANNEL_RE = /^[A-Za-z][0-9A-Za-z-]*$/;

const MAX_PART = 2147483647;

/** The normalised numeric part of a version: three parts, a fourth only when it is not `0`. */
function releaseText(v: NuGetVersion): string {
  const [major, minor, patch, revision] = v.parts;
  return `${major}.${minor}.${patch}${revision === 0 ? "" : `.${revision}`}`;
}

/** The bound texts of an interval exactly as written (the parser keeps only parsed versions). */
function writtenBounds(range: string): { min: string | null; max: string | null } {
  const text = range.trim();
  if (!text.startsWith("[") && !text.startsWith("(")) return { min: text, max: null };
  const pieces = text.slice(1, -1).split(",");
  const [min = "", max = pieces.length === 1 ? min : ""] = pieces.map((p) => p.trim());
  return { min: min === "" ? null : min, max: max === "" ? null : max };
}

const HAZARD = "a bound has a numeric identifier above 2^53 - 1, which 0.5.0 compared inexactly";

/**
 * Why 0.5.0 evaluated a stored NuGet constraint differently from the current code, or `null`.
 * 0.5.0 compared two numeric prerelease identifiers with `Number()`, which is not injective
 * above 2^53 - 1 (`9007199254740992` and `9007199254740993` compared equal); the comparator is
 * exact now, so a translation of a bound with such an identifier could widen or change the old
 * set. Decided on the bounds as written, so that it also covers an interval the current parser
 * rejects but 0.5.0 accepted (`[1.0.0-9007199254740993,1.0.0-9007199254740992]`: equal bounds
 * there). A plain version (a minimum) and the exact form `[x]` count as bounds; floating
 * ranges do not (they compare no identifiers).
 */
export function nugetLegacyHazard(constraint: string): string | null {
  const text = constraint.trim();
  if (text === "" || (text.includes("*") && !/^[[(]/.test(text))) return null;
  const bracket = /^[[(]/.test(text);
  if (bracket && !/[\])]$/.test(text)) return null;
  const pieces = (bracket ? text.slice(1, -1) : text).split(",");
  const unsafe = pieces.some((p) => hasUnsafeNumericId(p.trim()));
  if (!unsafe) return null;
  // Only a constraint 0.5.0 accepted is a hazard (otherwise it "did not parse"). Its `Number`
  // comparison is the exact one on the identifiers rounded to the doubles it compared.
  const rounded = pieces.map((p) => roundUnsafeIds(p.trim()));
  if (rounded.includes(null)) return HAZARD;
  const rewritten = bracket
    ? `${text[0]}${rounded.join(",")}${text.slice(-1)}`
    : (rounded[0] ?? "");
  return parseNuGetRange(rewritten) === null ? null : HAZARD;
}

/** The dot-separated identifiers of the prerelease of a written version (`[]` if none). */
function prereleaseIds(version: string): string[] {
  const dash = version.indexOf("-");
  if (dash < 0) return [];
  return (version.slice(dash + 1).split("+")[0] ?? "").split(".");
}

function hasUnsafeNumericId(version: string): boolean {
  return prereleaseIds(version).some(isUnsafeNumericId);
}

/**
 * The version with every unsafe numeric identifier replaced by the double 0.5.0 compared it as
 * (written out in full); `null` when that double is not finite. An unsafe identifier with a
 * leading zero is left unchanged: 0.5.0 rejected it (a numeric prerelease identifier cannot have
 * one), so the rewritten constraint must fail to parse just as the original did.
 */
function roundUnsafeIds(version: string): string | null {
  const dash = version.indexOf("-");
  if (dash < 0) return version;
  const [pre = "", ...build] = version.slice(dash + 1).split("+");
  const ids: string[] = [];
  for (const id of pre.split(".")) {
    if (!isUnsafeNumericId(id) || /^0\d/.test(id)) {
      ids.push(id);
      continue;
    }
    const n = Number(id);
    if (!Number.isFinite(n)) return null;
    ids.push(BigInt(n).toString());
  }
  return [`${version.slice(0, dash)}-${ids.join(".")}`, ...build].join("+");
}

const PRE_ONLY = "prereleases inside the range are no longer included";
const PRE_UPPER = "prereleases of the upper bound are no longer included";

function translateInterval(
  range: Extract<NuGetRange, { kind: "interval" }>,
  text: string,
): LegacyAlternative {
  const { min, max } = range;
  const written = writtenBounds(text);
  if (
    min !== null &&
    max !== null &&
    min.inclusive &&
    max.inclusive &&
    written.min !== null &&
    written.max !== null &&
    compareNuGetVersions(written.min, written.max) === 0
  ) {
    return equivalentAlternative(`=${written.min}`);
  }
  const lower =
    min === null || written.min === null ? null : `${min.inclusive ? ">=" : ">"}${written.min}`;
  const upper =
    max === null || written.max === null ? null : `${max.inclusive ? "<=" : "<"}${written.max}`;
  const core = [lower, upper].filter((p) => p !== null).join(" ");
  const prereleaseBound = [written.min, written.max].some(
    (b) => b !== null && isNuGetPrerelease(b),
  );
  if (prereleaseBound) {
    return narrowedAlternative(PRE_ONLY, core);
  }
  if (min !== null && min.inclusive) return narrowedAlternative(PRE_ONLY, core);
  // `@pre` admits a prerelease when the release it leads to is inside the bounds; that is what
  // precedence says for a lower bound that is absent or exclusive, and for an inclusive upper
  // bound. Prereleases of an exclusive upper bound are below it but their target is not.
  const clause = `${core} @pre`;
  return max === null || max.inclusive
    ? equivalentAlternative(clause)
    : narrowedAlternative(PRE_UPPER, clause);
}

function translateFloat(range: Extract<NuGetRange, { kind: "float" }>): LegacyAlternative {
  const { prefix, prerelease } = range;
  const pre = prerelease ? " @pre" : "";
  switch (prefix.length) {
    case 0:
      return equivalentAlternative(`>=0.0.0${pre}`);
    case 1:
    case 2:
      return equivalentAlternative(`${prefix.join(".")}.*${pre}`);
    default: {
      const [major = 0, minor = 0, patch = 0] = prefix;
      if (patch >= MAX_PART) {
        return unsupportedAlternative("the patch part of the floating range is out of range");
      }
      return equivalentAlternative(
        `>=${major}.${minor}.${patch} <${major}.${minor}.${patch + 1}${pre}`,
      );
    }
  }
}

function translatePrereleaseFloat(
  range: Extract<NuGetRange, { kind: "prereleaseFloat" }>,
): LegacyAlternative {
  const release = releaseText(range.release);
  const label = range.label;
  if (label === "") return equivalentAlternative(`${release}-*`, `=${release}`);
  const channel = label.endsWith(".") ? label.slice(0, -1) : null;
  if (channel !== null && CHANNEL_RE.test(channel)) {
    return equivalentAlternative(`${release}-${channel}.*`, `=${release}`);
  }
  const clauses = [`=${release}`];
  if (isValidNuGetVersion(`${release}-${label}`)) clauses.push(`=${release}-${label}`);
  if (CHANNEL_RE.test(label)) clauses.push(`${release}-${label}.*`);
  return narrowedAlternative(
    `the old prefix match \`${release}-${label}*\` also admitted other labels such as \`${label}x\``,
    ...clauses,
  );
}

function translate(range: NuGetRange, text: string): LegacyAlternative {
  switch (range.kind) {
    case "all":
      // A blank constraint admitted everything; never the literal `*` (see the doc above).
      return equivalentAlternative(">=0.0.0 @pre");
    case "interval":
      return translateInterval(range, text);
    case "float":
      return translateFloat(range);
    case "prereleaseFloat":
      return translatePrereleaseFloat(range);
  }
}

/**
 * Translates a 0.5.0 NuGet constraint: a plain version (a minimum), an interval, a floating
 * range (`1.2.*`, `*-*`) or a prerelease float (`1.2.0-beta*`). A native match-all (`*-*`) is
 * never written as the literal `*`: only the literal grant may delete a whole package.
 */
export function translateNuGetLegacy(constraint: string): LegacyVersionsTranslation {
  const range = parseNuGetRange(constraint);
  if (range === null) return unparsableTranslation();
  return combineAlternatives([translate(range, constraint)]);
}
