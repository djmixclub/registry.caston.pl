import { describe, expect, it } from "vitest";
import {
  publicEntryPoint,
  publicRegistriesPage,
  publicRegistryPage,
  rowEcosystems,
  type RegistryPageData,
} from "../../src/pages/public";

const ctx = {
  host: "packages.example.com",
  version: "1.0.0",
  user: { project: "root", roles: ["admin"] as const },
};
const BASE = "https://packages.example.com/public";

function registry(extra: Partial<RegistryPageData> = {}): string {
  return publicRegistryPage(ctx, {
    grants: [],
    dependencies: [],
    ecosystems: ["composer", "npm", "cargo"],
    bases: [BASE],
    dependenciesKnown: true,
    ...extra,
  });
}

describe("the list of public registries", () => {
  const page = publicRegistriesPage(ctx, {
    defaultRegistry: { grants: 2, base: BASE },
    repositories: [{ id: "acme-sdk", name: "Acme SDK", hosts: ["sdk.example.com"], grants: [] }],
  });

  it("lists the default registry first, then the others, with their state", () => {
    expect(page).toContain("<h1>Public registries</h1>");
    expect(page.indexOf('href="/admin/public/default"')).toBeLessThan(
      page.indexOf('href="/admin/public/repositories/acme-sdk"'),
    );
    expect(page).toContain(`<code>${BASE}</code>`);
    expect(page).toContain("<code>https://sdk.example.com</code>");
    expect(page).toMatch(/<td>2<\/td>\s*<td><span class="badge public-badge">on<\/span>/);
    expect(page).toMatch(/<td>0<\/td>\s*<td><span class="badge">off<\/span>/);
    expect(page).toContain('<a href="/admin/public" aria-current="page">Public</a>');
  });

  it("offers the form that adds a registry, closed until it is shown again after an error", () => {
    expect(page).toContain('<details class="add-secret" id="add-registry">');
    expect(page).toContain('name="hosts" type="text"');
    const again = publicRegistriesPage(ctx, {
      defaultRegistry: { grants: 0, base: BASE },
      repositories: [],
      adding: { id: "dup", name: "", hosts: "x.example.com" },
      error: "taken",
    });
    expect(again).toContain('<details class="add-secret" id="add-registry" open>');
    expect(again).toContain('value="x.example.com"');
    expect(again).toContain("taken");
  });
});

describe("the page of one public registry", () => {
  it("says the default registry is off without grants, and offers to turn it off", () => {
    const html = registry();
    expect(html).toContain("<h1>Default</h1>");
    expect(html).toContain("Off: nothing is served");
    expect(html).toContain('data-api-method="PUT" data-api-url="/api/v1/public-access"');
    expect(html).toContain('data-api-next="/admin/public/default"');
    expect(html).toContain('data-transitive-default="false"');
    expect(html).toMatch(/<template id="grant-row">[\s\S]*data-field="transitive"> transitive/);
    expect(html).toContain("Turn the default registry off");
    expect(html).toContain('data-api-method="DELETE" data-api-url="/api/v1/public-access"');
    expect(html).not.toContain("Name and hosts");
    expect(html).toContain('<script src="/grants.js" defer></script>');
  });

  it("shows a repository's name and hosts, its entry points per host and its delete", () => {
    const html = registry({
      repository: {
        id: "acme-sdk",
        name: "Acme SDK",
        hosts: ["sdk.example.com", "sdk.example.org"],
        grants: [{ eco: "npm", package: "@acme/sdk", versions: "*", transitive: false }],
      },
      grants: [{ eco: "npm", package: "@acme/sdk", versions: "*", transitive: false }],
      bases: ["https://sdk.example.com", "https://sdk.example.org"],
    });
    expect(html).toContain("<h1>Acme SDK</h1>");
    expect(html).toContain("On: 1 grant open packages to anyone on 2 hosts of its own.");
    expect(html).toContain('value="sdk.example.com sdk.example.org"');
    expect(html).toContain(
      'data-api-method="PATCH" data-api-url="/api/v1/public-repositories/acme-sdk"',
    );
    expect(html).toContain("<code>https://sdk.example.org/npm/</code>");
    expect(html).toContain("Delete this public registry");
    expect(html).toContain('<a href="/admin/public">Public registries</a>');
  });

  it("offers Add to public for what is not public yet, with what requires it", () => {
    const html = registry({
      dependencies: [
        {
          eco: "npm",
          name: "@acme/http",
          constraints: ['>=1 <2 "x"'],
          versions: ["1.4.0"],
          missing: ["1.4.0"],
          addable: ['>=1 <2 "x"'],
          requiredBy: ["@acme/sdk"],
        },
        {
          eco: "npm",
          name: "@acme/log",
          constraints: ["^0.3"],
          versions: ["0.3.1"],
          missing: [],
          addable: [],
          requiredBy: ["@acme/sdk"],
        },
      ],
    });
    expect(html).toContain("<th>Required by</th>");
    expect(html).toContain('<a href="/packages/npm/%40acme%2Fsdk">@acme/sdk</a>');
    expect(html).toContain('action="/admin/public/add"');
    expect(html).toContain('value="&gt;=1 &lt;2 &quot;x&quot;"');
    expect(html).toContain('aria-label="Add @acme/http &gt;=1 &lt;2 &quot;x&quot; to public"');
    expect(html).toContain('<span class="badge">public</span>');
  });

  it("keeps the ecosystem of a grant for an ecosystem disabled since", () => {
    const grants = [
      { eco: "maven" as const, package: "com.acme:sdk", versions: "*", transitive: false },
    ];
    expect(rowEcosystems({ ecosystems: ["npm"], grants })).toEqual(["npm", "maven"]);
    expect(registry({ ecosystems: ["npm"], grants })).toContain('<option value="maven" selected>');
  });

  it("explains missing dependencies while the bucket check fails", () => {
    expect(registry({ dependenciesKnown: false })).toContain("cannot be read");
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
