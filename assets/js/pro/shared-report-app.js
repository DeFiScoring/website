// assets/js/pro/shared-report-app.js
// ----------------------------------------------------------------------------
// What a recipient sees behind a shared link (#781): whether the report is
// current, the file, its history, and a check of any copy they already have.
// The token stays in this tab (sessionStorage) and is sent only as a bearer
// header. The check runs in the browser; the file is never uploaded.
// ----------------------------------------------------------------------------

import { $, copyText, draw, esc, say, shortDigest, warn, when } from "./page-kit.js";
import { COPY_LABELS } from "./client-work.js";
import { checkIssuedFile } from "./issued-check.js";

const KEY = "defiscoring.shared-report";
const store = (() => { try { sessionStorage.getItem(KEY); return sessionStorage; } catch { return null; } })();
const fromLink = location.hash.slice(1);
if (/^[A-Za-z0-9_-]{16,200}$/.test(fromLink)) store?.setItem(KEY, fromLink);
const token = /^[A-Za-z0-9_-]{16,200}$/.test(fromLink) ? fromLink : store?.getItem(KEY);
// Out of the address bar, the browser history and any screenshot.
if (location.hash) history.replaceState(null, "", location.pathname);

const get = (path) => fetch(`/api/v2/reports/shared/${path}`, { headers: { authorization: `Bearer ${token}` }, credentials: "omit", cache: "no-store" });
let copy = null;

function closed(text) {
  copy = null;
  for (const s of ["#sr-check", "#sr-history"]) draw($(s), "");
  draw($("#sr-status"), `<h2 class="pr-h">This link does not open a report</h2><p>${esc(text)}</p>
    <button type="button" class="pr-btn" id="sr-retry">Try again</button>`, "#sr-status");
  $("#sr-retry").addEventListener("click", load);
}

async function load() {
  if (!token) return closed("The link is incomplete. Open it again from the message you received.");
  let res;
  try { res = await get("history"); } catch { return closed("The server could not be reached. Check your connection."); }
  if (res.status === 404) return closed("The link may have expired, or access was removed. Ask the sender for a new one.");
  if (!res.ok) return closed("The report could not be opened just now.");
  copy = await res.json();
  render();
}

// What a reader of a replaced copy is told, by the state of the copy that replaced it.
const NEXT = {
  issued: "Another copy replaced it. Ask the sender for a link to it.",
  superseded: "The copy that replaced it has been replaced too. Ask the sender for the current one.",
  withdrawn: "The copy that replaced it was withdrawn. Do not rely on either; ask the sender.",
  unavailable: "The copy that replaced it is not available now. Ask the sender.",
  unconfirmed: "The copy that replaced it could not be checked just now. Try again later, or ask the sender.",
};
const STATE = { ...COPY_LABELS, superseded: "Replaced", unavailable: "Not available now", unconfirmed: "Not checked" };

function render() {
  const current = copy.status === "issued", next = copy.replacement;
  // The button that was pressed is gone after a retry: focus goes to the result.
  const retried = document.activeElement?.id === "sr-retry";
  draw($("#sr-status"), `<h2 class="pr-h">${current ? "This is the current version" : "This version was replaced"}</h2>
    <p class="${current ? "pr-ok" : "pr-warn"}">${current ? "No correction has been recorded for this report." : esc(NEXT[next?.status] || "Details of the copy that replaced it are not available. Ask the sender.")}</p>
    <dl class="pr-kv"><dt>Status</dt><dd>${esc(STATE[copy.status] || copy.status)}</dd><dt>Issued</dt><dd>${when(copy.issued_at)}</dd>
      <dt>File</dt><dd>${esc(copy.format.toUpperCase())}</dd><dt>Your access ends</dt><dd>${when(copy.expires_at)}</dd></dl>
    ${next ? `<h3 class="pr-h3">The copy that replaced it</h3><dl class="pr-kv" id="sr-next"><dt>Status</dt><dd>${esc(STATE[next.status] || next.status)}</dd><dt>Issued</dt><dd>${when(next.issued_at)}</dd>
      <dt>File</dt><dd>${esc(next.format.toUpperCase())}</dd><dt>File digest (SHA-256)</dt><dd><code>${esc(next.sha256)}</code></dd></dl>` : ""}
    ${copy.stored ? `<button type="button" class="pr-btn pr-btn--primary" id="sr-get">${current ? "Download" : "Download this replaced copy,"} ${esc(copy.format.toUpperCase())}</button>` : `<p class="pr-muted">No copy is stored here. The sender can give you the file; you can check it below.</p>`}
    <div id="sr-get-msg"></div>`, retried ? "#sr-status" : null);
  $("#sr-get")?.addEventListener("click", save);
  draw($("#sr-check"), `<h2 class="pr-h" id="sr-check-h">Check a file you have</h2>
    <p class="pr-muted">Compares the file on your device with the one that was issued. It is not uploaded.</p>
    <label class="pr-label" for="sr-file">Report file</label><input class="pr-input" type="file" id="sr-file">
    <div id="sr-result" role="status"></div>
    <details><summary>Technical details</summary><dl class="pr-kv"><dt>File digest (SHA-256)</dt><dd><code>${esc(copy.sha256)}</code></dd><dt>Report revision</dt><dd><code>${esc(copy.revision_digest)}</code></dd><dt>Signing key</dt><dd><code>${esc(copy.manifest.key_id)}</code></dd></dl>
      <button type="button" class="pr-btn" id="sr-copy">Copy file digest</button></details>`);
  $("#sr-file").addEventListener("change", check);
  $("#sr-copy").addEventListener("click", () => copyText(copy.sha256, "File digest copied."));
  const events = [...copy.corrections.map((c) => ({ at: c.at, text: c.kind === "withdrawal" ? "Withdrawn" : "Replaced", reason: c.reason })),
    ...copy.supersedes.map((c) => ({ at: c.at, text: "Replaced another copy", digest: c.revision_digest, reason: c.reason, issued: c.issued_at })), { at: copy.issued_at, text: "Issued" }].sort((a, b) => (a.at < b.at ? 1 : -1));
  draw($("#sr-history"), `<h2 class="pr-h" id="sr-history-h">History</h2><ul class="pr-list">${events.map((e) => `<li><strong>${esc(e.text)}</strong> · ${when(e.at)}
    ${e.digest ? `<br><span class="pr-muted">Replaced copy ${shortDigest(e.digest)}, issued ${when(e.issued)}</span>` : ""}${e.reason ? `<br>Reason: ${esc(e.reason)}` : ""}</li>`).join("")}</ul>
    ${copy.limitation ? `<p class="pr-warn">${esc(copy.limitation)}</p>` : ""}<p class="pr-muted">${esc(copy.manifest.attestation)}</p>`);
  say(current ? "This is the current version of the report." : "This version of the report was replaced.");
}

async function save(e) {
  const btn = e.currentTarget, msg = $("#sr-get-msg");
  // Not "disabled": that would drop keyboard focus to the top of the page.
  if (btn.getAttribute("aria-disabled")) return;
  btn.setAttribute("aria-disabled", "true"); msg.innerHTML = "";
  try {
    const res = await get(`files/${copy.format}`);
    if (res.status === 404) return closed("The link may have expired, or access was removed. Ask the sender for a new one.");
    if (!res.ok) { msg.innerHTML = warn(res.status === 410 ? "No copy of this file is stored." : "The file could not be read just now, so nothing was downloaded. Try again."); return; }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const result = await checkIssuedFile(bytes, copy);
    // A file that is not the issued one is never handed over.
    if (!result.file_ok) { msg.innerHTML = warn(result.text); return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([bytes])); a.download = `defiscoring-issued-${copy.sha256.slice(0, 12)}.${copy.format}`;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    msg.innerHTML = `<p class="${result.ok ? "pr-ok" : "pr-warn"}" role="status">Downloaded. ${esc(result.text)}</p>`;
  } catch { msg.innerHTML = warn("The server could not be reached. Nothing was downloaded."); } finally { btn.removeAttribute("aria-disabled"); }
}

async function check(e) {
  const file = e.target.files[0], out = $("#sr-result");
  if (!file) { out.innerHTML = ""; return; }
  const r = file.size > 50e6 ? { ok: false, title: "Different file", text: "This file is larger than any issued report." } : await checkIssuedFile(new Uint8Array(await file.arrayBuffer()), copy);
  out.innerHTML = `<p class="${r.ok ? "pr-ok" : "pr-warn"}"><strong>${esc(r.title)}</strong><br>${esc(r.text)}</p>`;
}

load();
// Another link opened in this tab, or the page brought back by the Back button: ask the server again.
addEventListener("hashchange", () => location.reload());
addEventListener("pageshow", (e) => { if (e.persisted) load(); });
