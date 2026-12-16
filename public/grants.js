// Serverless Registry panel: the grants of a credential as text, next to the rows.
// One grant per line in the shorthand of `sreg` and docs/api.md 5.1,
// `eco:package[:versions][:true|:false][:dependency]`, so a list can be copied, pasted and kept in
// a file. The versions are an expression of the shared grant syntax (`1.* || 2.0.0-beta.*`,
// `>=1.2.0 <2.0.0 @pre`, ...): this script never reads them, it only moves the text between the
// rows and the text view, spaces, `||`, `*` and `@pre` included.
// The rows stay the form: the text is read into rows (and the rows into text) when the view
// is switched and when the form is sent, so the code that saves them does not change. The
// Worker validates the grants (and says which clause is wrong). No dependencies, no inline
// scripts.
"use strict";

// The pure part: lines <-> grants. `GrantText` is a global of the classic script, which the
// tests read the same way.
const GrantText = (function () {
  // The first two `:` split `eco:package:versions` (for maven, whose names are
  // `group:artifact`, the first three); a rest that ends in `:dependency` and/or `:true` or
  // `:false` carries the flags, so the versions in front of them stay intact (an expression has
  // no `:` of its own). Mirrors `parseGrantShorthand` in src/core/grants.ts and
  // `Grant::parse_shorthand` of the CLI.
  // `opens` is the `transitive` of a line without the suffix: `true` for credential grants,
  // `false` for the public grants, which open no dependencies unless told to.
  function parseLine(line, ecosystems, opens) {
    const first = line.indexOf(":");
    if (first === -1) {
      throw new Error("expected eco:package[:versions] (see the cheat sheet)");
    }
    const eco = line.slice(0, first).trim();
    if (ecosystems.indexOf(eco) === -1) {
      throw new Error("unknown ecosystem " + eco + " (use " + ecosystems.join(", ") + ")");
    }
    const nameColon = eco === "maven" ? line.indexOf(":", first + 1) : first;
    const second = nameColon === -1 ? -1 : line.indexOf(":", nameColon + 1);
    const pkg = (second === -1 ? line.slice(first + 1) : line.slice(first + 1, second)).trim();
    if (pkg === "") throw new Error("missing package");
    let versions = second === -1 ? "*" : line.slice(second + 1);
    let transitive = opens;
    let dependency = false;
    const marker = /(?:^|:)dependency$/.exec(versions);
    if (marker !== null) {
      dependency = true;
      versions = versions.slice(0, marker.index);
    }
    const suffix = /:(true|false)$/.exec(versions);
    if (suffix !== null) {
      transitive = suffix[1] === "true";
      versions = versions.slice(0, suffix.index);
    }
    const grant = {
      eco: eco,
      package: pkg,
      versions: versions.trim() || "*",
      transitive: transitive,
    };
    if (dependency) grant.dependency = true;
    return grant;
  }

  // Throws an Error naming the line (`line 3: …`); blank lines and `#` comments are skipped.
  function parse(text, ecosystems, opens) {
    const byDefault = opens !== false;
    const grants = [];
    text.split(/\r?\n/).forEach(function (raw, index) {
      const line = raw.trim();
      if (line === "" || line.charAt(0) === "#") return;
      try {
        grants.push(parseLine(line, ecosystems, byDefault));
      } catch (err) {
        throw new Error("line " + (index + 1) + ": " + err.message, { cause: err });
      }
    });
    return grants;
  }

  // `transitive` only means something for read grants, so it is written for those only, and
  // only when it differs from the default (`opens`: on, except for the public grants).
  function format(grants, withTransitive, opens) {
    const byDefault = opens !== false;
    return grants
      .map(function (g) {
        const line = g.eco + ":" + g.package + ":" + (g.versions || "*");
        const flags =
          withTransitive && (g.transitive !== false) !== byDefault
            ? byDefault
              ? ":false"
              : ":true"
            : "";
        return line + flags + (withTransitive && g.dependency === true ? ":dependency" : "");
      })
      .join("\n");
  }

  return { parse: parse, format: format };
})();

// The wiring: only in a browser, only on forms that have grants.
if (typeof document !== "undefined") {
  (function () {
    let keys = 0;

    function pane(fieldset, name) {
      return fieldset.querySelector("[data-grants-" + name + "-pane]");
    }

    // The ecosystems this registry serves: the options of the row template's select.
    function ecosystems() {
      const template = document.getElementById("grant-row");
      const select = template ? template.content.querySelector('[data-field="eco"]') : null;
      return select
        ? Array.prototype.map.call(select.options, function (option) {
            return option.value;
          })
        : [];
    }

    function rowsOf(fieldset) {
      return Array.prototype.map
        .call(fieldset.querySelectorAll("[data-grant-row]"), function (row) {
          const field = function (name) {
            return row.querySelector('[data-field="' + name + '"]');
          };
          return {
            eco: field("eco").value,
            package: field("package").value.trim(),
            versions: field("versions").value.trim() || "*",
            transitive: field("transitive").checked,
            dependency: field("dependency") ? field("dependency").checked : false,
          };
        })
        .filter(function (grant) {
          return grant.package !== "";
        });
    }

    // What identifies a stored grant for its note: ecosystem, package and versions.
    function noteKey(eco, source, versions) {
      const field = source.querySelector ? source.querySelector('[data-field="package"]') : null;
      const name = field ? field.value : source.package;
      return eco + "\n" + String(name).trim() + "\n" + String(versions).trim();
    }

    // The ecosystem a row was rendered with (a select has no `defaultValue`).
    function savedEco(select) {
      const options = select.options;
      if (!options) return String(select.defaultValue || "");
      for (const option of options) {
        if (option.defaultSelected) return option.value;
      }
      return options.length > 0 ? options[0].value : "";
    }

    // Replaces the rows with one per grant, built from the page's row template.
    function setRows(fieldset, grants) {
      const template = document.getElementById("grant-row");
      const rows = fieldset.querySelector("[data-grant-rows]");
      if (!template || !rows) return;
      // The notes of the rows whose versions are as saved (the summary, the migration badge
      // and its button) stay with those rows when the rows are rebuilt; an edited row's note
      // describes something else.
      const notes = {};
      Array.prototype.forEach.call(fieldset.querySelectorAll("[data-grant-row]"), function (old) {
        const note = old.querySelector("[data-grant-note]");
        const input = old.querySelector('[data-field="versions"]');
        const eco = old.querySelector('[data-field="eco"]');
        const pkg = old.querySelector('[data-field="package"]');
        if (!note || input.value.trim() !== String(input.defaultValue || "").trim()) return;
        // A renamed package or another ecosystem is another grant: the note is not its own.
        if (pkg.value.trim() !== String(pkg.defaultValue || "").trim()) return;
        if (eco.value !== savedEco(eco)) return;
        const key = noteKey(eco.value, old, input.value);
        (notes[key] = notes[key] || []).push(note);
      });
      rows.textContent = "";
      grants.forEach(function (grant) {
        const row = template.content.cloneNode(true);
        const key = "text-" + ++keys;
        // In the create form (two lists) the field names carry the role of the list.
        const role = fieldset.getAttribute("data-grant-role");
        if (role && fieldset.closest("form").hasAttribute("data-credential-form")) {
          row.querySelectorAll("[name]").forEach(function (input) {
            input.name = role + "_" + input.name;
          });
        }
        row.querySelector("[data-grant-key]").value = key;
        const transitive = row.querySelector('[data-field="transitive"]');
        transitive.value = key;
        transitive.checked = grant.transitive;
        const dependency = row.querySelector('[data-field="dependency"]');
        if (dependency) {
          dependency.value = key;
          dependency.checked = grant.dependency === true;
        }
        row.querySelector('[data-field="eco"]').value = grant.eco;
        row.querySelector('[data-field="package"]').value = grant.package;
        const versions = row.querySelector('[data-field="versions"]');
        versions.value = grant.versions;
        const kept = notes[noteKey(grant.eco, grant, grant.versions)];
        if (kept && kept.length > 0) {
          // As saved: the edit check compares with this.
          versions.defaultValue = grant.versions;
          row.querySelector('[data-field="package"]').defaultValue = grant.package;
          const eco = row.querySelector('[data-field="eco"]');
          eco.defaultValue = grant.eco;
          if (eco.options && eco.selectedIndex >= 0)
            eco.options[eco.selectedIndex].defaultSelected = true;
          row.querySelector("[data-grant-row]").appendChild(kept.shift());
        }
        rows.appendChild(row);
      });
    }

    function showError(fieldset, message) {
      const error = fieldset.querySelector("[data-grants-text-error]");
      error.textContent = message || "";
      error.hidden = !message;
    }

    // The `transitive` of a grant that does not say: off for the public grants.
    function opensByDefault(fieldset) {
      return fieldset.getAttribute("data-transitive-default") !== "false";
    }

    function inTextMode(fieldset) {
      return !pane(fieldset, "text").hidden;
    }

    // Text -> rows. False (the error shown, the text kept) when a line is not a grant.
    function applyText(fieldset) {
      const text = fieldset.querySelector("[data-grants-text]");
      const read = fieldset.getAttribute("data-grant-kind") === "read";
      try {
        const grants = GrantText.parse(text.value, ecosystems(), opensByDefault(fieldset));
        // `dependency` only means something for read grants.
        setRows(
          fieldset,
          read
            ? grants
            : grants.map(function (g) {
                return {
                  eco: g.eco,
                  package: g.package,
                  versions: g.versions,
                  transitive: g.transitive,
                };
              }),
        );
      } catch (err) {
        showError(fieldset, err.message);
        return false;
      }
      showError(fieldset, "");
      return true;
    }

    function show(fieldset, mode) {
      const toggle = fieldset.querySelector("[data-grants-toggle]");
      if (mode === "text") {
        const read = fieldset.getAttribute("data-grant-kind") === "read";
        fieldset.querySelector("[data-grants-text]").value = GrantText.format(
          rowsOf(fieldset),
          read,
          opensByDefault(fieldset),
        );
        showError(fieldset, "");
      } else if (!applyText(fieldset)) {
        return;
      }
      pane(fieldset, "text").hidden = mode !== "text";
      pane(fieldset, "rows").hidden = mode === "text";
      toggle.textContent = mode === "text" ? "Edit as rows" : "Edit as text";
    }

    document.addEventListener("click", function (event) {
      const target = event.target instanceof Element ? event.target : null;
      const toggle = target ? target.closest("[data-grants-toggle]") : null;
      if (!toggle) return;
      const fieldset = toggle.closest("[data-grants]");
      show(fieldset, inTextMode(fieldset) ? "rows" : "text");
    });

    // A form sent from the text view: the text becomes the rows first (capturing, so before
    // `app.js` reads them), in EVERY grants list of the form (the create form has four); a line
    // that is not a grant stops the form, and each list shows its own error.
    document.addEventListener(
      "submit",
      function (event) {
        const form = event.target instanceof HTMLFormElement ? event.target : null;
        if (!form) return;
        let refused = false;
        form.querySelectorAll("[data-grants]").forEach(function (fieldset) {
          if (!pane(fieldset, "text") || !inTextMode(fieldset)) return;
          if (!applyText(fieldset)) refused = true;
        });
        if (refused) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      true,
    );

    // A summary describes the saved versions: once the field is edited it is replaced by a
    // note to save (and comes back when the text is as saved again).
    document.addEventListener("input", function (event) {
      const field = event.target instanceof Element ? event.target : null;
      if (!field || field.getAttribute("data-field") !== "versions") return;
      const row = field.closest("[data-grant-row]");
      const summary = row ? row.querySelector("[data-grant-summary]") : null;
      if (!summary) return;
      const edited = field.value.trim() !== String(field.defaultValue || "").trim();
      summary.hidden = edited;
      const stale = row.querySelector("[data-grant-stale]");
      if (stale) stale.hidden = !edited;
    });

    // The toggle needs scripts, so it is rendered hidden.
    document.querySelectorAll("[data-grants-toggle]").forEach(function (toggle) {
      toggle.hidden = false;
    });
  })();
}
