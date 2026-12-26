/* DeFi Scoring – portfolio-import.js
 *
 * Read-only portfolio import with a preview before anything is added (#224
 * frames; data #229) at /research/portfolio/import/?id=prt_…  The server
 * parses and validates (session 11's parseImportFile / validateImport, PR
 * #426, contract docs/data-contracts/portfolio-adapter.md); this page shows
 * the result and collects the decisions the contract leaves to the person.
 *
 * Routes it calls (worker/handlers/portfolio-v1.js, #847):
 *   POST   /api/v1/portfolios/{id}/imports  { format: csv|json, text }
 *          → 201 { run_id, preview: validateImport result } | 400 invalid_row |
 *            400 invalid_format | 413 file_too_large | 422 unsupported_chain |
 *            409 too_many_open_previews, too_many_sources
 *   POST   /api/v1/portfolios/{id}/imports/{run_id}/confirm
 *          { choices: { [row]: asset_id|null }, accept_duplicates }
 *          → { written[] } | 409 invalid_transition | 422 choices_incomplete
 *   DELETE /api/v1/portfolios/{id}/imports/{run_id}   a preview checked again
 *
 * Rules kept (from the contract): nothing is imported while any row has an
 * error; a symbol is never resolved for the person, even with one
 * candidate; two rows for one asset are kept apart until the person agrees
 * to merge them; quantities are shown exactly as read; an unrecognised
 * contract is kept without an asset, never dropped. Importing reads
 * quantities only: it moves no funds and connects no wallet. No browser
 * storage; the file is read in memory and sent once per check.
 */
(function (root) {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  // The most one import takes: worker/handlers/portfolio-v1.js IMPORT_LIMITS.
  // research/portfolio/import/index.html states both.
  var MAX_BYTES = 131072, MAX_ROWS = 200;
  // What is wrong with a row: every code worker/lib/portfolio-import.js can
  // send. test/portfolio-import.mjs keeps them in step.
  var CODE = {
    required: "no quantity",
    negative: "quantity is negative",
    has_comma: "quantity has a comma in it. Write it with a point for decimals and nothing between thousands, such as 1234.5",
    not_decimal: "quantity is not a plain number. Write it with digits only and a point for decimals, such as 1234.5",
    must_be_string: "must be written as text, in quotes",
    identifier_required: "no asset id, contract or symbol",
    not_canonical: "not an asset id: those start with ast_",
    required_with_contract: "a contract needs its chain",
    not_an_address: "contract is not a valid address",
    not_iso8601: "date is not in YYYY-MM-DD form",
    unsupported_chain: "this chain is not supported yet",
    not_object: "the row is not a set of named values",
    too_many_cells: "the row has more values than there are columns"
  };
  // Why the file as a whole could not be read, from the same module.
  var FORMAT = {
    quantity_column_required: "There is no quantity column.",
    unterminated_quote: "A quoted value is not closed.",
    empty: "It is empty.",
    json_parse: "It is not valid JSON.",
    json_not_array: "The JSON is not a list of rows.",
    unknown_format: "Only CSV and JSON can be read.",
    not_text: "It is not text."
  };
  // Why the service refused the request (worker/handlers/portfolio-v1.js).
  var FULL = {
    too_many_open_previews: "Too many files are waiting for your confirmation in this portfolio. Confirm or discard one first.",
    too_many_sources: "This portfolio already holds the most imported files it can.",
    registry_unavailable: "The asset registry did not answer, so we could not tell which assets the rows name. Try again in a minute.",
    not_found: "We could not find this portfolio in your account.",
    secret_material_refused: "This looks like a wallet’s recovery phrase, so it was refused and not stored. Clear it from the box. An import never needs one, and you should never paste one into a website."
  };
  // Why a checked file could not be confirmed.
  var NOT_IMPORTED = {
    invalid_transition: "This preview is no longer open. Check the file again.",
    not_found: "This preview is no longer open. Check the file again.",
    choices_incomplete: "A row still needs your choice of asset.",
    duplicates_unconfirmed: "Rows for the same asset still need your yes to merge them."
  };
  // A code without words here is for the console, never for the reader.
  var unnamed = {};
  function words(map, code) {
    if (Object.prototype.hasOwnProperty.call(map, code)) return map[code];
    if (code && !unnamed[code] && root.console) { unnamed[code] = true; root.console.warn("[portfolio-import] no words for:", code); }
    return null;
  }
  function problem(x) {
    if (x.field === "quantity" && x.code === "must_be_string") return "quantity must be written as text so no digits are lost";
    return words(CODE, x.code) || "this value cannot be used";
  }
  function count(n, one, many) { return n + " " + (n === 1 ? one : many); }
  function shortRef(ref) {
    var m = /^([a-z0-9_-]+):(0x[0-9a-f]{40})$/i.exec(ref || "");
    return m ? m[1] + ":" + m[2].slice(0, 6) + "…" + m[2].slice(-4) : (ref || "");
  }
  // Exact sum of decimal strings (no floats).
  function addDec(list) {
    var scale = list.reduce(function (m, s) { return Math.max(m, (String(s).split(".")[1] || "").length); }, 0);
    var tot = list.reduce(function (acc, s) {
      var p = String(s).split("."); return acc + BigInt(p[0] + (p[1] || "").padEnd(scale, "0"));
    }, BigInt(0));
    var t = tot.toString().padStart(scale + 1, "0");
    var out = scale ? t.slice(0, -scale) + "." + t.slice(-scale) : t;
    return out.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  }
  function labels(assets) { var L = {}; (assets || []).forEach(function (a) { L[a.asset_id] = a.label || a.asset_id; }); return L; }

  // A body cell names its column: rows stack into labelled cards on a phone (research-account.css).
  function cell(label, html, attrs) { return "<td" + (attrs || "") + ' data-label="' + label + '">' + html + "</td>"; }

  // validateImport ok-result → preview html.
  function preview(res, L, decisions) {
    L = L || {}; decisions = decisions || { choices: {}, merge: {} };
    var pv = res.provenance || {}, warn = res.warnings || [];
    var dups = warn.filter(function (w) { return w.code === "duplicate_asset"; });
    var unknown = warn.filter(function (w) { return w.code === "unknown_asset"; });
    var dupRow = {};
    dups.forEach(function (d) { d.rows.forEach(function (r) { dupRow[r] = d; }); });
    var h = '<section aria-labelledby="pi-sum-h" data-section="summary"><h2 id="pi-sum-h">What we read</h2><p data-summary>' +
      esc(count(pv.rows, "row", "rows")) + " read: " + esc(pv.positions) + " position" + (pv.positions === 1 ? "" : "s") + " recognised or kept" +
      (pv.needs_choice ? ", " + esc(pv.needs_choice) + " need" + (pv.needs_choice === 1 ? "s" : "") + " your choice" : "") +
      (dups.length ? ", " + dups.length + " asset" + (dups.length === 1 ? "" : "s") + " on more than one row" : "") +
      (unknown.length ? ", " + unknown.length + " unrecognised contract" + (unknown.length === 1 ? "" : "s") : "") + ".</p>" +
      '<p class="pi-note">File fingerprint <code>' + esc(pv.file_sha256) + "</code>. Quantities are shown exactly as written.</p></section>";

    var t = '<div class="pf-scroll" role="region" tabindex="0" aria-label="Positions read from the file"><table class="pf-table"><caption>Positions read from the file</caption><thead><tr>' +
      '<th scope="col">Row</th><th scope="col">As written</th><th scope="col">Asset</th><th scope="col">Chain</th><th scope="col" class="pf-num">Quantity</th><th scope="col">Note</th></tr></thead><tbody>';
    (res.positions || []).forEach(function (p) {
      var row = p.provenance && p.provenance.row, d = dupRow[row];
      var note = p.asset_id == null ? "Unrecognised contract: kept without an asset, left out of priced totals" :
        d ? "Same asset as row" + (d.rows.length > 2 ? "s " : " ") + d.rows.filter(function (r) { return r !== row; }).join(", ") : "";
      t += '<tr data-row="' + esc(row) + '"' + (p.asset_id == null ? ' data-unknown' : "") + (d ? ' data-duplicate="' + esc(d.key) + '"' : "") + '><th scope="row" data-label="Row">' + esc(row) + "</th>" +
        cell("As written", "<code>" + esc(shortRef(p.raw_ref)) + "</code>" + (p.label ? '<span class="pf-src">' + esc(p.label) + "</span>" : ""), " data-wide") +
        cell("Asset", p.asset_id ? esc(L[p.asset_id] || p.asset_id) : '<span class="pf-none">not recognised</span>') + cell("Chain", esc(p.chain || "")) +
        cell("Quantity", esc(p.quantity), ' class="pf-num" data-quantity="' + esc(p.quantity) + '"') + cell("Note", esc(note), " data-wide") + "</tr>";
    });
    h += '<section aria-labelledby="pi-pos-h" data-section="positions"><h2 id="pi-pos-h">Positions</h2>' + t + "</tbody></table></div></section>";

    var q = "";
    (res.needs_choice || []).forEach(function (n) {
      var name = "choice-" + n.row, cur = decisions.choices[n.row];
      q += '<fieldset class="pi-codes" id="pi-choice-' + esc(n.row) + '" tabindex="-1" data-needs-choice="' + esc(n.row) + '"><legend>Row ' + esc(n.row) + ": “" + esc(n.symbol) + "”, quantity " + esc(n.quantity) +
        " — which asset is it?</legend>" + n.candidates.map(function (c) {
          var more = [c.chain, c.label && c.asset_id].filter(Boolean).join(", ");
          return '<label><input type="radio" name="' + name + '" value="' + esc(c.asset_id) + '"' + (cur === c.asset_id ? " checked" : "") + "> " + esc(c.label || c.asset_id) + (more ? ' <span class="pi-note">(' + esc(more) + ")</span>" : "") + "</label>";
        }).join("") + '<label><input type="radio" name="' + name + '" value=""' + (cur === "" ? " checked" : "") + "> Leave this row out</label>" +
        (n.candidates.length === 1 ? '<p class="pi-note">Only one asset uses this symbol, but symbols are not unique over time, so we ask rather than guess.</p>' : "") + "</fieldset>";
    });
    dups.forEach(function (d) {
      var qs = (res.positions || []).filter(function (p) { return d.rows.indexOf(p.provenance && p.provenance.row) >= 0; }).map(function (p) { return p.quantity; });
      q += '<div class="tr-field"><label><input type="checkbox" name="merge" value="' + esc(d.key) + '"' + (decisions.merge[d.key] ? " checked" : "") + "> <span>Rows " + esc(d.rows.join(" and ")) +
        " are the same asset (" + esc(L[d.key] || d.key) + "). Merge them into one lot of <strong data-merged=\"" + esc(addDec(qs)) + '">' + esc(addDec(qs)) + "</strong>.</span></label>" +
        '<p class="pi-note">Leave unticked to go back and fix the file. Both rows stay listed as sources either way.</p></div>';
    });
    if (q) h += '<section aria-labelledby="pi-q-h" data-section="decisions"><h2 id="pi-q-h">Your decisions</h2>' + q + "</section>";
    return h;
  }

  // What still blocks confirming.
  function blockers(res, decisions) {
    var out = [];
    (res.needs_choice || []).forEach(function (n) { if (!(n.row in decisions.choices)) out.push({ id: "pi-choice-" + n.row, text: "Choose the asset for row " + n.row + " (“" + n.symbol + "”), or leave it out." }); });
    (res.warnings || []).filter(function (w) { return w.code === "duplicate_asset"; }).forEach(function (d) {
      if (!decisions.merge[d.key]) out.push({ id: "pi-merge-" + d.key, text: "Rows " + d.rows.join(" and ") + " are the same asset: agree to merge them, or fix the file." });
    });
    return out;
  }
  // How many rows go in, given the decisions. Rows of one asset become one
  // position, so this is not the number of positions the import will add.
  function rowsIn(res, decisions) {
    return (res.positions || []).length + (res.needs_choice || []).filter(function (n) { return decisions.choices[n.row]; }).length;
  }

  // A spreadsheet that writes decimals with a comma puts semicolons between the
  // columns, so the whole header line arrives as one unknown column.
  function semicolons(b) { return b.reason === "unknown_columns" && (b.columns || []).length === 1 && b.columns[0].indexOf(";") >= 0; }

  function refusal(r) {
    var b = r.body || {};
    if (b.error === "invalid_row" || b.error === "unsupported_chain") {
      return '<div class="pi-error" role="alert" data-refusal="' + esc(b.error) + '"><p><strong>Nothing was imported.</strong> ' + esc((b.rows || []).length) + " row" + ((b.rows || []).length === 1 ? " needs" : "s need") + " fixing in the file:</p><p>Row 1 is the first position. The line with the column names and empty lines are not counted.</p></div>" +
        '<div class="pf-scroll" role="region" tabindex="0" aria-label="Rows to fix"><table class="pf-table"><caption>Rows to fix</caption><thead><tr><th scope="col">Row</th><th scope="col">Column</th><th scope="col">Problem</th></tr></thead><tbody>' +
        (b.rows || []).map(function (x) { var why = problem(x); return '<tr data-row-error="' + esc(x.row) + '"><th scope="row" data-label="Row">' + esc(x.row) + "</th>" + cell("Column", x.field === "row" ? "Whole row" : esc(x.field)) + cell("Problem", esc(why.charAt(0).toUpperCase() + why.slice(1)), " data-wide") + "</tr>"; }).join("") + "</tbody></table></div>";
    }
    if (b.error === "invalid_format") return '<div class="pi-error" role="alert" data-refusal="invalid_format"><p><strong>The file could not be read.</strong> ' +
      esc(semicolons(b) ? "Its columns are separated by semicolons. Separate them with commas, and write quantities with a point for decimals, such as 1234.5." :
        b.reason === "unknown_columns" ? "Unknown column" + ((b.columns || []).length === 1 ? "" : "s") + ": " + (b.columns || []).join(", ") + ". Allowed: asset_id, chain, contract, symbol, quantity, label, as_of." :
        words(FORMAT, b.reason) || "It is not a CSV or JSON file in a form we can read.") + " Nothing was imported.</p></div>";
    if (b.error === "file_too_large" || r.status === 413) {
      // Only the limit the file broke is known when the service refuses it.
      var limits = [b.max_bytes && Math.round(b.max_bytes / 1024) + " KB", b.max_rows && b.max_rows + " rows"].filter(Boolean);
      return '<div class="pi-error" role="alert" data-refusal="file_too_large"><p><strong>The file is too large.</strong> ' +
        (limits.length ? "The limit is " + esc(limits.join(" or ")) + ". " : "") + "Nothing was imported. Split it into smaller files and import them one after another.</p></div>";
    }
    // Other refusals of the service itself: b.ok is false. A route that is not
    // served answers in another shape and is not a refusal.
    if (b.ok === false && r.status < 500 || b.error === "registry_unavailable") return '<div class="pi-error" role="alert" data-refusal="' + esc(b.error) + '"><p><strong>Nothing was imported.</strong> ' +
      esc(words(FULL, b.error) || "The import service could not use this request.") + "</p></div>";
    return null;
  }
  // What to say when confirming failed. No answer is not a no: the rows may
  // have been written. Confirming one preview twice writes them once.
  function notImported(r) {
    var b = r.body || {};
    if (!r.status || r.status >= 500) return "<strong>We cannot tell whether this was imported.</strong> The import service did not answer. Your decisions are kept. Press Import again: the rows are added only once.";
    return "<strong>Not imported.</strong> " + esc(words(NOT_IMPORTED, b.error) || (r.status === 404 ? NOT_IMPORTED.not_found : "The import service did not accept it. Your decisions are kept, so you can try again."));
  }

  root.DefiPortfolioImport = { preview: preview, blockers: blockers, rowsIn: rowsIn, refusal: refusal, notImported: notImported, addDec: addDec, MAX_BYTES: MAX_BYTES, MAX_ROWS: MAX_ROWS };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("portfolio-import");
  var S = root.DefiStatus, A = root.DefiAccess;
  if (!view || !S || !A) return;
  var form = doc.getElementById("pi-form"), out = doc.getElementById("pi-out");
  var id = /^prt_[A-Za-z0-9_-]{1,64}$/.test(new URLSearchParams(root.location.search).get("id") || "") ? new URLSearchParams(root.location.search).get("id") : "";
  var state = { res: null, L: {}, decisions: { choices: {}, merge: {} }, run: null, source: null };
  function say(m) { S.announce(view, m); }
  async function post(path, body, method) {
    try {
      var res = await root.fetch((root.DEFI_API_BASE || "").replace(/\/$/, "") + "/api/v1/portfolios/" + encodeURIComponent(id) + path, {
        method: method || "POST", credentials: "include", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      if (!j && res.ok && res.status !== 204) throw new Error("unreadable answer");
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" } }; }
  }
  if (!id) {
    var list = view.dataset.portfolios; // set by the page only when the list of portfolios exists
    form.hidden = true;
    out.innerHTML = list ? S.block("empty", { title: "Import", detail: "No portfolio chosen. Open one of your portfolios and choose “Import holdings from a CSV or JSON file”.", action: { label: "Your portfolios", href: list } })
      : S.block("unavailable", { title: "Import", detail: "Portfolios are not available yet, so there is nothing to import into.", action: { label: "Back to the asset index", href: "/research/" } });
    say(list ? "No portfolio chosen." : "Portfolios are not available yet.");
    return;
  }
  doc.getElementById("pi-back").href = "/research/portfolio/?id=" + encodeURIComponent(id);

  function drawPreview(focusId) {
    var b = blockers(state.res, state.decisions);
    out.innerHTML = preview(state.res, state.L, state.decisions) +
      '<section aria-labelledby="pi-go-h" data-section="confirm"><h2 id="pi-go-h">Confirm</h2>' +
      (b.length ? '<div class="tr-errsum" id="pi-blockers" tabindex="-1" role="group" aria-labelledby="pi-blk-h"><p id="pi-blk-h"><strong>Before importing:</strong></p><ul>' +
        b.map(function (x) { return '<li><a href="#' + esc(x.id) + '">' + esc(x.text) + "</a></li>"; }).join("") + "</ul></div>" : "") +
      '<p class="pf-acts"><button type="button" class="pf-act" data-confirm' + (b.length ? ' aria-disabled="true"' : "") + ">Import" + (b.length ? "" : " " + esc(count(rowsIn(state.res, state.decisions), "row", "rows"))) + "</button> " +
      '<span class="pi-note">Reads quantities only. Nothing moves, and no wallet is connected.</span></p><div id="pi-msg"></div></section>';
    // Anchor ids for the merge checkboxes.
    out.querySelectorAll('input[name="merge"]').forEach(function (c) { c.id = "pi-merge-" + c.value; });
    out.querySelectorAll('input[type="radio"]').forEach(function (rad) {
      rad.addEventListener("change", function () { state.decisions.choices[rad.name.slice(7)] = rad.value; drawPreview(rad.name + "|" + rad.value); });
    });
    out.querySelectorAll('input[name="merge"]').forEach(function (c) {
      c.addEventListener("change", function () { state.decisions.merge[c.value] = c.checked; drawPreview("merge|" + c.value); });
    });
    out.querySelector("[data-confirm]").addEventListener("click", confirm);
    if (focusId) {
      var p = focusId.split("|"), el = p[0] === "merge" ? out.querySelector('input[name="merge"][value="' + p[1] + '"]') : out.querySelector('input[name="' + p[0] + '"][value="' + p[1] + '"]');
      if (el) el.focus();
    }
  }

  async function confirm() {
    var b = blockers(state.res, state.decisions);
    if (b.length) { var bl = doc.getElementById("pi-blockers"); bl.focus(); say(count(b.length, "decision", "decisions") + " needed before importing."); return; }
    var btn = out.querySelector("[data-confirm]");
    btn.setAttribute("aria-busy", "true"); btn.disabled = true;
    var choices = {};
    Object.keys(state.decisions.choices).forEach(function (row) { choices[row] = state.decisions.choices[row] || null; });
    // Nothing gets here with a duplicate left unticked, so this is the person's yes to every merge.
    var merged = Object.keys(state.decisions.merge).some(function (k) { return state.decisions.merge[k]; });
    state.asked = true;
    var r = await post("/imports/" + encodeURIComponent(state.run) + "/confirm", { choices: choices, accept_duplicates: merged });
    btn.removeAttribute("aria-busy"); btn.disabled = false;
    if (r.ok && Array.isArray(r.body.written)) {
      out.innerHTML = '<div class="rs-historical" data-banner="imported" role="status" tabindex="-1" id="pi-done"><strong>Imported.</strong> ' + esc(count(r.body.written.length, "position", "positions")) +
        ' added. <a href="/research/portfolio/?id=' + encodeURIComponent(id) + '">See the exposure</a></div>';
      form.reset(); state.res = null; state.run = null; state.source = null;
      doc.getElementById("pi-done").focus();
      say("Imported.");
      return;
    }
    // Beside the button that was pressed, which lost the focus while it was disabled.
    var box = doc.getElementById("pi-msg");
    box.innerHTML = r.status === 401 || r.status === 402 || r.status === 403 || r.status === 429
      ? '<div class="rs-historical" data-banner="not-imported" role="status"><strong>Not imported.</strong> Your decisions are kept while this page stays open.</div>' + A.html(r, { feature: "Portfolio import" })
      : '<div class="rs-historical" data-banner="not-imported" role="status">' + notImported(r) + "</div>";
    btn.focus();
    box.scrollIntoView({ block: "center" });
  }

  function isJson(text) { return /^\s*[\[{]/.test(text); }
  function tooLarge(text, json) {
    if (new Blob([text]).size > MAX_BYTES) return true;
    // CSV only, one header line; an empty line and a break inside quotes are no
    // row. A JSON row may span several lines, so the service counts those.
    return !json && text.replace(/"[^"]*"/g, "").split(/\r\n|\r|\n/).filter(function (line) { return line.trim(); }).length > MAX_ROWS + 1;
  }
  function refuseLarge() {
    out.innerHTML = refusal({ status: 413, body: { error: "file_too_large", max_bytes: MAX_BYTES, max_rows: MAX_ROWS } });
    say("File too large. Nothing was imported.");
  }

  // Refuse before the text reaches the box: some browsers (Chromium 161) freeze for many seconds
  // laying out tens of thousands of lines in a textarea.
  form.elements.paste.addEventListener("paste", function (ev) {
    var add = ev.clipboardData ? ev.clipboardData.getData("text") : "", box = form.elements.paste;
    if (!add || !tooLarge(box.value.slice(0, box.selectionStart) + add + box.value.slice(box.selectionEnd), isJson(box.value.slice(0, box.selectionStart) + add))) return;
    ev.preventDefault();
    refuseLarge();
  });

  form.addEventListener("submit", async function (ev) {
    ev.preventDefault();
    if (out.getAttribute("aria-busy") === "true") return;
    var f = form.elements.file.files && form.elements.file.files[0];
    var text;
    try { text = f ? await f.text() : form.elements.paste.value; } catch (e) {
      // The browser refuses a file that was changed or moved after it was chosen.
      form.elements.file.value = ""; out.innerHTML = "";
      var bad = doc.getElementById("pi-src-err"); bad.hidden = false; bad.textContent = "This file was changed or moved after you chose it. Choose it again.";
      form.elements.file.focus(); say("The file could not be read. Choose it again."); return;
    }
    var fmt = f ? (/\.json$/i.test(f.name) ? "json" : "csv") : (isJson(text) ? "json" : "csv");
    var err = doc.getElementById("pi-src-err");
    if (!text.trim()) { err.hidden = false; err.textContent = "Choose a file or paste rows first."; form.elements.paste.setAttribute("aria-invalid", "true"); form.elements.paste.focus(); say("Nothing to check."); return; }
    err.hidden = true; form.elements.paste.removeAttribute("aria-invalid");
    if (tooLarge(text, fmt === "json")) { refuseLarge(); return; }
    out.setAttribute("aria-busy", "true");
    // Checking again replaces the preview on the page, so the old one is closed on the server too.
    var before = "";
    if (state.run) {
      var gone = await post("/imports/" + encodeURIComponent(state.run), null, "DELETE");
      if (gone.status === 409 && gone.body.status === "confirmed" || state.asked && !gone.ok) {
        state.source = null; // the rows of that file stay: this is a second import
        before = gone.status === 409 ? "The file before this one was imported after all: its positions are in the portfolio." : "We could not find out whether the file before this one was imported. Look at the portfolio before you import this one.";
      }
      state.run = null; state.asked = false;
    }
    var body = { format: fmt, text: text };
    if (state.source) body.source_id = state.source; // the same import, corrected: not a second source
    var r = await post("/imports", body);
    out.removeAttribute("aria-busy");
    // Whatever becomes of this file, the reader learns what became of the one before it.
    function show(html) { out.innerHTML = (before ? '<div class="rs-historical" data-banner="earlier" role="status">' + esc(before) + "</div>" : "") + html; }
    if (r.status === 401 || r.status === 402 || r.status === 403 || r.status === 429) { show(A.html(r, { feature: "Portfolio import" })); say("Nothing was imported. " + out.querySelector(".defi-access__label").textContent + "."); return; }
    var ref = !r.ok && refusal(r);
    if (ref) {
      show(ref);
      var t = out.querySelector("[data-refusal]"); t.tabIndex = -1; t.focus();
      say("Nothing was imported." + (/^(invalid_row|unsupported_chain|invalid_format|file_too_large)$/.test(t.getAttribute("data-refusal")) ? " The file needs fixing." : ""));
      return;
    }
    if (!r.ok || !r.body.preview) {
      show(S.block("unavailable", { title: "Import", detail: r.status === 404 ? "The import service is not available yet. Nothing was imported." :
        "The import service did not answer. Nothing was imported. Your rows are still in the form: press “Check the file” to try again." }));
      say(r.status === 404 ? "Import is not available yet. Nothing was imported." : "The import service did not answer. Nothing was imported.");
      return;
    }
    state.res = r.body.preview; state.run = r.body.run_id; state.source = r.body.source_id; state.L = labels(r.body.assets || state.res.assets); state.decisions = { choices: {}, merge: {} };
    (state.res.needs_choice || []).forEach(function (n) { n.candidates.forEach(function (c) { if (c.label) state.L[c.asset_id] = c.label; }); });
    drawPreview();
    var h = doc.getElementById("pi-sum-h"); h.tabIndex = -1; h.focus();
    if (before) h.insertAdjacentHTML("beforebegin", '<div class="rs-historical" data-banner="earlier" role="status">' + esc(before) + "</div>");
    var b = blockers(state.res, state.decisions);
    say("Preview ready. " + count((state.res.positions || []).length, "position", "positions") + (b.length ? "; " + count(b.length, "decision", "decisions") + " needed." : "; nothing needs a decision."));
  });
})(typeof window !== "undefined" ? window : globalThis);
