// End-to-end risk-workflow walkthrough: one synthetic portfolio taken through
// the risk-workflow libraries in the order a user and a reviewer meet them.
//
// Fixture-only. Every asset, issuer, bridge, holder, channel, reviewer, price
// and date below is invented; nothing touches the network or D1. Each step
// feeds the next where the data connects; where two formats do not connect,
// a comment says so instead of forcing it.
//
//   1  Portfolio import (#224 preview, #229 adapter): parseImportFile / validateImport.
//   2  Look-through and concentration (#230; #225 synthetic set): lookThrough / concentration
//      (+ lookthrough-read.js read shapes, PR #896, when present).
//   3  Threshold rule on the step-2 issuer share (#221 / #227): breach, clear,
//      withheld data → coverage loss, plus canonical asset-watchlist replay.
//   4  Delivery of the step-3 events (#228): idempotent sends, quiet hours → digest, status view.
//   5  Incident and attribution (#232, #225): groupIncidents / attribute / applyAction.
//   6  Reproducible report about the incident and the look-through (#234):
//      report-record.js (+ report-render.js, PR #900, when present).
//   7  Saved view of the portfolio screen (#233): assets/js/view-state.js.
//   8  Research review queue (#235): review-queue.js producers and transitions.
//   9  Scenario wording guard over every scenario-like output on the step-2
//      legs (#231 scenarios, #519 shocks, #515 redemption run, #520 propagation,
//      #521 dependency profiles, #522 portfolio measures, #517/#518 dependency
//      view, #509 liquidation): no forecast / prediction / expected loss /
//      probability outside the disclaimer; runs carry horizon, assumptions,
//      not_modelled and the disclaimer. #226 (asset watchlists) appears only as
//      the synthetic asset watchlist passed through the #227 catalogue.
//
// Modules that are not on main are loaded with a guarded dynamic import; when
// absent the step prints `GAP   <step>: <module> not on main (in PR #NNN)` and
// skips those checks. A GAP is not a failure.
//
// Standalone: node --no-warnings test/risk-workflow-walkthrough.mjs
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as D from "../worker/lib/decimal.js";
import { parseImportFile, validateImport, exportCsv } from "../worker/lib/portfolio-import.js";
import { lookThrough, concentration } from "../worker/lib/lookthrough.js";
import { availabilityFrom, dryRun, metricCatalogue, observe, validateRule } from "../worker/lib/alert-rules-v1.js";
import { ruleConfig, step as alertStep, initialMemory, EVENT, STATE, DEFAULT_COVERAGE_GRACE_SECS } from "../worker/lib/alert-state.js";
import { STATUS, STATUSES, REASON, DEFAULT_POLICY, plan, dispatch, quietState, userStatusView, deliveryId } from "../worker/lib/alert-delivery.js";
import { STATUS as INC_STATUS, groupIncidents, attribute, applyAction } from "../worker/lib/incidents.js";
import { buildReportRecord, contentHash, verifyStored, verifyRegeneration, publicVerify, canonicalJson } from "../worker/lib/report-record.js";
import { STATE as RQ_STATE, createItem, evidenceDueRequests, overrideExpiryRequests, transition } from "../worker/lib/review-queue.js";
import { TEMPLATES, SCENARIO_DISCLAIMER, runScenario } from "../worker/lib/scenarios.js";
import { runShockScenario, runComposite, breachSearch } from "../worker/lib/scenario-shocks.js";
import { assessLadder, runRedemption } from "../worker/lib/reserve-ladder.js";
import { graphAsOf } from "../worker/lib/dependency-graph.js";
import { oracleProfile } from "../worker/lib/dependency-profiles.js";
import { scenarioContributions, marginalConcentration, exitCapacity } from "../worker/lib/portfolio-measures.js";
import { propagate, RESULT_NOTE } from "../scripts/validation/stress-propagation.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0, gaps = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
function gap(stepName, text) { gaps++; console.log(`GAP   ${stepName}: ${text}`); }
async function optional(stepName, rel, pr) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) { gap(stepName, `${rel} not on main (in PR ${pr})`); return null; }
  return import(pathToFileURL(file).href);
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throwsType = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };
const Z = (s) => Date.parse(s);
const DAY = 86_400_000, MIN = 60_000;

/* ---------- the one synthetic data set ---------- */
const id = (prefix, tag) => `${prefix}_${tag.padStart(26, "0")}`;
const S = id("ast", "s1");     // pegged stablecoin, issuer E
const W = id("ast", "w1");     // wrapper of S
const SB = id("ast", "sb1");   // bridged copy of S (second chain, via BRIDGE)
const T = id("ast", "t1");     // tokenized fund, same issuer E
const C1 = id("ast", "c1"), C2 = id("ast", "c2"); // two-node wrap cycle
const V = id("ast", "v1");     // volatile asset, issuer EV
const ZA = id("ast", "z1");    // second volatile asset, issuer EZ
const N = id("ast", "n1");     // held, but no price in the snapshot
const ISSUER = "ent_e1", BRIDGE = "ent_b2";
const PORTFOLIO = "prt_walk1", OWNER = "u_owner";
const HOLDER = "h:walk-holder-opaque", USER_LABEL = "Walkthrough treasury";
const PRICE_SNAPSHOTS = {
  // Price per unit; N is absent (unpriced).
  snap_px_a: { [S]: "1", [W]: "1", [SB]: "1", [T]: "10", [C1]: "100", [V]: "1000", [ZA]: "500" },
};
const REGISTRY_VERSION = "reg-walk-1";
const ASSETS = {
  [S]: { asset_id: S, chain: "ethereum", symbol: "SYNUSD", label: "Synthetic USD" },
  [W]: { asset_id: W, chain: "ethereum", symbol: "wSYNUSD", label: "Wrapped Synthetic USD" },
  [SB]: { asset_id: SB, chain: "arbitrum", symbol: "SYNUSD", label: "Synthetic USD (bridged)" },
  [T]: { asset_id: T, chain: "ethereum", symbol: "SYNF", label: "Synthetic fund" },
  [C1]: { asset_id: C1, chain: "ethereum", symbol: "CYA", label: "Cycle A" },
  [V]: { asset_id: V, chain: "ethereum", symbol: "SYNV", label: "Synthetic volatile" },
  [ZA]: { asset_id: ZA, chain: "ethereum", symbol: "SYNZ", label: "Synthetic volatile Z" },
  [N]: { asset_id: N, chain: "ethereum", symbol: "SYNN", label: "Synthetic unpriced" },
};
const edge = (asset_id, share, extra = {}) => ({ asset_id, share, as_of: "2026-11-01", source: "fixture", status: "observed", ...extra });
const GRAPH = {
  [S]: { issuer_id: ISSUER, class: "stablecoin", custodian_id: "ent_k1", label: "Synthetic USD" },
  [T]: { issuer_id: ISSUER, class: "tokenized_fund" },
  [V]: { issuer_id: "ent_v1", class: "volatile" },
  [ZA]: { issuer_id: "ent_z1", class: "volatile" },
  [N]: { issuer_id: "ent_n1" },
  [W]: { relation: "wraps", to: [edge(S, "1")] },
  [SB]: { relation: "bridged_from", to: [edge(S, "1", { bridge_id: BRIDGE })] },
  [C1]: { relation: "wraps", to: [edge(C2, "1")] },
  [C2]: { relation: "wraps", to: [edge(C1, "1")] },
};

/* ========================================================================= */
/* 1. Portfolio import (#224, #229)                                          */
/* ========================================================================= */
const HIGH_PRECISION = "1000.123456789012345678";
const CSV = [
  "asset_id,chain,symbol,quantity,label",
  `${S},ethereum,,${HIGH_PRECISION},${USER_LABEL}`,
  `${W},ethereum,,500,`,
  `${SB},arbitrum,,300,`,
  `${T},ethereum,,25,`,
  `${C1},ethereum,,1,`,
  `${V},ethereum,,1,`,
  `${ZA},ethereum,,2,`,
  `${N},ethereum,,7,`,
  `,,SYNUSD,40,`,                        // ticker only: two assets carry it
].join("\n") + "\n";
const resolver = {
  byId: (x) => ASSETS[x] ?? null,
  byContract: () => null,
  bySymbol: (sym) => Object.values(ASSETS).filter((a) => a.symbol === sym),
};
const IMPORT_CTX = { source_id: "src_walk_file", holder_ref: HOLDER, chains: ["ethereum", "arbitrum"], resolver };
const parsed = parseImportFile(CSV, { format: "csv" });
const imported = parsed.ok ? validateImport(parsed.rows, { ...IMPORT_CTX, file_sha256: parsed.file_sha256 }) : parsed;
{
  check("1 import: the file parses and validates (9 rows, 8 positions, 1 needing a choice)",
    parsed.ok && imported.ok && imported.provenance.rows === 9 && imported.positions.length === 8 && imported.needs_choice.length === 1, imported);
  const sPos = imported.positions.find((p) => p.asset_id === S);
  check("1 import: the high-precision decimal quantity is kept byte for byte", sPos?.quantity === HIGH_PRECISION, sPos);
  const round = parseImportFile(exportCsv(imported.positions), { format: "csv" });
  const again = validateImport(round.rows, { ...IMPORT_CTX, file_sha256: round.file_sha256 });
  check("1 import: export → re-import round-trips every quantity exactly",
    again.ok && eq(again.positions.map((p) => [p.asset_id, p.quantity]), imported.positions.map((p) => [p.asset_id, p.quantity])), again);
  const nc = imported.needs_choice[0];
  check("1 import: the ticker-only row is flagged with both candidates, never resolved to a position",
    nc.row === 9 && nc.symbol === "SYNUSD" && eq(nc.candidates.map((c) => c.asset_id), [S, SB].sort()) &&
    !imported.positions.some((p) => p.provenance.row === 9) && imported.requires_confirmation === true, nc);
  check("1 import: every position carries provenance (source, row, raw ref, file hash)",
    imported.positions.every((p) => p.provenance.source_id === "src_walk_file" && p.provenance.row && p.provenance.raw_ref && p.provenance.file_sha256 === parsed.file_sha256));
}

/* ========================================================================= */
/* 2. Look-through and concentration (#230)                                  */
/* ========================================================================= */
// The import contract carries no price: positions arrive with value null. The
// walkthrough values them from one stored price snapshot; an asset absent from
// the snapshot stays unpriced (never 0).
function valuedRows(positions, snapshotId, overrides = {}) {
  const px = PRICE_SNAPSHOTS[snapshotId];
  return positions.map((p) => {
    const quantity = overrides[p.asset_id] ?? p.quantity;
    return {
      position_id: p.position_id, source_id: p.source_id, holder_ref: p.holder_ref, chain: p.chain,
      asset_id: p.asset_id, quantity, value: px[p.asset_id] != null ? D.mul(quantity, px[p.asset_id]) : null,
      raw_ref: p.raw_ref, label: p.label, read: "ok",
    };
  });
}
const LT_INPUTS = { registry_version: REGISTRY_VERSION, price_snapshot_id: "snap_px_a" };
const ROWS_A = valuedRows(imported.positions, "snap_px_a");
const lt = lookThrough(ROWS_A, GRAPH, { inputs: LT_INPUTS });
const pos = (assetId) => imported.positions.find((p) => p.asset_id === assetId).position_id;
const row_ = (c, k) => c.rows.find((r) => r.key === k);
const byUnderlying = concentration(lt, "underlying", GRAPH);
const byIssuer = concentration(lt, "issuer", GRAPH);
const byBridge = concentration(lt, "bridge", GRAPH);
const VALUED_A = D.sum([HIGH_PRECISION, "500", "300", "250", "100", "1000", "1000"]); // 4150.123456789012345678
{
  check("2 look-through: conservation — look-through total equals the valued positions exactly (" + VALUED_A + ")",
    lt.totals.valued === VALUED_A && lt.totals.positions_valued === VALUED_A &&
    D.sum(lt.legs.filter((l) => l.value != null).map((l) => l.value)) === VALUED_A &&
    D.sum(byUnderlying.rows.map((r) => r.value)) === VALUED_A, lt.totals);
  const u = row_(byUnderlying, S);
  check("2 look-through: the stablecoin is one underlying row: direct + wrapped + bridged, each counted once",
    u.value === D.sum([HIGH_PRECISION, "500", "300"]) && u.positions === 3 && !row_(byUnderlying, W) && !row_(byUnderlying, SB), u);
  const iss = row_(byIssuer, ISSUER);
  check("2 concentration: the shared issuer is one row (stablecoin paths + the fund), with a path to each token",
    iss.value === D.sum([HIGH_PRECISION, "500", "300", "250"]) && byIssuer.rows.filter((r) => r.key === ISSUER).length === 1 &&
    iss.paths.includes(`${pos(T)}:${T}`) && iss.paths.includes(`${pos(S)}:${S}`), iss);
  check("2 concentration: the bridged copy appears under its bridge, and under the canonical asset in 'underlying'",
    row_(byBridge, BRIDGE)?.value === "300" && u.paths.includes(`${pos(SB)}:${SB}>${S}`), byBridge.rows);
  const cyc = lt.legs.filter((l) => l.position_id === pos(C1));
  check("2 look-through: the two-node cycle terminates with the guard flag, its value kept as opaque",
    eq(lt.guards.cycles, [[C1, C2, C1]]) && cyc.length === 1 && cyc[0].status === "opaque" && cyc[0].value === "100", { guards: lt.guards, cyc });
  const nLeg = lt.legs.find((l) => l.position_id === pos(N));
  check("2 look-through: the unpriced holding is listed, never valued", nLeg.status === "unpriced" && nLeg.value === null, nLeg);
  check("2 concentration: every dimension states its denominator (valued, opaque, unpriced) and opaque is its own row with a share",
    ["underlying", "issuer", "bridge", "custodian", "chain", "class"].every((by) => {
      const c = concentration(lt, by, GRAPH);
      return c.denominator.valued === VALUED_A && c.denominator.opaque === "100" && c.denominator.unpriced === 1 &&
        D.sum(c.rows.map((r) => r.value)) === VALUED_A && (by === "bridge" || row_(c, "opaque")?.share_of_valued === D.div("100", VALUED_A, 12));
    }), byIssuer.denominator);
  check("2 concentration: issuer share of the shared issuer is exact over the full valued denominator",
    iss.share_of_valued === D.div(iss.value, VALUED_A, 12), iss.share_of_valued);
  const again = lookThrough(valuedRows(imported.positions, "snap_px_a").reverse(), GRAPH, { inputs: LT_INPUTS });
  check("2 look-through: recomputing with the same inputs (any row order) gives identical output and lookthrough_id",
    eq(again, lt) && eq(concentration(again, "issuer", GRAPH), byIssuer) && /^lkt_[0-9a-f]{32}$/.test(lt.lookthrough_id));
  const out = JSON.stringify([lt, byUnderlying, byIssuer, byBridge]);
  check("2 look-through: no holder reference or user label in any output", !out.includes(HOLDER) && !out.includes(USER_LABEL));
}
const LTR = await optional("2 look-through read shapes", "worker/lib/lookthrough-read.js", "#896");
if (LTR) {
  const NOW_R = Z("2026-11-02T15:00:00Z");
  const q = (o, kind) => LTR.parseLookthroughQuery(new URLSearchParams(o), { now: NOW_R, kind });
  const env = LTR.lookthroughEnvelope({ kind: "concentration", result: lt, portfolio_id: PORTFOLIO, graph: GRAPH, query: q({ by: "issuer" }, "concentration"), now: NOW_R, self: "/c" });
  const r = env.data.rows.find((x) => x.key === ISSUER);
  check("2 read shape (#896): the concentration envelope carries the same issuer row and share as concentration()",
    D.cmp(r.value, row_(byIssuer, ISSUER).value) === 0 && D.cmp(r.share_of_valued, row_(byIssuer, ISSUER).share_of_valued) === 0, r);
  const lenv = LTR.lookthroughEnvelope({ kind: "lookthrough", result: lt, portfolio_id: PORTFOLIO, graph: GRAPH, query: q({}), now: NOW_R, self: "/l" });
  check("2 read shape (#896): partial status with cycle, opaque and unpriced flags; no holder ref or label",
    lenv.status === "partial" && ["cycle_detected", "opaque_present", "unpriced_present"].every((f) => lenv.data.flags.includes(f)) &&
    !JSON.stringify(lenv).includes(HOLDER) && !JSON.stringify(lenv).includes(USER_LABEL), lenv.data.flags);
}

/* ========================================================================= */
/* 3. Threshold rule → breach → clear; withheld → coverage loss (#221/#227)  */
/* ========================================================================= */
// The observed value is the step-2 largest identified issuer share, in percent.
// Three publications of the portfolio analysis:
//   A  2026-11-02 15:00Z  the imported portfolio                     → breach
//   B  2026-11-03 04:00Z  the user reduced the stablecoin to 100     → clear
//   C  2026-11-03 04:30Z  price snapshot withheld (nothing valued)    → coverage lost, no breach
const AT_A = Z("2026-11-02T15:00:00Z"), AT_B = Z("2026-11-03T04:00:00Z"), AT_C = Z("2026-11-03T04:30:00Z");
const ltB = lookThrough(valuedRows(imported.positions, "snap_px_a", { [S]: "100" }), GRAPH, { inputs: { ...LT_INPUTS, price_snapshot_id: "snap_px_a" } });
const maxIssuerShare = (res) => {
  const rows = concentration(res, "issuer", GRAPH).rows.filter((r) => !["opaque", "unknown"].includes(r.key));
  return rows.reduce((b, r) => (D.cmp(r.share_of_valued, b.share_of_valued) > 0 ? r : b));
};
const shareA = maxIssuerShare(lt), shareB = maxIssuerShare(ltB);
const pct = (s) => Number(D.round(D.mul(s, "100"), 6));
const RULE_ID = "rul_walk_issuer";
const STATE_RULE = { id: RULE_ID, kind: "metric", params: { trigger: 45, clear: 40, direction: "above", coverage_grace_secs: 0 } };
const OBS = [
  { at: AT_A, status: "observed", value: pct(shareA.share_of_valued) },
  { at: AT_B, status: "observed", value: pct(shareB.share_of_valued) },
  { at: AT_C, status: "unavailable", value: null, reason: "price_snapshot_withheld" },
];
let alertEvents;
{
  check("3 data: the step-2 issuer share is the observed value (A ≈ 49.4% on the shared issuer; B ≈ 35.4%)",
    shareA.key === ISSUER && shareB.key === ISSUER && OBS[0].value > 45 && OBS[1].value < 40, [OBS[0].value, OBS[1].value]);
  check("3 rule: a clear level on the unsafe side of the trigger is refused for 'above' and for 'below'",
    throwsType(() => ruleConfig({ kind: "metric", params: { trigger: 45, clear: 50, direction: "above" } })) &&
    throwsType(() => ruleConfig({ kind: "metric", params: { trigger: 45, clear: 40, direction: "below" } })) &&
    ruleConfig(STATE_RULE).clear === 40);
  let mem = initialMemory();
  const evs = [], outcomes = [];
  for (const o of OBS) { const r = alertStep(STATE_RULE, mem, o); mem = r.memory; evs.push(...r.events); outcomes.push(r.outcome); }
  check("3 alert-state: breach at A, clear at B, coverage loss at C — and no breach from the withheld tick",
    eq(evs.map((e) => [e.type, e.at]), [[EVENT.BREACHED, AT_A], [EVENT.CLEARED, AT_B], [EVENT.COVERAGE_LOST, AT_C]]) &&
    mem.state === STATE.CLEARED && outcomes[2] === "gap", evs);
  check("3 alert-state: the withheld tick keeps the last observed value and time", mem.last_observed_value === OBS[1].value && mem.last_observed_at === AT_B, mem);
  alertEvents = evs;
}
{
  const availability = availabilityFrom({ publishedSnapshots: 3, gateRows: [{ ready: true }] });
  const catalogue = metricCatalogue("asset_watchlist", availability);
  const input = {
    subject_type: "asset_watchlist", subject_id: "awl_walkthrough", metric: "coverage",
    comparator: "below", trigger: 80, clear: 85,
  };
  const valid = validateRule(input, { catalogue });
  check("3 catalogue: the coverage rule accepts a safe clear level and refuses an unsafe one",
    valid.ok && validateRule({ ...input, clear: 75 }, { catalogue }).fields?.clear === "unsafe_side", valid);
  if (valid.ok) {
    const coverage = (asset_id, value) => ({ asset_id, coverage: { value } });
    const history = [
      { at: AT_A, state: [coverage(S, 0.70), coverage(T, 0.95)] },
      { at: AT_B, state: [coverage(S, 0.90), coverage(T, 0.95)] },
      { at: AT_C, state: [null, null] },
      { at: AT_C + DEFAULT_COVERAGE_GRACE_SECS * 1000, state: [null, null] },
      { at: AT_C + DEFAULT_COVERAGE_GRACE_SECS * 1000 + MIN, state: [coverage(S, 0.90), coverage(T, 0.95)] },
    ];
    const report = dryRun(valid.rule, history);
    check("3 watchlist: the worst member breaches, then clears, and a sustained gap records loss before coverage is restored",
      report.replay && report.available &&
      eq(report.events.map((e) => e.type), [EVENT.BREACHED, EVENT.CLEARED, EVENT.COVERAGE_LOST, EVENT.COVERAGE_RESTORED]) &&
      report.events[0].value === 70 && report.gaps.length === 2, report);
    const partial = observe(valid.rule, [coverage(S, 0.70), null], AT_C);
    check("3 watchlist: a known value with a missing member is partial",
      partial.status === "partial" && partial.value === 70, partial);
  }
  const dimension = catalogue.metrics.find((m) => m.key.startsWith("dimension."));
  check("3 watchlist: stale dimensions cannot serve the old severity as a current observation",
    dimension && observe({ ...input, metric: dimension.key },
      [{ dimensions: [{ key: dimension.key.slice("dimension.".length), state: "stale", severity: 95 }] }], AT_C).value === null);
  const unavailable = metricCatalogue("portfolio", availability);
  check("3 catalogue: portfolio alert rules stay unavailable without recorded portfolio history",
    unavailable.metrics.length === 0 && unavailable.unavailable.length > 0 &&
    unavailable.unavailable.every((m) => m.reason === "portfolio_series_not_recorded"), unavailable);
}

/* ========================================================================= */
/* 4. Delivery of the step-3 events (#228)                                   */
/* ========================================================================= */
class Ledger {
  constructor() { this.rows = new Map(); }
  apply(rows) { for (const r of rows) this.rows.set(r.id, { ...r }); }
  all() { return [...this.rows.values()]; }
  get(x) { return this.rows.get(x); }
  claim(ids, now) {
    const rs = ids.map((x) => this.rows.get(x));
    if (!rs.every((r) => r && (r.status === STATUS.QUEUED || (r.status === STATUS.RETRY_SCHEDULED && r.next_at <= now)))) return false;
    for (const r of rs) Object.assign(r, { status: STATUS.SENDING, claimed_at: now });
    return true;
  }
  finish(ids, patch) { for (const x of ids) Object.assign(this.rows.get(x), patch); }
}
class Sender {
  constructor() { this.sent = []; }
  async send(m) { this.sent.push(m); }
  count(ch) { return this.sent.filter((m) => m.channel_id === ch).length; }
}
const CHANNELS = [
  { id: "ch_mail", kind: "email", verified: true, destination: "walk-owner@example.invalid", secret: null },
  { id: "ch_hook", kind: "webhook", verified: true, destination: "https://hooks.example.invalid/walk", secret: "whsec_walk_fixture" },
];
const NY = { timezone: "America/New_York", quiet_start: "22:00", quiet_end: "07:00" };
// alert-state events → delivery events: same id; the delivery contract adds
// owner, subject and severity, which the rule (not the state machine) knows.
const toDelivery = (e) => ({
  id: e.id, rule_id: e.rule_id, user_id: OWNER, subject: `portfolio:${PORTFOLIO}`,
  severity: e.type === EVENT.COVERAGE_LOST ? "info" : "warning", occurred_at: e.at, type: e.type,
  payload: { kind: "portfolio.issuer_share_max", value: e.value ?? null, type: e.type },
});
const [evBreach, evClear, evCov] = alertEvents.map(toDelivery);
const ledger = new Ledger(), sender = new Sender();
async function tick({ events = [], now }) {
  const p = plan({ events, channels: CHANNELS, prefs: NY, rows: ledger.all(), now, policy: DEFAULT_POLICY });
  ledger.apply(p.rows);
  await dispatch(p.messages, { ledger, sender, now, policy: DEFAULT_POLICY });
  return p;
}
{
  check("4 quiet hours: the breach (10:00 EST) is outside the window; the clear and coverage events (23:00, 23:30 EST) are inside",
    !quietState(NY, "ch_mail", AT_A).quiet && quietState(NY, "ch_mail", AT_B).quiet && quietState(NY, "ch_mail", AT_C).quiet);
  await tick({ events: [evBreach], now: AT_A });
  const p2 = await tick({ events: [evBreach], now: AT_A + 5 * MIN });     // the same event from an overlapping tick
  check("4 delivery: the same breach event twice → exactly one send per channel",
    sender.count("ch_mail") === 1 && sender.count("ch_hook") === 1 && ledger.get(deliveryId(evBreach.id, "ch_mail")).duplicates === 1, sender.sent.map((m) => m.channel_id));
  await tick({ events: [evClear], now: AT_B });
  await tick({ events: [evCov], now: AT_C });
  await tick({ now: Z("2026-11-03T11:59:00Z") });
  const deferred = ledger.all().filter((r) => r.status === STATUS.DEFERRED);
  check("4 quiet hours: the clear and coverage events are deferred (reason quiet_period, until 07:00 EST = 12:00Z), nothing sent",
    sender.sent.length === 2 && deferred.length === 4 && deferred.every((r) => r.reason === REASON.QUIET_PERIOD && r.until === Z("2026-11-03T12:00:00Z")), deferred);
  await tick({ now: Z("2026-11-03T12:00:00Z") });
  const digest = sender.sent.filter((m) => m.digest);
  check("4 quiet hours: after the window, one digest per channel listing each deferred event with its original time",
    digest.length === 2 && digest.every((m) => eq(m.items.map((i) => i.occurred_at), [AT_B, AT_C])), digest.map((m) => m.items));
  const unverified = plan({ events: [evBreach], channels: [{ id: "ch_x", kind: "email", verified: false, destination: "x@example.invalid" }], prefs: NY, rows: [], now: AT_A });
  const notSent = [...ledger.all(), ...unverified.rows].filter((r) => r.status !== STATUS.SENT);
  check("4 delivery: every non-sent outcome has a status in the vocabulary and a reason",
    notSent.length >= 1 && notSent.every((r) => STATUSES.includes(r.status) && r.reason), notSent);
  const views = [...ledger.all(), ...unverified.rows].map((r) => userStatusView(r.status, r.reason));
  const text = JSON.stringify(views) + JSON.stringify(ledger.all()) + JSON.stringify(p2);
  check("4 delivery: the user status view (and the ledger rows and plan) hold no destination address or webhook secret",
    views.every((v) => v.label) && !/walk-owner@|hooks\.example\.invalid|whsec_walk_fixture|x@example/.test(text), views);
}

/* ========================================================================= */
/* 5. Incident and attribution (#232, #225)                                  */
/* ========================================================================= */
// Incident events are the step-3 breach as it reached the reviewer queue,
// delivered twice (the duplicate pair). Attribution is about a rating, which
// the portfolio share is not: the reviewer's model-vs-input question is
// exercised on an invented rating of the held stablecoin S (linear model, as
// in test/incidents.mjs). That fixture does not connect to steps 2–3.
const incEvent = { id: evBreach.id, type: "breached", subject: evBreach.subject, at: evBreach.occurred_at, severity: "warning" };
const incidents = groupIncidents([incEvent, { ...incEvent }]);
const incident = incidents[0];
const WEIGHTS = { m1: { a: 5, b: 3, c: 2 }, m2: { a: 6, b: 3, c: 2 } };
const DIM = { a: "reserves", b: "oracle", c: "custody" };
function evaluate(model, inputs) {
  const w = WEIGHTS[model];
  if (!w) throw new Error(`unknown model ${model}`);
  const dimensions = {}; let rating = 300;
  for (const k of Object.keys(w)) { const v = (inputs[k] ?? 0) * w[k]; dimensions[DIM[k]] = v; rating += v; }
  return { rating, dimensions };
}
const rsnap = (snapshot_id, model, inputs) => {
  const lineage = { inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, { value: v, status: "observed" }])) };
  return { snapshot_id, model_version: model, ...evaluate(model, inputs), lineage };
};
const R0 = rsnap("snap_rt_0", "m1", { a: 50, b: 40, c: 30 });
let attributionModelOnly;
{
  check("5 incident: the duplicate breach events group into one open incident with one event",
    incidents.length === 1 && incident.event_ids.length === 1 && incident.status === INC_STATUS.OPEN && incident.version === 1, incidents);
  const mo = attribute(R0, rsnap("snap_rt_1", "m2", { a: 50, b: 40, c: 30 }), evaluate);
  check("5 attribution: model-only change → all model, zero input and coverage",
    mo.status === "complete" && mo.total_delta === 50 && mo.model_delta === 50 && mo.input_delta === 0 && mo.coverage_delta === 0, mo);
  const io = attribute(R0, rsnap("snap_rt_2", "m1", { a: 45, b: 40, c: 30 }), evaluate);
  check("5 attribution: input-only change → all input, zero model",
    io.status === "complete" && io.total_delta === -25 && io.input_delta === -25 && io.model_delta === 0 && io.coverage_delta === 0, io);
  attributionModelOnly = mo;
}
const REVIEW_NOW = Z("2026-11-03T13:00:00Z");
const audit = [];
const ictx = (v) => ({ session: { user_id: "u_reviewer", role: "reviewer", expires_at: REVIEW_NOW + 3600_000 }, now: REVIEW_NOW, if_match: v, writeAudit: (r) => audit.push(r) });
let dispositioned;
{
  const ack = applyAction(incident, { type: "acknowledge" }, ictx(1));
  const noCode = applyAction(ack.incident, { type: "disposition", reason: "share fell back after the holding was reduced" }, ictx(2));
  const noReason = applyAction(ack.incident, { type: "disposition", code: "market_movement", reason: " " }, ictx(2));
  check("5 disposition: without a code or without a reason it is refused (422) and nothing changes",
    noCode.http === 422 && noCode.error === "code_required" && noReason.http === 422 && noReason.error === "reason_required" && ack.incident.status === INC_STATUS.ACKNOWLEDGED, [noCode, noReason]);
  const disp = applyAction(ack.incident, { type: "disposition", code: "market_movement", reason: "concentration from one holding; reduced by the owner", links: [`alert:${evBreach.id}`] }, ictx(2));
  check("5 disposition: recorded with actor and time in the incident and the audit row",
    disp.ok && disp.incident.status === INC_STATUS.DISPOSITIONED && disp.audit.actor === "u_reviewer" && disp.audit.at === REVIEW_NOW &&
    disp.incident.dispositions[0].actor === "u_reviewer" && audit.at(-1) === disp.audit, disp);
  dispositioned = disp.incident;
}

/* ========================================================================= */
/* 6. Report about the incident and the look-through (#234)                  */
/* ========================================================================= */
// Regeneration reads only the stored identifiers: the price snapshot, the
// imported positions (stored with the portfolio), the registry graph and the
// incident. Same identifiers → same snapshot → same hash.
const STORE = { incidents: { [incident.id]: dispositioned }, positions: imported.positions };
function regenerateIncidentReport(inputs) {
  const pxId = inputs.snapshot_ids.find((x) => x.startsWith("snap_px_"));
  const res = lookThrough(valuedRows(STORE.positions, pxId), GRAPH, { inputs: { registry_version: REGISTRY_VERSION, price_snapshot_id: pxId } });
  const inc = STORE.incidents[inputs.incident_id];
  return {
    schema_version: "incident-report/1", status: "partial",
    incident: { id: inc.id, kind: inc.kind, status: inc.status, event_ids: [...inc.event_ids], disposition: inc.dispositions.map((d) => ({ code: d.code, reason: d.reason })) },
    portfolio: { id: PORTFOLIO, lookthrough_id: res.lookthrough_id, valued: res.totals.valued, opaque: res.totals.opaque, unpriced_count: res.totals.unpriced_count },
    concentration: { by: "issuer", rows: concentration(res, "issuer", GRAPH).rows.map((r) => ({ key: r.key, value: r.value, share_of_valued: r.share_of_valued })) },
    attribution: { model_delta: attributionModelOnly.model_delta, input_delta: attributionModelOnly.input_delta, status: attributionModelOnly.status },
  };
}
let seed = 0;
const rand = () => { seed++; const b = new Uint8Array(16); for (let i = 0; i < 16; i++) b[i] = (seed * 113 + i * 31 + 7) & 255; return b; };
const REPORT_INPUTS = { incident_id: incident.id, snapshot_ids: ["snap_px_a", "snap_rt_0", "snap_rt_1"], model_versions: ["m1", "m2"] };
const CREATED = "2026-11-03T13:30:00.000Z";
const built = buildReportRecord({ type: "incident", subject: { type: "portfolio", id: PORTFOLIO }, requested_by: "u_reviewer", created_at: CREATED,
  inputs: REPORT_INPUTS, snapshot: regenerateIncidentReport(REPORT_INPUTS) }, { random: rand });
const rec = built.record;
{
  check("6 report: the incident report builds with a content hash and cites the incident and the price snapshot",
    built.ok && /^sha256:[0-9a-f]{64}$/.test(rec.content_hash) && rec.inputs.incident_id === incident.id && rec.inputs.snapshot_ids.includes("snap_px_a"), built);
  check("6 report: the stored snapshot is the step-2 look-through (same lookthrough_id and valued total)",
    rec.snapshot.portfolio.lookthrough_id === lt.lookthrough_id && rec.snapshot.portfolio.valued === VALUED_A);
  const regen = verifyRegeneration(rec, regenerateIncidentReport(rec.inputs));
  check("6 report: regenerating from the stored inputs gives the same hash, no differences",
    regen.matches && regen.regenerated_hash === rec.content_hash && regen.differences.length === 0 && contentHash(rec) === rec.content_hash, regen);
  const altered = structuredClone(rec);
  altered.snapshot.portfolio.valued = "4150";
  const va = verifyRegeneration(altered, regenerateIncidentReport(rec.inputs));
  check("6 report: an altered record → verifyStored and verifyRegeneration both give matches:false, with the field named",
    !verifyStored(altered).matches && !va.matches && va.differences.some((d) => d.path === "/portfolio/valued"), va);
  const lkt = buildReportRecord({ type: "lookthrough", subject: { type: "portfolio", id: PORTFOLIO }, created_at: CREATED,
    inputs: { lookthrough_id: lt.lookthrough_id, registry_version: REGISTRY_VERSION, price_snapshot_id: "snap_px_a" },
    snapshot: { schema_version: "lookthrough/1", totals: lt.totals, issuer: byIssuer.rows.map((r) => [r.key, r.value]) } }, { random: rand });
  check("6 report: a look-through report cites the step-2 lookthrough_id and price snapshot", lkt.ok && lkt.record.inputs.lookthrough_id === lt.lookthrough_id, lkt);
  const store = new Map([[rec.id, rec]]);
  const lookup = (x) => store.get(x) || null;
  check("6 public verify: id and hash → known with created_at only",
    eq(publicVerify(lookup, rec.id, rec.content_hash), { ok: true, known: true, created_at: CREATED }));
  check("6 public verify: an id without its hash (or a hash without its id) is refused (400)",
    publicVerify(lookup, rec.id, undefined).http === 400 && publicVerify(lookup, undefined, rec.content_hash).http === 400);
  check("6 public verify: a wrong hash is 'not known', with no content", eq(publicVerify(lookup, rec.id, "sha256:" + "0".repeat(64)), { ok: true, known: false, created_at: null }));
}
const RR = await optional("6 report render", "worker/lib/report-render.js", "#900");
if (RR) {
  const csv = RR.renderReport(rec, "csv");
  check("6 render (#900): every format agrees with the record field by field", RR.formatParity(rec).agree, RR.formatParity(rec).mismatches);
  check("6 render (#900): the stored CSV artifact matches its regeneration", csv.ok && RR.verifyArtifact(rec, "csv", csv.body).matches);
  const bad = csv.body.replace(VALUED_A, "4150");
  check("6 render (#900): an altered artifact → matches:false", bad !== csv.body && !RR.verifyArtifact(rec, "csv", bad).matches);
}

/* ========================================================================= */
/* 7. Saved view (#233)                                                      */
/* ========================================================================= */
{
  const sb = { window: {}, URLSearchParams };
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "assets/js/view-state.js"), "utf8"), sb);
  const V_ = sb.window.DefiViewState;
  const a = V_.canonical("portfolio_exposure", { id: PORTFOLIO, scenario: "peg_loss", asset_id: S, discount: "0.05" });
  const b = V_.canonical("portfolio_exposure", { discount: "0.05", asset_id: S, scenario: "peg_loss", id: PORTFOLIO, view: "vw_walk" });
  check("7 saved view: equal filters in a different order serialise the same (portfolio screen, step-2 stablecoin)",
    a.string === b.string && a.string === `id=${PORTFOLIO}&scenario=peg_loss&asset_id=${S}&discount=0.05` && V_.equal("portfolio_exposure", { id: PORTFOLIO, scenario: "peg_loss", asset_id: S, discount: "0.05" }, { discount: "0.05", id: PORTFOLIO, asset_id: S, scenario: "peg_loss" }), [a.string, b.string]);
  const ia = V_.canonical("index", { band: "high", class: "stablecoin", as_of: "2026-11-02" }), ib = V_.canonical("index", { as_of: "2026-11-02", class: "stablecoin", band: "high" });
  check("7 saved view: the research index too (reordered filters → one string)", ia.string === ib.string, [ia.string, ib.string]);
  const pinned = V_.open("index", { params: { band: "high" }, pin_mode: "pinned", pinned_as_of: "2026-11-02", params_schema_version: 2 });
  const live = V_.open("index", { params: { band: "high", as_of: "2026-11-02" }, pin_mode: "live", params_schema_version: 2 });
  check("7 saved view: pinned carries its as_of; live never does", pinned.href === "/research/?as_of=2026-11-02&band=high" && live.href === "/research/?band=high", [pinned.href, live.href]);
  const pp = V_.open("portfolio_exposure", { params: { id: PORTFOLIO }, pin_mode: "pinned", pinned_as_of: "2026-11-02" });
  check("7 saved view: the portfolio screen has no snapshot to pin, so a pinned view opens live and says so",
    pp.href === `/research/portfolio/?id=${PORTFOLIO}` && pp.notes.some((n) => /no snapshot to pin/.test(n)), pp);
  const cq = V_.open("concentration", { params: { id: PORTFOLIO, by: "issuer" }, pin_mode: "live" });
  if (cq.href === null) gap("7 saved view", "#233 concentration and incident_queue views have proposed schemas only (screen not built; open() gives href null)");
}

/* ========================================================================= */
/* 8. Research review queue (#235)                                           */
/* ========================================================================= */
{
  const NOW = Z("2026-11-03T14:00:00Z");
  const evidence = [{ id: "ev_walk_reserve_attestation", subject_id: S, review_by: NOW - DAY, status: "current" }];
  const overrides = [{ id: "ov_walk_s1", subject_id: S, active: true, expires_at: NOW + 3 * DAY }];
  let q = [];
  for (const r of [...evidenceDueRequests(evidence, NOW), ...overrideExpiryRequests(overrides, NOW)]) q.push(createItem(q, r, NOW).item);
  check("8 review queue: the stablecoin's evidence past review-by and its override near expiry each create an item",
    eq(q.map((i) => [i.type, i.subject_id, i.state]), [["evidence_review_due", S, "open"], ["override_expiring", S, "open"]]), q);
  const before = q.length;
  for (const r of [...evidenceDueRequests(evidence, NOW + DAY), ...overrideExpiryRequests(overrides, NOW + DAY)]) {
    const c = createItem(q, r, NOW + DAY); if (c.created) q.push(c.item);
  }
  check("8 review queue: the next run for the same causes creates no second open item", q.length === before);
  const authorize = (role) => role === "researcher";
  const rctx = (v) => ({ actor: { user_id: "u_researcher", role: "researcher" }, now: NOW, if_match: v, authorize, writeAudit: () => {} });
  const noLink = transition(q[0], { type: "resolve" }, rctx(1));
  check("8 review queue: resolving without a link to the resolving record is refused (422)", noLink.http === 422 && noLink.error === "resolution_link_required", noLink);
  const ok = transition(q[0], { type: "resolve", resolved_by: { kind: "evidence", id: "ev_walk_reserve_attestation_2" } }, rctx(1));
  check("8 review queue: resolved with the link", ok.ok && ok.item.state === RQ_STATE.RESOLVED && ok.item.resolution.id === "ev_walk_reserve_attestation_2", ok);
}

/* ========================================================================= */
/* 9. Scenario wording guard (#231 #509 #515 #517 #518 #519 #520 #521 #522)  */
/* ========================================================================= */
// Every output below is run on the step-2 legs or on the same assets. The
// guard removes only a module's own published negation sentence (the
// SCENARIO_DISCLAIMER, and the propagation / dependency-view copy constants
// when present) before searching.
const BANNED = /forecast|predict|expected[ _]loss|probabilit|\d+(\.\d+)?\s*%\s*(chance|probability)/i;
const outputs = [];                       // [label, object, { run: bool }]
const keep = (label, r, kind = "run") => { outputs.push([label, r, kind]); return r; };
const SREQ = (template_id, parameters, extra = {}) => ({ template_id, template_version: 1, subject: { type: "portfolio", id: PORTFOLIO }, as_of: "2026-11-02T15:00:00Z", parameters, ...extra });
const FEED = "feed:walk-synv-usd";
const LOAN = { position_id: "pos_walk_loan", path: [V], underlying_id: V, direct: true, value: "1000", status: "observed",
  oracle_feeds: [FEED], lending: { collateral_value: "1000", debt_value: "600", liquidation_threshold: "0.8" } };
// The import contract has no lending fields, so the one lending leg the oracle
// template needs is added here, beside the step-2 legs.
const SIN = { snapshot_ids: ["snap_px_a"], registry_version: REGISTRY_VERSION, legs: lt.legs,
  evidence: { depth: { [S]: { value: "1000", as_of: "2026-11-02T00:00:00Z", source: "fixture depth" } } } };
{
  const runs = [
    runScenario(SREQ("peg_loss", { asset_id: S }), SIN),
    runScenario(SREQ("liquidity_withdrawal", { asset_id: S }), SIN),
    runScenario(SREQ("oracle_interruption", { feed_id: FEED }), { ...SIN, legs: [...lt.legs, LOAN] }),
  ];
  check("9 #231: every scenario template runs on the step-2 legs", runs.length === TEMPLATES.filter((t) => t.status === "active").length && runs.every((r) => r.ok), runs.map((r) => r.error));
  runs.forEach((r, i) => r.ok && keep(`scenarios:${TEMPLATES[i].id}`, r.run));
  const peg = runs[0].run;
  check("9 #231: peg loss on the look-through counts each path to the stablecoin once, the unpriced leg excluded",
    peg.results.find((x) => x.metric === "affected_exposure").value === D.sum([HIGH_PRECISION, "500", "300"]), peg.results);

  // #519 shocks on a #517 dependency view of the same assets.
  const T0 = Z("2026-11-01T00:00:00Z");
  const prov = { source_ref: "src:walk-edges", observed_at: T0, recorded_at: T0 + 1, recorded_by: "steward:fixture", evidence_locator: "fixture://walk/edges" };
  let n = 0;
  const dep = (kind, from_id, to_id, extra = {}) => ({ id: ++n, kind, from_id, to_id, state: "current", valid_from: T0, valid_to: null, basis: "source_declared", ...prov, ...extra });
  const rel = (kind, from_id, to_id) => ({ id: 500 + ++n, kind, from_id, to_id, ratio: null, state: "current", valid_from: T0, valid_to: null, ...prov });
  const VIEW = graphAsOf({
    relationships: [rel("bridged_from", SB, S), rel("wraps", W, S), rel("issued_by", S, ISSUER), rel("issued_by", T, ISSUER)],
    dependencies: [dep("depends_on", SB, BRIDGE, { dependency_type: "bridge", exposure: { amount: "300", unit: "USD", source_ref: "src:walk", as_of: T0 } }), dep("priced_by", V, "dep_fd1")],
  }, T0 + 1000).view;
  const META = { [S]: { class: "stablecoin", pegged: true }, [SB]: { class: "stablecoin", pegged: true }, [W]: { class: "stablecoin", pegged: true },
    [T]: { class: "tokenized_fund", pegged: false }, [V]: { class: "volatile", pegged: false }, [ZA]: { class: "volatile", pegged: false } };
  const SHIN = { ...SIN, dependency_view: VIEW, asset_meta: META };
  const shocks = [
    runShockScenario(SREQ("bridge_failure", { bridge_id: BRIDGE, mode: "markdown", markdown: "0.5" }), SHIN),
    runShockScenario(SREQ("price_shock", { direction: "down", magnitude: "0.3", classes: ["volatile"] }), SHIN),
    runComposite({ subject: { type: "portfolio", id: PORTFOLIO }, as_of: "2026-11-02T15:00:00Z", shocks: [
      { template_id: "bridge_failure", template_version: 1, parameters: { bridge_id: BRIDGE, mode: "markdown", markdown: "0.5" } },
      { template_id: "price_shock", template_version: 1, parameters: { direction: "down", magnitude: "0.3", classes: ["volatile"] } },
    ] }, SHIN),
  ];
  check("9 #519: bridge failure, price shock and their composite run on the step-2 legs", shocks.every((r) => r.ok), shocks.map((r) => r.error ?? r.reason));
  shocks.forEach((r, i) => r.ok && keep(`scenario-shocks:${["bridge_failure", "price_shock", "composite"][i]}`, r.run));
  if (shocks[0].ok) check("9 #519: the bridge failure marks down only the bridged copy (300 × 0.5)", shocks[0].run.results.find((x) => x.metric === "value_change").value === "-150", shocks[0].run.results);
  const bs = breachSearch(SREQ("price_shock", { direction: "down", magnitude: "0.3", classes: ["volatile"] }), SHIN,
    { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-500", tolerance: "0.001" });
  check("9 #519: breach search runs", bs.ok, bs);
  if (bs.ok) keep("scenario-shocks:breach_search", bs.search, "search");

  // #515 redemption run for the stablecoin's issuer.
  const ladder = assessLadder([{ source: "issuer report", reported_reserves: { amount: "1000", evidence: { id: "ev_walk_rr", source_document: "synthetic attestation", as_of: "2026-10-20T00:00:00Z", attestor: "synthetic attestor" } },
    tiers: [["t0_same_day", "400"], ["t1_week", "600"]].map(([tier, amount], i) => ({ tier, amount, evidence: { id: `ev_walk_t${i}`, source_document: "synthetic attestation", as_of: "2026-10-20T00:00:00Z", attestor: "synthetic attestor" } })) }],
    { as_of: "2026-11-02T00:00:00Z", max_age_days: 90 });
  const red = runRedemption({ subject: { id: S, peer_group: "fiat_backed" }, as_of: "2026-11-02T00:00:00Z", supply: "1000", parameters: { demand_fraction: "0.1", horizon_periods: "3" } }, ladder);
  check("9 #515: the redemption run on the stablecoin's ladder completes", ladder.state === "assessed" && /^complete/.test(red.state), [ladder.state, red.state, red.reason]);
  keep("reserve-ladder:redemption_run", red);

  // #520 propagation from the bridge over the same view.
  const prop = propagate(VIEW, { node: BRIDGE, stress: "0.8" }, { "depends_on:bridge": { transmission: "1", threshold: "0.1", delay: 0, feedback: false, requires_exposure: true, source: "fixture assumption" } });
  check("9 #520: propagation from the bridge reaches the bridged copy only", prop.ok && prop.result.vector.subjects_reached === 1 && prop.result.subjects[0].node === SB, prop);
  if (prop.ok) keep("stress-propagation", prop.result, "other");

  // #521 oracle profile of the volatile asset's feed.
  const AS = T0 + 10 * DAY;
  const oObs = [["source_count", 5], ["aggregation_method", "median"], ["update_rule", { heartbeat_s: 3600, deviation_bps: 50 }], ["fallback", null],
    ["circuit_breaker", { min_answer: "0.5", max_answer: "2" }], ["sequencer_dependence", false], ["config_authority", { holder: "multisig", delay_s: 0 }]]
    .map(([key, value]) => ({ feed: "dep_fd1", key, value, as_of: T0, source: "src:walk-reads", evidence_id: `ev_walk_${key}` }));
  const op = oracleProfile({ consumer_id: V, observations: oObs, updates: { dep_fd1: [{ at: AS - 600_000 }] } }, { as_of: AS, view: VIEW });
  check("9 #521: the oracle profile reads the volatile asset's feed from the view", op.ok && op.profile.feeds[0]?.feed === "dep_fd1", op);
  if (op.ok) keep("dependency-profiles:oracle", op.profile, "other");

  // #522 portfolio measures on the peg run and the step-2 look-through.
  const contrib = scenarioContributions(peg);
  const marg = marginalConcentration(lt, "issuer", pos(T), GRAPH);
  const exit = exitCapacity(lt.legs, { [S]: { usd_per_period: "1000", period: "1 day", source: "fixture", as_of: "2026-11-02T00:00:00Z" } }, { participation: "0.1" });
  check("9 #522: contributions reconcile to the peg run; marginal issuer HHI and exit capacity compute",
    contrib.status === "computed" && marg.status === "computed" && ["computed", "partial"].includes(exit.status), [contrib.status, marg.status, exit.status]);
  keep("portfolio-measures:contributions", contrib, "other"); keep("portfolio-measures:marginal", marg, "other"); keep("portfolio-measures:exit", exit, "other");

  // #518 dependency view (PR #700).
  var DV = await optional("9 dependency queries", "worker/lib/dependency-view.js", "#700");
  if (DV) {
    const known = new Set([S, W, SB, T, V, ISSUER, BRIDGE, "dep_fd1"]);
    const sd = DV.subjectDependencies(VIEW, SB, { known, now: T0 + 1000 });
    const sh = DV.sharedDependencies(VIEW, [S, T]);
    check("9 #518: the bridged copy's dependencies include its bridge and canonical form; S and T share the issuer",
      JSON.stringify(sd).includes(BRIDGE) && JSON.stringify(sd).includes(S) && JSON.stringify(sh).includes(ISSUER), { sd: sd.edges?.map((e) => e.key), sh });
    keep("dependency-view:subject", sd, "other"); keep("dependency-view:shared", sh, "other");
  }

  // #509 liquidation / bad-debt simulation.
  const libs = fs.readdirSync(path.join(ROOT, "worker/lib"));
  const liq = libs.filter((f) => /liquidat|bad-debt|cascade/.test(f));
  if (!liq.length) gap("9 #509", "no liquidation or bad-debt simulation module in worker/lib (spec referenced by open PR #704); not covered by the wording guard");

  // The guard.
  const negations = [SCENARIO_DISCLAIMER, RESULT_NOTE, ...(DV ? Object.values(DV.COPY) : [])].sort((a, b) => b.length - a.length);
  const strip = (s) => negations.reduce((t, x) => t.split(x).join(""), s);
  check("9 wording: the guard is live (an unstripped run with its disclaimer does match)", BANNED.test(JSON.stringify(outputs[0][1])));
  const offenders = outputs.filter(([, o]) => BANNED.test(strip(JSON.stringify(o)))).map(([l, o]) => [l, strip(JSON.stringify(o)).match(BANNED)[0]]);
  check(`9 wording: none of ${outputs.length} outputs says forecast, prediction, expected loss or a probability outside its disclaimer`,
    outputs.length >= 12 && offenders.length === 0, offenders);
  const scenarioRuns = outputs.filter(([, , k]) => k === "run");
  const missing = scenarioRuns.filter(([, r]) => !((r.horizon || (r.assumptions || []).some((a) => /horizon/.test(a.key))) &&
    Array.isArray(r.assumptions) && r.assumptions.length && Array.isArray(r.not_modelled) && r.not_modelled.length && r.disclaimer === SCENARIO_DISCLAIMER)).map(([l]) => l);
  check(`9 scenario runs (${scenarioRuns.length}): each carries a horizon, assumptions, not_modelled and the scenario disclaimer`, missing.length === 0, missing);
  const searches = outputs.filter(([, , k]) => k === "search");
  check("9 breach search carries the scenario disclaimer", searches.every(([, s]) => s.disclaimer === SCENARIO_DISCLAIMER), searches.map(([, s]) => s.disclaimer));
}

console.log(`\n${passed}/${passed + failed} passed, ${gaps} gap(s)`);
suiteResult(passed, failed);
if (failed) process.exitCode = 1;
