// assets/js/pro/portfolios-view.js
// ----------------------------------------------------------------------------
// View model for /dashboard/portfolios/ (#845, #847, #1024). Pure functions:
// no DOM, no network, no storage. Contract: docs/data-contracts/portfolio-v1.md.
//
// Rules it keeps:
//  - linked and watched limits are shown apart, never added together;
//  - a wallet is only ever added because the person ticked it;
//  - what a removal or a smaller plan stops, and what it keeps, is said first;
//  - a snapshot that is not complete names what is missing, never as zero.
// ----------------------------------------------------------------------------

import { esc } from "./export.js";

/** The networks balances can be read on. test/portfolios-page.mjs holds this equal to the Worker's list. */
export const NETWORKS = Object.freeze([[1, "Ethereum"], [10, "Optimism"], [42161, "Arbitrum One"], [8453, "Base"], [137, "Polygon"], [56, "BNB Chain"],
  [43114, "Avalanche"], [100, "Gnosis"], [59144, "Linea"], [534352, "Scroll"], [324, "zkSync Era"]]);
const NAME = new Map(NETWORKS.map(([id, name]) => [String(id), name]));

export const splitAccount = (account_id) => { const [, chain, address] = String(account_id).split(":"); return { chain, address: address || "" }; };
export const isSupported = (chain) => NAME.has(String(chain));
export const networkName = (chain) => NAME.get(String(chain)) || `Network ${chain}`;
export const short = (a) => (/^0x[0-9a-f]{40}$/i.test(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a));
export const when = (iso) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso || "") ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "time not recorded");
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const SOURCE = { linked: "Linked", watched: "Watched", imported: "From a file" };

/** A pasted address, or why it cannot be used. Nothing is guessed or corrected. */
export function readAddress(text) {
  const t = String(text || "").trim();
  if (!t) return { ok: false, reason: "Enter an address." };
  if (/^0x[0-9a-f]{64}$/i.test(t) || /^[0-9a-f]{64}$/i.test(t)) return { ok: false, secret: true, reason: "That is not an address. It may be a private key. Never paste a private key into any site. It was not sent." };
  if (t.split(/\s+/).length >= 12) return { ok: false, secret: true, reason: "That looks like a recovery phrase. Never paste one into any site. It was not sent." };
  const a = t.replace(/^[a-z]{1,8}:(?=0x)/i, "");
  if (/^0x[0-9a-f]{40}$/i.test(a)) return { ok: true, address: a.toLowerCase() };
  if (/\.[a-z]{2,}$/i.test(t)) return { ok: false, reason: "Names are not looked up here. Paste the address the name points to." };
  if (/^(bc1|[13])[a-z0-9]{25,62}$/i.test(t) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) return { ok: false, reason: "This looks like an address on a network that is not supported yet. Only addresses that start with 0x can be added." };
  return { ok: false, reason: "An address starts with 0x and has 40 letters or digits after it." };
}

/**
 * The account's wallets on one network, with what can be done with each.
 * A wallet that is both linked and watched is offered once, as linked.
 */
export function choices(capacity, members, chain, labels = {}) {
  const held = new Set(members.map((m) => m.account_id)), seen = new Set(), out = [];
  for (const source of ["linked", "watched"]) for (const { wallet } of capacity?.[source]?.wallets ?? []) {
    if (seen.has(wallet)) continue;
    seen.add(wallet);
    out.push({ wallet, source, label: labels[wallet] || "", member: held.has(`eip155:${chain}:${wallet}`) });
  }
  return out;
}

export function choicesHtml(rows, ticked = new Set()) {
  if (!rows.length) return `<p class="pr-muted" data-state="no-wallets">Your account has no wallets yet. Paste an address below to watch it, or link a wallet from the wallet menu.</p>`;
  return `<ul class="pr-list">${rows.map((r) => `<li><label class="pf-pick"><input type="checkbox" value="${esc(r.wallet)}" data-source="${r.source}"${r.member ? " disabled" : ticked.has(r.wallet) ? " checked" : ""}>
    <span>${r.label ? `<strong>${esc(r.label)}</strong> ` : ""}<span class="pf-addr" title="${esc(r.wallet)}">${esc(short(r.wallet))}</span> <span class="pr-muted">${SOURCE[r.source]}${r.member ? " · already in this portfolio" : ""}</span></span></label></li>`).join("")}</ul>`;
}

const side = (name, s) => (s ? `${name} ${s.used} of ${Number.isFinite(s.limit) ? s.limit : "unlimited"}` : null);
/** "Linked 2 of 3 · Watched 12 of 50" */
export const capacityLine = (c) => [side("Linked", c?.linked), side("Watched", c?.watched)].filter(Boolean).join(" · ") || "Your plan's wallet limits could not be read.";

/** A plan that holds fewer linked wallets than are monitored: the person chooses, and sees the effect first. */
export function capacityReview(c, labels = {}) {
  if (!c?.selection_required) return "";
  const n = c.linked.limit;
  return `<div class="pr-warn" data-state="selection-required"><h3 class="pr-h3">Choose which linked wallets to keep monitoring</h3>
    <p>Your plan covers ${plural(n, "linked wallet")}. You have ${c.linked.used}. Until you choose, no linked wallet is read and no snapshot can be made.</p>
    <p>The others stay in every portfolio with their history. They are paused, not unlinked. They resume if your plan covers them again.</p>
    <fieldset class="pf-set"><legend class="pr-label">Keep monitoring exactly ${n}</legend><ul class="pr-list">${c.linked.wallets.map(({ wallet }) => `<li><label class="pf-pick"><input type="checkbox" name="keep" value="${esc(wallet)}"><span>${labels[wallet] ? `<strong>${esc(labels[wallet])}</strong> ` : ""}<span class="pf-addr">${esc(short(wallet))}</span></span></label></li>`).join("")}</ul></fieldset>
    <p class="pr-warn" id="pf-keep-err" role="alert" hidden></p>
    <button type="button" class="pr-btn pr-btn--primary" data-act="keep">Keep these and pause the rest</button></div>`;
}

/** What one wallet's row says about being read. */
export function readState(m, onHold = false) {
  const { chain } = splitAccount(m.account_id);
  if (m.source === "imported") return { word: "Not read", why: "it came from a file" };
  if (!isSupported(chain)) return { word: "Not read", why: "this network is not supported yet" };
  if (onHold && m.source === "linked" && m.monitored) return { word: "On hold", why: "choose which linked wallets to keep" };
  return m.monitored ? { word: "Monitored", why: "" } : { word: "Paused", why: "no new reads until it is resumed" };
}

export function membersHtml(members, labels = {}, onHold = false) {
  if (!members.length) return `<p data-state="empty">No wallet is in this portfolio yet. Add one below.</p>`;
  return `<table class="pr-table pr-stack"><caption class="sr-only">Wallets in this portfolio</caption>
    <thead><tr><th scope="col">Wallet</th><th scope="col">Network</th><th scope="col">Source</th><th scope="col">In totals</th><th scope="col">Reading</th><th scope="col">Actions</th></tr></thead><tbody>${members.map((m) => {
    const { chain, address } = splitAccount(m.account_id), s = readState(m, onHold), name = `${labels[address] || short(address)} on ${networkName(chain)}`;
    const button = (act, text) => `<button type="button" class="pr-btn" data-act="${act}" data-account="${esc(m.account_id)}" aria-label="${esc(`${text}: ${name}`)}">${text}</button>`;
    return `<tr><th scope="row" data-label="Wallet">${labels[address] ? `${esc(labels[address])} ` : ""}<span class="pf-addr" title="${esc(address)}">${esc(short(address))}</span>${m.role === "primary_login" ? ` <span class="pr-muted">sign-in wallet</span>` : ""}</th>
      <td data-label="Network">${esc(networkName(chain))}</td><td data-label="Source">${SOURCE[m.source] || "Unknown"}${m.proven ? ", control proven" : ""}</td>
      <td data-label="In totals">${m.included ? "Counted" : "Left out"}</td><td data-label="Reading">${s.word}${s.why ? `<span class="pr-muted">: ${s.why}</span>` : ""}</td>
      <td data-label="Actions">${button(m.included ? "leave-out" : "count", m.included ? "Leave out" : "Count")}${m.source === "imported" || !isSupported(chain) ? "" : button(m.monitored ? "pause" : "resume", m.monitored ? "Pause" : "Resume")}${m.role === "primary_login" ? "" : button("remove", "Remove")}</td></tr>`;
  }).join("")}</tbody></table>`;
}

/** Said before a removal, a pause or a deletion, so the person decides on it. */
export function impact(act, { member, members = [], jobs = [], name = "" } = {}) {
  if (act === "delete") return { title: `Delete "${name}"?`, confirm: "Delete portfolio", lines: [
    `${plural(members.length, "wallet")} and ${plural(jobs.length, "snapshot")} of this portfolio are deleted. This cannot be undone.`,
    "Your wallets stay linked or watched on your account.", "Wallets that no other portfolio holds stop being read."] };
  const { chain, address } = splitAccount(member.account_id), who = `${short(address)} on ${networkName(chain)}`;
  return { title: `Remove ${who}?`, confirm: "Remove wallet", lines: [
    member.monitored ? "It stops being read for this portfolio. Alerts that depend on it here stop too." : "It is not being read now, so no reading stops.",
    "Snapshots already made keep it, and its history stays.", `It stays ${member.source === "watched" ? "watched" : member.source === "linked" ? "linked" : "in the file you imported"}. Other portfolios are not changed.`] };
}

const STATUS = { complete: ["Complete", "good"], partial: ["Partial", "warn"], rejected: ["Rejected", "bad"] };
export const jobState = (j) => (j.state === "pending" ? ["Waiting to be read", "unknown"] : STATUS[j.status] || ["Unknown", "unknown"]);
export function snapshotsHtml(jobs) {
  if (!jobs.length) return `<p data-state="empty">No snapshot has been requested.</p>`;
  return `<ul class="pr-list">${jobs.map((j) => { const [word, tone] = jobState(j); return `<li><button type="button" class="pr-btn" data-act="open-snapshot" data-job="${esc(j.job_id)}">${esc(when(j.cutoff))}</button> <span class="pr-state pr-state--${tone}">${word}</span></li>`; }).join("")}</ul>`;
}

const REASON = { missing: "not read", late: "read after the cutoff", unsupported_chain: "network not supported yet", not_in_manifest: "found by the read, with no price asked for", undated: "no observation time",
  chain_mismatch: "read on another network", failed: "the read failed", duplicate_read: "read twice with different answers", empty_required_input: "no value returned" };
const KIND = { wallet: "Wallet", market: "Price", token: "Token facts", fx: "Exchange rate" };
export function snapshotHtml(body) {
  const { job, view, versions = [], superseded } = body, [word, tone] = jobState({ state: job.state, status: view?.status });
  const paused = new Set(job.not_monitored || []);
  const nameOf = (x) => (x.kind === "wallet" ? (() => { const { chain, address } = splitAccount(x.key); return `${short(address)} on ${networkName(chain)}`; })() : x.key);
  const missing = view?.missing?.length ? `<h4 class="pr-h3">Missing</h4><ul class="pr-list">${view.missing.map((x) => `<li>${esc(KIND[x.kind] || x.kind)}: ${esc(nameOf(x))}. ${esc(x.kind === "wallet" && paused.has(x.key) ? "paused, so it was not read" : REASON[x.reason] || String(x.reason || "not read").replace(/_/g, " "))}.</li>`).join("")}</ul>` : "";
  const held = (view?.partitions || []).filter((p) => p.kind === "wallet");
  const count = (p) => (p.state === "absent" ? "nothing held" : Array.isArray(p.rows) ? plural(p.rows.length, "holding") : "not read");
  const wallets = held.length ? `<h4 class="pr-h3">Wallets</h4><ul class="pr-list">${held.map((p) => `<li>${esc(nameOf(p))}: ${count(p)}</li>`).join("")}</ul>` : "";
  const text = job.state === "pending" ? `Nothing has been read for this snapshot yet, so it shows no figure. It needs ${plural((job.required || []).length, "source")}.`
    : view?.status === "rejected" ? "The reads came from different versions of the same network, so none is shown."
    : view?.status === "partial" ? "Some of what it needs is missing. It is not a complete picture of this portfolio." : "Everything it needs was read at or before the cutoff.";
  const reportable = job.state !== "pending" && ["complete", "partial"].includes(view?.status) && !job.membership_changed_since;
  return `<div data-snapshot="${esc(job.job_id)}"><h3 class="pr-h3" id="pf-snap-h" tabindex="-1">Snapshot at ${esc(when(job.cutoff))}</h3>
    <p><span class="pr-state pr-state--${tone}">${word}</span></p><p>${text}</p>
    ${job.membership_changed_since ? `<p class="pr-warn" data-changed>The wallets in this portfolio have changed since. This snapshot keeps the earlier ones.</p>` : ""}
    ${superseded ? `<p class="pr-warn">A corrected version of this snapshot exists.</p>` : ""}${versions.length > 1 ? `<p class="pr-muted">Version ${versions.findIndex((v) => v.view_hash === view?.view_hash) + 1} of ${versions.length}.</p>` : ""}${missing}${wallets}${reportable ? `<div id="pf-report-slot"><button type="button" class="pr-btn" data-act="report" data-job="${esc(job.job_id)}">Make a report</button></div>` : ""}</div>`;
}

/** The choice before a report is made from a snapshot: which assets to leave out, and what the report cannot say. */
export function reportFormHtml(r) {
  const n = r.left_out.recorded_holdings, w = r.left_out.wallets;
  return `<div class="pr-card" id="pf-report"><h4 class="pr-h3" id="pf-report-h" tabindex="-1">Make a report from this snapshot</h4>
    <ul class="pr-list">${r.view_status === "partial" ? "<li>Some of this snapshot is missing. The report names each gap.</li>" : ""}
      <li>Loans are not read by a snapshot. The report says so for each wallet.</li>
      ${w ? `<li>${plural(w, "wallet")} left out of the totals ${w === 1 ? "is" : "are"} named as excluded, with no figure.</li>` : ""}
      ${n ? `<li>${plural(n, "holding")} recorded from a file ${n === 1 ? "is" : "are"} not in this report.</li>` : ""}</ul>
    ${r.assets.length ? `<fieldset class="pf-set"><legend class="pr-label">Leave out of this report</legend><ul class="pr-list">${r.assets.map((a) =>
      `<li><label class="pf-pick"><input type="checkbox" name="exclude" value="${esc(a.asset_id)}"><span>${esc(a.name)}</span></label></li>`).join("")}</ul></fieldset>` : ""}
    <p class="pr-muted">The report is made and kept on this device. Nothing is sent or charged.</p>
    <button type="button" class="pr-btn pr-btn--primary" data-act="report-open">Open in Reports</button></div>`;
}

const REFUSED = {
  membership_changed: "The wallets in this portfolio have changed since this snapshot. Request a new snapshot, then make the report from that one.",
  snapshot_pending: "This snapshot has not been read yet, so there is nothing to report.",
  mixed_branch_inputs: "The reads of this snapshot came from different versions of the same network, so no report can be made from it.",
  stale_version: "This portfolio was changed somewhere else. The latest version is shown now. Nothing was saved. Check it and try again.",
  already_member: "That wallet is already in this portfolio on that network.", not_a_member: "That wallet is no longer in this portfolio.",
  already_reverted: "That change was already undone.", too_many_changes: "This portfolio has reached its change limit. Create a new one to continue.",
  too_many_portfolios: "You have reached the number of portfolios one account can hold.",
  limit_reached: "Your plan does not cover monitoring another wallet like this one. Nothing was changed.", wallet_not_on_account: "That wallet is no longer linked or watched on your account.",
  too_many_pending: "Ten snapshots are already waiting to be read. Try again when one is done.", no_members: "Add a wallet before you request a snapshot.",
  selection_required: "Choose which linked wallets to keep monitoring first.", not_found: "This portfolio was not found.",
  watchlist_limit_reached: "Your plan's limit for watched wallets is reached. Nothing was added.",
  secret_material_refused: "That looks like a private key. It was not saved. Never paste one into any site.",
};
/** One sentence for a refused request. */
export function refusalText({ status, body = {} }) {
  if (status === 0) return "The request did not get through. Nothing was changed as far as this page knows. Reload to check.";
  if (status === 401) return "You are signed out. Sign in again to continue.";
  return REFUSED[body.error] || (status >= 500 ? "The server could not do that. Try again shortly." : "That could not be done.");
}
