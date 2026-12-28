// assets/js/pro/client-reports-app.js
// ----------------------------------------------------------------------------
// Client reports (#779, #781): clients, people, independent review, issued
// copies and expiring links. The Worker decides every action; this page shows
// its answer. Report figures never go to the server: the author gives the
// reviewer a review file, and this page checks it against the revision.
//
// Everything about the open client lives in `work`. Opening another client
// replaces it whole and drops answers still on their way (createClient.next).
// ----------------------------------------------------------------------------

import { $, copyText, dateInput, deviceStorage, download, draw, endOfDay, esc, memberId, say, shortDigest, warn, when, words } from "./page-kit.js";
import { COPY_LABELS, createClient, EVENT_REASONS, manifestDigest, openReviewFile, OUTCOMES, outcomeOf, reviewActions, reviewFile, reviewFileName, revisionChanges, revisionFromDraft, ROLE_LABELS, ROLE_TEXT, STATE_LABELS, errorText } from "./client-work.js";
import { SAMPLE_BOOK_ID } from "./handoff.js";
import { createLibrary } from "./library.js";

const api = createClient((...a) => fetch(...a));
const LINK_DAYS = 90;
const blank = () => ({ book: null, review: null, history: [], file: null, earlier: null, link: null, issue_key: null, usage: false });
let work = blank(), me = null, books = [], inbox = [], lib = null;
const options = (rows) => rows.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join("");
const bookName = (b) => b?.client_alias || "Client";
const personName = (id) => (id === me ? "you" : `member ${String(id).slice(0, 8)}`);

/** Runs one action from a button: no double click, and the failure is shown where it happened. */
async function act(btn, method, path, body) {
  btn.disabled = true;
  const r = await api.call(method, path, body);
  if (btn.isConnected) btn.disabled = false;
  return r;
}
const fail = (region, r) => { const box = $(region); if (box && !r.stale) box.innerHTML = warn(r.message); };

/* ---------------- start ---------------- */

async function start() {
  me = await memberId();
  if (!me) {
    draw($("#cr-notice"), me === null ? `<h2 class="pr-h">Sign in to see client reports</h2><p>Your own reports work without this page.</p><a class="pr-btn" style="display:inline-flex;align-items:center" href="/account/">Sign in</a>`
      : `<p class="pr-warn" role="alert">${esc(errorText("offline"))}</p><button type="button" class="pr-btn" id="cr-retry">Try again</button>`);
    $("#cr-retry")?.addEventListener("click", start);
    return;
  }
  lib = createLibrary({ storage: deviceStorage(), accountId: me });
  if (!(await loadHome())) return;
  const wanted = new URLSearchParams(location.search).get("book");
  if (wanted) await openBook(wanted);
}

async function loadHome() {
  const [b, i] = await Promise.all([api.call("GET", "/books", undefined, { shared: true }), api.call("GET", "/reviews", undefined, { shared: true })]);
  if (!b.ok || !i.ok) {
    const bad = b.ok ? i : b;
    for (const s of ["#cr-inbox", "#cr-books", "#cr-book", "#cr-review"]) draw($(s), "");
    draw($("#cr-notice"), `<h2 class="pr-h">Client reports are not available</h2><p>${esc(bad.message)}</p>
      <a class="pr-btn" style="display:inline-flex;align-items:center" href="/dashboard/reports/">Open my reports</a>${bad.error === "feature_disabled" ? "" : `<button type="button" class="pr-btn" id="cr-retry">Try again</button>`}`);
    $("#cr-retry")?.addEventListener("click", start);
    return false;
  }
  books = b.body.books; inbox = i.body.reviews;
  draw($("#cr-notice"), `<details><summary>Your member ID</summary><p class="pr-muted">Give this to a client's owner so they can add you.</p><p><code id="cr-me">${esc(me)}</code></p><button type="button" class="pr-btn" id="cr-copy-me">Copy member ID</button></details>`);
  $("#cr-copy-me").addEventListener("click", () => copyText(me, "Member ID copied."));
  renderInbox(); renderBooks();
  return true;
}

function renderInbox() {
  draw($("#cr-inbox"), `<h2 class="pr-h" id="cr-inbox-h">Waiting for you</h2>${inbox.length ? `<ul class="pr-list">${inbox.map((r) => `<li>
    <strong>${esc(bookName(books.find((b) => b.book_id === r.book_id)))}</strong> · ${esc(r.role === "reviewer" ? "To review" : STATE_LABELS[r.state])}<br>
    <span class="pr-muted">Report ${shortDigest(r.revision_digest)} · ${when(r.updated_at)}</span><br>
    <button type="button" class="pr-btn" data-review="${esc(r.review_id)}" data-book="${esc(r.book_id)}">Open review</button></li>`).join("")}</ul>` : `<p>Nothing is waiting for you.</p>`}`);
  for (const b of $("#cr-inbox").querySelectorAll("[data-review]")) b.addEventListener("click", async () => { if (await openBook(b.dataset.book, false)) openReview(b.dataset.review); });
}

function renderBooks() {
  const open = work.book?.book_id;
  draw($("#cr-books"), `<h2 class="pr-h" id="cr-books-h">Clients</h2>
    ${books.length ? `<ul class="pr-list">${books.map((b) => `<li><button type="button" class="pr-btn" data-open="${esc(b.book_id)}" aria-pressed="${b.book_id === open}">${esc(bookName(b))}</button>
      <span class="pr-muted">${esc(ROLE_LABELS[b.role])}${b.role === "owner" ? "" : ` · access ends ${when(b.expires_at)}`}</span></li>`).join("")}</ul>` : `<p>You have no clients yet. Add one, or ask an owner to add you.</p>`}
    <details><summary>Add a client</summary><form id="cr-new"><label class="pr-label" for="cr-alias">Label for this client</label>
      <input class="pr-input" id="cr-alias" maxlength="80" autocomplete="off" aria-describedby="cr-alias-d"><p class="pr-muted" id="cr-alias-d">Analysts and reviewers you add see it; client viewers do not. A code is safer than a name.</p>
      <button class="pr-btn pr-btn--primary">Add client</button><div id="cr-new-msg"></div></form></details>`);
  for (const b of $("#cr-books").querySelectorAll("[data-open]")) b.addEventListener("click", () => openBook(b.dataset.open));
  $("#cr-new").addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await act(e.submitter || e.target.querySelector("button"), "POST", "/books", { client_alias: $("#cr-alias").value });
    if (!r.ok) return fail("#cr-new-msg", r);
    await loadHome(); await openBook(r.body.book.book_id); say("Client added.");
  });
}

/* ---------------- one client ---------------- */

async function openBook(book_id, focus = true) {
  // First, before any request: nothing of the previous client stays on the page or in memory.
  api.next();
  work = blank();
  for (const s of ["#cr-review", "#cr-book"]) draw($(s), "");
  const b = books.find((x) => x.book_id === book_id);
  // The same answer whether the client does not exist or belongs to someone else.
  if (!b) { draw($("#cr-book"), `<h2 class="pr-h" id="cr-book-h">Client not available</h2><p>${esc(errorText("not_found"))}</p>`, "#cr-book-h"); renderBooks(); return false; }
  work.book = b;
  renderBooks();
  history.replaceState(null, "", `?book=${encodeURIComponent(book_id)}`);
  await loadBook(focus ? "#cr-book-h" : null);
  return work.book?.book_id === book_id;
}

async function loadBook(focus, message = "") {
  const b = work.book, path = `/books/${encodeURIComponent(b.book_id)}`, owner = b.role === "owner";
  const [people, reviews, issued, consents] = await Promise.all([
    owner ? api.call("GET", `${path}/members`) : null,
    b.role === "client_viewer" ? null : api.call("GET", `${path}/reviews`),
    b.role === "owner" || b.role === "client_viewer" ? api.call("GET", `${path}/issued`) : null,
    owner ? api.call("GET", "/consents") : null,
  ]);
  if (work.book !== b || [people, reviews, issued, consents].some((r) => r?.stale)) return;
  // Access that ended while the page was open closes the client.
  const ended = [people, reviews].find((r) => r && !r.ok && ["not_found", "mandate_expired"].includes(r.error));
  if (ended) { work = blank(); draw($("#cr-review"), ""); draw($("#cr-book"), `<h2 class="pr-h" id="cr-book-h">Client not available</h2><p>${esc(ended.message)}</p>`, "#cr-book-h"); return; }
  draw($("#cr-book"), `<h2 class="pr-h" id="cr-book-h">${esc(bookName(b))}</h2><p class="pr-muted">Your role: ${esc(ROLE_LABELS[b.role])}</p><div id="cr-book-msg">${message}</div>
    ${reviews ? reviewsPart(b, reviews) : ""}${people ? peoplePart(people) : ""}${consents ? consentPart(b, consents) : ""}${issued ? issuedPart(b, issued) : ""}`, focus);
  wireReviews(b, path); wirePeople(path); wireConsents(b, consents); wireIssued(issued);
}

function reviewsPart(b, r) {
  // A report on a sample page's invented book is never offered for a client.
  const drafts = b.role === "reviewer" ? [] : lib.list().drafts.filter((d) => d.input && d.revision_digest && d.input.book_id !== SAMPLE_BOOK_ID);
  const rows = r.ok ? r.body.reviews : [];
  return `<h3 class="pr-h3">Reports</h3>${r.ok ? "" : warn(r.message)}
    ${rows.length ? `<ul class="pr-list">${rows.map((x) => `<li>Report ${shortDigest(x.revision_digest)} · <strong>${esc(STATE_LABELS[x.state])}</strong><br><span class="pr-muted">By ${esc(personName(x.author_user_id))} · ${when(x.updated_at)}</span><br>
      <button type="button" class="pr-btn" data-rv="${esc(x.review_id)}">Open review</button></li>`).join("")}</ul>` : r.ok ? `<p class="pr-muted">No reports yet.</p>` : ""}
    ${b.role === "reviewer" ? "" : drafts.length ? `<form id="cr-start"><label class="pr-label" for="cr-draft">Start a review from a saved report</label><select class="pr-input" id="cr-draft">${options(drafts.map((d) => [d.id, `${d.name} · ${(d.scope?.cutoff || d.input.cutoff || "").slice(0, 10)}`]))}</select>
      ${rows.length ? `<label class="pr-label" for="cr-replaces">Does it replace a report above?</label><select class="pr-input" id="cr-replaces">${options([["", "No"], ...rows.map((x) => [x.revision_digest, `Yes, ${x.revision_digest.slice(7, 19)} (${STATE_LABELS[x.state]})`])])}</select>` : ""}
      <p class="pr-muted">Only the report's digest is sent. The figures stay on this device.</p><button class="pr-btn pr-btn--primary">Start review</button></form>`
      : `<p class="pr-muted">To start a review, <a href="/dashboard/reports/">preview and save a report</a> of your own data on this device. Sample reports cannot be used.</p>`}`;
}
function wireReviews(b, path) {
  for (const x of $("#cr-book").querySelectorAll("[data-rv]")) x.addEventListener("click", () => openReview(x.dataset.rv));
  // A report made from an earlier one names it, so that one is chosen. The person can still say no.
  const earlier = $("#cr-replaces"), draft = $("#cr-draft");
  const suggest = () => {
    const parent = lib.get(draft.value)?.parent_revision;
    earlier.value = [...earlier.options].some((o) => o.value === parent) ? parent : "";
  };
  if (earlier && draft) { suggest(); draft.addEventListener("change", suggest); }
  $("#cr-start")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const built = revisionFromDraft(lib.get($("#cr-draft").value));
    if (!built.ok) return fail("#cr-book-msg", { message: errorText(built.reason) });
    const rev = built.revision, replaces = $("#cr-replaces")?.value || null;
    const r = await act(e.target.querySelector("button"), "POST", `${path}/reviews`, { revision_digest: rev.digest, manifest_digest: manifestDigest(rev), replaces: replaces === rev.digest ? null : replaces });
    if (r.stale) return;
    if (!r.ok) return fail("#cr-book-msg", r);
    work.file = rev;
    await loadBook(null, r.body.replaced_approval ? `<p class="pr-ok">The earlier approval no longer applies. Its history is kept.</p>` : "");
    if (work.book === b) await openReview(r.body.review.review_id, rev);
  });
}

function peoplePart(r) {
  return `<h3 class="pr-h3">People</h3>${r.ok ? `<ul class="pr-list">${r.body.members.map((m) => `<li><strong>${esc(ROLE_LABELS[m.role])}</strong> · ${m.user_id === me ? "you" : `<code>${esc(m.user_id)}</code>`}<br>
      <span class="pr-muted">${m.role === "owner" ? "" : m.active ? `Access ends ${when(m.expires_at)}` : `Access ended ${when(m.expires_at)}`}</span>
      ${m.role === "owner" ? "" : `<br><button type="button" class="pr-btn" data-remove="${esc(m.user_id)}" aria-label="Remove ${esc(ROLE_LABELS[m.role])} ${esc(m.user_id)}">Remove</button>`}</li>`).join("")}</ul>` : warn(r.message)}
    <details><summary>Add someone</summary><form id="cr-add"><label class="pr-label" for="cr-uid">Their member ID</label><input class="pr-input" id="cr-uid" autocomplete="off">
      <fieldset style="border:0;padding:0;margin:8px 0"><legend class="pr-label">Role</legend>${Object.entries(ROLE_TEXT).map(([k, t], i) => `<label style="display:flex;gap:8px;min-height:44px;align-items:center"><input type="radio" name="cr-role" value="${k}"${i ? "" : " checked"}> <span><strong>${ROLE_LABELS[k]}</strong>. ${t}</span></label>`).join("")}</fieldset>
      <label class="pr-label" for="cr-until">Access ends (end of day, UTC)</label><input class="pr-input" type="date" id="cr-until" value="${dateInput(30)}" min="${dateInput(0)}">
      <button class="pr-btn pr-btn--primary">Add person</button><div id="cr-add-msg"></div></form></details>`;
}
function wirePeople(path) {
  $("#cr-add")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await act(e.target.querySelector("button"), "POST", `${path}/members`, { user_id: $("#cr-uid").value.trim(), role: e.target.querySelector("[name=cr-role]:checked").value, expires_at: endOfDay($("#cr-until").value) });
    if (!r.ok) return fail("#cr-add-msg", r);
    if (!r.stale) { await loadBook("#cr-book-h"); say("Person added."); }
  });
  for (const x of $("#cr-book").querySelectorAll("[data-remove]")) x.addEventListener("click", async () => {
    const r = await act(x, "DELETE", `${path}/members/${encodeURIComponent(x.dataset.remove)}`);
    if (!r.ok) return fail("#cr-book-msg", r);
    if (!r.stale) { await loadBook("#cr-book-h"); say("Access removed."); }
  });
}

const CONSENTS = { archive: "Keep issued copies", client_share: "Share issued copies" };
function consentPart(b, r) {
  if (!r.ok) return `<h3 class="pr-h3">Permissions</h3>${warn(r.message)}`;
  return `<h3 class="pr-h3">Permissions for this client</h3><ul class="pr-list">${Object.entries(CONSENTS).map(([k, name]) => {
    const scope = r.body.scopes.find((s) => s.scope === k), on = r.body.receipts.find((x) => x.scope === k && x.book_id === b.book_id && !x.revoked_at);
    return scope ? `<li><strong>${name}</strong> · ${on ? `Given ${when(on.granted_at)}` : "Not given"}<br><span>${esc(scope.text)}</span><br>
      ${on ? `<button type="button" class="pr-btn" data-withdraw="${k}">Withdraw: ${name.toLowerCase()}</button>` : `<button type="button" class="pr-btn" data-give="${k}">I agree: ${name.toLowerCase()}</button>`}</li>` : ""; }).join("")}</ul>`;
}
function wireConsents(b, r) {
  for (const x of $("#cr-book").querySelectorAll("[data-give],[data-withdraw]")) x.addEventListener("click", async () => {
    const give = x.dataset.give, scope = give || x.dataset.withdraw;
    const q = give ? await act(x, "POST", "/consents", { scope, book_id: b.book_id, text_digest: r.body.scopes.find((s) => s.scope === scope).text_digest }) : await act(x, "DELETE", `/consents/${scope}?book=${encodeURIComponent(b.book_id)}`);
    if (q.stale) return;
    if (!q.ok) return fail("#cr-book-msg", q);
    await loadBook("#cr-book-h", !give && q.body.links_revoked ? `<p class="pr-ok">${q.body.links_revoked} shared link${q.body.links_revoked === 1 ? "" : "s"} stopped working.</p>` : "");
    say(give ? "Permission given." : "Permission withdrawn.");
  });
}

/* ---------------- issued copies ---------------- */

function issuedPart(b, r) {
  if (!r.ok) return `<h3 class="pr-h3">Issued copies</h3><p>${esc(r.error === "feature_disabled" ? "Issuing copies is not switched on yet." : r.message)}</p>`;
  const rows = r.body.issued;
  return `<h3 class="pr-h3">Issued copies</h3>${rows.length ? `<ul class="pr-list">${rows.map((x) => `<li><strong>${esc(x.format.toUpperCase())}</strong> · ${esc(COPY_LABELS[x.status])}<br>
    <span class="pr-muted">Issued ${when(x.issued_at)} · report ${shortDigest(x.revision_digest)}</span>
    ${b.role === "owner" ? `<br><button type="button" class="pr-btn" data-links="${esc(x.artifact_id)}">Links and corrections</button><div data-panel="${esc(x.artifact_id)}"></div>` : ""}</li>`).join("")}</ul>` : `<p class="pr-muted">No copies have been issued.</p>`}
    ${b.role === "client_viewer" && rows.length ? `<p class="pr-muted">Open a copy with the link its owner sent you.</p>` : ""}`;
}
function wireIssued(issued) {
  for (const x of $("#cr-book").querySelectorAll("[data-links]")) x.addEventListener("click", () => openCopy(x.dataset.links, issued.body.issued));
}
async function openCopy(id, all, message = "", focus = true) {
  const box = $(`[data-panel="${CSS.escape(id)}"]`), copy = all.find((x) => x.artifact_id === id), path = `/issued/${encodeURIComponent(id)}`;
  const r = await api.call("GET", `${path}/links`);
  if (r.stale || !box?.isConnected) return;
  const others = all.filter((x) => x.artifact_id !== id && x.status === "issued");
  const link = work.link?.artifact === id ? work.link.url : null;
  box.innerHTML = `<h4 class="pr-h3" tabindex="-1">Links to this copy</h4><div data-msg>${message}</div>
    ${!r.ok ? `<p>${esc(r.error === "feature_disabled" ? "Sharing by link is not switched on yet." : r.message)}</p>` : `${r.body.links.length ? `<ul class="pr-list">${r.body.links.map((l) => { const live = !l.revoked_at && Date.parse(l.expires_at) > Date.now();
      return `<li>${live ? `Works until ${when(l.expires_at)}` : l.revoked_at ? `Stopped ${when(l.revoked_at)}` : `Expired ${when(l.expires_at)}`} · made ${when(l.created_at)}${live ? `<br><button type="button" class="pr-btn" data-stop="${esc(l.grant_id)}">Stop this link</button>` : ""}</li>`; }).join("")}</ul>` : `<p class="pr-muted">No links.</p>`}
      ${link ? `<label class="pr-label" for="cr-link">New link, shown only once</label><input class="pr-input" id="cr-link" readonly value="${esc(link)}"><button type="button" class="pr-btn" id="cr-link-copy">Copy link</button><p class="pr-muted">Anyone with this link can open the copy until it ends. We do not send it for you.</p>` : ""}
      ${copy.status === "issued" ? `<form data-form="link"><label class="pr-label" for="cr-lend">Link ends (end of day, UTC)</label><input class="pr-input" type="date" id="cr-lend" value="${dateInput(14)}" min="${dateInput(0)}" max="${dateInput(LINK_DAYS - 1)}"><button class="pr-btn">Make a link</button></form>` : ""}`}
    ${copy.status === "withdrawn" ? "" : `<details><summary>Correct or withdraw this copy</summary><form data-form="fix">
      <p>${others.length && copy.status === "issued" ? "A correction points readers to another issued copy. " : ""}A withdrawal closes every link to this copy. Files already downloaded cannot be recalled.</p>
      <label class="pr-label" for="cr-kind">What to do</label><select class="pr-input" id="cr-kind">${options([...(copy.status === "issued" ? others.map((o) => [o.artifact_id, `Replace with ${o.format.toUpperCase()} issued ${o.issued_at.slice(0, 16).replace("T", " ")}`]) : []), ["", "Withdraw it"]])}</select>
      <label class="pr-label" for="cr-why">Reason</label><input class="pr-input" id="cr-why" maxlength="500" required aria-describedby="cr-why-h"><p class="pr-muted" id="cr-why-h">Readers of a replaced copy see it. Do not name a person: it is kept after the account is deleted.</p><button class="pr-btn">Confirm</button></form></details>`}`;
  if (focus) box.querySelector("h4").focus();
  const again = (m) => openCopy(id, all, m);
  const failed = (q) => { if (!q.stale) box.querySelector("[data-msg]").innerHTML = warn(q.message); };
  $("#cr-link-copy")?.addEventListener("click", () => copyText(link, "Link copied."));
  box.querySelector('[data-form="link"]')?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = await act(e.target.querySelector("button"), "POST", `${path}/links`, { expires_at: endOfDay($("#cr-lend").value) });
    if (!q.ok) return failed(q);
    if (q.stale) return;
    work.link = { artifact: id, url: location.origin + q.body.link_path };
    await again(); say("Link made. Copy it now; it is shown only once.");
  });
  for (const s of box.querySelectorAll("[data-stop]")) s.addEventListener("click", async () => {
    const q = await act(s, "DELETE", `/links/${encodeURIComponent(s.dataset.stop)}`);
    if (!q.ok) return failed(q);
    if (q.stale) return;
    work.link = null; await again(); say("The link no longer works.");
  });
  box.querySelector('[data-form="fix"]')?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const replacement = $("#cr-kind").value;
    const q = await act(e.target.querySelector("button"), "POST", `${path}/corrections`, { kind: replacement ? "correction" : "withdrawal", replacement_id: replacement || null, reason: $("#cr-why").value });
    if (!q.ok) return failed(q);
    if (q.stale) return;
    work.link = null;
    await loadBook("#cr-book-h", `<p class="pr-ok">${replacement ? "The copy is marked as replaced." : "The copy was withdrawn."} ${esc(q.body.notices)} link holder${q.body.notices === 1 ? "" : "s"} still to tell. ${esc(q.body.limitation)}</p>`);
  });
}

/* ---------------- one review ---------------- */

async function openReview(review_id, file = null, message = "") {
  const r = await api.call("GET", `/reviews/${encodeURIComponent(review_id)}`);
  if (r.stale) return;
  if (!r.ok) { draw($("#cr-review"), `<h2 class="pr-h" id="cr-review-h">Review</h2>${warn(r.message)}`, "#cr-review-h"); return; }
  if (work.review?.review_id !== review_id) { work.file = file; work.earlier = null; work.issue_key = null; }
  work.review = r.body.review; work.history = r.body.history; work.usage = r.body.usage_figures === true;
  // A file opened for another revision never counts for this one.
  if (work.file && work.file.digest !== work.review.revision_digest) work.file = null;
  renderReview(message, "#cr-review-h");
}

function fileView(f) {
  return `<div class="pr-ok">This file is the report under review.</div><dl class="pr-kv"><dt>Cutoff</dt><dd>${when(f.cutoff)}</dd><dt>State</dt><dd>${esc(words(f.state))}</dd><dt>Coverage</dt><dd>${esc(f.coverage.label)}</dd><dt>Model</dt><dd>${esc(f.model.id)} ${esc(f.model.version)}</dd></dl>
    <table class="pr-table pr-stack"><caption class="sr-only">Holdings in the report</caption><thead><tr><th scope="col">Holding</th><th scope="col">Type</th><th scope="col">Value (${esc(f.currency)})</th></tr></thead><tbody>${f.positions.map((p) => `<tr><th scope="row">${esc(p.id)}</th><td data-label="Type">${esc(p.kind)}</td><td data-label="Value">${p.value == null ? `Not assessed: ${esc(words(p.reason))}` : esc(p.value)}</td></tr>`).join("")}</tbody></table>
    ${f.notes.length ? `<h4 class="pr-h3">Notes</h4><ul class="pr-list">${f.notes.map((n) => `<li>${esc(n.text)} <span class="pr-muted">(${n.visibility === "recipient" ? "in the client's copy" : "internal"})</span></li>`).join("")}</ul>` : ""}`;
}
function changesView() {
  if (!work.earlier) return `<label class="pr-label" for="cr-earlier">Compare with an earlier review file (optional)</label><input class="pr-input" type="file" id="cr-earlier" accept=".json,application/json"><div id="cr-earlier-msg"></div>`;
  const rows = revisionChanges(work.earlier, work.file);
  return `<h3 class="pr-h3" id="cr-changes-h">Changes since ${shortDigest(work.earlier.digest)}</h3>${rows.length ? `<table class="pr-table pr-stack" id="cr-changes"><thead><tr><th scope="col">Area</th><th scope="col">Item</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>${rows.map((c) => `<tr><th scope="row">${esc(c.area)}</th><td data-label="Item">${esc(c.item)}</td><td data-label="Before">${esc(c.from)}</td><td data-label="After">${esc(c.to)}</td></tr>`).join("")}</tbody></table>` : `<p>No differences.</p>`}`;
}

const outcomeQuestion = () => `<fieldset id="cr-outcome" style="border:0;padding:0;margin:8px 0"><legend class="pr-label">If you approve: what did this review lead to? (optional)</legend>
  ${Object.entries(OUTCOMES).map(([k, t]) => `<label style="display:flex;gap:8px;align-items:center;min-height:44px"><input type="radio" name="cr-outcome" value="${k}">${esc(t)}</label>`).join("")}
  <p class="pr-muted">Used only to count finished reviews. No client name, holding or amount is stored, and the record is deleted after 180 days.</p></fieldset>`;

function renderReview(message = "", focus) {
  const rv = work.review, b = work.book, author = rv.author_user_id === me;
  const steps = reviewActions(b.role, rv.state, { is_author: author });
  const mine = !work.file && b.role !== "reviewer" ? lib.list().drafts.find((d) => d.revision_digest === rv.revision_digest && d.input) : null;
  if (mine) { const built = revisionFromDraft(mine); if (built.ok) work.file = built.revision; }
  draw($("#cr-review"), `<h2 class="pr-h" id="cr-review-h">Review of report ${shortDigest(rv.revision_digest)}</h2>
    <p><strong id="cr-state">${esc(STATE_LABELS[rv.state])}</strong> <span class="pr-muted">Written by ${esc(personName(rv.author_user_id))}</span></p><div id="cr-review-msg">${message}</div>
    ${work.file ? `${fileView(work.file)}${b.role === "reviewer" ? "" : `<button type="button" class="pr-btn" id="cr-file-save">Download review file</button><p class="pr-muted">Give this file to the reviewer yourself. It holds every figure and all notes, internal ones too.</p>`}${changesView()}`
      : `<label class="pr-label" for="cr-file">Open the review file from the author</label><input class="pr-input" type="file" id="cr-file" accept=".json,application/json"><p class="pr-muted">It is checked on this device and not uploaded.</p><div id="cr-file-msg"></div>`}
    ${steps.length ? `<h3 class="pr-h3">Next step</h3>${steps.some((s) => s.to !== "submitted") ? `<label class="pr-label" for="cr-reason">Reason${steps.some((s) => s.reason) ? " (needed to request changes or reject)" : " (optional)"}</label><input class="pr-input" id="cr-reason" maxlength="500">` : ""}
      ${steps.some((s) => s.file) && !work.file ? `<p class="pr-muted" id="cr-need-file">Open the review file before you approve.</p>` : ""}
      ${work.usage && steps.some((s) => s.to === "approved") ? outcomeQuestion() : ""}
      <div class="pr-actions">${steps.map((s, i) => `<button type="button" class="pr-btn${i ? "" : " pr-btn--primary"}" data-to="${s.to}"${s.file && !work.file ? ` disabled aria-describedby="cr-need-file"` : ""}>${esc(s.label)}</button>`).join("")}</div>` : ""}
    ${b.role === "reviewer" && author ? `<p>${esc(errorText("self_approval"))}</p>` : ""}
    ${b.role === "owner" && rv.state === "approved" ? `<h3 class="pr-h3">Issue copies</h3><fieldset style="border:0;padding:0;margin:0"><legend class="pr-label">Files</legend>${["pdf", "csv", "json"].map((f) => `<label style="display:inline-flex;gap:6px;min-height:44px;align-items:center;margin-right:16px"><input type="checkbox" name="cr-format" value="${f}"${f === "pdf" ? " checked" : ""}> ${f.toUpperCase()}</label>`).join("")}</fieldset>
      <button type="button" class="pr-btn" id="cr-issue">Issue signed copies</button><div id="cr-issue-msg" role="status"></div>` : ""}
    <h3 class="pr-h3">History</h3><ol class="pr-list" id="cr-history">${work.history.map((h) => `<li><strong>${esc(STATE_LABELS[h.to_state])}</strong> · ${esc(personName(h.actor_user_id))} · ${when(h.at)}${h.reason ? `<br>Reason: ${esc(EVENT_REASONS[h.reason] || h.reason)}` : ""}</li>`).join("") || "<li>No steps yet.</li>"}</ol>`, focus);

  const read = (input, msg, expected, keep) => input?.addEventListener("change", async () => {
    const f = input.files[0], turn = work;
    if (!f) return;
    const r = f.size > 20e6 ? { ok: false, reason: "file_not_a_review_file" } : openReviewFile(await f.text(), expected);
    if (turn !== work) return;
    if (!r.ok) { $(msg).innerHTML = warn(errorText(r.reason)); return; }
    keep(r.revision);
  });
  read($("#cr-file"), "#cr-file-msg", rv.revision_digest, (x) => {
    work.file = x;
    // An approved report that can still be opened is counted, once per approval. A failure is no concern of the reader.
    if (work.usage && rv.state === "approved") api.call("POST", `/reviews/${encodeURIComponent(rv.review_id)}/opened`, { revision_digest: rv.revision_digest, manifest_digest: rv.manifest_digest });
    renderReview("", "#cr-review-h"); say("The file matches the report under review.");
  });
  read($("#cr-earlier"), "#cr-earlier-msg", null, (x) => { work.earlier = x; renderReview("", "#cr-changes-h"); });
  $("#cr-file-save")?.addEventListener("click", () => { download(reviewFileName(work.file), reviewFile(work.file)); say("Review file downloaded."); });
  for (const x of $("#cr-review").querySelectorAll("[data-to]")) x.addEventListener("click", () => decide(x));
  $("#cr-issue")?.addEventListener("click", issue);
}

async function decide(btn) {
  const rv = work.review, step = reviewActions(work.book.role, rv.state).find((s) => s.to === btn.dataset.to), reason = $("#cr-reason")?.value.trim() || null;
  if (step.reason && !reason) { $("#cr-review-msg").innerHTML = warn(errorText("reason_required")); $("#cr-reason").focus(); return; }
  const outcome = work.usage && step.to === "approved" ? outcomeOf($("[name=cr-outcome]:checked")?.value, work.file) : null;
  const r = await act(btn, "POST", `/reviews/${encodeURIComponent(rv.review_id)}/state`, { to: step.to, expected_version: rv.version, revision_digest: rv.revision_digest, reason, ...(outcome && { outcome }) });
  if (r.stale) return;
  if (!r.ok && !["stale_version", "transition_not_allowed", "different_revision"].includes(r.error)) return fail("#cr-review-msg", r);
  const book = work.book;
  await loadHome();
  if (work.book !== book) return;
  await loadBook(null);
  if (work.book === book) await openReview(rv.review_id, null, r.ok ? "" : warn(r.message));
  if (r.ok) say(`${STATE_LABELS[r.body.state]}.`);
}

async function issue(e) {
  const formats = [...document.querySelectorAll("[name=cr-format]:checked")].map((x) => x.value), out = $("#cr-issue-msg");
  if (!formats.length) { out.innerHTML = warn("Choose at least one file type."); return; }
  // One key per review and choice of files, so pressing the button again retries and never issues twice.
  const key = `${work.review.review_id}.${formats.join("-")}`.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 128);
  const r = await act(e.currentTarget, "POST", "", { idempotency_key: key, book_id: work.book.book_id, review_id: work.review.review_id, formats, archive: true });
  if (r.stale) return;
  const refused = { denied: "This was refused because a permission, a role, the plan or the approval had ended. Check them, then press the button again.", withdrawn: "The approval was withdrawn, so no copy is made.", failed: "This attempt failed. Press the button again to retry." };
  if (r.ok && refused[r.body.state]) { out.innerHTML = warn(refused[r.body.state]); return; }
  const text = { queued: "Requested. The copies appear above when they are ready.", rendering: "Being made now.", signing: "Being signed now.", finalized: "Issued. See the copies above.", unavailable: "Issuing copies is not available right now. Press the button again later.", };
  out.innerHTML = r.ok ? `<p class="pr-ok">${esc(text[r.body.state] || r.body.state)}</p>` : warn(r.message);
}

start();
