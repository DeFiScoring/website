/* DeFi Scoring – portfolio-import.js
 *
 * Read-only portfolio import with a preview before anything is kept (#224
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
  var MAX_BYTES = 524288, MAX_ROWS = 5000; // worker/lib/portfolio-import.js DEFAULT_LIMITS
  var CODE = {
    negative: "quantity is negative",
    not_decimal: "quantity is not a plain decimal (no exponents or separators)",
    must_be_string: "quantity must be written as text so no digits are lost",
    identifier_required: "no asset id, contract or symbol",
    not_an_address: "contract is not a valid address",
    not_iso8601: "date is not in YYYY-MM-DD form",
    unsupported_chain: "this chain is not supported yet"
  };
  var FULL = {
    too_many_open_previews: "Too many files are waiting for your confirmation in this portfolio. Confirm or discard one first.",
    too_many_sources: "This portfolio already holds the most imported files it can."
  };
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

  // A body cell names its column: rows stack into labelled cards on a phone (research.css).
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
      esc(pv.rows) + " rows read: " + esc(pv.positions) + " position" + (pv.positions === 1 ? "" : "s") + " recognised or kept" +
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
          return '<label><input type="radio" name="' + name + '" value="' + esc(c.asset_id) + '"' + (cur === c.asset_id ? " checked" : "") + "> " + esc(c.label || c.asset_id) + " <span class=\"pi-note\">(" + esc(c.chain) + ", " + esc(c.asset_id) + ")</span></label>";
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

  function refusal(r) {
    var b = r.body || {};
    if (b.error === "invalid_row" || b.error === "unsupported_chain") {
      return '<div class="pi-error" role="alert" data-refusal="' + esc(b.error) + '"><p><strong>Nothing was imported.</strong> ' + esc((b.rows || []).length) + " row" + ((b.rows || []).length === 1 ? " needs" : "s need") + " fixing in the file:</p></div>" +
        '<div class="pf-scroll" role="region" tabindex="0" aria-label="Rows to fix"><table class="pf-table"><caption>Rows to fix</caption><thead><tr><th scope="col">Row</th><th scope="col">Column</th><th scope="col">Problem</th></tr></thead><tbody>' +
        (b.rows || []).map(function (x) { return '<tr data-row-error="' + esc(x.row) + '"><th scope="row" data-label="Row">' + esc(x.row) + "</th>" + cell("Column", esc(x.field)) + cell("Problem", esc(CODE[x.code] || String(x.code).replace(/_/g, " ")), " data-wide") + "</tr>"; }).join("") + "</tbody></table></div>";
    }
    if (b.error === "invalid_format") return '<div class="pi-error" role="alert" data-refusal="invalid_format"><p><strong>The file could not be read.</strong> ' +
      esc(b.reason === "unknown_columns" ? "Unknown column" + ((b.columns || []).length === 1 ? "" : "s") + ": " + (b.columns || []).join(", ") + ". Allowed: asset_id, chain, contract, symbol, quantity, label, as_of." :
        b.reason === "quantity_column_required" ? "There is no quantity column." : b.reason === "unterminated_quote" ? "A quoted value is not closed." : String(b.reason || "unknown format").replace(/_/g, " ") + ".") + " Nothing was imported.</p></div>";
    if (b.error === "file_too_large" || r.status === 413) return '<div class="pi-error" role="alert" data-refusal="file_too_large"><p><strong>The file is too large.</strong> The limit is ' +
      esc(Math.round((b.max_bytes || MAX_BYTES) / 1024)) + " KB" + (b.max_rows ? " or " + esc(b.max_rows) + " rows" : "") + ". Nothing was imported.</p></div>";
    return null;
  }

  root.DefiPortfolioImport = { preview: preview, blockers: blockers, refusal: refusal, addDec: addDec, MAX_BYTES: MAX_BYTES, MAX_ROWS: MAX_ROWS };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("portfolio-import");
  var S = root.DefiStatus, A = root.DefiAccess;
  if (!view || !S || !A) return;
  var form = doc.getElementById("pi-form"), out = doc.getElementById("pi-out"), banners = doc.getElementById("pi-banners");
  var id = /^prt_[A-Za-z0-9_-]{1,64}$/.test(new URLSearchParams(root.location.search).get("id") || "") ? new URLSearchParams(root.location.search).get("id") : "";
  var state = { res: null, L: {}, decisions: { choices: {}, merge: {} }, run: null, source: null };
  function say(m) { S.announce(view, m); }
  async function post(path, body, method) {
    try {
      var res = await root.fetch((root.DEFI_API_BASE || "").replace(/\/$/, "") + "/api/v1/portfolios/" + encodeURIComponent(id) + path, {
        method: method || "POST", credentials: "include", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" } }; }
  }
  if (!id) {
    form.hidden = true;
    out.innerHTML = S.block("empty", { title: "Import", detail: "No portfolio chosen. Open one of your portfolios and choose Import." });
    return;
  }
  doc.getElementById("pi-back").href = "/research/portfolio/?id=" + encodeURIComponent(id);

  function drawPreview(focusId) {
    var b = blockers(state.res, state.decisions);
    out.innerHTML = preview(state.res, state.L, state.decisions) +
      '<section aria-labelledby="pi-go-h" data-section="confirm"><h2 id="pi-go-h">Confirm</h2>' +
      (b.length ? '<div class="tr-errsum" id="pi-blockers" tabindex="-1" role="group" aria-labelledby="pi-blk-h"><p id="pi-blk-h"><strong>Before importing:</strong></p><ul>' +
        b.map(function (x) { return '<li><a href="#' + esc(x.id) + '">' + esc(x.text) + "</a></li>"; }).join("") + "</ul></div>" : "") +
      '<p><button type="button" class="pf-act" data-confirm' + (b.length ? ' aria-disabled="true"' : "") + ">Import " + esc((state.res.positions || []).length) + " position(s)</button> " +
      '<span class="pi-note">Reads quantities only. Nothing moves, and no wallet is connected.</span></p></section>';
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
    if (b.length) { var bl = doc.getElementById("pi-blockers"); bl.focus(); say(b.length + " decision(s) needed before importing."); return; }
    var btn = out.querySelector("[data-confirm]");
    btn.setAttribute("aria-busy", "true"); btn.disabled = true;
    var choices = {};
    Object.keys(state.decisions.choices).forEach(function (row) { choices[row] = state.decisions.choices[row] || null; });
    // Nothing gets here with a duplicate left unticked, so this is the person's yes to every merge.
    var merged = Object.keys(state.decisions.merge).some(function (k) { return state.decisions.merge[k]; });
    var r = await post("/imports/" + encodeURIComponent(state.run) + "/confirm", { choices: choices, accept_duplicates: merged });
    btn.removeAttribute("aria-busy"); btn.disabled = false;
    if (r.ok && Array.isArray(r.body.written)) {
      out.innerHTML = '<div class="rs-historical" data-banner="imported" role="status" tabindex="-1" id="pi-done"><strong>Imported.</strong> ' + esc(r.body.written.length) +
        ' position(s) added. <a href="/research/portfolio/?id=' + encodeURIComponent(id) + '">See the exposure</a></div>';
      form.reset(); state.res = null; state.run = null; state.source = null;
      doc.getElementById("pi-done").focus();
      say("Imported.");
      return;
    }
    banners.innerHTML = '<div class="rs-historical" data-banner="not-imported" role="status"><strong>Not imported</strong> (' + esc(r.body.error || r.status || "no answer") + ")." +
      (r.body.error === "invalid_transition" || r.status === 404 ? " This preview is no longer open; check the file again." : " Your decisions are kept; try again.") + "</div>";
    say("Not imported.");
  }

  function tooLarge(text) {
    if (new Blob([text]).size > MAX_BYTES) return true;
    // CSV only, one header line. A JSON row may span several lines, so the service counts those.
    return !/^\s*\[/.test(text) && text.trimEnd().split(/\r\n|\r|\n/).length > MAX_ROWS + 1;
  }
  function refuseLarge() {
    out.innerHTML = refusal({ status: 413, body: { error: "file_too_large", max_bytes: MAX_BYTES, max_rows: MAX_ROWS } });
    say("File too large. Nothing was imported.");
  }

  // Refuse before the text reaches the box: some browsers (Chromium 161) freeze for many seconds
  // laying out tens of thousands of lines in a textarea.
  form.elements.paste.addEventListener("paste", function (ev) {
    var add = ev.clipboardData ? ev.clipboardData.getData("text") : "", box = form.elements.paste;
    if (!add || !tooLarge(box.value.slice(0, box.selectionStart) + add + box.value.slice(box.selectionEnd))) return;
    ev.preventDefault();
    refuseLarge();
  });

  form.addEventListener("submit", async function (ev) {
    ev.preventDefault();
    banners.innerHTML = "";
    var f = form.elements.file.files && form.elements.file.files[0];
    var text = f ? await f.text() : form.elements.paste.value;
    var fmt = f ? (/\.json$/i.test(f.name) ? "json" : "csv") : (/^\s*\[/.test(text) ? "json" : "csv");
    var err = doc.getElementById("pi-src-err");
    if (!text.trim()) { err.hidden = false; err.textContent = "Choose a file or paste rows first."; form.elements.paste.setAttribute("aria-invalid", "true"); form.elements.paste.focus(); say("Nothing to check."); return; }
    err.hidden = true; form.elements.paste.removeAttribute("aria-invalid");
    if (tooLarge(text)) { refuseLarge(); return; }
    out.setAttribute("aria-busy", "true");
    // Checking again replaces the preview on the page, so the old one is closed on the server too.
    if (state.run) { await post("/imports/" + encodeURIComponent(state.run), null, "DELETE"); state.run = null; }
    var body = { format: fmt, text: text };
    if (state.source) body.source_id = state.source; // the same import, corrected: not a second source
    var r = await post("/imports", body);
    out.removeAttribute("aria-busy");
    if (r.status === 401 || r.status === 402 || r.status === 403) { out.innerHTML = A.html(r, { feature: "Portfolio import" }); say("Not allowed: " + A.reason(r).replace(/_/g, " ") + "."); return; }
    var ref = !r.ok && refusal(r);
    if (ref) { out.innerHTML = ref; var t = out.querySelector("[data-refusal]"); t.tabIndex = -1; t.focus(); say("Nothing was imported. The file needs fixing."); return; }
    if (r.status === 409 && FULL[r.body.error]) {
      out.innerHTML = '<div class="pi-error" role="alert" data-refusal="' + esc(r.body.error) + '" tabindex="-1"><p><strong>Nothing was imported.</strong> ' + esc(FULL[r.body.error]) + "</p></div>";
      out.querySelector("[data-refusal]").focus(); say("Nothing was imported."); return;
    }
    if (!r.ok || !r.body.preview) {
      out.innerHTML = S.block("unavailable", { title: "Import", missing: r.status === 0 || r.status === 404 ? "The import service is not available yet." : "The import service did not answer (" + r.status + ").", rely: "Nothing was imported." });
      say("Import service unavailable.");
      return;
    }
    state.res = r.body.preview; state.run = r.body.run_id; state.source = r.body.source_id; state.L = labels(state.res.assets); state.decisions = { choices: {}, merge: {} };
    (state.res.needs_choice || []).forEach(function (n) { n.candidates.forEach(function (c) { if (c.label) state.L[c.asset_id] = c.label; }); });
    drawPreview();
    var h = doc.getElementById("pi-sum-h"); h.tabIndex = -1; h.focus();
    var b = blockers(state.res, state.decisions);
    say("Preview ready. " + (state.res.positions || []).length + " position(s)" + (b.length ? "; " + b.length + " decision(s) needed." : "; nothing needs a decision."));
  });
})(typeof window !== "undefined" ? window : globalThis);
