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
  var TYPE = { asset: "Asset", comparison: "Comparison", portfolio_exposure: "Portfolio exposure", lookthrough: "Look-through", scenario_run: "Scenario", incident: "Incident" };
  var SUBJECT = { asset: "asset", wallet: "wallet", portfolio: "portfolio" };
  var STATUS = { current: "Current", superseded: "Superseded", corrected: "Corrected", inputs_not_retained: "Some inputs are no longer stored", unavailable: "Could not be checked" };
  var CHANGED = { corrected: "A source of this report was corrected", superseded: "A newer snapshot supersedes a source of this report" };
  var ROW_STATUS = { observed: "Priced", observed_zero: "Priced at zero", unpriced: "No price; left out of the total", stale: "Stale price", unavailable: "Read failed: no value, not zero" };
  // Reasons that add something to the row's status; an empty one says no more than the status does.
  var ROW_REASON = { no_price: "" };
  // Why a report cannot be rebuilt (worker/lib/reviewer-api.js, worker/handlers/report-records.js).
  var NOT_REBUILT = {
    "the inputs could not be checked": "We could not check whether its inputs are still stored.",
    inputs_incomplete: "The stored record does not name every input it was built from.",
    regeneration_failed: "The report could not be rebuilt from its inputs.",
    not_found: "Only a reviewer for this subject can regenerate it."
  };
  // The report service answers in codes and terse notes. Each one it can send
  // has words above (test/reviewer-report.mjs reads them from the Worker
  // modules); one without words is for the console, never for the reader.
  var unnamed = {};
  function words(map, code) {
    if (Object.prototype.hasOwnProperty.call(map, code)) return map[code];
    if (code && !unnamed[code] && root.console) { unnamed[code] = true; root.console.warn("[reviewer-report] no words for:", code); }
    return null;
  }
  function whyNot(reason) {
    var gone = /^inputs not retained: (.+)$/.exec(reason || "");
    if (gone) return "Some of its inputs are no longer stored: " + gone[1] + ".";
    return words(NOT_REBUILT, reason) || "The reason was not recognised.";
  }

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
      h += '<div class="rs-historical" data-banner="' + esc(k) + '"><strong>' + esc(words(CHANGED, k) || "A source of this report changed") +
        "</strong> on " + esc(when(st.banner.at)) + ". The report below is unchanged, as issued." +
        (st.banner.changelog_url ? ' <a href="' + esc(st.banner.changelog_url) + '">What changed</a>' : "") +
        // The challenged input version and, for a correction, its replacement, case and decision (#234, #752).
        (st.banner.challenged_snapshot_id ? ' <span data-banner-link="challenged">Changed input: <code>' + esc(st.banner.challenged_snapshot_id) + "</code>" +
          (st.banner.replacement_snapshot_id ? ", replaced by <code>" + esc(st.banner.replacement_snapshot_id) + "</code>" : "") + ".</span>" : "") +
        (st.banner.case_id ? ' <span data-banner-link="decision">Case <code>' + esc(st.banner.case_id) + "</code>" +
          (st.banner.decision_ref ? ", decision <code>" + esc(st.banner.decision_ref) + "</code>" : "") + ".</span>" : "") + "</div>";
    }
    if (!st.can_regenerate) h += '<div class="rs-historical" data-banner="not-retained"><strong>Cannot be regenerated.</strong> ' + esc(whyNot(st.regenerate_disabled_reason)) + "</div>";
    return h;
  }

  function holdings(snap) {
    var hd = (snap && snap.holdings) || null;
    if (!hd) return "";
    // On a phone each row is a card and prints its column names from data-label.
    var t = '<div class="pf-scroll" role="region" tabindex="0" aria-label="Holdings in the report"><table class="pf-table"><caption>Holdings as issued' + (snap.status === "partial" ? " (partial)" : "") + "</caption>" +
      '<thead><tr><th scope="col">Asset</th><th scope="col" class="pf-num">Value</th><th scope="col">Status</th></tr></thead><tbody>';
    (hd.rows || []).forEach(function (r) {
      var more = r.reason && words(ROW_REASON, r.reason);
      t += '<tr data-row-status="' + esc(r.status) + '"><th scope="row" data-label="Asset">' + esc(r.asset) + '</th><td class="pf-num" data-label="Value">' +
        (r.value_usd == null ? '<span class="pf-none">no value</span>' : esc(money(r.value_usd) || r.value_usd)) + '</td><td data-label="Status">' +
        esc(words(ROW_STATUS, r.status) || "Status not recognised") + (more ? " (" + esc(more) + ")" : "") + "</td></tr>";
    });
    // A scan that failed has no total and no rows: that is not "every holding priced".
    var none = hd.total_usd == null;
    t += '</tbody><tfoot><tr><th scope="row" data-label="Asset">Priced total</th><td class="pf-num" data-label="Value" data-total="' + esc(hd.total_usd) + '">' + (none ? '<span class="pf-none">no value</span>' : esc(money(hd.total_usd) || hd.total_usd)) + '</td><td data-label="Status">' +
      (none ? "No total could be worked out when the report was issued" : hd.unpriced_count ? esc(hd.unpriced_count) + " unpriced left out" : "every holding priced") + "</td></tr></tfoot></table></div>";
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
    var r = b.report || {}, i = r.inputs || {}, about = r.subject || {}, st = (b.status && b.status.status) || "";
    var h = banner(b.status);
    h += '<dl class="pf-facts">' +
      "<div><dt>Report</dt><dd><code>" + esc(r.id) + "</code></dd></div>" +
      "<div><dt>Type</dt><dd>" + esc(words(TYPE, r.type) || "Not recognised") + "</dd></div>" +
      "<div><dt>Subject</dt><dd>" + esc(words(SUBJECT, about.type) || "") + " <code>" + esc(about.id) + "</code></dd></div>" +
      "<div><dt>Issued</dt><dd>" + esc(when(r.created_at)) + "</dd></div>" +
      "<div><dt>Status</dt><dd data-report-status=\"" + esc(st) + "\">" + esc(st ? words(STATUS, st) || "Not recognised" : "Not known") + "</dd></div></dl>";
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
      '<div class="pf-scroll" role="region" tabindex="0" aria-label="Differences"><table class="pf-table"><caption>Differences</caption><thead><tr><th scope="col">Field</th><th scope="col">Stored</th><th scope="col">Regenerated</th></tr></thead><tbody>' +
      d.map(function (x) { return '<tr><th scope="row" data-label="Field"><code>' + esc(x.path) + '</code></th><td data-label="Stored">' + esc(JSON.stringify(x.stored)) + '</td><td data-label="Regenerated">' + esc(JSON.stringify(x.regenerated)) + "</td></tr>"; }).join("") +
      "</tbody></table></div><p class=\"ri-note\">Stored hash " + esc(b.stored_hash) + "; regenerated " + esc(b.regenerated_hash) + ".</p>";
  }

  // Why there is no comparison. None of these touches the stored report.
  function notRebuilt(r) {
    var b = r.body || {};
    var why = !r.status || r.status >= 500 ? "The report service did not answer." : r.status === 401 ? "You are signed out." :
      b.error === "inputs_not_retained" ? whyNot(b.reason) : r.status === 404 && b.error !== "not_found" ? "This is not available yet." :
      words(NOT_REBUILT, b.error) || "The report service did not accept the request.";
    return "<strong>Not regenerated.</strong> " + esc(why) + " The stored report is unchanged.";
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

  root.DefiReviewerReport = { view: view, verified: verified, regenText: regenText, notRebuilt: notRebuilt, verifyText: verifyText, checkVerify: checkVerify, recordText: recordText, money: money };

  /* ---------------- pages ---------------- */
  var doc = root.document, S = root.DefiStatus, A = root.DefiAccess;
  if (!doc || !S) return;
  function base() { return (root.DEFI_API_BASE || "").replace(/\/$/, ""); }
  async function call(method, path) {
    try {
      var res = await root.fetch(base() + path, { method: method, credentials: "include" });
      var text = await res.text(), j = null;
      try { j = JSON.parse(text); } catch (e) { j = null; }
      if (!j && res.ok && res.status !== 204) throw new Error("unreadable answer");
      return { ok: res.ok, status: res.status, body: j || {}, raw: text };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" }, raw: "" }; }
  }

  var rv = doc.getElementById("reviewer-report");
  if (rv && A) {
    var body = doc.getElementById("rr-body");
    var id = new URLSearchParams(root.location.search).get("id") || "";
    var say = function (m) { S.announce(rv, m); }, onward = { label: "Back to the asset index", href: "/research/" };
    (async function () {
      if (!RID.test(id)) { body.removeAttribute("aria-busy"); body.innerHTML = S.block("empty", { title: "Report", detail: "No report chosen. This page opens from a link to one report.", action: onward }); say("No report chosen."); return; }
      S.render(body, "loading", { title: "Report", view: rv });
      var r = await call("GET", "/api/v1/reports/" + encodeURIComponent(id));
      var done = function () { body.removeAttribute("aria-busy"); };
      if (r.status === 401 || r.status === 429) {
        done();
        body.innerHTML = A.html(r, { feature: "Reports" });
        // The shared sign-in text says that any free account will do. This page needs the right one.
        if (r.status === 401 && body.querySelector('[data-access-reason="sign_in_required"]')) {
          body.querySelector(".defi-access__text").textContent = "A report opens only for the account that made it, or for a reviewer of its subject.";
          body.querySelector(".defi-access__action a").textContent = "Sign in";
        }
        say(r.status === 401 ? "Sign in to open this report." : "Too many requests. Try again shortly.");
        return;
      }
      if (r.status === 410) {
        var expired = r.body.error === "expired";
        done();
        body.innerHTML = S.block("empty", { title: expired ? "Report expired" : "Report deleted", detail: expired ? "This report was kept until " + when(r.body.expired_at) + " and can no longer be opened." :
          "This report was deleted" + (r.body.deleted_at ? " on " + when(r.body.deleted_at) : "") + ". Its content is no longer stored.", action: onward });
        say(expired ? "Report expired." : "Report deleted.");
        return;
      }
      if (r.status === 404 && r.body.error === "not_found") { done(); body.innerHTML = S.block("empty", { title: "Report not found", detail: "There is no report with this link that you can open.", action: onward }); say("Report not found."); return; }
      if (r.status === 500 && r.body.error === "integrity_check_failed") {
        done();
        body.innerHTML = '<div class="ri-error" role="alert" data-integrity="failed"><p><strong>This report failed its integrity check.</strong> Its stored copy no longer matches the hash it was issued with, so nothing from it is shown. The failure has been recorded.</p></div>';
        say("Integrity check failed. No content shown.");
        return;
      }
      if (!r.ok || !r.body.report) {
        done();
        body.innerHTML = S.block("unavailable", { title: "Report", detail: (r.status === 404 ? "The report service is not available yet." : r.ok ? "The report service answered without the report." : "The report service did not answer.") + " Nothing was changed.",
          action: r.status === 404 ? onward : { label: "Try again", href: root.location.href } });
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
        if (g.ok && typeof g.body.matches !== "boolean") g = { ok: false, status: 0, body: {} };
        if (!g.ok) {
          out.innerHTML = '<p data-regen-result="' + (g.body.error === "inputs_not_retained" ? "not-retained" : "error") + '">' + notRebuilt(g) + "</p>";
          say(out.textContent);
          return;
        }
        var n = (g.body.differences || []).length;
        out.innerHTML = regenText(g.body);
        say(g.body.matches ? "Regenerated: identical." : "Regenerated: " + n + (n === 1 ? " difference." : " differences."));
      });
      var st = r.body.status || {};
      say("Report opened. Hash verified." + (st.banner ? " " + (words(CHANGED, st.banner.kind) || "A source of this report changed") + "." : ""));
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
      if (typeof r.body.known !== "boolean") r.ok = false;
      out.innerHTML = r.ok ? verifyText(r.body) : '<p data-verify="unavailable">Verification is not available right now. This says nothing about the report.</p>';
      S.announce(vv, r.ok ? (r.body.known ? "Recognised." : "Not recognised.") : "Verification not available.");
    });
  }
})(typeof window !== "undefined" ? window : globalThis);
