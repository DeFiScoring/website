// assets/js/pro/portfolios-app.js
// ----------------------------------------------------------------------------
// Portfolios page (#845, #847, #1024). Reads and changes the account's
// portfolios through /api/v1 and prints them with portfolios-view.js.
//   ?portfolio=prt_…  the open portfolio
//
// The active wallet never decides anything here: a wallet change elsewhere
// refreshes the list of choices and keeps the open portfolio and the ticks.
// When the page is left with ticks set (a wallet app on a phone), they are kept
// for 15 minutes in this tab only and restored once (book-return.js).
// ----------------------------------------------------------------------------

import * as V from "./portfolios-view.js";
import { esc } from "./export.js";
import { saveBeforeHandoff, recoverOnReturn } from "./book-return.js";
import { writeHandoff } from "./handoff.js";

const $ = (s) => document.querySelector(s);
const root = $("#pf-root"), main = $("#pf-main"), state = $("#pf-state"), msg = $("#pf-msg"), box = $("#pf-confirm"), live = $("#pro-live");
const undo = $('[data-act="undo"]');
const base = (window.DEFI_API_BASE || "").replace(/\/$/, "");
const query = new URLSearchParams(location.search);
let books = [], id = null, members = [], version = 0, jobs = [], capacity = null, labels = {}, ticked = new Set();
let busy = false, turn = 0, pending = null, opener = null;

async function api(method, path, body, ifMatch) {
  try {
    const res = await fetch(base + path, { method, credentials: "include", headers: { ...(body ? { "content-type": "application/json" } : {}), ...(ifMatch === undefined ? {} : { "if-match": `"${ifMatch}"` }) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, ok: res.ok, body: (await res.json().catch(() => null)) || {} };
  } catch { return { status: 0, ok: false, body: {} }; }
}
const v1 = (method, path, body, ifMatch) => api(method, "/api/v1" + path, body, ifMatch);
const at = (tail = "") => `/portfolios/${encodeURIComponent(id)}${tail}`;

function say(text, bad = false) {
  msg.textContent = text; msg.className = bad ? "pr-warn" : "pr-ok"; msg.hidden = !text;
}
/** Replaces the page. What was on it is removed, not only hidden: the session may have ended. */
function whole(html) { turn++; id = null; ticked.clear(); main.hidden = true; main.replaceChildren(); state.hidden = false; state.removeAttribute("aria-busy"); state.innerHTML = html; }
const signIn = `<div class="pr-card" data-state="signed-out"><h2 class="pr-h">Sign in to see your portfolios</h2><p>Portfolios are private to your account.</p><p><a class="pr-btn" href="/account/?next=${encodeURIComponent("/dashboard/portfolios/" + location.search)}">Sign in</a></p></div>`;
/** Refused for a reason that ends the page: true when handled. */
function ended(r) { if (r.status !== 401) return false; whole(signIn); return true; }

function fieldError(input, out, text) {
  out.textContent = text; out.hidden = !text;
  if (text) { input.setAttribute("aria-invalid", "true"); input.focus(); } else input.removeAttribute("aria-invalid");
}

/* ---------- drawing ---------- */

function drawChoices() {
  $("#pf-choices").innerHTML = capacity ? V.choicesHtml(V.choices(capacity, members, $("#pf-chain").value, labels), ticked)
    : `<p class="pr-muted">Your account's wallets could not be read. Reload to try again.</p>`;
}
function draw() {
  const open = books.find((b) => b.portfolio_id === id);
  $("#pf-book-h").textContent = open ? open.name : "No portfolio yet";
  $("#pf-open").hidden = books.length < 2;
  $("#pf-pick").innerHTML = books.map((b) => `<option value="${esc(b.portfolio_id)}"${b.portfolio_id === id ? " selected" : ""}>${esc(b.name)}</option>`).join("");
  $("#pf-capacity").textContent = V.capacityLine(capacity);
  $("#pf-review").innerHTML = V.capacityReview(capacity, labels);
  $("#pf-members").innerHTML = open ? V.membersHtml(members, labels, !!capacity?.selection_required) : `<p data-state="none">Create a portfolio below to group your wallets.</p>`;
  $("#pf-snaps").innerHTML = V.snapshotsHtml(jobs);
  for (const el of [$("#pf-add-card"), $("#pf-snap-card"), $('[data-act="delete"]')]) el.hidden = !open;
  if (open) $("#pf-import").search = "?id=" + encodeURIComponent(id);
  const analyze = $("#pf-analyze"); // on the page only while the Analysis page is (#865)
  if (analyze) { analyze.hidden = !open; analyze.search = "?from=portfolio" + (open ? "&portfolio=" + encodeURIComponent(id) : ""); }
  // Only on a build with the stress lab.
  const lab = $("#pf-lab");
  if (lab) { lab.hidden = !open; if (open) lab.search = "?portfolio=" + encodeURIComponent(id); }
  drawChoices();
}
function closeConfirm(focusBack = true) {
  box.hidden = true; box.innerHTML = ""; pending = null;
  if (focusBack && opener?.isConnected) opener.focus();
}
function ask(what, act) {
  pending = act; opener = document.activeElement;
  box.className = "pr-warn"; box.hidden = false;
  box.innerHTML = `<h3 class="pr-h3" id="pf-confirm-h" tabindex="-1">${esc(what.title)}</h3><ul>${what.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
    <button type="button" class="pr-btn pr-btn--primary" data-act="yes">${esc(what.confirm)}</button><button type="button" class="pr-btn" data-act="no">Cancel</button>`;
  $("#pf-confirm-h").focus();
}

/* ---------- reading ---------- */

async function readAccount() {
  const [c, linked, watched] = await Promise.all([v1("GET", "/portfolio-capacity"), api("GET", "/api/wallets"), api("GET", "/api/watched-wallets")]);
  capacity = c.ok ? c.body : null;
  labels = {};
  for (const w of watched.body.entries || []) if (w.label) labels[String(w.wallet).toLowerCase()] = w.label;
  for (const w of linked.body.wallets || []) if (w.label) labels[String(w.wallet_address).toLowerCase()] = w.label;
}
/** Reads the open portfolio. An answer that arrives after another was opened is dropped. */
async function readBook() {
  const mine = ++turn;
  if (!id) { members = []; jobs = []; version = 0; return true; }
  const [m, s] = await Promise.all([v1("GET", at("/members")), v1("GET", at("/snapshots"))]);
  if (mine !== turn) return false;
  if (ended(m)) return false;
  if (!m.ok) { say(V.refusalText(m), true); members = []; jobs = []; return true; }
  members = m.body.members; version = m.body.version; jobs = s.ok ? s.body.jobs : [];
  if (!s.ok) say("The list of snapshots could not be read. Reload to try again.", true);
  return true;
}
async function openBook(next) {
  id = next; ticked = new Set(); undo.hidden = true; closeConfirm(false); say("");
  $("#pf-snap").innerHTML = "";
  if (id) query.set("portfolio", id); else query.delete("portfolio");
  history.replaceState(null, "", location.pathname + (query.size ? "?" + query : ""));
  if (await readBook()) draw();
}

/* ---------- changing ---------- */

const accountOf = (account_id) => { const { chain, address } = V.splitAccount(account_id); return { chain: Number(chain), address }; };
/** One change against the version on screen. A stale one is not repeated: the page shows what is there now. */
async function change(body, tail = "/members") {
  const r = await v1("POST", at(tail), body, version);
  if (r.ok) { members = r.body.members; version = r.body.version; }
  return r;
}
async function settle(r, text, { undoable = true } = {}) {
  if (ended(r)) return;
  if (!r.ok && r.body.error === "stale_version") await readBook();
  await readAccount();
  undo.hidden = !(r.ok && undoable);
  draw();
  say(r.ok ? text : V.refusalText(r), !r.ok);
}
async function addTicked() {
  const chain = Number($("#pf-chain").value);
  const picked = V.choices(capacity, members, chain, labels).filter((c) => !c.member && ticked.has(c.wallet));
  if (!picked.length) { say("Tick at least one wallet to add.", true); return msg.scrollIntoView({ block: "nearest" }); }
  let added = 0, r;
  for (const c of picked) {
    r = await change({ op: "join", chain, address: c.wallet, source: c.source });
    if (!r.ok) break;
    added++; ticked.delete(c.wallet);
  }
  const net = V.networkName(chain);
  await settle(r, added === 1 ? `Added ${V.short(picked[0].wallet)} on ${net}.` : `Added ${added} wallets on ${net}.`, { undoable: added === 1 });
  // Some were stored before the refusal: say so, or the page would claim nothing happened.
  if (!r.ok && added && r.status !== 401) say(`Added ${added} of ${picked.length}. ${V.refusalText(r)}`, true);
}
async function watchAndAdd() {
  const input = $("#pf-address"), out = $("#pf-address-err"), read = V.readAddress(input.value);
  if (read.secret) input.value = "";
  fieldError(input, out, read.ok ? "" : read.reason);
  if (!read.ok) return;
  const chain = Number($("#pf-chain").value);
  if (members.some((m) => m.account_id === `eip155:${chain}:${read.address}`)) return fieldError(input, out, "That wallet is already in this portfolio on that network.");
  let source = capacity?.linked?.wallets.some((w) => w.wallet === read.address) ? "linked" : "watched";
  if (source === "watched" && !capacity?.watched?.wallets.some((w) => w.wallet === read.address)) {
    const w = await api("POST", "/api/watched-wallets", { wallet: read.address });
    if (ended(w)) return;
    if (!w.ok && w.body.error !== "already_watching") return fieldError(input, out, V.refusalText(w));
  }
  const r = await change({ op: "join", chain, address: read.address, source });
  if (r.ok) input.value = "";
  await settle(r, `${source === "linked" ? "Added" : "Watching and added"} ${V.short(read.address)} on ${V.networkName(chain)}.`);
}
async function flag(act, account_id) {
  const m = members.find((x) => x.account_id === account_id);
  if (!m) return;
  const to = { "leave-out": { include: false }, count: { include: true }, pause: { monitor: false }, resume: { monitor: true } }[act];
  const word = { "leave-out": "Left out of the totals", count: "Counted in the totals", pause: "Paused", resume: "Monitoring resumed" }[act];
  await settle(await change({ op: "correct", ...accountOf(account_id), source: m.source, ...to }), `${word}: ${V.short(V.splitAccount(account_id).address)}.`);
  root.querySelector(`#pf-members [data-account="${account_id}"]`)?.focus();
}
async function showSnapshot(job_id) {
  const mine = turn, r = await v1("GET", at("/snapshots/" + encodeURIComponent(job_id)));
  if (mine !== turn || ended(r)) return;
  $("#pf-snap").innerHTML = r.ok ? V.snapshotHtml(r.body) : `<p class="pr-warn">${esc(V.refusalText(r))}</p>`;
  $("#pf-snap-h")?.focus();
}
/** The figures come from the server each time, so a report never starts from what an older page still shows. */
async function readReport(exclude = []) {
  const job = $("#pf-snap [data-snapshot]")?.dataset.snapshot, mine = turn;
  const q = exclude.map((a) => "exclude=" + encodeURIComponent(a)).join("&");
  const r = await v1("GET", at(`/snapshots/${encodeURIComponent(job)}/report${q ? "?" + q : ""}`));
  if (mine !== turn || ended(r)) return null;
  if (r.ok) return r.body;
  say(V.refusalText(r), true); msg.scrollIntoView({ block: "nearest" });
  return null;
}
async function askReport() {
  const r = await readReport();
  if (!r) return;
  $("#pf-report-slot").innerHTML = V.reportFormHtml(r);
  $("#pf-report-h").focus();
}
async function openReport() {
  const r = await readReport([...root.querySelectorAll('#pf-report input[name="exclude"]:checked')].map((x) => x.value));
  if (!r) return;
  if (!store() || !writeHandoff(store(), r.handoff)) return say("This browser does not let the page keep data for the next page, so the report could not be opened. Allow site data and try again.", true);
  location.assign("/dashboard/reports/?from=portfolios");
}
async function requestSnapshot() {
  const r = await v1("POST", at("/snapshots"), {});
  if (ended(r)) return;
  if (!r.ok) { if (r.body.error === "selection_required") { await readAccount(); draw(); } return say(V.refusalText(r), true); }
  await readBook(); draw();
  await showSnapshot(r.body.job.job_id);
}
async function keep() {
  const chosen = [...root.querySelectorAll('input[name="keep"]:checked')].map((x) => x.value), n = capacity.linked.limit, out = $("#pf-keep-err");
  if (chosen.length !== n) { out.hidden = false; out.textContent = `Choose exactly ${n}. You have chosen ${chosen.length}.`; return; }
  const r = await v1("POST", "/portfolio-capacity", { selection: chosen });
  if (r.ok) await readBook();
  await settle(r, "Your choice is saved. The other linked wallets are paused in every portfolio.", { undoable: false });
}
async function confirmed() {
  const act = pending; closeConfirm(false);
  if (act.kind === "remove") {
    await settle(await change({ op: "remove", ...accountOf(act.account_id) }), `Removed ${V.short(V.splitAccount(act.account_id).address)}.`);
    return $("#pf-book-h").focus();
  }
  const r = await v1("DELETE", at());
  if (ended(r)) return;
  if (!r.ok) return say(V.refusalText(r), true);
  books = books.filter((b) => b.portfolio_id !== id);
  await readAccount(); await openBook(books[0]?.portfolio_id ?? null);
  say("The portfolio was deleted."); $("#pf-book-h").focus();
}
async function create() {
  const input = $("#pf-name"), out = $("#pf-name-err"), name = input.value.trim();
  fieldError(input, out, name ? "" : "Enter a name.");
  if (!name) return;
  const r = await v1("POST", "/portfolios", { name });
  if (ended(r)) return;
  if (!r.ok) return fieldError(input, out, V.refusalText(r));
  input.value = ""; books.push(r.body.portfolio);
  await openBook(r.body.portfolio.portfolio_id);
  say(`Created "${name}".`); $("#pf-book-h").focus();
}

/** One request at a time: a second press while one is running does nothing. */
async function once(button, work) {
  if (busy) return;
  busy = true; button?.setAttribute("aria-disabled", "true"); main.setAttribute("aria-busy", "true");
  try { await work(); } finally { busy = false; button?.removeAttribute("aria-disabled"); main.removeAttribute("aria-busy"); }
}

root.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b || busy) return;
  const { act, account, job } = b.dataset;
  if (act === "no") return closeConfirm();
  if (act === "remove") return ask(V.impact("remove", { member: members.find((m) => m.account_id === account) }), { kind: "remove", account_id: account });
  if (act === "delete") return ask(V.impact("delete", { members, jobs, name: books.find((x) => x.portfolio_id === id)?.name }), { kind: "delete" });
  const work = { yes: confirmed, add: addTicked, keep, snapshot: requestSnapshot, report: askReport, "report-open": openReport, "open-snapshot": () => showSnapshot(job),
    undo: async () => settle(await change({ seq: version }, "/members/revert"), "The last change was undone.", { undoable: false }) }[act] || (() => flag(act, account));
  once(b, work);
});
root.addEventListener("keydown", (e) => { if (e.key === "Escape" && !box.hidden) closeConfirm(); });
root.addEventListener("change", (e) => {
  if (e.target.id === "pf-pick") return once(null, () => openBook(e.target.value));
  if (e.target.id === "pf-chain") return drawChoices();
  if (e.target.matches("#pf-choices input")) ticked[e.target.checked ? "add" : "delete"](e.target.value);
});
$("#pf-watch").addEventListener("submit", (e) => { e.preventDefault(); once(e.submitter, watchAndAdd); });
$("#pf-new").addEventListener("submit", (e) => { e.preventDefault(); once(e.submitter, create); });

/* ---------- leaving for a wallet app, and coming back ---------- */

const store = () => { try { return window.sessionStorage; } catch { return null; } };
window.addEventListener("pagehide", () => {
  if (id && ticked.size && store()) saveBeforeHandoff(store(), { book_id: id, membership_version: version, selection: [...ticked], filters: { chain: $("#pf-chain").value }, now: Date.now() });
});
function recover() {
  if (!store()) return;
  const r = recoverOnReturn(store(), { now: Date.now(), current: { membership_version: version, members: [] } });
  if (r.code === "expired") return say("The wallets you had ticked were kept for 15 minutes and have expired. Tick them again.", true);
  if (!r.ok || r.book_id !== id) return;
  if (V.isSupported(r.filters.chain)) $("#pf-chain").value = r.filters.chain;
  // Saved ticks count only while the wallet can still be added.
  const can = new Set(V.choices(capacity, members, $("#pf-chain").value).filter((c) => !c.member).map((c) => c.wallet));
  ticked = new Set((r.stale ? [] : r.selection).filter((w) => can.has(w)));
  if (r.stale) say("This portfolio changed while you were away. Tick the wallets again.", true);
}

async function start() {
  $("#pf-chain").innerHTML = V.NETWORKS.map(([n, name]) => `<option value="${n}">${esc(name)}</option>`).join("");
  const r = await v1("GET", "/portfolios");
  if (ended(r)) return;
  if (!r.ok) {
    return whole(r.status === 404 ? `<p data-state="off">Portfolios are not available right now.</p>`
      : `<p class="pr-warn" data-state="error">Your portfolios could not be loaded. Reload the page to try again.</p>`);
  }
  books = r.body.portfolios;
  const asked = query.get("portfolio");
  if (asked && !books.some((b) => b.portfolio_id === asked)) {
    return whole(`<div class="pr-card" data-state="not-found"><h2 class="pr-h">Portfolio not found</h2><p>It may have been deleted, or it belongs to another account.</p><p><a class="pr-btn" href="/dashboard/portfolios/">See your portfolios</a></p></div>`);
  }
  id = asked || books[0]?.portfolio_id || null;
  await readAccount();
  if (!(await readBook())) return;
  recover();
  draw();
  state.hidden = true; main.hidden = false;
  live.textContent = "Portfolios loaded.";
  // A wallet linked or unlinked in the wallet menu changes the choices only.
  let known = null;
  window.DefiAuth?.subscribe?.((s) => {
    const now = JSON.stringify((s.wallets || []).map((w) => w.wallet_address).sort());
    if (known !== null && now !== known && s.user) once(null, async () => { await readAccount(); if (await readBook()) draw(); });
    known = now;
  });
}
start();
