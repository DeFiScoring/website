// assets/js/pro/consent-live.js
// ----------------------------------------------------------------------------
// The member's own consents (#816), read from and written to
// /api/v2/reports/consents. Separate from the labelled samples on the page.
//
// While the server has the consent center off (404) nothing is shown. A
// signed-out answer, a refusal or a failed read is never shown as "off" or as
// an empty list. After every change the list is read again: the page shows
// what the server recorded, not what the button asked for.
// ----------------------------------------------------------------------------

import { esc } from "./export.js";
import { RETENTION } from "./scope.js";

export const LABEL = Object.freeze({ sync: "Sync drafts to your account", client_share: "Share reports with recipients", ai: "Send book data to the assistant", archive: "Archive issued copies" });
const PATH = "/api/v2/reports/consents", BOOKS = "/api/v2/reports/books";
const label = (s) => (Object.hasOwn(LABEL, s) ? LABEL[s] : String(s));
const when = (t) => (typeof t === "string" && Number.isFinite(Date.parse(t)) ? new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "at an unknown time");

/**
 * What to show for an answer. `list` only for a complete, readable one.
 * { status, body } → { state: "off" | "signed_out" | "refused" | "unavailable" | "list", scopes?, receipts? }
 */
export function readAnswer({ status, body } = {}) {
  if (status === 404) return { state: "off" };
  if (status === 401) return { state: "signed_out" };
  if (status === 403) return { state: "refused" };
  const ok = status === 200 && Array.isArray(body?.scopes) && body.scopes.length > 0 && Array.isArray(body.receipts)
    && body.scopes.every((s) => typeof s?.scope === "string" && typeof s.text === "string" && s.text && typeof s.text_digest === "string")
    && body.receipts.every((r) => typeof r?.receipt_id === "string" && typeof r.scope === "string");
  return ok ? { state: "list", scopes: body.scopes, receipts: body.receipts } : { state: "unavailable" };
}

/**
 * The member's own client books, from GET /api/v2/reports/books. Only an owner
 * can give a permission for a book, so other roles are left out. null when the
 * answer cannot be read: that is not "no books".
 */
export function readBooks({ status, body } = {}) {
  if (status === 404) return [];   // client books are switched off
  if (status !== 200 || !Array.isArray(body?.books) || !body.books.every((b) => typeof b?.book_id === "string" && b.book_id && typeof b.role === "string")) return null;
  return body.books.filter((b) => b.role === "owner").map((b) => ({ book_id: b.book_id, alias: typeof b.client_alias === "string" ? b.client_alias : "" }));
}

/**
 * One row for each permission that is given for the account, and one for each
 * client book the member owns or has a receipt for. A permission for the
 * account does not cover a book, so each is its own row. `outdated` means the wording
 * has changed since it was given.
 */
export function rowsOf({ scopes, receipts, books: owned }) {
  const rows = [], alias = new Map((owned || []).map((b) => [b.book_id, b.alias]));
  for (const s of scopes) {
    const books = new Set(receipts.filter((r) => r.scope === s.scope).map((r) => r.book_id ?? null).concat([...alias.keys()]));
    if (!s.book_required) books.add(null);
    for (const book_id of [...books].sort((a, b) => (a === null ? -1 : b === null ? 1 : a < b ? -1 : 1))) {
      const own = receipts.filter((r) => r.scope === s.scope && (r.book_id ?? null) === book_id)
        .sort((a, b) => String(b.granted_at).localeCompare(String(a.granted_at)));
      const open = own.find((r) => !r.revoked_at);
      rows.push({ scope: s.scope, book_id, alias: alias.get(book_id) || "", text: s.text, text_digest: s.text_digest, book_required: !!s.book_required, on: !!open, receipt: open || own[0] || null, outdated: !!open && open.text_digest !== s.text_digest });
    }
    if (s.book_required && !books.size) rows.push({ scope: s.scope, book_id: null, text: s.text, text_digest: s.text_digest, book_required: true, on: false, receipt: null, outdated: false });
  }
  return rows;
}

const key = (r) => r.scope + "|" + (r.book_id ?? "");
function rowHtml(r) {
  const name = esc(label(r.scope)) + (r.book_id ? ` · book ${esc(r.book_id)}${r.alias ? ` (${esc(r.alias)})` : ""}` : ""), id = esc(key(r));
  const about = r.receipt ? `Receipt ${esc(r.receipt.receipt_id)}, given ${esc(when(r.receipt.granted_at))}${r.receipt.revoked_at ? `, withdrawn ${esc(when(r.receipt.revoked_at))}` : ""}.` : "Never given.";
  const act = r.on ? `<button type="button" class="pr-btn" data-act="withdraw" data-key="${id}" aria-label="Withdraw: ${name}">Withdraw</button>`
    : r.book_required && !r.book_id ? `<span class="pr-muted">This is given for one client book at a time, by its owner.</span>`
      : `<button type="button" class="pr-btn" data-act="give" data-key="${id}" aria-label="Give permission: ${name}">Give permission</button>`;
  return `<li data-row="${id}"><strong>${name}</strong>: <span class="pr-state pr-state--${r.on ? "good" : "unknown"}">${r.on ? "On" : "Off"}</span>
    <br>${esc(r.text)}
    <br><span class="pr-muted">${about}${r.outdated ? " The wording has changed since then; withdraw it and give it again to accept the new wording." : ""} ${esc(Object.hasOwn(RETENTION, r.scope) ? RETENTION[r.scope] : "")}</span>
    <br>${act}</li>`;
}

const NOT_OWNER = "Only the owner of this client book can give this permission. Nothing was recorded.";
const REFUSED = { consent_wording_changed: "The wording has changed. Read it again before you give permission.", not_found: "This client book is not open to you, so nothing was recorded.", role_not_permitted: NOT_OWNER, mandate_expired: "Your access to this client book has ended, so nothing was recorded." };

/** Mounts the panel in `root` (a hidden section). `say` announces to the page's live region. */
export async function mountConsents(root, { say = () => {}, fetch = (...a) => window.fetch(...a), base = (window.DEFI_API_BASE || "").replace(/\/$/, "") } = {}) {
  let rows = [], busy = false;
  const api = async (method, path, body) => {
    try {
      const r = await fetch(base + path, { method, credentials: "include", cache: "no-store", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json().catch(() => null) };
    } catch { return { status: 0, body: null }; }
  };
  const $ = (s) => root.querySelector(s);

  function draw(a, note = "") {
    rows = a.state === "list" ? rowsOf(a) : [];
    root.dataset.state = a.state;
    root.hidden = a.state === "off";
    const main = a.state === "list" ? `<ul class="pr-list">${rows.map(rowHtml).join("")}</ul>`
      : a.state === "signed_out" ? `<p>Sign in to see your permissions, if they are available for your account. <a class="pr-btn" href="/account/?next=${encodeURIComponent("/dashboard/workspace/")}">Sign in</a></p>`
        : a.state === "refused" ? `<p class="pr-warn">Your account may not open these permissions.</p>`
          : a.state === "off" ? "" : `<p class="pr-warn">Your permissions could not be read, so they are not shown. This does not mean that they are off.</p><p><button type="button" class="pr-btn" data-act="reload">Try again</button></p>`;
    root.innerHTML = a.state === "off" ? "" : `<h2 class="pr-h" id="pc-live-h" tabindex="-1">Your permissions</h2>
      <p class="pr-muted">These are your own records, not samples. Each permission is given and withdrawn on its own.</p>
      <p id="pc-live-msg"${note ? "" : " hidden"}>${esc(note)}</p>${a.state === "list" && !a.books ? `<p class="pr-warn">Your client books could not be read. Only permissions that were given before are shown for them.</p>` : ""}${main}`;
  }
  const load = async () => {
    const a = readAnswer(await api("GET", PATH));
    return a.state === "list" ? { ...a, books: readBooks(await api("GET", BOOKS)) } : a;
  };

  /** What the server now holds decides the message, also when the answer to the change was lost. */
  async function change(act, row) {
    const book = row.book_id;
    const r = act === "give" ? await api("POST", PATH, { scope: row.scope, ...(book ? { book_id: book } : {}), text_digest: row.text_digest })
      : await api("DELETE", `${PATH}/${encodeURIComponent(row.scope)}${book ? `?book=${encodeURIComponent(book)}` : ""}`);
    const a = await load();
    const now = a.state === "list" ? rowsOf(a).find((x) => key(x) === key(row)) : null, want = act === "give";
    const what = label(row.scope) + (book ? ` for book ${book}${row.alias ? ` (${row.alias})` : ""}` : "");
    let note;
    if (a.state !== "list") note = r.status >= 200 && r.status < 300 ? `${what}: ${want ? "permission given" : "withdrawn"}. The list could not be read again.`
      : `${what}: it is not confirmed whether this was recorded. Check again before you rely on it.`;
    else if (now?.on === want) note = want ? `${what}: permission given. Receipt ${now.receipt.receipt_id}.`
      : `${what}: withdrawn. Requests that need it are refused from now on.${r.body?.links_revoked ? ` ${r.body.links_revoked} live link${r.body.links_revoked === 1 ? "" : "s"} ended.` : ""}`;
    else note = (Object.hasOwn(REFUSED, r.body?.error) && REFUSED[r.body.error]) || `${what}: nothing was changed. Try again.`;
    draw(a, note); say(note);
    // Focus stays on the same permission, or goes to the heading when it is gone.
    (([...root.querySelectorAll("[data-key]")].find((b) => b.dataset.key === key(row))) || $("#pc-live-h"))?.focus();
  }

  root.addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b || busy) return;
    busy = true; b.setAttribute("aria-disabled", "true");
    try {
      if (b.dataset.act === "reload") { const a = await load(); draw(a); $("#pc-live-h")?.focus(); say(a.state === "list" ? "Your permissions are shown." : "Your permissions could not be read."); return; }
      const row = rows.find((r) => key(r) === b.dataset.key);
      if (row) await change(b.dataset.act, row);
    } finally { busy = false; b.removeAttribute("aria-disabled"); }
  });
  // The session ended, or this page came back from the browser's memory: ask again, show nothing old.
  window.addEventListener("defi:session-expired", () => { if (!root.hidden) draw({ state: "signed_out" }); });
  window.addEventListener("pageshow", async (e) => { if (e.persisted && !root.hidden) { draw({ state: "unavailable" }); draw(await load()); } });
  draw(await load());
}
