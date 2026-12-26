// assets/js/pro/exports-app.js
// ----------------------------------------------------------------------------
// Export history (/dashboard/exports/, #234) over /api/v1/reports: list,
// filter, download again, rebuild and compare, delete, and a public check of a
// report's id and hash. Every status comes from the Worker; one that could not
// be checked is shown as unknown, never as current.
// Contract: docs/data-contracts/report-record.md
// ----------------------------------------------------------------------------

import { esc } from "./export.js";

const $ = (s, r = document) => r.querySelector(s);
const say = (t) => { const l = $("#ex-live"); l.textContent = ""; setTimeout(() => (l.textContent = t), 30); };
const when = (iso) => `<time datetime="${esc(iso)}">${esc(String(iso).slice(0, 16).replace("T", " "))} UTC</time>`;
const warn = (t) => `<p class="pr-warn" role="alert">${esc(t)}</p>`;
const TYPES = { asset: "Asset", comparison: "Comparison", portfolio_exposure: "Portfolio exposure", lookthrough: "Look-through", scenario_run: "Scenario", incident: "Incident" };
const STATUS = {
  current: ["Current", "good"], superseded: ["Newer rating published", "warn"], corrected: ["Rating was corrected or withdrawn", "warn"],
  inputs_not_retained: ["Source data no longer kept", "unknown"], unavailable: ["Status not checked", "unknown"],
};
const FORMATS = ["pdf", "csv", "json", "html"];
const ERRORS = {
  not_authenticated: "Sign in again to continue.", session_invalid: "Sign in again to continue.",
  not_found: "This report was not found.", deleted: "This report was already deleted.", expired: "This report is past its keep-until date.",
  inputs_not_retained: "The source data is no longer kept, so the report cannot be rebuilt. Your stored copy still downloads.",
  source_unavailable: "Reports cannot be rebuilt right now. Your stored copy still downloads.",
  status_unavailable: "Statuses cannot be checked right now, so this filter does not work. Show all statuses instead.",
  integrity_check_failed: "The stored copy no longer matches its own record, so it is not handed out. Please report this.",
  rate_limited: "Too many requests. Wait a minute and try again.", offline: "The server could not be reached. Nothing was changed.",
};
const text = (e) => ERRORS[e] || "This did not work. Nothing was changed. Try again.";

/** A link from the server is shown only when it stays on this site. */
export const ownPath = (u) => (typeof u === "string" && /^\/(?![/\\])[^\s\\]*$/.test(u) ? u : null);

async function call(method, path, body) {
  let res;
  try { res = await fetch("/api/v1/reports" + path, { method, credentials: "include", cache: "no-store", ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }); } catch { return { ok: false, status: 0, error: "offline" }; }
  if (res.ok && path.includes("/download")) return { ok: true, res };
  const data = await res.json().catch(() => null);
  // A 404 that names no error is the switched-off route, not a missing report.
  return res.ok && data ? { ok: true, body: data } : { ok: false, status: res.status, error: res.status === 429 ? "rate_limited" : typeof data?.error === "string" ? data.error : "unknown" };
}

let rows = [], next = null, matched = 0, turn = 0;
const filter = { type: "", subject: "", status: "" };
const options = (all, map, chosen) => `<option value="">${all}</option>` + Object.entries(map).map(([k, v]) => `<option value="${k}"${k === chosen ? " selected" : ""}>${esc(Array.isArray(v) ? v[0] : v)}</option>`).join("");

async function load({ more = false, focus, message = "" } = {}) {
  const mine = ++turn, q = new URLSearchParams({ limit: "25" });
  for (const [k, v] of Object.entries(filter)) if (v) q.set(k, v);
  if (more && next) q.set("cursor", next);
  const r = await call("GET", "?" + q);
  if (mine !== turn) return; // a newer filter is already loading
  if (!r.ok) return failed(r);
  const from = more ? rows.length : 0;
  rows = more ? [...rows, ...r.body.reports] : r.body.reports;
  next = r.body.next_cursor; matched = r.body.matched;
  render(message);
  const target = more ? document.querySelectorAll("#ex-rows summary")[from] : focus && $(focus);
  target?.focus();
  say(`${rows.length} of ${matched} reports shown.`);
}

function failed(r) {
  const list = $("#ex-list"), signin = r.status === 401;
  const off = r.status === 404;
  // A refused filter keeps the filters, so it can be taken back.
  if (r.error === "status_unavailable" && $("#ex-filter")) { $("#ex-msg").innerHTML = warn(text(r.error)); return; }
  list.innerHTML = `<h2 class="pr-h" id="ex-h">${signin ? "Sign in to see your saved exports" : off ? "Saved exports are not switched on yet" : "Your saved exports could not be loaded"}</h2>
    <p>${off ? "Downloads you make elsewhere still work and stay on your device." : signin ? "Reports are kept with your account." : esc(text(r.error))}</p>
    ${signin ? `<a class="pr-btn" style="display:inline-flex;align-items:center" href="/account/">Sign in</a>` : off ? "" : `<button type="button" class="pr-btn" id="ex-retry">Try again</button>`}`;
  $("#ex-retry")?.addEventListener("click", () => load({ focus: "#ex-h" }));
  $("#ex-check").hidden = off;
}

function notice(x) {
  const b = x.banner, link = ownPath(b?.changelog_url);
  if (b) return `<p class="pr-warn">${b.kind === "corrected" ? "A rating in this report was corrected or withdrawn" : "A newer rating replaced one in this report"}${b.at ? ` on ${when(b.at)}` : ""}. The saved figures are unchanged.${link ? ` <a href="${esc(link)}">See what changed</a>` : ""}</p>`;
  return x.status === "unavailable" ? `<p class="pr-muted">We could not check whether this report is still current.</p>` : "";
}

function render(message = "") {
  const any = filter.type || filter.subject || filter.status;
  $("#ex-check").hidden = false;
  $("#ex-list").innerHTML = `<h2 class="pr-h" id="ex-h" tabindex="-1">Saved exports</h2>
  ${rows.length || any ? `<form id="ex-filter"><label class="pr-label" for="ex-type">Type</label><select class="pr-input" id="ex-type">${options("All types", TYPES, filter.type)}</select>
    <label class="pr-label" for="ex-status">Status</label><select class="pr-input" id="ex-status">${options("All statuses", Object.fromEntries(Object.entries(STATUS).filter(([k]) => k !== "unavailable")), filter.status)}</select>
    <label class="pr-label" for="ex-subject">Subject ID</label><input class="pr-input" id="ex-subject" value="${esc(filter.subject)}" maxlength="130" autocomplete="off"><button class="pr-btn">Apply</button></form>` : ""}
  <div id="ex-msg">${message}</div>
  ${rows.length ? `<table class="pr-table pr-stack" id="ex-rows"><caption class="sr-only">Saved exports, newest first</caption><thead><tr><th scope="col">Report</th><th scope="col">Made</th><th scope="col">Status</th><th scope="col">Actions</th></tr></thead><tbody>${rows.map((x) => { const [label, tone] = STATUS[x.status] || STATUS.unavailable;
    return `<tr data-id="${esc(x.id)}"><th scope="row">${esc(TYPES[x.type] || x.type)}<br><span class="pr-muted">${esc(x.subject?.id ?? "")}</span></th><td data-label="Made">${when(x.created_at)}</td>
    <td data-label="Status"><span class="pr-state pr-state--${tone}">${esc(label)}</span></td>
    <td><details><summary aria-label="Open actions for ${esc(TYPES[x.type] || x.type)} ${esc(x.subject?.id ?? "")}, ${esc(x.created_at.slice(0, 16))}">Open</summary>${notice(x)}
      <div class="pr-actions">${FORMATS.map((f) => `<button type="button" class="pr-btn" data-get="${f}">Download ${f.toUpperCase()}</button>`).join("")}</div>
      <button type="button" class="pr-btn" data-act="verify"${x.can_regenerate ? "" : " disabled"}>Rebuild and compare</button>
      ${x.can_regenerate ? "" : `<p class="pr-muted">${x.status === "inputs_not_retained" ? esc(text("inputs_not_retained")) : "Rebuilding is not possible right now: the source data could not be checked."}</p>`}
      <button type="button" class="pr-btn" data-act="delete">Delete</button><div data-out role="status"></div>
      <dl class="pr-kv"><dt>Report ID</dt><dd><code>${esc(x.id)}</code></dd><dt>Hash</dt><dd><code>${esc(x.content_hash)}</code></dd></dl></details></td></tr>`; }).join("")}</tbody></table>
    ${next ? `<button type="button" class="pr-btn" id="ex-more">Show more</button>` : ""}` : any ? `<p>No saved export matches these filters.</p>` : `<p>You have no saved exports. A report you save will be listed here.</p>`}`;
  $("#ex-filter")?.addEventListener("submit", (e) => {
    e.preventDefault();
    Object.assign(filter, { type: $("#ex-type").value, status: $("#ex-status").value, subject: $("#ex-subject").value.trim() });
    if (filter.subject && !/^[A-Za-z0-9_.:-]{1,130}$/.test(filter.subject)) { filter.subject = ""; $("#ex-msg").innerHTML = warn("A subject ID has only letters, digits and . _ : -"); return; }
    load({ focus: "#ex-h" });
  });
  $("#ex-more")?.addEventListener("click", () => load({ more: true }));
}

$("#ex-list").addEventListener("click", async (e) => {
  const btn = e.target.closest("button"), tr = btn?.closest("tr[data-id]");
  if (!tr) return;
  const id = tr.dataset.id, out = $("[data-out]", tr), format = btn.dataset.get, action = btn.dataset.act;
  if (action === "delete") {
    out.innerHTML = `<p>Delete this report? The stored copy cannot be brought back. Files you downloaded stay with you.</p><button type="button" class="pr-btn" data-act="really">Delete report</button><button type="button" class="pr-btn" data-act="keep">Keep it</button>`;
    $("[data-act=keep]", tr).focus();
    return;
  }
  if (action === "keep") { out.innerHTML = ""; $("[data-act=delete]", tr).focus(); return; }
  btn.disabled = true;
  try {
    if (format) {
      const r = await call("GET", `/${id}/download?format=${format}`);
      if (!r.ok) { out.innerHTML = warn(text(r.error)); return; }
      const name = /filename="([A-Za-z0-9._-]+)"/.exec(r.res.headers.get("content-disposition") || "")?.[1] || `report.${format}`;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await r.res.blob()); a.download = name;
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      out.innerHTML = `<p class="pr-ok">${format.toUpperCase()} downloaded.</p>`;
    } else if (action === "verify") {
      const r = await call("POST", `/${id}/verify`, {});
      out.innerHTML = !r.ok ? warn(text(r.error)) : r.body.matches ? `<p class="pr-ok">Match. The report was rebuilt from its stored inputs and is the same.</p>`
        : `<div class="pr-warn"><strong>No match.</strong> ${r.body.stored_intact ? "The rebuilt report differs from the saved one." : "The saved copy was changed after it was made. Do not rely on it."}
          ${r.body.differences?.length ? `<ul>${r.body.differences.slice(0, 20).map((d) => `<li><code>${esc(d.path ?? d.field ?? JSON.stringify(d))}</code></li>`).join("")}</ul>${r.body.differences.length > 20 ? `<p>and ${r.body.differences.length - 20} more</p>` : ""}` : ""}</div>`;
    } else if (action === "really") {
      const r = await call("DELETE", `/${id}`);
      if (!r.ok && r.error !== "deleted") { out.innerHTML = warn(text(r.error)); return; }
      await load({ focus: "#ex-h", message: `<p class="pr-ok">Report deleted.</p>` });
      say("Report deleted.");
    }
  } finally { btn.disabled = false; }
});

$("#ex-check").innerHTML = `<h2 class="pr-h" id="ex-check-h">Check someone else's report</h2><p class="pr-muted">Enter the ID and hash printed on it. You learn whether we made that report and when, and nothing about its content.</p>
  <form id="ex-pub"><label class="pr-label" for="ex-id">Report ID</label><input class="pr-input" id="ex-id" autocomplete="off" required><label class="pr-label" for="ex-hash">Hash</label><input class="pr-input" id="ex-hash" autocomplete="off" required><button class="pr-btn">Check</button><div id="ex-pub-out" role="status"></div></form>`;
$("#ex-pub").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await call("GET", `/verify?id=${encodeURIComponent($("#ex-id").value.trim())}&hash=${encodeURIComponent($("#ex-hash").value.trim())}`);
  $("#ex-pub-out").innerHTML = r.ok ? (r.body.known ? `<p class="pr-ok">Known. We made this report on ${when(r.body.created_at)}.</p>` : `<p class="pr-warn">Not known. The ID and hash do not match a report we keep. It may have been changed, deleted or be past its date.</p>`)
    : warn(r.status === 400 || r.status === 422 ? "The ID or hash is not complete. Copy both again." : text(r.error));
});

load();
