import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

interface Grant {
  eco: string;
  package: string;
  versions: string;
  transitive: boolean;
  dependency?: boolean;
}

interface GrantText {
  parse(text: string, ecosystems: string[], opens?: boolean): Grant[];
  format(grants: Grant[], withTransitive: boolean, opens?: boolean): string;
}

const ECOSYSTEMS = ["composer", "npm", "cargo", "generic", "nuget", "swift", "maven"];

/** The pure part of `public/grants.js`, evaluated the way a browser reads the classic script. */
async function load(): Promise<GrantText> {
  const res = await exports.default.fetch(new Request("https://registry.example/grants.js"));
  expect(res.status).toBe(200);
  const source = await res.text();
  return new Function(`${source}\nreturn GrantText;`)() as GrantText;
}

const grant = (eco: string, pkg: string, versions = "*", transitive = true): Grant => ({
  eco,
  package: pkg,
  versions,
  transitive,
});

describe("grants as text", async () => {
  const text = await load();
  const parse = (value: string) => text.parse(value, ECOSYSTEMS);

  it("reads eco:package[:versions][:transitive] like the CLI shorthand", () => {
    expect(parse("npm:@licensing-kit/activation-client:1.2.*")).toEqual([
      grant("npm", "@licensing-kit/activation-client", "1.2.*"),
    ]);
    expect(parse("composer:acme/*")).toEqual([grant("composer", "acme/*")]);
    expect(parse("npm:@acme/sdk:>=2.0.0 <3.0.0:false")).toEqual([
      grant("npm", "@acme/sdk", ">=2.0.0 <3.0.0", false),
    ]);
    expect(parse("composer:acme/*:*:true")).toEqual([grant("composer", "acme/*")]);
  });

  it("keeps full expressions: spaces, ||, *, @pre and prerelease wildcards", () => {
    expect(parse("npm:@acme/sdk:1.* || 2.0.0-beta.*:false")).toEqual([
      grant("npm", "@acme/sdk", "1.* || 2.0.0-beta.*", false),
    ]);
    expect(parse("composer:acme/sdk:1.2.* || 1.5.* @pre")).toEqual([
      grant("composer", "acme/sdk", "1.2.* || 1.5.* @pre"),
    ]);
    expect(parse("maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0")).toEqual([
      grant("maven", "com.acme:sdk", ">=2.0.0-rc.2 <3.0.0"),
    ]);
    expect(parse("nuget:Acme.SDK:1.2.0-* || =1.2.0")).toEqual([
      grant("nuget", "Acme.SDK", "1.2.0-* || =1.2.0"),
    ]);
    expect(parse("cargo:acme-core:1.*:false:dependency")).toEqual([
      { ...grant("cargo", "acme-core", "1.*", false), dependency: true },
    ]);
    expect(parse("npm:a:1.* @pre:false")).toEqual([grant("npm", "a", "1.* @pre", false)]);
    // Blanks in front of a flag do not stay in the expression.
    expect(parse("npm:a:1.* || 2.* @pre   :false")).toEqual([
      grant("npm", "a", "1.* || 2.* @pre", false),
    ]);
    expect(parse("npm:a:1.2.0-beta.* :dependency")).toEqual([
      { ...grant("npm", "a", "1.2.0-beta.*"), dependency: true },
    ]);
  });

  it("keeps whatever else the versions hold, for the Worker to judge", () => {
    expect(parse("npm:@acme/sdk:a:b")).toEqual([grant("npm", "@acme/sdk", "a:b")]);
    // Native syntax is not read specially: it reaches the Worker, which refuses it.
    expect(parse("npm:@acme/sdk:^2.0:false")).toEqual([grant("npm", "@acme/sdk", "^2.0", false)]);
    expect(parse("nuget:Acme.*:[1.0,2.0):false")).toEqual([
      grant("nuget", "Acme.*", "[1.0,2.0)", false),
    ]);
  });

  it("keeps the colon of a maven package", () => {
    expect(parse("maven:com.acme:sdk:1.2.* || 1.5.* @pre")).toEqual([
      grant("maven", "com.acme:sdk", "1.2.* || 1.5.* @pre"),
    ]);
    expect(parse("maven:com.acme:*")).toEqual([grant("maven", "com.acme:*")]);
    expect(parse("maven:com.acme:sdk:*:false")).toEqual([
      grant("maven", "com.acme:sdk", "*", false),
    ]);
  });

  it("skips empty lines and comments, and accepts CRLF and indentation", () => {
    const input = "# release keys\r\n\r\n  npm:a:1.*  \r\n  # off\r\ncargo:b\n";
    expect(parse(input)).toEqual([grant("npm", "a", "1.*"), grant("cargo", "b")]);
    expect(parse("")).toEqual([]);
  });

  it("names the line and the problem of an invalid grant", () => {
    expect(() => parse("npm:a\nfoo")).toThrow("line 2: expected eco:package");
    expect(() => parse("\nrubygems:a")).toThrow("line 2: unknown ecosystem rubygems");
    expect(() => parse("npm:")).toThrow("line 1: missing package");
    expect(() => parse("maven:com.acme")).not.toThrow();
    expect(() => parse("npm: :1.0")).toThrow("line 1: missing package");
  });

  it("writes one line per grant, with the versions always and :false only when set", () => {
    const grants = [
      grant("npm", "@licensing-kit/activation-client", "1.2.*"),
      grant("composer", "acme/*"),
      grant("npm", "@acme/sdk", "*", false),
      grant("maven", "com.acme:sdk", ">=2.0.0-rc.2 <3.0.0", false),
    ];
    expect(text.format(grants, true)).toBe(
      [
        "npm:@licensing-kit/activation-client:1.2.*",
        "composer:acme/*:*",
        "npm:@acme/sdk:*:false",
        "maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0:false",
      ].join("\n"),
    );
    // Publish credentials have no `transitive`.
    expect(text.format(grants, false)).not.toContain(":false");
  });

  it("reads back what it writes, expressions and flags included", () => {
    const grants = [
      grant("cargo", "acme-core", "1.* || 2.0.0-beta.*", false),
      grant("maven", "com.acme:sdk", ">=2.0.0-rc.2 <3.0.0"),
      grant("npm", "@acme/*"),
      grant("composer", "acme/sdk", "1.2.* || 1.5.* @pre"),
      { ...grant("nuget", "Acme.SDK", "1.2.0-* || =1.2.0", false), dependency: true },
      { ...grant("cargo", "acme-core", "1.*", false), dependency: true },
      { ...grant("npm", "a", "1.* @pre"), dependency: true },
    ];
    expect(parse(text.format(grants, true))).toEqual(grants);
    // The public default (not transitive) round-trips as well.
    const publicGrants = grants.map((g) => ({
      ...g,
      transitive: g.transitive === true && g.package === "a",
    }));
    expect(text.parse(text.format(publicGrants, true, false), ECOSYSTEMS, false)).toEqual(
      publicGrants,
    );
  });

  it("writes the lines of the cheat sheet as they are written there", () => {
    const lines = [
      "npm:@acme/sdk:1.* || 2.0.0-beta.*:false",
      "composer:acme/sdk:1.2.* || 1.5.* @pre",
      "maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0",
      "nuget:Acme.SDK:1.2.0-* || =1.2.0",
      "cargo:acme-core:1.*:false:dependency",
    ];
    expect(text.format(parse(lines.join("\n")), true)).toBe(lines.join("\n"));
  });

  it("reads and writes the public grants, whose default is not to open dependencies", () => {
    expect(text.parse("npm:a\nnpm:b:*:true\nnpm:c:1.*:false", ECOSYSTEMS, false)).toEqual([
      grant("npm", "a", "*", false),
      grant("npm", "b", "*", true),
      grant("npm", "c", "1.*", false),
    ]);
    expect(
      text.format(
        [grant("npm", "a", "*", false), grant("npm", "b", "1.* || 3.*", true)],
        true,
        false,
      ),
    ).toBe("npm:a:*\nnpm:b:1.* || 3.*:true");
  });

  it("writes credential grants as before when no default is given", () => {
    const grants = [grant("npm", "a", "*", false), grant("npm", "b", "1.*", true)];
    expect(text.format(grants, true)).toBe("npm:a:*:false\nnpm:b:1.*");
    expect(text.format(grants, true, undefined)).toBe("npm:a:*:false\nnpm:b:1.*");
    expect(text.format(grants, false, false)).toBe("npm:a:*\nnpm:b:1.*");
  });

  it("reads and writes the :dependency suffix of read grants", () => {
    expect(parse("npm:a:*:dependency\nnpm:b:1.*:false:dependency")).toEqual([
      { ...grant("npm", "a"), dependency: true },
      { ...grant("npm", "b", "1.*", false), dependency: true },
    ]);
    expect(text.format([{ ...grant("npm", "a", "*", false), dependency: true }], true)).toBe(
      "npm:a:*:false:dependency",
    );
    expect(text.format([{ ...grant("npm", "a"), dependency: true }], false)).toBe("npm:a:*");
    expect(parse("npm:a:dependency")).toEqual([{ ...grant("npm", "a"), dependency: true }]);
  });
});

// ---------------------------------------------------------------------------------------------
// The wiring of the script, on a hand-made document: just enough of the DOM for the toggle and
// the submit guard, which no browser test covers.
// ---------------------------------------------------------------------------------------------

type Listener = (event: unknown) => void;

/** A row of a list: the fields by selector, as the script reads and writes them. */
class FakeRow {
  fields = new Map<
    string,
    { value: string; checked: boolean; name: string; defaultValue?: string }
  >();
  /** The note a stored grant carries (summary, migration badge); `null` for a new row. */
  note: unknown = null;
  field(selector: string) {
    let hit = this.fields.get(selector);
    if (hit === undefined)
      this.fields.set(selector, (hit = { value: "", checked: false, name: "" }));
    return hit;
  }
  querySelector(selector: string) {
    if (selector === "[data-grant-note]") return this.note;
    if (selector === "[data-grant-row]") return this;
    return this.field(selector);
  }
  appendChild(note: unknown) {
    this.note = note;
  }
  querySelectorAll() {
    return [];
  }
}

class FakeFieldset {
  textMode: boolean;
  text = { value: "" };
  error = { textContent: "", hidden: true };
  textPane: { hidden: boolean };
  rowsPane: { hidden: boolean };
  list = {
    rows: [] as FakeRow[],
    // The script empties the list by setting its text.
    set textContent(_value: string) {
      this.rows = [];
    },
    appendChild(row: FakeRow) {
      this.rows.push(row);
    },
  };
  toggle = { textContent: "Edit as text", hidden: true, closest: () => this as unknown };
  constructor(
    readonly role: string,
    readonly form: { hasAttribute(name: string): boolean },
    textMode: boolean,
    text: string,
  ) {
    this.textMode = textMode;
    this.text.value = text;
    this.textPane = { hidden: !textMode };
    this.rowsPane = { hidden: textMode };
  }
  getAttribute(name: string) {
    return { "data-grant-kind": this.role, "data-grant-role": this.role }[name] ?? null;
  }
  closest() {
    return this.form;
  }
  querySelector(selector: string) {
    switch (selector) {
      case "[data-grants-text-pane]":
        return this.textPane;
      case "[data-grants-rows-pane]":
        return this.rowsPane;
      case "[data-grants-text]":
        return this.text;
      case "[data-grants-text-error]":
        return this.error;
      case "[data-grant-rows]":
        return this.list;
      case "[data-grants-toggle]":
        return this.toggle;
      default:
        return null;
    }
  }
  querySelectorAll(selector: string) {
    return selector === "[data-grant-row]" ? this.list.rows : [];
  }
  /** The grants the rows hold, the way `rowsOf` reads them. */
  rowValues() {
    return this.list.rows.map((row) => ({
      eco: row.field('[data-field="eco"]').value,
      package: row.field('[data-field="package"]').value,
      versions: row.field('[data-field="versions"]').value,
      transitive: row.field('[data-field="transitive"]').checked,
      dependency: row.field('[data-field="dependency"]').checked,
    }));
  }
  /** Puts rows in, as the server renders them. */
  setValues(grants: Grant[]) {
    this.list.rows = grants.map((g) => {
      const row = new FakeRow();
      row.field('[data-field="eco"]').value = g.eco;
      row.field('[data-field="package"]').value = g.package;
      row.field('[data-field="versions"]').value = g.versions;
      row.field('[data-field="transitive"]').checked = g.transitive;
      row.field('[data-field="dependency"]').checked = g.dependency === true;
      return row;
    });
  }
}

class FakeForm {
  fieldsets: FakeFieldset[] = [];
  hasAttribute() {
    return false;
  }
  querySelectorAll(selector: string) {
    return selector === "[data-grants]" ? this.fieldsets : [];
  }
}

class FakeElement {
  constructor(private readonly hit: unknown) {}
  closest(selector: string) {
    return selector === "[data-grants-toggle]" ? this.hit : null;
  }
}

/** A versions input inside a row that has a summary and its "edited" note. */
class FakeInput extends FakeElement {
  summary = { hidden: false };
  stale = { hidden: true };
  constructor(
    public value: string,
    public defaultValue: string,
  ) {
    super(null);
  }
  getAttribute(name: string) {
    return name === "data-field" ? "versions" : null;
  }
  override closest(selector: string) {
    if (selector !== "[data-grant-row]") return null;
    const hasSummary = this.hasSummary;
    return {
      querySelector: (inner: string) =>
        inner === "[data-grant-summary]"
          ? hasSummary
            ? this.summary
            : null
          : inner === "[data-grant-stale]"
            ? this.stale
            : null,
    };
  }
  hasSummary = true;
}

/** Loads the script against a fake document; returns the listeners it registered. */
async function wire(transitiveDefault?: string) {
  const res = await exports.default.fetch(new Request("https://registry.example/grants.js"));
  const source = await res.text();
  const listeners: Record<string, { fn: Listener; capture: boolean }[]> = {};
  const document = {
    addEventListener(type: string, fn: Listener, capture?: boolean) {
      (listeners[type] ??= []).push({ fn, capture: capture === true });
    },
    getElementById: () => ({
      content: {
        querySelector: () => ({ options: ECOSYSTEMS.map((value) => ({ value })) }),
        cloneNode: () => new FakeRow(),
      },
    }),
    querySelectorAll: () => [],
  };
  void transitiveDefault;
  new Function("document", "HTMLFormElement", "Element", `${source}\nreturn GrantText;`)(
    document,
    FakeForm,
    FakeElement,
  );
  return {
    /** Sends a submit event; returns whether the script stopped it. */
    submit(form: FakeForm): boolean {
      let stopped = false;
      const event = {
        target: form,
        preventDefault: () => (stopped = true),
        stopImmediatePropagation: () => (stopped = true),
      };
      for (const l of listeners.submit ?? []) l.fn(event);
      return stopped;
    },
    click(fieldset: FakeFieldset) {
      for (const l of listeners.click ?? []) {
        l.fn({ target: new FakeElement(fieldset.toggle) });
      }
    },
    input(target: FakeInput) {
      for (const l of listeners.input ?? []) l.fn({ target });
    },
    capturesSubmit: (listeners.submit ?? []).every((l) => l.capture),
  };
}

describe("the script's wiring", () => {
  const EXPRESSIONS = [
    "npm:@acme/sdk:1.* || 2.0.0-beta.*:false",
    "composer:acme/sdk:1.2.* || 1.5.* @pre",
    "maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0",
    "nuget:Acme.SDK:1.2.0-* || =1.2.0",
    "cargo:acme-core:1.*:false:dependency",
  ];

  it("turns the text of EVERY grants list of a form into rows before it is sent", async () => {
    const page = await wire();
    expect(page.capturesSubmit).toBe(true);
    const form = new FakeForm();
    const read = new FakeFieldset("read", form, true, EXPRESSIONS[0] as string);
    const publish = new FakeFieldset("publish", form, true, EXPRESSIONS[1] as string);
    const yank = new FakeFieldset("yank", form, false, "");
    const del = new FakeFieldset("delete", form, true, "# nothing\n");
    form.fieldsets = [read, publish, yank, del];
    expect(page.submit(form)).toBe(false);
    expect(read.rowValues()).toEqual([
      {
        eco: "npm",
        package: "@acme/sdk",
        versions: "1.* || 2.0.0-beta.*",
        transitive: false,
        dependency: false,
      },
    ]);
    // Before the fix only the first list was converted.
    expect(publish.rowValues()).toEqual([
      {
        eco: "composer",
        package: "acme/sdk",
        versions: "1.2.* || 1.5.* @pre",
        transitive: true,
        dependency: false,
      },
    ]);
    expect(del.rowValues()).toEqual([]);
    expect(yank.rowValues()).toEqual([]);
  });

  it("stops the form, and shows the error in the list that has it, when a later list is invalid", async () => {
    const page = await wire();
    const form = new FakeForm();
    const read = new FakeFieldset("read", form, true, EXPRESSIONS[0] as string);
    const publish = new FakeFieldset("publish", form, true, "cargo:acme-core:1.*\nrubygems:x");
    form.fieldsets = [read, publish];
    expect(page.submit(form)).toBe(true);
    expect(publish.error.hidden).toBe(false);
    expect(publish.error.textContent).toContain("line 2: unknown ecosystem rubygems");
    expect(read.error.hidden).toBe(true);
    // The text stays, so nothing typed is lost.
    expect(publish.text.value).toContain("rubygems:x");
    expect(publish.textPane.hidden).toBe(false);
  });

  it("leaves a form without grants lists alone", async () => {
    const page = await wire();
    expect(page.submit(new FakeForm())).toBe(false);
  });

  it("keeps full expressions through rows -> text -> rows -> text", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, false, "");
    form.fieldsets = [list];
    const grants: Grant[] = [
      grant("npm", "@acme/sdk", "1.* || 2.0.0-beta.*", false),
      grant("composer", "acme/sdk", "1.2.* || 1.5.* @pre"),
      grant("maven", "com.acme:sdk", ">=2.0.0-rc.2 <3.0.0"),
      grant("nuget", "Acme.SDK", "1.2.0-* || =1.2.0"),
      { ...grant("cargo", "acme-core", "1.*", false), dependency: true },
    ];
    list.setValues(grants);
    // rows -> text
    page.click(list);
    expect(list.textPane.hidden).toBe(false);
    expect(list.text.value).toBe(EXPRESSIONS.join("\n"));
    expect(list.toggle.textContent).toBe("Edit as rows");
    // text -> rows
    page.click(list);
    expect(list.textPane.hidden).toBe(true);
    expect(list.rowValues()).toEqual(
      grants.map((g) => ({
        eco: g.eco,
        package: g.package,
        versions: g.versions,
        transitive: g.transitive,
        dependency: g.dependency === true,
      })),
    );
    // and once more to text
    page.click(list);
    expect(list.text.value).toBe(EXPRESSIONS.join("\n"));
  });

  it("stays in the text view, with the error, when the text is not a grant list", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, true, "nonsense");
    form.fieldsets = [list];
    page.click(list);
    expect(list.textPane.hidden).toBe(false);
    expect(list.error.textContent).toContain("line 1: expected eco:package");
  });

  it("keeps the note of a saved grant when the rows are rebuilt, but not of an edited one", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, false, "");
    form.fieldsets = [list];
    list.setValues([grant("npm", "@acme/a", "1.*"), grant("npm", "@acme/b", "2.*")]);
    const [saved, edited] = list.list.rows as [FakeRow, FakeRow];
    saved.note = { id: "saved" };
    saved.field('[data-field="versions"]').defaultValue = "1.*";
    saved.field('[data-field="package"]').defaultValue = "@acme/a";
    saved.field('[data-field="eco"]').defaultValue = "npm";
    edited.note = { id: "edited" };
    edited.field('[data-field="versions"]').defaultValue = "3.*";
    page.click(list); // to text
    page.click(list); // back to rows
    const [first, second] = list.list.rows as [FakeRow, FakeRow];
    expect(first.note).toEqual({ id: "saved" });
    expect(first.field('[data-field="versions"]').defaultValue).toBe("1.*");
    // The note of the edited row described other versions.
    expect(second.note).toBeNull();
    // The kept row is still "as saved": a second round trip keeps its note too.
    page.click(list);
    page.click(list);
    expect((list.list.rows[0] as FakeRow).note).toEqual({ id: "saved" });
  });

  it("drops the note of a grant whose package or ecosystem was edited", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, false, "");
    form.fieldsets = [list];
    list.setValues([grant("npm", "@acme/b", "1.*"), grant("cargo", "a", "1.*")]);
    const [renamed, moved] = list.list.rows as [FakeRow, FakeRow];
    for (const [row, pkg, eco] of [
      [renamed, "@acme/a", "npm"],
      [moved, "a", "npm"],
    ] as const) {
      row.note = { id: pkg + eco };
      row.field('[data-field="versions"]').defaultValue = "1.*";
      row.field('[data-field="package"]').defaultValue = pkg;
      row.field('[data-field="eco"]').defaultValue = eco;
    }
    page.click(list);
    page.click(list);
    expect(list.list.rows.map((r) => (r as FakeRow).note)).toEqual([null, null]);
  });

  it("replaces the summary by a note to save while the versions differ from the saved ones", async () => {
    const page = await wire();
    const input = new FakeInput("1.*", "1.*");
    page.input(input);
    expect(input.summary.hidden).toBe(false);
    expect(input.stale.hidden).toBe(true);
    input.value = "2.*";
    page.input(input);
    expect(input.summary.hidden).toBe(true);
    expect(input.stale.hidden).toBe(false);
    input.value = " 1.* ";
    page.input(input);
    expect(input.summary.hidden).toBe(false);
    // A row without a summary (added in the browser) is left alone.
    const added = new FakeInput("x", "*");
    added.hasSummary = false;
    page.input(added);
    expect(added.stale.hidden).toBe(true);
  });
});
