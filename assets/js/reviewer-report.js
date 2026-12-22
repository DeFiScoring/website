/* DeFi Scoring – reviewer-report.js
 *
 * Report record view (#225 "downloads a reproducible report"; data #234 /
 * #235) at /research/review/report/?id=rpt_…, and the public verify form at
 * /research/review/verify/. It renders session 11's handler outputs (PR #422:
 * readReport, regenerateReport, verifyReportPublic; record format
 * report-record/1 from #335) and computes nothing.
 *
 * Routes it calls (proposed to session 11; #422 has handlers, no routes):
 *   GET  /api/v1/reports/{id}             → { report, verification, status }
 *        404 not_found (also "not yours") | 500 integrity_check_failed
 *   POST /api/v1/reports/{id}/regenerate  → { matches, stored_hash,
 *        regenerated_hash, differences[], truncated } | 409 inputs_not_retained
 *   GET  /api/v1/reports/verify?id=&hash= → { known, created_at } (public)
 *
 * Rules kept: an integrity failure shows no content at all; a corrected or
 * superseded report says so before the content; the download is the stored
 * record byte for byte as received (no re-serialisation of numbers), named
 * with its id, and shows the hash to verify it with; an unpriced holding has
 * no value, never zero; the public verify answer never says which of id or
 * hash was wrong. No browser storage is written.
 */
(function (root) {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function when(iso) { return iso ? String(iso).slice(0, 16).replace("T", " ") + " UTC" : "unknown"; }
  function money(s) {
    if (!/^-?\d+(\.\d+)?$/.test(String(s))) return null;
    var p = String(s).split("."), f = (p[1] || "") + "000";
    var cents = BigInt(p[0].replace("-", "") + f.slice(0, 2)) + (Number(f[2]) >= 5 ? BigInt(1) : BigInt(0));
    var t = cents.toString().padStart(3, "0");
    return (p[0][0] === "-" ? "−" : "") + "$" + t.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + t.slice(-2);
  }
  var HASH = /^sha256:[0-9a-f]{64}$/, RID = /^rpt_[0-9a-hjkmnp-tv-z]{26}$/;
  var TYPE = { portfolio_exposure: "Portfolio exposure" };
  var ROW_STATUS = { observed: "Priced", unpriced: "No price; left out of the total", stale: "Stale price", unavailable: "Read failed: no value, not zero" };

  // #220: the content's date and the methodology travel with the report. The
  // snapshot's own as_of when it has one, else the time it was generated
  // (labelled as such); with neither, "date unavailable", never today.
  var METHODOLOGY_URL = "/methodology/#model-versioning";
  function okDate(iso) { return typeof iso === "string" && /^\d{4}-\d{2}-\d{2}/.test(iso) && !isNaN(Date.parse(iso)); }
  function asOf(snap) {
    snap = snap || {};
    if (okDate(snap.as_of)) return '<time datetime="' + esc(snap.as_of) + '" data-as-of>' + esc(when(snap.as_of)) + "</time>";
    if (okDate(snap.generated_at)) return '<time datetime="' + esc(snap.generated_at) + '" data-as-of>' + esc(when(snap.generated_at)) + "</time> (when the snapshot was generated)";
    return '<span data-as-of="">date unavailable</span>';
  }

  function banner(st) {
    if (!st) return "";
    var h = "";
    if (st.banner) {
      var k = st.banner.kind;
      h += '<div class="rs-historical" data-banner="' + esc(k) + '"><strong>' + (k === "corrected" ? "A source of this report was corrected" : "A newer snapshot supersedes a source of this report") +
        "</strong> on " + esc(when(st.banner.at)) + ". The report below is unchanged, as issued." +
        (st.banner.changelog_url ? ' <a href="' + esc(st.banner.changelog_url) + '">What changed</a>' : "") +
        // The challenged input version and, for a correction, its replacement, case and decision (#234, #752).
        (st.banner.challenged_snapshot_id ? ' <span data-banner-link="challenged">Changed input: <code>' + esc(st.banner.challenged_snapshot_id) + "</code>" +
          (st.banner.replacement_snapshot_id ? ", replaced by <code>" + esc(st.banner.replacement_snapshot_id) + "</code>" : "") + ".</span>" : "") +
        (st.banner.case_id ? ' <span data-banner-link="decision">Case <code>' + esc(st.banner.case_id) + "</code>" +
          (st.banner.decision_ref ? ", decision <code>" + esc(st.banner.decision_ref) + "</code>" : "") + ".</span>" : "") + "</div>";
    }
    if (!st.can_regenerate) h += '<div class="rs-historical" data-banner="not-retained"><strong>Cannot be regenerated</strong>: ' + esc(st.regenerate_disabled_reason || "inputs not retained") + ".</div>";
    return h;
  }

  function holdings(snap) {
    var hd = (snap && snap.holdings) || null;
    if (!hd) return "";
    var t = '<div class="ri-scroll" role="region" tabindex="0" aria-label="Holdings in the report"><table class="pf-table"><caption>Holdings as issued' + (snap.status === "partial" ? " (partial)" : "") + "</caption>" +
      '<thead><tr><th scope="col">Asset</th><th scope="col" class="pf-num">Value</th><th scope="col">Status</th></tr></thead><tbody>';
    (hd.rows || []).forEach(function (r) {
      t += '<tr data-row-status="' + esc(r.status) + '"><th scope="row">' + esc(r.asset) + '</th><td class="pf-num">' +
        (r.value_usd == null ? '<span class="pf-none">no value</span>' : esc(money(r.value_usd) || r.value_usd)) + "</td><td>" +
        esc(ROW_STATUS[r.status] || "Unrecognised status “" + r.status + "”") + (r.reason ? " (" + esc(String(r.reason).replace(/_/g, " ")) + ")" : "") + "</td></tr>";
    });
    t += '</tbody><tfoot><tr><th scope="row">Priced total</th><td class="pf-num" data-total="' + esc(hd.total_usd) + '">' + esc(money(hd.total_usd) || hd.total_usd) + "</td><td>" +
      (hd.unpriced_count ? esc(hd.unpriced_count) + " unpriced left out" : "every holding priced") + "</td></tr></tfoot></table></div>";
    return t;
  }

  // #422 answers 200 only for a stored copy whose hash matches; a mismatch is
  // 500 integrity_check_failed. Any 200 without that confirmation is treated
  // as a failed verification too: no content, no download, never "verified".
  function verified(b) {
    var r = (b && b.report) || {}, v = (b && b.verification) || {};
    return v.matches === true && typeof r.content_hash === "string" && v.content_hash === r.content_hash;
  }
  var UNVERIFIED = '<div class="ri-error" role="alert" data-integrity="unverified"><p><strong>Verification failed.</strong> The report service returned this report without a matching content hash, so none of it is shown and it cannot be downloaded. Treat it as not issued until it verifies.</p></div>';

  function view(b) {
    if (!verified(b)) return UNVERIFIED;
    var r = b.report || {}, i = r.inputs || {};
    var h = banner(b.status);
    h += '<dl class="pf-facts">' +
      "<div><dt>Report</dt><dd><code>" + esc(r.id) + "</code></dd></div>" +
      "<div><dt>Type</dt><dd>" + esc(TYPE[r.type] || r.type) + "</dd></div>" +
      "<div><dt>Subject</dt><dd>" + esc(r.subject && r.subject.type) + " <code>" + esc(r.subject && r.subject.id) + "</code></dd></div>" +
      "<div><dt>Issued</dt><dd>" + esc(when(r.created_at)) + "</dd></div>" +
      "<div><dt>Status</dt><dd data-report-status=\"" + esc(b.status && b.status.status) + "\">" + esc(((b.status && b.status.status) || "unknown").replace(/_/g, " ")) + "</dd></div></dl>";
    h += '<section aria-labelledby="rr-in-h" data-section="inputs"><h2 id="rr-in-h">Inputs it was built from</h2><ul class="pf-unc">' +
      "<li>Snapshots: " + esc((i.snapshot_ids || []).join(", ") || "none listed") + "</li>" +
      "<li>As of: " + asOf(r.snapshot) + "</li>" +
      "<li>Models: " + esc((i.model_versions || []).join(", ") || "none listed") + ' · <a href="' + METHODOLOGY_URL + '" data-methodology>Methodology</a></li>' +
      "<li>Registry: " + esc(i.registry_version || "not listed") + "</li></ul></section>";
    h += '<section aria-labelledby="rr-snap-h" data-section="content"><h2 id="rr-snap-h">Report as issued</h2>' + holdings(r.snapshot) + "</section>";
    h += '<section aria-labelledby="rr-ver-h" data-section="verify"><h2 id="rr-ver-h">Verify and download</h2>' +
      '<p data-verified="true">The stored copy matches its content hash, checked when you opened it.</p>' +
      '<p>Content hash: <code data-hash>' + esc(r.content_hash) + "</code></p>" +
      '<p><a class="pf-act" data-download download="' + esc(r.id) + '.json" href="#">Download the report record (JSON)</a> ' +
      '<span class="ri-note">The exact stored record. Anyone can check it with the id and hash on the <a href="/research/review/verify/">verify page</a>.</span></p>' +
      '<p><button type="button" class="pf-act" data-regen' + (b.status && !b.status.can_regenerate ? " disabled" : "") + '>Regenerate from the same inputs</button></p><div id="rr-regen"></div></section>';
    return h;
  }

  function regenText(b) {
    if (b.matches) return '<p data-regen-result="match">Regenerated from the same inputs: identical (hash ' + esc(b.regenerated_hash) + ").</p>";
    var d = b.differences || [];
    return '<p class="ri-error" data-regen-result="differs">Regenerated from the same inputs: <strong>' + esc(d.length) + (d.length === 1 ? " difference" : " differences") + "</strong>" + (b.truncated ? " (list truncated)" : "") + ".</p>" +
      '<div class="ri-scroll" role="region" tabindex="0" aria-label="Differences"><table class="pf-table"><caption>Differences</caption><thead><tr><th scope="col">Field</th><th scope="col">Stored</th><th scope="col">Regenerated</th></tr></thead><tbody>' +
      d.map(function (x) { return '<tr><th scope="row"><code>' + esc(x.path) + "</code></th><td>" + esc(JSON.stringify(x.stored)) + "</td><td>" + esc(JSON.stringify(x.regenerated)) + "</td></tr>"; }).join("") +
      "</tbody></table></div><p class=\"ri-note\">Stored hash " + esc(b.stored_hash) + "; regenerated " + esc(b.regenerated_hash) + ".</p>";
  }

  function verifyText(b, created) {
    return b.known === true
      ? '<p data-verify="known"><strong>Recognised.</strong> This report id and content hash were issued by DeFi Scoring on ' + esc(when(b.created_at)) + ".</p>"
      : '<p data-verify="unknown"><strong>Not recognised.</strong> Either the id or the hash does not match a report we issued. For privacy the answer does not say which.</p>';
  }
  function checkVerify(id, hash) {
    var e = {};
    if (!RID.test(id)) e.id = "A report id looks like rpt_ followed by 26 letters and digits.";
    if (!HASH.test(hash)) e.hash = "A content hash looks like sha256: followed by 64 hex characters.";
    return e;
  }

  // The stored record as text: the received body's "report" member, unparsed.
  function recordText(raw) {
    var i = raw.indexOf('"report"');
    if (i < 0) return null;
    var j = raw.indexOf("{", i), depth = 0, inStr = false;
    for (var k = j; k < raw.length; k++) {
      var c = raw[k];
      if (inStr) { if (c === "\\") k++; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === "{") depth++; else if (c === "}") { depth--; if (!depth) return raw.slice(j, k + 1); }
    }
    return null;
  }

  root.DefiReviewerReport = { view: view, verified: verified, regenText: regenText, verifyText: verifyText, checkVerify: checkVerify, recordText: recordText, money: money };

  /* ---------------- pages ---------------- */
  var doc = root.document, S = root.DefiStatus, A = root.DefiAccess;
  if (!doc || !S) return;
  function base() { return (root.DEFI_API_BASE || "").replace(/\/$/, ""); }
  async function call(method, path) {
    try {
      var res = await root.fetch(base() + path, { method: method, credentials: "include" });
      var text = await res.text(), j = null;
      try { j = JSON.parse(text); } catch (e) { j = null; }
      return { ok: res.ok, status: res.status, body: j || {}, raw: text };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" }, raw: "" }; }
  }

  var rv = doc.getElementById("reviewer-report");
  if (rv && A) {
    var body = doc.getElementById("rr-body");
    var id = new URLSearchParams(root.location.search).get("id") || "";
    var say = function (m) { S.announce(rv, m); };
    (async function () {
      if (!RID.test(id)) { body.removeAttribute("aria-busy"); body.innerHTML = S.block("empty", { title: "Report", detail: "No report chosen. Open one from your reports or your review queue." }); say("No report chosen."); return; }
      S.render(body, "loading", { title: "Report", view: rv });
      var r = await call("GET", "/api/v1/reports/" + encodeURIComponent(id));
      var done = function () { body.removeAttribute("aria-busy"); };
      if (r.status === 401) { done(); body.innerHTML = A.html(r, { feature: "Reports" }); say("Sign in to open this report."); return; }
      if (r.status === 404 && r.body.error === "not_found") { done(); body.innerHTML = S.block("empty", { title: "Report not found", detail: "There is no report with this link that you can open." }); say("Report not found."); return; }
      if (r.status === 500 && r.body.error === "integrity_check_failed") {
        done();
        body.innerHTML = '<div class="ri-error" role="alert" data-integrity="failed"><p><strong>This report failed its integrity check.</strong> Its stored copy no longer matches the hash it was issued with, so nothing from it is shown. The failure has been recorded.</p></div>';
        say("Integrity check failed. No content shown.");
        return;
      }
      if (!r.ok || !r.body.report) {
        done();
        body.innerHTML = S.block("unavailable", { title: "Report", missing: r.status === 0 || r.status === 404 ? "The report service is not available yet." : "The report service did not answer (" + r.status + ").", rely: "Nothing was changed.", action: { label: "Try again", href: root.location.href } });
        say("Report service unavailable.");
        return;
      }
      body.innerHTML = view(r.body);
      done();
      if (!verified(r.body)) { say("Verification failed. No content shown."); return; }
      var rec = recordText(r.raw);
      var a = body.querySelector("[data-download]");
      if (rec && root.Blob && root.URL && root.URL.createObjectURL) a.href = root.URL.createObjectURL(new root.Blob([rec + "\n"], { type: "application/json" }));
      else { a.removeAttribute("href"); a.setAttribute("aria-disabled", "true"); a.textContent = "Download not available in this browser"; }
      var rb = body.querySelector("[data-regen]");
      rb.addEventListener("click", async function () {
        rb.setAttribute("aria-busy", "true");
        var g = await call("POST", "/api/v1/reports/" + encodeURIComponent(id) + "/regenerate");
        rb.removeAttribute("aria-busy");
        var out = doc.getElementById("rr-regen");
        if (g.status === 409) { out.innerHTML = '<p data-regen-result="not-retained">Cannot regenerate: ' + esc(g.body.reason || "inputs not retained") + ".</p>"; say("Cannot regenerate."); return; }
        if (!g.ok) { out.innerHTML = '<p data-regen-result="error">Regeneration did not run (' + esc(g.status || "no answer") + ").</p>"; say("Regeneration did not run."); return; }
        out.innerHTML = regenText(g.body);
        say(g.body.matches ? "Regenerated: identical." : "Regenerated: " + (g.body.differences || []).length + " difference(s).");
      });
      var st = r.body.status || {};
      say("Report opened. Hash verified." + (st.banner ? " A source was " + st.banner.kind + " after issue." : ""));
    })();
  }

  var vv = doc.getElementById("report-verify");
  if (vv) {
    var f = doc.getElementById("rv-form"), out = doc.getElementById("rv-out");
    var q = new URLSearchParams(root.location.search);
    if (q.get("id")) f.elements.id.value = q.get("id");
    if (q.get("hash")) f.elements.hash.value = q.get("hash");
    f.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var idv = f.elements.id.value.trim(), hv = f.elements.hash.value.trim().toLowerCase();
      var e = checkVerify(idv, hv);
      ["id", "hash"].forEach(function (k) {
        var inp = f.elements[k], m = doc.getElementById("rv-" + k + "-err");
        if (e[k]) { inp.setAttribute("aria-invalid", "true"); m.textContent = e[k]; m.hidden = false; }
        else { inp.removeAttribute("aria-invalid"); m.textContent = ""; m.hidden = true; }
      });
      if (Object.keys(e).length) { f.elements[e.id ? "id" : "hash"].focus(); S.announce(vv, "Check the highlighted field."); return; }
      out.setAttribute("aria-busy", "true");
      var r = await call("GET", "/api/v1/reports/verify?id=" + encodeURIComponent(idv) + "&hash=" + encodeURIComponent(hv));
      out.removeAttribute("aria-busy");
      out.innerHTML = r.ok ? verifyText(r.body) : '<p data-verify="unavailable">Verification is not available right now (' + esc(r.status || "no answer") + "). This says nothing about the report.</p>";
      S.announce(vv, r.ok ? (r.body.known ? "Recognised." : "Not recognised.") : "Verification not available.");
    });
  }
})(typeof window !== "undefined" ? window : globalThis);
