import { describe, expect, it } from "vitest";
import {
  publicAccessPage,
  publicEntryPoint,
  rowEcosystems,
  type PublicPageData,
} from "../../src/pages/public";

const ctx = {
  host: "packages.example.com",
  version: "1.0.0",
  user: { project: "root", roles: ["admin"] as const },
};
const BASE = "https://packages.example.com/public";

function page(extra: Partial<PublicPageData> = {}): string {
  return publicAccessPage(ctx, {
    grants: [],
    dependencies: [],
    ecosystems: ["composer", "npm", "cargo"],
    base: BASE,
    dependenciesKnown: true,
    ...extra,
  });
}

describe("the public access page", () => {
  it("says that public access is off without grants and offers an empty row", () => {
    const html = page();
    expect(html).toContain("Public access is off");
    expect(html).toContain('data-api-method="PUT" data-api-url="/api/v1/public-access"');
    expect(html).toContain('data-transitive-default="false"');
    // The empty row's transitive box is off.
    expect(html).toMatch(/data-field="transitive"> transitive/);
    expect(html).toContain('<script src="/grants.js" defer></script>');
    expect(html).toContain('<a href="/admin/public" aria-current="page">Public</a>');
  });

  it("lists the grants and the entry points of the enabled ecosystems", () => {
    const html = page({
      grants: [{ eco: "npm", package: "@acme/sdk", versions: "*", transitive: true }],
    });
    expect(html).toContain("Public access is on: 1 grant");
    expect(html).toContain('value="@acme/sdk"');
    expect(html).toMatch(/data-field="transitive" checked> transitive/);
    expect(html).toContain(`<code>${BASE}/npm/</code>`);
    expect(html).toContain(`<code>sparse+${BASE}/cargo/index/</code>`);
    expect(html).not.toContain("/public/maven");
  });

  it("offers Add to public for what is not public yet, and marks the rest", () => {
    const html = page({
      dependencies: [
        {
          eco: "npm",
          name: "@acme/http",
          constraints: ["^1.1"],
          versions: ["1.4.0", "1.1.0"],
          missing: ["1.4.0"],
          addable: ["^1.1"],
          requiredBy: ["@acme/sdk"],
        },
        {
          eco: "npm",
          name: "@acme/log",
          constraints: ["^0.3"],
          versions: ["0.3.1"],
          missing: [],
          addable: [],
          requiredBy: [],
        },
      ],
    });
    expect(html).toContain("1 package the public versions depend on is not public yet");
    expect(html).toContain('action="/admin/public/add"');
    expect(html).toContain('<input type="hidden" name="package" value="@acme/http">');
    expect(html).toContain('<input type="hidden" name="versions" value="^1.1">');
    expect(html).toContain("not public: 1.4.0");
    expect(html).toContain("<th>Required by</th>");
    expect(html).toContain('<a href="/packages/npm/%40acme%2Fsdk">@acme/sdk</a>');
    expect(html).toContain('<span class="badge">public</span>');
  });

  it("goes back to itself after a save and names its fields without a role prefix", () => {
    const html = page();
    expect(html).toContain('data-api-next="/admin/public"');
    expect(html).toContain('name="grant_eco"');
    expect(html).not.toContain('name="read_grant_eco"');
    // The template of new rows has transitive off too.
    expect(html).toMatch(/<template id="grant-row">[\s\S]*data-field="transitive"> transitive/);
  });

  it("keeps the ecosystem of a grant for an ecosystem disabled since", () => {
    const grants = [
      { eco: "maven" as const, package: "com.acme:sdk", versions: "*", transitive: false },
    ];
    expect(rowEcosystems({ ecosystems: ["npm"], grants })).toEqual(["npm", "maven"]);
    const html = page({ ecosystems: ["npm"], grants });
    expect(html).toContain('<option value="maven" selected>');
  });

  it("escapes constraints and offers no button when nothing can be added", () => {
    const html = page({
      dependencies: [
        {
          eco: "npm",
          name: "@acme/http",
          constraints: ['>=1 <2 "x"'],
          versions: ["1.4.0"],
          missing: ["1.4.0"],
          addable: ['>=1 <2 "x"'],
          requiredBy: [],
        },
        {
          eco: "npm",
          name: "@acme/odd",
          constraints: ["workspace:*"],
          versions: ["1.0.0"],
          missing: ["1.0.0"],
          addable: [],
          requiredBy: [],
        },
      ],
    });
    expect(html).toContain('value="&gt;=1 &lt;2 &quot;x&quot;"');
    expect(html).toContain("<code>&gt;=1 &lt;2 &quot;x&quot;</code>");
    expect(html).toContain('aria-label="Add @acme/http &gt;=1 &lt;2 &quot;x&quot; to public"');
    expect(html).not.toContain('value="@acme/odd"');
  });

  it("explains missing dependencies while the bucket check fails", () => {
    expect(page({ dependenciesKnown: false })).toContain("cannot be read");
  });
});

describe("publicEntryPoint", () => {
  it("names what each client is configured with", () => {
    expect(publicEntryPoint("composer", BASE)).toBe(`${BASE}/composer`);
    expect(publicEntryPoint("nuget", BASE)).toBe(`${BASE}/nuget/index.json`);
    expect(publicEntryPoint("swift", BASE)).toBe(`${BASE}/swift`);
    expect(publicEntryPoint("maven", BASE)).toBe(`${BASE}/maven`);
    expect(publicEntryPoint("generic", BASE)).toBe(`${BASE}/generic/`);
  });
});
