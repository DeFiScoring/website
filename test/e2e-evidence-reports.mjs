// End-to-end acceptance: evidence, alerts and personal reports (#843 epic;
// issues #852, #853, #854, #855, #811, #757, #871, #781).
//
// One frozen synthetic portfolio (test/fixtures/e2e-acceptance/
// evidence-reports.json) is driven through the modules on main: membership
// (#844), sealed cutoff view (#847), flow reconciliation (#849), loan health
// (#850), evidence envelopes and store (#194, #196), licence register (#195),
// evidence items and counterevidence (#184), correction cases (#750), the
// alert state machine, delivery planner, D1 alert store and the active cron
// scanner (#221, #228, #757), reviewer incidents (#232) and report records,
// history and reads (#234).
//
// Each check prints `PASS  [Cnn] …` or `FAIL  [Cnn] …  →  detail`. A part of a
// criterion that main does not implement prints `GAP   [Cnn] …` with file
// evidence; GAP is neither PASS nor FAIL. Per criterion a VERDICT line says
// MET, PARTIAL (passing checks plus a GAP), GAP or FAIL. `--json` prints
// { criteria: { Cnn: { verdict, evidence, checks, gaps } } } instead.
//
// No network: globalThis.fetch is replaced by a receiver that only accepts
// https://hooks.example.com/ and refuses (and counts) anything else. No AI
// binding, no paid service, no email, no OAuth. D1 is the node:sqlite shim
// (test/d1.mjs) over the real migrations. Deterministic: fixed times,
// injected ids; output is identical run to run.
import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import { suiteResult } from "./lib/suite-result.mjs";
import { createFakeR2 } from "./lib/fake-r2.mjs";

import { emptyBook, applyChange, snapshotAt, canonicalAccount } from "../worker/lib/portfolio-membership.js";
import { sealView } from "../worker/lib/portfolio-cutoff.js";
import { reconcile as reconcileFlows } from "../worker/lib/flow-reconcile.js";
import { portfolioLoans, dec, str } from "../worker/lib/loan-health.js";
import { hashOf } from "../worker/lib/pi-hash.js";
import * as EV from "../worker/lib/evidence.js";
import { publishWithEvidence, publicReference, readObject } from "../worker/lib/evidence-store.js";
import { createD1EvidenceManifest } from "../worker/lib/evidence-runtime.js";
import * as LR from "../worker/lib/licence-register.js";
import * as CC from "../worker/lib/correction-cases.js";
import { D1AlertStore } from "../worker/lib/alert-store-d1.js";
import { FLOW_SAMPLE } from "../assets/js/pro/flow-sample.js";
import { flowRows } from "../assets/js/pro/flow-view.js";
import { runTick, sweep } from "../worker/lib/alert-pipeline.js";
import { STATUS, REASON, DEFAULT_POLICY, replayMessage, retryMessages } from "../worker/lib/alert-delivery.js";
import { EVENT } from "../worker/lib/alert-state.js";
import { groupIncidents } from "../worker/lib/incidents.js";
import { MemoryReviewerStore } from "../worker/lib/reviewer-store.js";
import { readReport, incidentAction } from "../worker/lib/reviewer-api.js";
import { listReports, deleteReport } from "../worker/lib/report-history.js";
import { buildReportRecord, verifyStored, verifyRegeneration, reportStatus } from "../worker/lib/report-record.js";
import { generateNarrative, attachNarrative } from "../worker/lib/ai-narrative.js";
import { scanAlertRules } from "../worker/handlers/cron.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/e2e-acceptance/evidence-reports.json"), "utf8"));
const JSON_MODE = process.argv.includes("--json");
const MIGRATIONS = path.join(ROOT, "migrations");

/* ---------- result contract ---------- */

const TITLES = {
  C17: "charts link to the underlying economic transaction",
  C18: "transaction evidence retains source and observation time",
  C19: "dated news sources retain permitted-use metadata",
  C20: "syndicated reports are grouped without erasing distinct origins",
  C21: "disputed claims remain disputed until resolved by evidence",
  C22: "news corrections identify affected holdings without overstating certainty",
  C23: "alert acknowledgment is attributable to the correct user",
  C24: "an alert correction preserves the original event",
  C25: "alert delivery retries cannot produce duplicate sends",
  C26: "uncertain send outcomes are reconciled before retry",
  C41: "personal reports remain available without hosted AI spend",
  C42: "report subtotals reconcile to the frozen portfolio revision",
  C43: "a correction creates a new report revision without rewriting the old one",
  C44: "recipient access is separate from personal report access",
};
const crit = Object.fromEntries(Object.keys(TITLES).map((c) => [c, { checks: [], gaps: [], evidence: null }]));
let passed = 0, failed = 0, gapCount = 0;
const out = (s) => { if (!JSON_MODE) console.log(s); };
const short = (d) => { const s = JSON.stringify(d); return s && s.length > 300 ? s.slice(0, 297) + "..." : s; };

function check(c, name, ok, detail) {
  crit[c].checks.push({ status: ok ? "PASS" : "FAIL", name, detail: ok ? null : detail ?? null });
  if (ok) passed++; else failed++;
  out((ok ? "PASS  " : "FAIL  ") + `[${c}] ${name}` + (ok ? "" : "  →  " + short(detail)));
}
function gap(c, reason) {
  crit[c].gaps.push(reason);
  gapCount++;
  out(`GAP   [${c}] ${reason}`);
}
const evidence = (c, e) => { crit[c].evidence = e; };

const srcCache = new Map();
const src = (file) => {
  if (!srcCache.has(file)) srcCache.set(file, existsSync(path.join(ROOT, file)) ? readFileSync(path.join(ROOT, file), "utf8") : null);
  return srcCache.get(file);
};
/** file:line of the first line containing `needle` (file:? when absent). */
function loc(file, needle) {
  const s = src(file);
  if (s == null) return `${file} (absent)`;
  const i = s.split("\n").findIndex((l) => l.includes(needle));
  return i < 0 ? `${file}:?` : `${file}:${i + 1}`;
}
/** Relative imports reachable from a module (transitive). */
function importGraph(entry) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const s = src(file) || "";
    for (const m of s.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) walk(path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1])));
  };
  walk(entry);
  return seen;
}
const grepWorker = (re) => {
  // Small, deterministic recursive scan of worker/ for a pattern.
  const hits = [];
  const walk = (dir) => {
    for (const ent of readdirSyncSorted(path.join(ROOT, dir))) {
      const rel = path.posix.join(dir, ent.name);
      if (ent.isDirectory()) walk(rel);
      else if (rel.endsWith(".js") && re.test(src(rel) || "")) hits.push(rel);
    }
  };
  walk("worker");
  return hits;
};
function readdirSyncSorted(dir) { return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); }

/* ---------- network: a stub receiver that only accepts hooks.example.com ---------- */

const receiver = { mode: "accept", accepted: [], refusedHosts: [], calls: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  receiver.calls++;
  const url = new URL(String(input?.url || input));
  if (url.hostname !== "hooks.example.com" || url.protocol !== "https:") {
    receiver.refusedHosts.push(url.hostname);
    throw new TypeError(`fixture network: host ${url.hostname} not allowed`);
  }
  const h = init.headers || {};
  const key = h["x-defiscoring-idempotency-key"] || h["x-defiscoring-delivery"] || null;
  if (receiver.mode === "reject") return new Response("rejected by fixture receiver", { status: 500 });
  receiver.accepted.push({ key, body: init.body ?? null });
  if (receiver.mode === "accept_then_drop") throw new TypeError("fixture network: connection lost after the receiver accepted");
  return new Response("ok", { status: 200 });
};
const resetReceiver = (mode = "accept") => { receiver.mode = mode; receiver.accepted = []; receiver.calls = 0; };

/* ---------- the frozen portfolio ---------- */

const P = FX.portfolio;
const ms = (s) => Date.parse(s);
const acct = (k) => canonicalAccount(P.accounts[k].chain, P.accounts[k].address);
const addrOf = (tok) => {
  if (!tok.startsWith("@")) return tok;
  const k = tok.slice(1);
  return P.accounts[k] ? P.accounts[k].address : FX.flows[k];
};

function joinAll(joins, start = emptyBook(P.book_id, P.tenant_id)) {
  let book = start;
  for (const j of joins) {
    const a = P.accounts[j.account];
    const r = applyChange(book, { op: "join", chain: a.chain, address: a.address, source: a.source, flags: { proof: a.proof },
      effective_at: ms(j.effective_at), known_at: ms(j.known_at) }, { tenant_id: P.tenant_id, expected_version: book.version });
    if (!r.ok) throw new Error("fixture membership refused: " + r.code);
    book = r.book;
  }
  return book;
}
const CUTOFF = ms(P.cutoff);
const OBSERVED = ms(P.observed_at);

function readsFor(snapshot, positions) {
  const byAcct = new Map(Object.keys(P.accounts).map((k) => [acct(k), k]));
  const reads = snapshot.members.map((m) => {
    const k = byAcct.get(m.account_id);
    const rows = (positions[k] || []).map((p) => ({ ...p, account_id: m.account_id }));
    return { kind: "wallet", key: m.account_id, outcome: "ok", observed_at: OBSERVED, chain: "eip155:1", rows, input_hash: hashOf(rows) };
  });
  reads.push({ kind: "market", key: P.policy.market[0], outcome: "ok", observed_at: OBSERVED, rows: [{ market: P.policy.market[0] }], input_hash: hashOf(P.policy.market) });
  reads.push({ kind: "fx", key: "USD", outcome: "ok", observed_at: OBSERVED, rows: [{ base: "USD", rate: "1" }], input_hash: hashOf("USD") });
  return reads;
}
function viewOf(book, positions, supersedes = null) {
  const snapshot = snapshotAt(book, CUTOFF);
  const view = sealView({ tenant_id: P.tenant_id, snapshot, membership_version: book.version, cutoff: CUTOFF, policy: P.policy,
    reads: readsFor(snapshot, positions), supersedes });
  return { snapshot, view };
}
const positionsOf = (view) => view.partitions.filter((p) => p.kind === "wallet" && p.state === "ok").flatMap((p) => p.rows);

/** The report snapshot: every figure comes from loan-health over the sealed view's rows. */
function exposureSnapshot(view) {
  const loans = portfolioLoans(positionsOf(view));
  const perAccount = {};
  for (const s of loans.scopes) perAccount[s.account_id] = str((dec(perAccount[s.account_id] ?? "0") ?? 0n) + dec(s.known_collateral_usd), 2);
  return {
    schema_version: "e2e-portfolio-exposure/1",
    book_id: view.book_id, view_hash: view.view_hash, membership_version: view.membership_version,
    cutoff: new Date(view.cutoff).toISOString(), status: view.status, coverage: view.coverage,
    per_account_collateral_usd: perAccount,
    gross_collateral_usd: str(Object.values(loans.exposure.gross_usd.asset).reduce((t, v) => t + dec(v), 0n), 2),
    known_debt_usd: loans.known_debt_usd,
    breached: loans.breached, breached_debt_usd: loans.breached_debt_usd,
    scopes: loans.scopes.map((s) => ({ scope: s.scope, account_id: s.account_id, state: s.state, health_factor: s.health_factor, deficit_usd: s.deficit_usd })),
    exposure: loans.exposure.gross_usd,
    cross_scope_health_factor: loans.cross_scope_health_factor,
  };
}

let seed = 0;
const rand = () => { seed++; const b = new Uint8Array(16); for (let i = 0; i < 16; i++) b[i] = (seed * 197 + i * 31) & 255; return b; };

const BOOK = joinAll(P.joins);
const { snapshot: SNAP, view: VIEW } = viewOf(BOOK, P.positions);
const REPORT_INPUTS = () => ({ snapshot_ids: [VIEW.view_hash, SNAP.snapshot_hash], model_versions: FX.report.model_versions, registry_version: FX.report.registry_version });
const OWNER = FX.alerts.owner.user_id;
const FAR = ms("2030-01-01T00:00:00Z");
const NOW_READ = ms("2026-12-02T00:00:00Z");
const session = (user_id, role = "user", scope = null) => ({ user_id, role, scope, expires_at: FAR, revoked: false });

(async () => {
  /* ===================================================================== */
  /* C17 charts link to the underlying economic transaction (#852)         */
  /* ===================================================================== */
  {
    const members = new Set(SNAP.members.map((m) => m.account_id.split(":")[2]));
    const movements = FX.flows.movements.map((m) => ({ ...m, from: addrOf(m.from), to: addrOf(m.to) }));
    const r = reconcileFlows({ members, movements });
    const e = r.economic.find((x) => x.route_id === "rte_e2e_swap");
    check("C17", "the 2-hop swap reconciles to ONE economic transaction: gave 200, received 0.0655 (not 399.50 or 599.50)",
      r.economic.length === 1 && e?.gave.amount === "200" && e?.received.amount === "0.0655" && !JSON.stringify(r.economic).includes("599.5"), r.economic);
    check("C17", "pool-leg detail (399.50 across 3 hops) stays attached to that transaction as venue activity",
      e?.pool_leg_inputs_total === "399.50" && e?.hops === 3, e);
    const legs = r.legs.filter((l) => l.route_id === e?.route_id);
    const txs = new Set(legs.map((l) => l.ref.split(":").slice(0, 3).join(":")));
    check("C17", "the economic transaction resolves to its underlying legs by route id, each with a chain:tx:event reference to one on-chain tx",
      legs.length === 3 && txs.size === 1 && [...txs][0] === "eip155:1:" + FX.flows.movements[2].tx_hash &&
      legs.every((l) => /^eip155:1:0x[0-9a-f]{64}:\d+$/.test(l.ref)), legs.map((l) => l.ref));
    check("C17", "internal A→B transfer is internal (not an external inflow) and the external deposit is the only contribution",
      r.internal.length === 1 && r.contributions.length === 1 && r.contributions[0].kind === "external_deposit" && r.contributions[0].amount === "500", { internal: r.internal, contributions: r.contributions });
    const again = reconcileFlows({ members, movements: FX.flows.movements.map((m) => ({ ...m, from: addrOf(m.from), to: addrOf(m.to) })) });
    check("C17", "the flow manifest hash (the link target) is reproducible from the same frozen facts", again.manifest_hash === r.manifest_hash && /^sha256:[0-9a-f]{64}$/.test(r.manifest_hash), [r.manifest_hash, again.manifest_hash]);
    const reordered = reconcileFlows({ members, movements: [...movements].reverse() });
    if (reordered.manifest_hash !== r.manifest_hash) {
      gap("C17", `the manifest hash depends on the order movements arrive in (reversed input → different hash; arrays keep input order, ${loc("worker/lib/flow-reconcile.js", "const body = { schema: 'flow-reconcile/1'")}), so it is not yet a canonical link id across ingestion order`);
    }
    const before = JSON.stringify(BOOK);
    const oneWallet = reconcileFlows({ members: new Set([P.accounts.A.address]), movements });
    check("C17", "switching to a one-wallet view reclassifies A→B as an unresolved outflow without mutating the historical membership",
      oneWallet.internal.length === 0 && oneWallet.unresolved.some((u) => u.direction === "out" && u.amount === "300") && JSON.stringify(BOOK) === before && BOOK.version === 3,
      { unresolved: oneWallet.unresolved, version: BOOK.version });
    const consumers = ["dashboard", "assets/js"].flatMap((d) => {
      const hits = [];
      const walk = (dir) => { if (!existsSync(path.join(ROOT, dir))) return; for (const ent of readdirSyncSorted(path.join(ROOT, dir))) { const rel = path.posix.join(dir, ent.name); if (ent.isDirectory()) walk(rel); else if (/\.(html|js)$/.test(rel) && /flow-reconcile|economic_tx|route_id/.test(src(rel) || "")) hits.push(rel); } };
      walk(d); return hits;
    });
    if (!consumers.length) {
      gap("C17", `no chart or flow explorer on main renders flow-reconcile output or links a chart point to its transaction (no dashboard/ or assets/js/ consumer; only ${loc("worker/lib/agent-plan.js", "flow-reconcile/1")} names the schema). IN PR #907 economic rows reach the report bridge (worker/lib/pro/portfolio-report.js:172), still no chart link`);
    } else {
      // The flow page renders flowRows(): each row must lead to its receipts, and a swap to one transaction.
      const rows = flowRows(FLOW_SAMPLE).rows, txOf = (r) => new Set(r.receipts.map((x) => x.tx_hash));
      const swaps = rows.filter((r) => r.kind === "swap");
      check("C17", "every row of the flow page resolves to its cited receipts, and the swap is one row on one transaction",
        rows.length > 0 && rows.every((r) => r.cites.length > 0 && r.receipts.every((x, k) => x.ref === r.cites[k] && x.amount && x.kind) && !txOf(r).has(undefined))
        && swaps.length === 1 && txOf(swaps[0]).size === 1 && swaps[0].swap.gave.amount === "200" && swaps[0].swap.legs.length === 3,
        rows.map((r) => [r.kind, r.cites, [...txOf(r)]]));
    }
    evidence("C17", loc("worker/lib/flow-reconcile.js", "out.economic.push"));
  }

  /* ===================================================================== */
  /* C18 transaction evidence retains source and observation time          */
  /* ===================================================================== */
  {
    const db = new D1(MIGRATIONS);
    const store = { bucket: createFakeR2(), manifest: createD1EvidenceManifest(db) };
    const ev = FX.flows.swap_evidence;
    const body = JSON.stringify({ tx: FX.flows.movements[2].tx_hash, logs: FX.flows.movements.filter((m) => m.tx_hash === FX.flows.movements[2].tx_hash).map((m) => ({ i: m.event_index, amount: m.amount })) });
    const pub = await publishWithEvidence(store, { ...ev, raw_ref: null }, { cls: "evidence", body }, { now: FX.flows.evidence_ingested_at });
    const { licence_class, ...envelope } = pub.envelope;
    const v = EV.validateEnvelope(envelope);
    check("C18", "the swap's event-log envelope validates with source, observed_at, ingested_at, block and a stored raw_ref",
      v.result === "valid" && /^sha256:[0-9a-f]{64}$/.test(envelope.raw_ref) && envelope.source_id === ev.source_id && envelope.observed_at === ev.observed_at, { v, raw_ref: envelope.raw_ref });
    const noTime = { ...envelope }; delete noTime.observed_at;
    const noSrc = { ...envelope }; delete noSrc.source_id;
    check("C18", "an envelope without observed_at or without source_id is rejected, not stored as evidence",
      EV.validateEnvelope(noTime).reasons.includes("missing_observed_at") && EV.validateEnvelope(noSrc).reasons.includes("missing_source_id"),
      [EV.validateEnvelope(noTime).reasons, EV.validateEnvelope(noSrc).reasons]);
    const ref = await publicReference(store, envelope.raw_ref);
    check("C18", "the stored D1 manifest row keeps source, evidence type, observation time and ingestion time separately",
      ref?.source_id === ev.source_id && ref?.evidence_type === "chain_state" && ref?.observed_at === ev.observed_at && ref?.ingested_at === FX.flows.evidence_ingested_at && ref?.availability === "available", ref);
    const key = (await store.manifest.get(envelope.raw_ref)).key;
    store.bucket.tamper(key, (b) => { b[0] ^= 1; return b; });
    const read = await readObject(store, envelope.raw_ref);
    check("C18", "tampered evidence bytes are never returned (verify-on-read)", read.state === "tampered" && !read.bytes, read.state);
    const legFields = Object.keys(reconcileFlows({ members: new Set([P.accounts.A.address]), movements: [{ ...FX.flows.movements[2], from: P.accounts.A.address, to: FX.flows.pool1, observed_at: ev.observed_at, source_id: ev.source_id }] }).legs[0] || {});
    if (!legFields.includes("observed_at") || !legFields.includes("source_id")) {
      gap("C18", `flow-reconcile drops source and observation time from legs and economic rows (kept: ${legFields.join(",")}; ${loc("worker/lib/flow-reconcile.js", "out.legs.push")}); an economic transaction joins its evidence only through the chain:tx:event ref, no evidence_ref field. Nothing on main joins a flow row to an evidence envelope`);
    }
    evidence("C18", loc("worker/lib/evidence-store.js", "export async function publicReference"));
  }

  /* ===================================================================== */
  /* C19 dated news sources retain permitted-use metadata (#853)           */
  /* ===================================================================== */
  const N = FX.news;
  {
    const reg = N.register;
    check("C19", "the synthetic dated source register validates (owner decision, effective and expiry dates, lineage)", LR.registerProblems(reg).length === 0, LR.registerProblems(reg));
    const at = ms(N.at_display), later = ms(N.at_after_expiry);
    const page = LR.fieldDecision(reg, "lic_syn_wire", "page", at);
    check("C19", "allowed internal display carries its attribution and dated state",
      page.decision === "permitted_with_attribution" && page.attribution === "Synthetic Wire" && page.state === "expiring", page);
    const exp = LR.fieldDecision(reg, "lic_syn_wire", "export", at), api = LR.fieldDecision(reg, "lic_syn_wire", "api", at);
    check("C19", "redistribution beyond the licence (export, API) is withheld with a stated reason",
      exp.decision === "withheld" && /excludes_export/.test(exp.reason) && api.decision === "withheld" && /excludes_api/.test(api.reason), { exp, api });
    const expired = LR.fieldDecision(reg, "lic_syn_wire", "page", later);
    const missing = LR.fieldDecision(reg, "lic_not_registered", "page", at);
    check("C19", "an expired right or a missing permission denies the use", expired.decision === "withheld" && expired.reason === "licence_expired" && missing.decision === "withheld" && missing.reason === "licence_unknown", { expired, missing });
    const item = { item_id: "evi_e2e_story", subject_type: "asset", subject_id: FX.dispute.subject_id, dimension: FX.dispute.dimension, stance: "context",
      evidence_type: "issuer_disclosure", document_kind: "observation", source_id: N.root_source, published_at: N.story.published_at, retrieved_at: N.story.retrieved_at,
      content_hash: "a".repeat(64), storage_ref: "sha256:" + "a".repeat(64), reviewer_role: "risk_research", summary: N.story.summary, state: "accepted" };
    const pubItem = EV.publicEvidenceItem(item, N.evidence_register);
    check("C19", "a restricted story keeps its publication and retrieval times while its text is withheld and the licence is named",
      pubItem.observed_at === N.story.published_at && pubItem.ingested_at === N.story.retrieved_at && pubItem.summary === null &&
      pubItem.withheld_under_licence === true && /display only/.test(pubItem.licence), pubItem);
    const purposes = /model_ingestion|model_prompt|derived_summary|territor|retention|knowledge_cutoff/;
    if (!purposes.test(src("worker/lib/licence-register.js")) && !purposes.test(src("worker/lib/licence-class.js"))) {
      gap("C19", `permitted use is per channel only (page/export/api, ${loc("worker/lib/licence-register.js", "export const CHANNELS")}): no model-ingestion or derived-summary purpose, territory, retention, correction time or knowledge cutoff, and no reviewed news/governance source register (#853)`);
    }
    evidence("C19", loc("worker/lib/licence-register.js", "export function fieldDecision"));
  }

  /* ===================================================================== */
  /* C20 syndicated reports grouped without erasing distinct origins (#854) */
  /* ===================================================================== */
  {
    const base = { evidence_type: "issuer_disclosure", licence_id: "unregistered", observed_at: N.story.published_at, ingested_at: N.story.retrieved_at, unit: "text", locator: "GET news.example.com/story", raw_ref: null, status: "observed" };
    const copies = N.syndicated_copies.map((s) => ({ ...base, source_id: s, lineage: [N.root_source] }));
    const indep = { ...base, source_id: N.independent_source, lineage: N.independent_lineage };
    let allShared = true;
    for (let i = 0; i < copies.length; i++) for (let j = i + 1; j < copies.length; j++) {
      const r = EV.independent(copies[i], copies[j]);
      if (r.independent || r.shared !== N.root_source) allShared = false;
    }
    check("C20", "five syndicated copies are pairwise NOT independent: each names the shared root", allShared);
    const origins = new Set(copies.map((c) => c.source_id));
    check("C20", "every copy keeps its own distinct origin (source_id) alongside the shared root in its lineage",
      origins.size === 5 && copies.every((c) => EV.lineageOf(c).has(c.source_id) && EV.lineageOf(c).has(N.root_source)), [...origins]);
    check("C20", "an observation with its own lineage is independent of every copy", copies.every((c) => EV.independent(c, indep).independent), null);
    const li = LR.independence(N.register, "lic_syn_outlet_1", "lic_syn_outlet_2"), lm = LR.independence(N.register, "lic_syn_outlet_1", "lic_syn_monitor");
    check("C20", "the licence register reaches the same answer from upstream lineage", !li.independent && li.shared.includes(N.root_source) && lm.independent, { li, lm });
    if (!/syndicat|known_root|root_count|groupByRoot/.test(grepWorker(/syndicat|known_root|groupByRoot/).map(src).join(""))) {
      gap("C20", `no grouping on main: nothing collapses copies into one known root or counts independent roots; only the pairwise ${loc("worker/lib/evidence.js", "export function independent")} exists (#854 item 1)`);
    }
    const u1 = { ...base, source_id: "src_syn_unknown_1" }, u2 = { ...base, source_id: "src_syn_unknown_2" };
    if (EV.independent(u1, u2).independent) {
      gap("C20", `unknown lineage is treated as independent, not uncertain: two envelopes with no recorded lineage count as independent corroboration (${loc("worker/lib/evidence.js", "export function independent")}); #854 requires unknown lineage to stay uncertain`);
    }
    evidence("C20", loc("worker/lib/evidence.js", "export function independent"));
  }

  /* ===================================================================== */
  /* C21 disputed claims remain disputed until resolved by evidence        */
  /* ===================================================================== */
  {
    const D = FX.dispute;
    const h = (n) => n.toString(16).padStart(2, "0").repeat(32);
    const mk = (n, extra) => ({ item_id: `evi_e2e_${n}`, subject_type: D.subject_type, subject_id: D.subject_id, dimension: D.dimension,
      evidence_type: "issuer_disclosure", document_kind: "attestation", source_id: "src_syn_issuer", published_at: "2026-11-30", retrieved_at: "2026-12-01T00:00:00Z",
      content_hash: h(n), storage_ref: `sha256:${h(n)}`, reviewer_role: "risk_research", object: { ref: `sha256:${h(n)}`, state: "stored" },
      reviews: [{ decision: "accepted", reviewer_role: "model_reviewer", at: "2026-12-01T01:00:00Z" }], ...extra });
    const claim = mk(1, { stance: "supports" });
    const dispute = mk(2, { stance: "contradicts", material: true, contradicts_item_id: claim.item_id, source_id: N.independent_source, document_kind: "incident_report" });
    const effect = (items) => EV.counterevidenceEffect(EV.effectiveStates(items))[D.dimension];
    check("C21", "an accepted material contradiction makes the claim disputed (conflicting, sources_in_conflict)", effect([claim, dispute]).effect === "conflicting" && effect([claim, dispute]).reason_code === "sources_in_conflict", effect([claim, dispute]));
    const echoes = [3, 4, 5].map((n) => mk(n, { stance: "supports", source_id: N.syndicated_copies[n - 3] }));
    check("C21", "more supporting copies do not outvote the dispute", effect([claim, dispute, ...echoes]).effect === "conflicting", effect([claim, dispute, ...echoes]));
    const later = EV.assetEvidencePayload({ subject_type: D.subject_type, subject_id: D.subject_id, items: [claim, dispute], register: N.evidence_register, as_of: "2027-06-01T00:00:00Z" });
    check("C21", "time passing alone does not resolve it", later.counterevidence[D.dimension].effect === "conflicting", later.counterevidence);
    const oneRole = { ...dispute, reviews: [...dispute.reviews, { decision: "resolved", reviewer_role: "risk_research", at: "2026-12-02T00:00:00Z" }] };
    check("C21", "one reviewer role marking it resolved is not enough", effect([claim, oneRole]).effect === "conflicting", effect([claim, oneRole]));
    const pending = mk(6, { stance: "supports", supersedes_id: dispute.item_id, reviews: [] });
    check("C21", "submitted (unreviewed) replacement evidence does not end the dispute", effect([claim, dispute, pending]).effect === "conflicting", effect([claim, dispute, pending]));
    const superseding = { ...pending, reviews: [{ decision: "accepted", reviewer_role: "model_reviewer", at: "2026-12-03T00:00:00Z" }] };
    const st = EV.effectiveStates([claim, dispute, superseding]);
    check("C21", "accepted evidence that supersedes the contradiction resolves it, and the superseded item stays on record",
      effect([claim, dispute, superseding]).effect === "none" && st.find((x) => x.item_id === dispute.item_id).state === "superseded", st.map((x) => [x.item_id, x.state]));
    const twoRoles = { ...oneRole, reviews: [...oneRole.reviews, { decision: "resolved", reviewer_role: "model_reviewer", at: "2026-12-02T01:00:00Z" }] };
    check("C21", "resolution by two distinct reviewer roles still leaves a visible trace (confidence lowered, not erased)", effect([claim, twoRoles]).effect === "confidence_lowered" && effect([claim, twoRoles]).contradicting_ids.includes(dispute.item_id), effect([claim, twoRoles]));
    evidence("C21", loc("worker/lib/evidence.js", "export function counterevidenceEffect"));
  }

  /* ===================================================================== */
  /* C22 news corrections identify affected holdings, no overstatement     */
  /* ===================================================================== */
  {
    // One HF statement per loan scope and one value statement per holding of
    // the frozen view; inputs are the oracles and issuers the positions name.
    const loans = portfolioLoans(positionsOf(VIEW));
    const pos = positionsOf(VIEW);
    const statements = [
      ...loans.scopes.filter((s) => s.health_factor).map((s) => ({ id: `stmt_hf_${s.account_id.slice(-4)}`, effective_at: P.cutoff,
        inputs: [...new Set(pos.filter((p) => p.account_id === s.account_id).flatMap((p) => [p.oracle, p.issuer]))].sort(), value: s.health_factor })),
      ...pos.filter((p) => p.protocol === "syn-vault").map((p) => ({ id: `stmt_val_${p.claim_id}`, effective_at: P.cutoff, inputs: [p.oracle, p.issuer].sort(), value: p.value_usd })),
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    const recompute = ({ statement }) => (statement?.id === `stmt_hf_${acct("B").slice(-4)}`
      ? CC.healthFactor({ collateral: "2250.00", threshold: "0.80", debt: "2000.00" }) : { status: "recomputed", of: statement?.id ?? null });
    const corr = CC.supersede(statements, { class: "evidence_correction", input: "orc_syn_btc", effective_at: P.cutoff, evidence: "evi_e2e_oracle" }, recompute);
    const bId = `stmt_hf_${acct("B").slice(-4)}`;
    check("C22", "an oracle correction replaces only the holding that reads it (account B's loan); the others are listed unaffected",
      corr.replaced.length === 1 && corr.replaced[0].id === bId && corr.unaffected.length === statements.length - 1 && corr.replaced[0].before === "0.9200", corr);
    const stable = CC.supersede(statements, { class: "evidence_correction", input: "iss_syn_stable", effective_at: P.cutoff, evidence: "evi_e2e_issuer" }, recompute);
    check("C22", "an issuer correction reaches the stablecoin debt, the vault and both loans that read it — each once",
      stable.replaced.length === statements.length && new Set(stable.replaced.map((r) => r.id)).size === statements.length, stable.replaced.map((r) => r.id));
    const dispute = CC.supersede(statements, { class: "unresolved_dispute", input: "iss_syn_stable" }, recompute);
    const editorial = CC.classify("editorial_revision"), unresolved = CC.classify("unresolved_dispute");
    check("C22", "an unresolved dispute or an editorial revision changes no value (no overstated certainty)",
      dispute.replaced.length === 0 && dispute.added.length === 0 && !editorial.changes_value && !unresolved.changes_value, { dispute, editorial, unresolved });
    const cf = new CC.CaseFile({ case_id: "case_e2e_1", statement_id: bId, observed_at: "2026-12-01T00:00:00Z", discovered_at: "2026-12-02T00:00:00Z",
      source: "src_syn_monitor", method: "oracle replay", artifact_digest: "sha256:" + "c".repeat(64), final_authority: "role_methodology_owner" });
    const notice = CC.buildNotice({ caseFile: cf, authority: "role_methodology_owner", version: "v2", effective_at: P.cutoff, outcome: corr });
    const denied = CC.buildNotice({ caseFile: cf, authority: "role_someone_else", version: "v2", effective_at: P.cutoff, outcome: corr });
    check("C22", "the correction notice names changed and unaffected holdings, the downloaded-copy limitation, and only the final authority may issue it",
      notice.ok && notice.notice.changed.length === 1 && notice.notice.unaffected.length === statements.length - 1 && /cannot be retracted/.test(notice.notice.offline_copies) && !denied.ok, notice);
    gap("C22", `no news-claim → holdings join: nothing maps an admitted news claim to time-bounded exposure edges or separates proposed from effective impact (#855); the statement→holding map above is built in this suite from loan-health rows. Corrections exist only as case files (${loc("worker/lib/correction-cases.js", "export function supersede")})`);
    evidence("C22", loc("worker/lib/correction-cases.js", "export function supersede"));
  }

  /* ===================================================================== */
  /* Alerts: one rule on account B, D1 alert store, stubbed webhook        */
  /* ===================================================================== */
  const A = FX.alerts;
  const WALLET_B = addrOf(A.owner.wallet).toLowerCase();
  const T0 = ms(A.t0), MIN = 60_000;
  const RULE = { id: A.rule_id, user_id: OWNER, wallet_address: WALLET_B, kind: "health_factor", params: A.params, is_active: 1 };
  const CHANNELS = [{ id: A.channel.id, kind: A.channel.kind, verified: true }];
  function alertDb() {
    const db = new D1(MIGRATIONS);
    db.db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)").run(OWNER, WALLET_B);
    db.db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'plus', 'active', 1, 1)").run(OWNER);
    db.db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, created_at, updated_at)
      VALUES (?, ?, ?, 'health_factor', ?, '["webhook"]', 3600, 1, 1)`).run(A.rule_id, OWNER, WALLET_B, JSON.stringify(A.params));
    db.db.prepare(`INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at, secret) VALUES (?, ?, 'webhook', ?, 1, 1, ?)`)
      .run(A.channel.id, OWNER, A.channel.destination, A.channel.secret);
    return db;
  }
  let tok = 0;
  const token = () => `tok_e2e_${String(++tok).padStart(6, "0")}`;
  const sender = { async send(m) {
    const r = await fetch(A.channel.destination, { method: "POST", headers: { "content-type": "application/json", "x-defiscoring-idempotency-key": m.idempotency_key }, body: JSON.stringify(m.items) });
    if (!r.ok) throw new Error(`http_${r.status}`);
  } };
  const obs = (o) => ({ at: T0 + o.offset_min * MIN, status: o.status, value: o.value, ...(o.reason ? { reason: o.reason } : {}) });
  const tick = (store, o, extra = {}) => runTick(store, { rule: RULE, observation: obs(o), now: T0 + o.offset_min * MIN, channels: CHANNELS, prefs: {}, sender, ...extra });
  const acceptedKeys = () => receiver.accepted.map((a) => a.key);
  const dupKeys = () => acceptedKeys().filter((k, i, a) => a.indexOf(k) !== i);

  // The main pipeline run, shared by C23–C26.
  const adb = alertDb();
  const astore = new D1AlertStore(adb, { clock: () => T0, token });
  resetReceiver("accept");
  await tick(astore, A.observations[0]);
  const breachTick = await tick(astore, A.observations[1]);
  const breachId = `ast:${A.rule_id}:${EVENT.BREACHED}:${T0 + A.observations[1].offset_min * MIN}`;

  /* ===================================================================== */
  /* C25 alert delivery retries cannot produce duplicate sends             */
  /* ===================================================================== */
  {
    check("C25", "the breach is claimed, sent once and recorded sent (library pipeline over D1)",
      breachTick.events.includes(breachId) && receiver.accepted.length === 1 && breachTick.dispatch[0]?.outcome === STATUS.SENT, { dispatch: breachTick.dispatch, accepted: receiver.accepted.length });
    const again = await tick(astore, A.observations[1]);
    check("C25", "re-running the same tick (a retry) is a duplicate: no second send", again.outcome === "duplicate" && receiver.accepted.length === 1, { outcome: again.outcome, accepted: receiver.accepted.length });
    const s = await sweep(astore, { user_id: OWNER, channels: CHANNELS, now: T0 + 2 * 3600_000, sender });
    check("C25", "a later sweep does not resend a delivered alert", s.retried.length === 0 && s.digest.length === 0 && receiver.accepted.length === 1, { s, accepted: receiver.accepted.length });

    // Overlapping ticks: two workers, one database.
    const odb = alertDb();
    const w1 = new D1AlertStore(odb, { clock: () => T0, token }), w2 = new D1AlertStore(odb, { clock: () => T0, token });
    resetReceiver("accept");
    await tick(w1, A.observations[0]);
    const [o1, o2] = await Promise.all([tick(w1, A.observations[1]), tick(w2, A.observations[1])]);
    check("C25", "two overlapping ticks on the same breach produce exactly one send", receiver.accepted.length === 1 && dupKeys().length === 0, { accepted: receiver.accepted.length, outcomes: [o1.outcome, o2.outcome] });

    // A known rejection, then the scheduled retry: one accepted send, never two.
    const rdb = alertDb();
    const rs = new D1AlertStore(rdb, { clock: () => T0, token });
    resetReceiver("reject");
    await tick(rs, A.observations[0]);
    const rejected = await tick(rs, A.observations[1]);
    resetReceiver("accept");
    const early = await sweep(rs, { user_id: OWNER, channels: CHANNELS, now: T0 + 5 * MIN + 1000, sender });
    const due = await sweep(rs, { user_id: OWNER, channels: CHANNELS, now: T0 + 3 * 3600_000, sender });
    const after = await sweep(rs, { user_id: OWNER, channels: CHANNELS, now: T0 + 6 * 3600_000, sender });
    check("C25", "a known rejection is retried once after backoff, accepted once, then never sent again",
      rejected.dispatch[0]?.outcome === STATUS.RETRY_SCHEDULED && early.retried.length === 0 && due.retried[0]?.outcome === STATUS.SENT && after.retried.length === 0 && receiver.accepted.length === 1,
      { first: rejected.dispatch, early: early.retried, due: due.retried, after: after.retried, accepted: receiver.accepted.length });

    // The ACTIVE scheduled scanner (worker/handlers/cron.js scanAlertRules).
    const quiet = console.warn; console.warn = () => {};
    const scanEnv = (db = alertDb()) => {
      db.db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)").run(WALLET_B, 690, JSON.stringify({ health_factor: A.snapshot_health_factor }), 1);
      return { HEALTH_DB: db, DEFI_CACHE: new KV(), ALERT_LIVE_BUDGET: "0" };
    };
    const faulty = (db, match) => {
      const st = { armed: true };
      const wrap = (s) => ({ bind: (...a) => wrap(s.bind(...a)), first: (c) => s.first(c), all: () => s.all(), run: async () => { if (st.armed) { st.armed = false; throw new Error("D1_ERROR: injected write failure"); } return s.run(); } });
      return { st, db: { prepare: (sql) => (match.test(sql) ? wrap(db.prepare(sql)) : db.prepare(sql)), batch: (x) => db.batch(x), exec: (x) => db.exec(x), db: db.db } };
    };
    const ctx = { waitUntil() {} };

    resetReceiver("accept");
    const e1 = scanEnv();
    await Promise.all([scanAlertRules(e1, ctx), scanAlertRules(e1, ctx)]);
    check("C25", "active scanner: two overlapping scheduled ticks send the breach once", receiver.accepted.length === 1,
      { accepted: receiver.accepted.length, at: loc("worker/handlers/cron.js", "if (row.last_fired_at && now - row.last_fired_at"), why: "cooldown is read before and written after dispatch; no claim on the delivery" });

    resetReceiver("accept");
    const base2 = alertDb();
    const f2 = faulty(base2, /UPDATE alert_rules SET last_value/);
    const e2 = scanEnv(base2); e2.HEALTH_DB = f2.db;
    await scanAlertRules(e2, ctx);
    await scanAlertRules(e2, ctx);
    check("C25", "active scanner: a lost bookkeeping write on tick 1 does not make tick 2 send the same breach again", receiver.accepted.length === 1,
      { accepted: receiver.accepted.length, at: loc("worker/handlers/cron.js", "UPDATE alert_rules SET last_value"), why: "the edge-trigger write is swallowed (.catch(() => {})) and the next tick re-fires" });

    resetReceiver("accept");
    const base3 = alertDb();
    const f3 = faulty(base3, /INSERT INTO alert_deliveries/);
    const e3 = scanEnv(base3); e3.HEALTH_DB = f3.db;
    await scanAlertRules(e3, ctx);
    const rows3 = base3.db.prepare("SELECT status FROM alert_deliveries").all().map((r) => r.status);
    check("C25", "active scanner: an attempt whose delivery row could not be written (no claim) is not sent", receiver.accepted.length === 0,
      { accepted: receiver.accepted.length, rows: rows3, at: loc("worker/handlers/cron.js", "deliveryId = await startDelivery(env, rule, ch, evalRes);") });
    console.warn = quiet;
    evidence("C25", loc("worker/handlers/cron.js", "await dispatchRule(env, rule, evalRes);"));
  }

  /* ===================================================================== */
  /* C26 uncertain send outcomes are reconciled before retry               */
  /* ===================================================================== */
  {
    const udb = alertDb();
    const us = new D1AlertStore(udb, { clock: () => T0, token, hooks: { failFinish: () => true } });
    resetReceiver("accept");
    await tick(us, A.observations[0]);
    const t = await tick(us, A.observations[1]);
    const row = () => udb.db.prepare("SELECT id, status, reason FROM alert_deliveries").get();
    check("C26", "accepted send + lost completion write leaves the delivery in `sending` (uncertain), not failed and not sent",
      t.dispatch[0]?.outcome === "sent_unrecorded" && row().status === STATUS.SENDING && receiver.accepted.length === 1, { dispatch: t.dispatch, row: row() });
    const plain = new D1AlertStore(udb, { clock: () => T0, token });
    const before = await sweep(plain, { user_id: OWNER, channels: CHANNELS, now: T0 + 5 * MIN + 60_000, sender });
    const claimable = await plain.claim([row().id], T0 + 6 * MIN);
    check("C26", "inside the lease the uncertain row is neither retried nor claimable", before.retried.length === 0 && before.reconciled.length === 0 && !claimable && receiver.accepted.length === 1, { before, claimable });
    const rec = await sweep(plain, { user_id: OWNER, channels: CHANNELS, now: T0 + 5 * MIN + DEFAULT_POLICY.sending_lease_ms, sender });
    const r2 = row();
    check("C26", "after the lease it is reconciled to failed: outcome_unknown, and still not resent",
      rec.reconciled.length === 1 && r2.status === STATUS.FAILED && r2.reason === REASON.OUTCOME_UNKNOWN && rec.retried.length === 0 && receiver.accepted.length === 1, { rec, row: r2 });
    const rows = await plain.listDeliveries({ user_id: OWNER });
    const later = await sweep(plain, { user_id: OWNER, channels: CHANNELS, now: T0 + 48 * 3600_000, sender });
    check("C26", "a reconciled outcome_unknown row is never auto-retried (retry set empty, later sweeps send nothing)",
      retryMessages(rows, T0 + 48 * 3600_000).length === 0 && later.retried.length === 0 && receiver.accepted.length === 1, { later, accepted: receiver.accepted.length });
    const original = rows.find((x) => x.status === STATUS.FAILED);
    const rp = replayMessage(original, { id: original.event_id }, T0 + 49 * 3600_000, () => ({ text: "Synthetic alert text" }));
    check("C26", "the only way to send again is an explicit operator replay: a new row that names the original",
      rp.row.replayed_from === original.id && rp.row.id !== original.id && rp.row.status === STATUS.QUEUED && /Replay of an alert/.test(rp.message.content.text), rp.row);
    if (!/actor/.test(src("worker/lib/alert-delivery.js").split("export function reconcile")[1]?.split("\n").slice(0, 6).join("\n") || "")) {
      gap("C26", `reconciliation records no actor or reason text, only reason=outcome_unknown (${loc("worker/lib/alert-delivery.js", "export function reconcile")}); #757 asks for actor, reason and original-event link`);
    }

    // The ACTIVE scanner on the same uncertainty.
    const quiet = console.warn; console.warn = () => {};
    const ctx = { waitUntil() {} };
    const mk = () => { const db = alertDb(); db.db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)").run(WALLET_B, 690, JSON.stringify({ health_factor: A.snapshot_health_factor }), 1); return { HEALTH_DB: db, DEFI_CACHE: new KV(), ALERT_LIVE_BUDGET: "0" }; };
    resetReceiver("reject");
    const ej = mk(); await scanAlertRules(ej, ctx);
    const rj = ej.HEALTH_DB.db.prepare("SELECT status, error_message FROM alert_deliveries").get();
    resetReceiver("accept");
    const ea = mk(); await scanAlertRules(ea, ctx);
    const ra = ej.HEALTH_DB && ea.HEALTH_DB.db.prepare("SELECT status FROM alert_deliveries").get();
    check("C26", "active scanner distinguishes a known rejection (failed http_500) from a known success (sent)",
      rj?.status === "failed" && /^http_500/.test(rj?.error_message || "") && ra?.status === "sent", { rj: rj?.status, ra: ra?.status });
    resetReceiver("accept_then_drop");
    const eu = mk(); await scanAlertRules(eu, ctx);
    const ru = eu.HEALTH_DB.db.prepare("SELECT status, error_message FROM alert_deliveries").get();
    check("C26", "active scanner: a send the receiver accepted but whose response was lost is recorded as uncertain, not as failed",
      receiver.accepted.length === 1 && ru?.status !== "failed" && ru?.status !== "sent",
      { accepted: receiver.accepted.length, recorded: ru?.status, at: loc("worker/handlers/cron.js", "await finishDelivery(env, deliveryId, delivery.ok ? \"sent\" : \"failed\""), why: "webhook.send turns a lost response into ok:false and the scanner writes failed" });
    console.warn = quiet;
    evidence("C26", loc("worker/lib/alert-delivery.js", "export function reconcile"));
  }

  /* ===================================================================== */
  /* C23 alert acknowledgment is attributable to the correct user          */
  /* ===================================================================== */
  const rstore = new MemoryReviewerStore();
  const events = await astore.getEvents([breachId]);
  const [incident] = groupIncidents(events.map((e) => ({ id: e.id, type: e.type, subject: WALLET_B, at: e.at, severity: "warning", rule_id: e.rule_id })));
  await rstore.insertIncident(incident);
  const revA = session(A.reviewer_a.user_id, "reviewer", { subjects: [WALLET_B] });
  const revB = session(A.reviewer_b.user_id, "reviewer", { subjects: ["0x00000000000000000000000000000000000e2e00"] });
  const now = (m) => T0 + m * MIN;
  {
    const outScope = await incidentAction(rstore, { incident_id: incident.id, action: { type: "acknowledge" }, session: revB, if_match: 1, now: now(20) });
    const member = await incidentAction(rstore, { incident_id: incident.id, action: { type: "acknowledge" }, session: session(A.other_user.user_id), if_match: 1, now: now(21) });
    check("C23", "an out-of-scope reviewer and a non-reviewer cannot acknowledge (403 / 404); the incident stays open",
      outScope.status === 403 && member.status === 404 && (await rstore.getIncident(incident.id)).status === "open", { outScope: outScope.status, member: member.status });
    const ack = await incidentAction(rstore, { incident_id: incident.id, action: { type: "acknowledge" }, session: revA, if_match: 1, now: now(22) });
    const cur = await rstore.getIncident(incident.id);
    check("C23", "the in-scope reviewer's acknowledgment is attributed to that user, with role, time and version",
      ack.status === 200 && ack.body.audit.actor === revA.user_id && ack.body.audit.role === "reviewer" && ack.body.audit.at === now(22) &&
      cur.status === "acknowledged" && cur.history[0].actor === revA.user_id && cur.version === 2, ack.body);
    const revAll = session(A.reviewer_b.user_id, "reviewer", { all: true });
    const stale = await incidentAction(rstore, { incident_id: incident.id, action: { type: "acknowledge" }, session: revAll, if_match: 1, now: now(23) });
    check("C23", "a second reviewer acting on the old version gets 409 and cannot overwrite the attribution",
      stale.status === 409 && (await rstore.getIncident(incident.id)).history.filter((h) => h.action === "acknowledge").map((h) => h.actor).join() === revA.user_id, stale.body);
    const hist = await rstore.history(`incident:${incident.id}`);
    check("C23", "the hash-chained history attributes every attempt (refused ones included) to the user who made it",
      (await rstore.verifyChain()).ok && hist.map((h) => `${h.entry.action}:${h.entry.actor}:${h.entry.refused ?? "ok"}`).join("|") ===
      [`acknowledge:${revB.user_id}:out_of_scope`, `acknowledge:${A.other_user.user_id}:not_found`, `acknowledge:${revA.user_id}:ok`, `acknowledge:${revB.user_id}:stale_version`].join("|"),
      hist.map((h) => [h.entry.action, h.entry.actor, h.entry.refused ?? null]));
    check("C23", "the incident is built from the alert's own event id (acknowledgment links to the original event)", incident.event_ids.includes(breachId), incident.event_ids);
    const ackRoutes = /acknowledg/i.test(src("worker/handlers/alerts.js"));
    const wired = /reviewer-api/.test(src("worker/index.js"));
    if (!ackRoutes || !wired) {
      gap("C23", `acknowledgment exists only in the reviewer incident API, which no route serves (${wired ? "wired" : "worker/index.js does not import reviewer-api.js"}); the member's alert inbox has no acknowledge or assign action (${ackRoutes ? "present" : "none in worker/handlers/alerts.js"}) (#811)`);
    }
    evidence("C23", loc("worker/lib/incidents.js", "actor: s.user_id, role: s.role, at: ctx.now"));
  }

  /* ===================================================================== */
  /* C24 an alert correction preserves the original event                  */
  /* ===================================================================== */
  {
    const [orig] = await astore.getEvents([breachId]);
    const origJson = JSON.stringify(orig);
    const loaded = await astore.loadRule(A.rule_id);
    const rewrite = await astore.commitTick({ rule_id: A.rule_id, expected_version: loaded.version, memory: loaded.memory,
      events: [{ ...orig, value: 0.99, note: "attempted rewrite" }], observation: { at: T0 + 7 * MIN, status: "observed", value: 0.99 } });
    const [afterRewrite] = await astore.getEvents([breachId]);
    check("C24", "a write that reuses the original event id cannot change it (duplicate, original content kept)",
      rewrite.ok && rewrite.duplicate_event_ids.includes(breachId) && JSON.stringify(afterRewrite) === origJson, { rewrite, same: JSON.stringify(afterRewrite) === origJson });
    resetReceiver("accept");
    const repl = await tick(astore, A.replacement_observation);
    const clearedId = `ast:${A.rule_id}:${EVENT.CLEARED}:${T0 + A.replacement_observation.offset_min * MIN}`;
    const both = await astore.getEvents([breachId, clearedId]);
    check("C24", "a replacement reading (reorg) is a new event; the original breach stays stored unchanged",
      repl.events.includes(clearedId) && both.length === 2 && JSON.stringify(both[0]) === origJson, { events: repl.events, stored: both.map((e) => e.id) });
    const delRows = await astore.listDeliveries({ user_id: OWNER });
    const origRow = delRows.find((r) => r.event_id === breachId);
    const origRowJson = JSON.stringify(origRow);
    replayMessage(origRow, orig, T0 + 60 * MIN, () => ({ text: "Synthetic alert text" }));
    const [origRowAfter] = (await astore.listDeliveries({ event_ids: [breachId] }));
    check("C24", "replaying a delivery leaves the original delivery row untouched", JSON.stringify(origRowAfter) === origRowJson, null);
    const disp = await incidentAction(rstore, { incident_id: incident.id, action: { type: "disposition", code: "data_error", reason: "reorg replaced the breaching reading" }, session: revA, if_match: 2, now: now(30) });
    const reopen = await incidentAction(rstore, { incident_id: incident.id, action: { type: "reopen", reason: "replacement under review" }, session: revA, if_match: 3, now: now(31) });
    const inc = await rstore.getIncident(incident.id);
    check("C24", "disposition and reopen append to the incident; its original event ids, open time and first acknowledgment are preserved",
      disp.status === 200 && reopen.status === 200 && inc.event_ids.join() === breachId && inc.opened_at === incident.opened_at &&
      inc.history.map((h) => h.action).join() === "acknowledge,disposition,reopen" && inc.history[0].actor === revA.user_id, inc.history.map((h) => h.action));
    if (!/retract|correct|replac/i.test(Object.values(EVENT).join(" "))) {
      gap("C24", `no alert correction or retraction event: the replacement is an ordinary \`cleared\` event with no link to the breach it replaces, and no report section carries original/interruption/retraction (${loc("worker/lib/alert-state.js", "export const EVENT")}; #811)`);
    }
    evidence("C24", loc("worker/lib/alert-store-d1.js", "SELECT ?, ?, ?, ?, ?, ? WHERE ${guard} ON CONFLICT(id) DO NOTHING"));
  }

  /* ===================================================================== */
  /* Reports: one owner report from the frozen view                        */
  /* ===================================================================== */
  const reports = new MemoryReviewerStore();
  const SNAPSHOT = exposureSnapshot(VIEW);
  const built = buildReportRecord({ type: "portfolio_exposure", subject: { type: "book", id: P.book_id }, requested_by: OWNER,
    created_at: FX.report.created_at, inputs: REPORT_INPUTS(), snapshot: SNAPSHOT }, { random: rand });
  const R1 = built.record;
  await reports.insertReport(R1);

  /* ===================================================================== */
  /* C41 personal reports remain available without hosted AI spend         */
  /* ===================================================================== */
  {
    const callsBefore = receiver.calls;
    let modelCalls = 0;
    const env = { HEALTH_DB: new D1(MIGRATIONS) }; // no AI binding, no keys
    const narrative = await generateNarrative({ enabled: false, call: async () => { modelCalls++; return "x"; }, provider: null, model: null, prompt_version: null, as_of: P.cutoff, input: SNAPSHOT });
    const unbound = await generateNarrative({ enabled: true, call: env.AI ? () => env.AI.run() : undefined, input: SNAPSHOT });
    check("C41", "with AI disabled or unbound, no model call is made and the narrative says so",
      modelCalls === 0 && narrative.state === "disabled" && unbound.state === "unavailable" && unbound.reason === "no_binding", { narrative: narrative.state, unbound: unbound.reason });
    const withNote = attachNarrative(R1.snapshot, narrative);
    const { narrative: _n, ...numbers } = withNote;
    check("C41", "the report's numbers are identical with the (disabled) AI note attached or removed", JSON.stringify(numbers) === JSON.stringify(R1.snapshot) && withNote.narrative.text === null, withNote.narrative);
    const owner = session(OWNER);
    const list = await listReports(reports, { params: {}, session: owner, now: NOW_READ });
    const read = await readReport(reports, { report_id: R1.id, session: owner, now: NOW_READ });
    check("C41", "the owner can list, open and verify the personal report", list.status === 200 && list.body.reports.some((r) => r.id === R1.id) && read.status === 200 && read.body.verification.matches, { list: list.status, read: read.status });
    check("C41", "creating, listing and reading the report made zero network calls", receiver.calls === callsBefore && receiver.refusedHosts.length === 0, { calls: receiver.calls - callsBefore, refused: receiver.refusedHosts });
    const graph = ["worker/lib/report-record.js", "worker/lib/report-history.js", "worker/lib/reviewer-api.js", "worker/lib/reviewer-store.js"].flatMap((f) => [...importGraph(f)]);
    const paid = [...new Set(graph)].filter((f) => /ai-narrative|usage-ledger|usage-pricebook|providers\.js|stripe|email\.js|telegram/.test(f)).sort();
    check("C41", "the report modules' import graph reaches no AI, usage-billing, provider, payment or messaging module", paid.length === 0, paid);
    evidence("C41", loc("worker/lib/report-record.js", "Pure: no D1, KV, fetch or clock"));
  }

  /* ===================================================================== */
  /* C42 report subtotals reconcile to the frozen portfolio revision       */
  /* ===================================================================== */
  {
    const E = P.expected;
    const sumOf = (o) => str(Object.values(o).reduce((t, v) => t + dec(v), 0n), 2);
    const perAcct = R1.snapshot.per_account_collateral_usd;
    check("C42", "the view is complete and pinned to membership revision 3 at the common cutoff (D, imported later, is absent)",
      VIEW.status === "complete" && VIEW.membership_version === 3 && SNAP.members.length === 3 && !SNAP.members.some((m) => m.account_id === acct("D")), { status: VIEW.status, v: VIEW.membership_version });
    check("C42", "per-account subtotals equal the fixture's expected values exactly",
      Object.keys(E.per_account_collateral_usd).every((k) => perAcct[acct(k)] === E.per_account_collateral_usd[k]), perAcct);
    check("C42", "subtotals reconcile exactly: Σ accounts = Σ by asset = Σ by protocol = gross 13800.00; debt 7000.00",
      sumOf(perAcct) === E.gross_collateral_usd && R1.snapshot.gross_collateral_usd === E.gross_collateral_usd &&
      sumOf(R1.snapshot.exposure.protocol) === E.gross_collateral_usd && R1.snapshot.known_debt_usd === E.known_debt_usd,
      { accounts: sumOf(perAcct), gross: R1.snapshot.gross_collateral_usd, protocol: sumOf(R1.snapshot.exposure.protocol), debt: R1.snapshot.known_debt_usd });
    check("C42", "account B's breach and exact deficit survive consolidation; no cross-account HF is published",
      R1.snapshot.breached.length === 1 && R1.snapshot.scopes.find((s) => s.state === "breached")?.account_id === acct("B") &&
      R1.snapshot.scopes.find((s) => s.state === "breached")?.deficit_usd === E.breached_deficit_usd && R1.snapshot.cross_scope_health_factor === "suppressed", R1.snapshot.scopes);
    check("C42", "the report record names the sealed view and membership snapshot it was computed from",
      R1.inputs.snapshot_ids.includes(VIEW.view_hash) && R1.inputs.snapshot_ids.includes(SNAP.snapshot_hash) && R1.snapshot.view_hash === VIEW.view_hash, R1.inputs);
    const regen = verifyRegeneration(R1, exposureSnapshot(viewOf(joinAll(P.joins), P.positions).view));
    check("C42", "regenerating from the same frozen revision reproduces the stored report byte for byte", regen.matches && regen.differences.length === 0, regen);
    const lateBook = joinAll([P.late_join], BOOK);
    const drift = verifyRegeneration(R1, exposureSnapshot(viewOf(lateBook, P.positions).view));
    check("C42", "a later membership revision does not silently reconcile to the stored report",
      !drift.matches && drift.differences.some((d) => d.path === "/membership_version") && drift.differences.some((d) => d.path === "/view_hash"), drift.differences.map((d) => d.path));
    const refused = buildReportRecord({ type: "portfolio_exposure", subject: { type: "book", id: P.book_id }, requested_by: OWNER, created_at: FX.report.created_at,
      inputs: { ...REPORT_INPUTS(), membership_version: VIEW.membership_version }, snapshot: SNAPSHOT }, { random: rand });
    if (!refused.ok) {
      gap("C42", `the report record cannot bind a membership revision or cutoff as such: portfolio_exposure inputs are snapshot_ids/model_versions/registry_version only and inputs.membership_version is refused (${refused.error} ${refused.field}; ${loc("worker/lib/report-record.js", "portfolio_exposure:")}); nothing on main refuses a report mixing bases. IN PR #907 (worker/lib/pro/portfolio-report.js refuses membership_changed / mixed view hashes)`);
    }
    evidence("C42", loc("worker/lib/loan-health.js", "export function exposureBy"));
  }

  /* ===================================================================== */
  /* C43 a correction creates a new report revision, old one unchanged     */
  /* ===================================================================== */
  {
    const oldHash = R1.content_hash;
    const corrected = JSON.parse(JSON.stringify(P.positions));
    corrected.B.find((p) => p.claim_id === FX.report.correction.claim_id).value_usd = FX.report.correction.value_usd;
    const { view: V2 } = viewOf(BOOK, corrected, VIEW.view_hash);
    const recheck = hashOf(Object.fromEntries(Object.entries(VIEW).filter(([k]) => k !== "view_hash")));
    check("C43", "the corrected sealed view names the one it supersedes; the original view is frozen and still hashes to itself",
      V2.supersedes === VIEW.view_hash && V2.view_hash !== VIEW.view_hash && recheck === VIEW.view_hash && Object.isFrozen(VIEW), { supersedes: V2.supersedes });
    const R2 = buildReportRecord({ type: "portfolio_exposure", subject: { type: "book", id: P.book_id }, requested_by: OWNER, created_at: FX.report.corrected_at,
      inputs: { ...REPORT_INPUTS(), snapshot_ids: [V2.view_hash, SNAP.snapshot_hash] }, snapshot: exposureSnapshot(V2) }, { random: rand }).record;
    const ins = await reports.insertReport(R2);
    check("C43", "the correction is stored as a new record with its own id and hash", ins.ok && R2.id !== R1.id && R2.content_hash !== oldHash &&
      R2.snapshot.per_account_collateral_usd[acct("B")] === "2250.00" && R2.snapshot.scopes.find((s) => s.account_id === acct("B")).deficit_usd === "200.00", { ins, b: R2.snapshot.per_account_collateral_usd[acct("B")] });
    const overwrite = await reports.insertReport({ ...R2, id: R1.id });
    const tampered = await reports.insertReport({ ...R1, id: "rpt_" + "0".repeat(26), snapshot: { ...R1.snapshot, gross_collateral_usd: "1.00" } });
    const stored = await reports.getReport(R1.id);
    check("C43", "the original cannot be overwritten (insert-only) and still verifies with its original hash and figures",
      overwrite.error === "exists" && tampered.error === "content_hash_mismatch" && stored.content_hash === oldHash && verifyStored(stored).matches &&
      stored.snapshot.per_account_collateral_usd[acct("B")] === "2300.00", { overwrite, tampered, hash: stored.content_hash === oldHash });
    const changes = [{ snapshot_id: VIEW.view_hash, kind: "corrected", at: FX.report.corrected_at, changelog_url: null }];
    const owner = session(OWNER);
    const oldRead = await readReport(reports, { report_id: R1.id, session: owner, now: NOW_READ, changes });
    const newRead = await readReport(reports, { report_id: R2.id, session: owner, now: NOW_READ, changes });
    check("C43", "reading the original shows it as corrected with the correction time; the replacement reads as current",
      oldRead.body.status.status === "corrected" && oldRead.body.status.banner.at === FX.report.corrected_at && newRead.body.status.status === "current" &&
      oldRead.body.report.created_at === FX.report.created_at, { old: oldRead.body.status, new: newRead.body.status.status });
    const hist = await listReports(reports, { params: { status: "corrected,current" }, session: owner, now: NOW_READ, changes });
    check("C43", "the owner's history lists both versions with their own timestamps and statuses",
      hist.body.reports.map((r) => `${r.id === R1.id ? "R1" : "R2"}:${r.status}:${r.created_at}`).join("|") === `R2:current:${FX.report.corrected_at}|R1:corrected:${FX.report.created_at}`, hist.body.reports);
    if (!/replaced_by|revision_of|replacement_id/.test(src("worker/lib/report-record.js"))) {
      gap("C43", `no revision link: the corrected record carries no revision_of and the original's banner carries no replacement id, only kind/at/changelog_url (${loc("worker/lib/report-record.js", "const banner = ")}). IN PR #907 (worker/lib/pro/distribution.js correct() links old digest → replacement)`);
    }
    evidence("C43", loc("worker/lib/reviewer-store.js", "if (this.reports.has(record.id)) return { ok: false, error: \"exists\" };"));
  }

  /* ===================================================================== */
  /* C44 recipient access is separate from personal report access          */
  /* ===================================================================== */
  {
    const owner = session(OWNER), other = session(A.other_user.user_id);
    const inScope = session(A.reviewer_a.user_id, "reviewer", { subjects: [P.book_id] }), outScope = session(A.reviewer_b.user_id, "reviewer", { subjects: ["book_other"] });
    const r = async (s) => (await readReport(reports, { report_id: R1.id, session: s, now: NOW_READ })).status;
    const codes = { owner: await r(owner), other: await r(other), inScope: await r(inScope), outScope: await r(outScope) };
    check("C44", "personal access: the owner reads (200); another user and an out-of-scope reviewer get 404 (existence not disclosed)",
      codes.owner === 200 && codes.other === 404 && codes.outScope === 404, codes);
    check("C44", "a separately scoped reader (in-scope reviewer) gets access through its own scope, not the owner's", codes.inScope === 200, codes);
    const theirList = await listReports(reports, { params: {}, session: inScope, now: NOW_READ });
    const del = await deleteReport(reports, { report_id: R1.id, session: inScope, now: NOW_READ });
    check("C44", "the scoped reader never gains owner rights: the report is absent from its history and it cannot delete it",
      theirList.body.reports.length === 0 && del.status === 404 && !(await reports.getReport(R1.id)).deleted_at, { list: theirList.body.reports.length, del: del.status });
    const hist = await reports.history(`report:${R1.id}`);
    check("C44", "every permitted read is recorded with the reader's own id and role",
      hist.filter((h) => h.entry.action === "read").some((h) => h.entry.actor === inScope.user_id && h.entry.role === "reviewer") &&
      hist.filter((h) => h.entry.action === "read").some((h) => h.entry.actor === OWNER), hist.map((h) => [h.entry.action, h.entry.actor]));
    const recipient = grepWorker(/recipient_ref|createGrant|access_grant/);
    if (!recipient.length) {
      gap("C44", `no recipient grant on main: no expiring/revocable recipient access, scoped recipient view or GET /v2/reports/{id}/files route (no worker module mentions a recipient grant; readers are only owner or in-scope reviewer, ${loc("worker/lib/reviewer-api.js", "const allowed = record && (record.requested_by === session.user_id")}). IN PR #907 (worker/lib/pro/distribution.js, worker/handlers/reports-v2.js)`);
    }
    evidence("C44", loc("worker/lib/reviewer-api.js", "const allowed = record && (record.requested_by === session.user_id"));
  }

  /* ---------- verdicts ---------- */
  check("C41", "no outbound request reached a host other than hooks.example.com during the whole suite", receiver.refusedHosts.length === 0, receiver.refusedHosts);
  globalThis.fetch = realFetch;

  const verdicts = {};
  for (const [c, r] of Object.entries(crit)) {
    const pass = r.checks.filter((x) => x.status === "PASS").length, fail = r.checks.length - pass;
    const verdict = fail ? "FAIL" : r.gaps.length ? (pass ? "PARTIAL" : "GAP") : "MET";
    let ev = r.evidence;
    if (fail) { const f = r.checks.find((x) => x.status === "FAIL"); ev = (f.detail && typeof f.detail.at === "string" && f.detail.at) || ev; }
    verdicts[c] = { verdict, title: TITLES[c], evidence: ev, checks: r.checks, gaps: r.gaps };
  }
  if (JSON_MODE) {
    console.log(JSON.stringify({ suite: "e2e-evidence-reports", fixture: "test/fixtures/e2e-acceptance/evidence-reports.json", criteria: verdicts,
      totals: { passed, failed, gaps: gapCount } }, null, 2));
    if (failed > 0) process.exitCode = 1;
    return;
  }
  console.log("");
  for (const [c, v] of Object.entries(verdicts)) {
    const n = v.checks.filter((x) => x.status === "PASS").length;
    console.log(`VERDICT [${c}] ${v.verdict} — ${v.title}; ${n}/${v.checks.length} checks, ${v.gaps.length} gap(s); ${v.evidence}`);
  }
  console.log(`${passed}/${passed + failed} passed, ${gapCount} GAP`);
  suiteResult(passed, failed);
})().catch((e) => { globalThis.fetch = realFetch; console.log("FAIL  [suite] crashed  →  " + (e?.stack || e)); suiteResult(passed, failed + 1); });
