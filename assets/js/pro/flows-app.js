// assets/js/pro/flows-app.js
// ----------------------------------------------------------------------------
// Flow explorer screen (#852). Renders flow-view.js over the frozen sample;
// every class, amount and receipt comes from the reconcile and trace
// contracts (scripts/flow-sample.mjs). Filters live in the URL so returning
// from the evidence drawer, a report or a reload keeps them.
// ----------------------------------------------------------------------------

import { FLOW_SAMPLE as S } from "./flow-sample.js";
import { flowRows, flowSummary, compareRevisions, flowAttachment } from "./flow-view.js";
import { attachmentHandoff } from "./attachments.js";
import { esc } from "./export.js";

const $ = (s, r = document) => r.querySelector(s);
const live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATE = { contribution: "good", withdrawal: "warn", unresolved: "unknown", quarantine: "bad", cost: "warn", internal_transfer: "good", swap: "good" };
const walletLabel = (ref) => S.book.wallets.find((w) => w.ref === ref)?.label || "outside the book";

$("#pf-book").textContent = `${S.book.label} · Sample book · ${S.book.currency}`;
$("#pf-notice").textContent = `${S.label}. Amounts are token units; no prices were applied.`;
const miss = S.source_range.missing.map((m) => `${m.chain} ${m.from} to ${m.to} (${m.reason})`).join("; ");
$("#pf-range").textContent = `Source range ${S.source_range.from} to ${S.source_range.to}. ${S.source_range.complete ? "Complete." : `Incomplete: ${miss}. Flows in that gap may be missing.`}`;

/* ---------------- filters, read from and written to the URL ---------------- */
const F = { wallet: $("#pf-wallet"), from: $("#pf-from"), to: $("#pf-to"), asset: $("#pf-asset"), protocol: $("#pf-protocol"), rev: $("#pf-rev") };
F.wallet.innerHTML = `<option value="all">All wallets combined</option>` + S.book.wallets.map((w) => `<option value="${esc(w.ref)}">${esc(w.label)} only</option>`).join("");
F.asset.innerHTML = `<option value="all">All assets</option>` + Object.entries(S.assets).map(([id, a]) => `<option value="${esc(id)}">${esc(a.symbol)}</option>`).join("");
F.protocol.innerHTML = `<option value="all">All protocols</option>` + Object.entries(S.protocols).map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join("")
  + `<option value="unattributed">Unattributed</option>`;
F.rev.innerHTML = S.revisions.map((r) => `<option value="${esc(r.revision_id)}">${esc(r.revision_id)}${r.superseded ? " (superseded)" : " (current)"}</option>`).join("");
F.from.min = F.to.min = S.source_range.from; F.from.max = F.to.max = S.source_range.to;

const q = new URLSearchParams(location.search);
const book = q.get("book") ?? S.book.book_id;
const pick = (el, v) => { if (v && [...(el.options || [])].some((o) => o.value === v)) el.value = v; };
pick(F.wallet, q.get("wallet")); pick(F.asset, q.get("asset")); pick(F.protocol, q.get("protocol")); pick(F.rev, q.get("rev"));
if (DATE.test(q.get("from") || "")) F.from.value = q.get("from");
if (DATE.test(q.get("to") || "")) F.to.value = q.get("to");

function state() {
  return { book, wallet: F.wallet.value, from: F.from.value, to: F.to.value, asset: F.asset.value, protocol: F.protocol.value, revision: F.rev.value };
}
function writeUrl() {
  const s = state(), p = new URLSearchParams();
  if (q.has("book")) p.set("book", s.book);
  if (s.wallet !== "all") p.set("wallet", s.wallet);
  if (s.from) p.set("from", s.from);
  if (s.to) p.set("to", s.to);
  if (s.asset !== "all") p.set("asset", s.asset);
  if (s.protocol !== "all") p.set("protocol", s.protocol);
  if (s.revision !== S.revisions.find((r) => !r.superseded).revision_id) p.set("rev", s.revision);
  history.replaceState(null, "", location.pathname + (p.toString() ? "?" + p : "") + location.hash);
}

/* ---------------- render ---------------- */
let view = null;
function render() {
  view = flowRows(S, state());
  if (book !== S.book.book_id) {
    document.querySelectorAll("[data-pf-content]").forEach((part) => { part.hidden = true; });
    $("#pf-book-unavailable").hidden = false;
    $("#pf-book-unavailable-h").focus();
    return;
  }
  const sup = view.revision.superseded;
  $("#pf-membership").innerHTML = `Book membership version ${S.book.membership_version} (${S.book.wallets.length} wallets), unchanged by this view. ` +
    (view.wallet ? `Showing flows that touch ${esc(view.wallet.label)}, classified at that wallet's boundary.` : "Showing all wallets combined, classified at the book's boundary.") +
    (sup ? ` <strong class="pr-state pr-state--warn">Superseded revision ${esc(view.revision.revision_id)}: shown for comparison, not current.</strong>` : "");

  $("#pf-summary-boundary").hidden = !view.wallet;
  const sm = flowSummary(view.rows);
  const sumOf = (kind) => Object.entries(sm.sums).filter(([k]) => k.startsWith(kind + "|")).map(([k, v]) => `${v} ${k.split("|")[1]}`).join(", ") || "none";
  const pend = S.pending_bridge_claims.filter((c) => view.rows.some((r) => r.cites.includes(c.ref)));
  $("#pf-summary").innerHTML = [
    ["External capital in", sumOf("contribution")], ["Withdrawals out of the book", sumOf("withdrawal")],
    ["Trades", `${sm.count.swap || 0} swap(s), counted once each`], ["Fees", sumOf("cost")],
    ["Internal transfers", sumOf("internal_transfer")], ["Purpose not established", `${sm.count.unresolved || 0} transfer(s): ${sumOf("unresolved")}`],
    ["Pending bridge claims", pend.length ? pend.map((c) => `${c.amount} ${S.assets[c.asset_id].symbol}, not yet received`).join("; ") : "none in this view"],
    ["Quarantined (left out)", `${sm.count.quarantine || 0}`],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");

  const body = view.rows.map((r, i) => {
    const amount = r.swap
      ? `Gave ${esc(r.swap.gave.amount)} ${esc(r.swap.gave.symbol)} · received ${esc(r.swap.received.amount)} ${esc(r.swap.received.symbol)}
         <details class="pf-legs"><summary>Pool-leg detail (${r.swap.hops} hops)</summary>
         <p class="pr-muted">Pool-leg inputs total ${esc(r.swap.pool_leg_inputs_total)} (mixed tokens). ${esc(r.swap.venue_note)}.</p>
         <ul class="pr-list">${r.swap.legs.map((l) => `<li>${esc(l.amount)} ${esc(l.symbol)} · <code>${esc(l.ref)}</code></li>`).join("")}</ul></details>`
      : r.kind === "quarantine" ? "—" : `${esc(r.amount)} ${esc(r.symbol)}`;
    const cls = view.wallet && r.own_kind !== r.kind
      ? `<span class="pr-state pr-state--${STATE[r.own_kind] || "unknown"}">${esc(r.own_label)}</span><br><span class="pr-muted">Combined: ${esc(r.class_label)}</span>`
      : `<span class="pr-state pr-state--${STATE[r.kind] || "unknown"}">${esc(r.class_label)}</span>`;
    const notes = [...r.notes, r.boundary].filter(Boolean).map((n) => `<p class="pr-muted">${esc(n)}</p>`).join("");
    return `<tr><td data-label="Date">${esc(r.at || "unknown")}</td><td data-label="Class">${cls}${notes}</td><td data-label="Amount">${amount}</td><td data-label="Wallets">${esc(r.wallets.map(walletLabel).join(", ") || "outside the book")}</td>
      <td><button type="button" class="pr-btn pf-selection" data-ev="${i}" data-point="${esc(r.point_id)}" aria-label="Evidence for ${esc(view.wallet ? r.own_label : r.class_label)} on ${esc(r.at || "unknown date")}">Evidence</button></td></tr>`;
  }).join("");
  $("#pf-table").innerHTML = `<div class="pr-table-wrap"><table class="pr-table" id="pf-flows">
    <caption class="pr-muted" style="text-align:left">${view.rows.length} row(s) in revision ${esc(view.revision.revision_id)}. Token units.</caption>
    <thead><tr><th scope="col">Date</th><th scope="col">Class</th><th scope="col">Amount</th><th scope="col">Wallets</th><th scope="col">Receipts</th></tr></thead>
    <tbody>${body || `<tr><td colspan="5">No flows match these filters. Widen the dates or choose all wallets.</td></tr>`}</tbody></table></div>`;
  renderTimeline(view);
  const report = $("#pf-report");
  if (report) report.disabled = !view.rows.length;
  if (!$("#pf-cmp").hidden) renderCompare();
}

/* ---------------- daily counts, linked to the same economic rows ---------------- */
const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });
const shortClass = {
  contribution: "Capital in", withdrawal: "Withdrawal", swap: "Swap", cost: "Fee",
  internal_transfer: "Internal", unresolved: "Unknown intent", quarantine: "Quarantined",
};
function renderTimeline({ rows, wallet, revision }) {
  const days = new Map();
  for (const row of rows) {
    const day = row.at || "";
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(row);
  }
  if (!days.size) { $("#pf-chart").innerHTML = '<p class="pr-muted">No flows to plot for these filters.</p>'; return; }
  const max = Math.max(...[...days.values()].map((entries) => entries.length));
  $("#pf-chart").innerHTML = `<ol class="pf-timeline">${[...days].map(([day, entries]) => {
    const label = day ? shortDate.format(new Date(day + "T00:00:00Z")) : "Date unknown";
    const count = `${entries.length} ${entries.length === 1 ? "flow row" : "flow rows"}`;
    return `<li class="pf-day"><span class="pf-day-label">${esc(label)}</span><span class="pf-count">${count}</span>
      <meter min="0" max="${max}" value="${entries.length}" aria-hidden="true"></meter>
      <div class="pf-markers">${entries.map((row) => {
        const kind = wallet ? row.own_kind : row.kind;
        const name = wallet ? row.own_label : row.class_label;
        const amount = row.amount == null || kind === "quarantine" ? "" : `, ${row.amount} ${row.symbol}`;
        return `<button class="pr-btn pr-state--${STATE[kind] || "unknown"}" type="button"
          data-flow-point="${esc(row.point_id)}" data-flow-manifest="${esc(revision.manifest_hash)}"
          aria-label="${esc(`${name} on ${day || "unknown date"}${amount}, go to evidence row`)}">${esc(shortClass[kind] || name)}</button>`;
      }).join("")}</div></li>`;
  }).join("")}</ol>`;
}
$("#pf-timeline").open = !matchMedia("(max-width: 640px)").matches;
$("#pf-chart").addEventListener("click", (event) => {
  const marker = event.target.closest("[data-flow-point]");
  if (!marker) return;
  if (marker.dataset.flowManifest !== view.revision.manifest_hash) {
    say("This timeline selection came from a different revision. Choose a point in the current timeline.");
    return;
  }
  const evidence = [...$("#pf-table").querySelectorAll("[data-point]")].find((row) => row.dataset.point === marker.dataset.flowPoint);
  if (!evidence) return;
  evidence.focus({ preventScroll: true });
  evidence.scrollIntoView({ block: "center" });
});

/* ---------------- evidence drawer ---------------- */
const drawer = $("#pf-drawer");
let opener = null;
$("#pf-table").addEventListener("click", (e) => {
  const b = e.target.closest("[data-ev]");
  if (!b) return;
  const r = view.rows[Number(b.dataset.ev)];
  opener = b;
  $("#pf-drawer-h").textContent = `Evidence: ${r.class_label}`;
  $("#pf-drawer-body").innerHTML = `<p class="pr-muted">Revision ${esc(view.revision.revision_id)} · ${esc(r.protocol_label)}</p>
    <details><summary>Manifest digest</summary><code>${esc(view.revision.manifest_hash)}</code></details>
    <ul class="pr-list">${r.receipts.map((x) => `<li><code>${esc(x.ref)}</code><br>${esc(x.at || "date unknown")} · ${esc(x.kind)} · ${esc(x.amount)} ${esc(S.assets[x.asset_id]?.symbol || "")}
      · from ${esc(walletLabel(x.from_wallet))} to ${esc(x.destination_label || walletLabel(x.to_wallet))}${x.note ? `<br><span class="pr-state pr-state--bad">${esc(x.note)}</span>` : ""}</li>`).join("")}</ul>`;
  if (typeof drawer.showModal === "function") drawer.showModal(); else drawer.setAttribute("open", "");
  $("#pf-drawer-close").focus();
});
const closeDrawer = () => { if (drawer.open) drawer.close(); };
$("#pf-drawer-close").addEventListener("click", closeDrawer);
drawer.addEventListener("close", () => { if (opener && document.contains(opener)) opener.focus(); });

/* ---------------- superseded revision ---------------- */
function renderCompare() {
  const cur = S.revisions.find((r) => !r.superseded), old = S.revisions.find((r) => r.superseded);
  const c = compareRevisions(S, cur.revision_id, old.revision_id, view.filters);
  const li = (x) => `<li>${esc(x.at || "unknown")} · ${esc(x.class_label)} · ${esc(x.amount ?? "—")} ${esc(x.symbol)} · <code>${esc(x.cites.join(", "))}</code></li>`;
  const delta = ({ current, superseded }) => {
    const description = current.amount === superseded.amount && current.symbol === superseded.symbol
      ? "Receipt details changed"
      : `${superseded.amount ?? "—"} ${superseded.symbol} to ${current.amount ?? "—"} ${current.symbol}`;
    return `<li>${esc(current.at || "unknown")} · ${esc(current.class_label)} · ${esc(description)} · <code>${esc(current.cites.join(", "))}</code></li>`;
  };
  const changed = c.changed.length ? `<h4 class="pr-h3">Changed in both revisions</h4><ul class="pr-list">${c.changed.map(delta).join("")}</ul>` : "";
  $("#pf-cmp").innerHTML = `<p class="pr-muted">Both revisions use the filters selected above.</p><dl class="pr-kv"><dt>Current</dt><dd>${esc(c.current.revision_id)} · <code>${esc(c.current.manifest_hash.slice(0, 23))}…</code></dd>
    <dt>Superseded</dt><dd>${esc(c.superseded.revision_id)} · <code>${esc(c.superseded.manifest_hash.slice(0, 23))}…</code></dd><dt>Unchanged rows</dt><dd>${c.unchanged}</dd></dl>
    <h4 class="pr-h3">Only in the current revision</h4><ul class="pr-list" id="pf-cmp-added">${c.added.map(li).join("") || "<li>None</li>"}</ul>
    <h4 class="pr-h3">Only in the superseded revision</h4><ul class="pr-list" id="pf-cmp-removed">${c.removed.map(li).join("") || "<li>None</li>"}</ul>${changed}
    <p class="pr-muted">${esc(c.note)}</p>`;
}
$("#pf-compare").addEventListener("click", (e) => {
  const open = $("#pf-cmp").hidden;
  $("#pf-cmp").hidden = !open;
  e.currentTarget.setAttribute("aria-expanded", String(open));
  if (open) { renderCompare(); say("Comparison with the superseded revision shown."); }
});

/* ---------------- report ---------------- */
$("#pf-report")?.addEventListener("click", () => {
  const att = flowAttachment(S, view, { book_id: S.book.book_id });
  const h = attachmentHandoff({ source: "flows", route: "/dashboard/flows/", book_id: S.book.book_id, cutoff: att.as_of, attachments: [att] });
  try { sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify(h)); }
  catch {
    const m = "This browser blocked session storage, so the flows could not be carried to Reports. Nothing was saved.";
    $("#pf-report-status").textContent = m; say(m); return;
  }
  location.href = "/dashboard/reports/?from=flows&template=personal_risk_review";
});

$("#pf-filters").addEventListener("change", () => { writeUrl(); render(); say(`${view.rows.length} flow row(s) shown.`); });
$("#pf-filters").addEventListener("submit", (e) => e.preventDefault());
render();
