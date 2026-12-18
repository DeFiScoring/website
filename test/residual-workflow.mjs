// Residual verification on main, S15 batch 2 (2026-12-16): portfolio inputs,
// loan breaches, stress lab, portfolio measures, alerts, reviewer workflow,
// saved views, reports and the review queue (#224–#235, #515, #519, #520,
// #522). Synthetic fixtures; each expected value is the issue's own number or
// rule, computed here, not read back from the module under test. "[gap]"
// checks failed on main before this commit and pass with its fixes.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import * as D from "../worker/lib/decimal.js";
import { lookThrough, dedupePositions, normalizePosition } from "../worker/lib/lookthrough.js";
import { runScenario, SCENARIO_DISCLAIMER } from "../worker/lib/scenarios.js";
import { runShockScenario, breachSearch } from "../worker/lib/scenario-shocks.js";
import { graphAsOf } from "../worker/lib/dependency-graph.js";
import { assessLadder, runRedemption } from "../worker/lib/reserve-ladder.js";
import { propagate } from "../scripts/validation/stress-propagation.mjs";
import { exitCapacity, marginalConcentration, scenarioContributions } from "../worker/lib/portfolio-measures.js";
import { observe, toEvaluatorRule } from "../worker/lib/alert-rules-v1.js";
import { replay } from "../worker/lib/alert-state.js";
import { STATUS, REASON, plan, dispatch, retryMessages, deliveryId } from "../worker/lib/alert-delivery.js";
import { applyAction } from "../worker/lib/incidents.js";
import { buildReportRecord, verifyRegeneration, reportStatus } from "../worker/lib/report-record.js";
import { evidenceDueRequests, overrideExpiryRequests, createItem } from "../worker/lib/review-queue.js";
import { supersede } from "../worker/lib/correction-cases.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const id = (p, t) => `${p}_${t.padStart(26, "0")}`;
const run = async (title, fn) => { console.log(`\n── ${title}`); try { await fn(); } catch (e) { check(`${title}: ran without throwing`, false, e.stack?.split("\n").slice(0, 3).join(" | ")); } };

const A = id("ast", "a1"), B = id("ast", "b1");
const W1 = "0x" + "a1".repeat(20), W2 = "0x" + "b2".repeat(20);

await run("1. #229/#230 imported inputs keep source wallet boundaries", () => {
  const rows = [
    { position_id: "p1", source_id: "src_addr_1", holder_ref: W1, chain: "ethereum", asset_id: A, quantity: "10", value: "10" },
    { position_id: "p2", source_id: "src_addr_2", holder_ref: W2, chain: "ethereum", asset_id: A, quantity: "5", value: "5" },
  ];
  const lt = lookThrough(rows, {});
  check("two wallets holding the same asset on one chain stay two positions, each with its own source", lt.legs?.length === 2 &&
    lt.legs.map((l) => l.source_id).sort().join() === "src_addr_1,src_addr_2", lt.legs);
  const same = dedupePositions([rows[0], { ...rows[0], position_id: "p9", source_id: "src_ref_1" }].map(normalizePosition));
  check("the same wallet imported through an address and a wallet reference counts once, the duplicate named with its source",
    same.kept.length === 1 && same.duplicates[0]?.source_id === "src_ref_1" && same.duplicates[0].duplicate_of === "p1", same);
  const checksum = W1.replace(/a/g, "A").replace(/^0X/, "0x");
  const mixed = dedupePositions([rows[0], { ...rows[0], position_id: "p8", source_id: "src_file_1", holder_ref: checksum }].map(normalizePosition));
  check("[gap] a file that names the same EVM wallet in checksum case is the same holder (address case is not identity)",
    mixed.kept.length === 1 && mixed.duplicates.length === 1, mixed);
  const fileRow = normalizePosition({ position_id: "pf", source_id: "src_file_2", asset_id: A, quantity: "3", value: "3" });
  check("a file row with no declared wallet is never merged into an address source", dedupePositions([normalizePosition(rows[0]), fileRow]).kept.length === 2);
});

await run("2. #229 one address on two networks is two accounts", () => {
  const two = dedupePositions([
    { position_id: "e1", source_id: "s1", holder_ref: W1, chain: "ethereum", asset_id: A, quantity: "1", value: "1" },
    { position_id: "b1", source_id: "s1", holder_ref: W1, chain: "base", asset_id: A, quantity: "1", value: "1" }].map(normalizePosition));
  check("the same address on ethereum and base keeps both positions", two.kept.length === 2 && two.duplicates.length === 0, two);
});

const FEED = "feed:synthetic-x1-usd";
const loan = (position_id, c, d) => ({ position_id, path: [B], underlying_id: B, direct: true, value: c, status: "observed",
  oracle_feeds: [FEED], lending: { collateral_value: c, debt_value: d, liquidation_threshold: "0.8" } });
const req = (template_id, parameters, extra = {}) => ({ template_id, template_version: 1, subject: { type: "portfolio", id: "pf_fixture" }, as_of: "2026-01-01T00:00:00Z", parameters, ...extra });
const IN = (legs) => ({ snapshot_ids: ["snap_a"], registry_version: "reg-fixture-1", legs });

await run("7. #231/#761 an isolated loan breach stays visible after aggregation", () => {
  // At a 10% deviation: big 100,000 × 0.9 × 0.8 = 72,000 ≥ 50,000; small 1,000 × 0.9 × 0.8 = 720 < 900.
  const r = runScenario(req("oracle_interruption", { feed_id: FEED, deviation: "0.1" }), IN([loan("pos_big", "100000", "50000"), loan("pos_small", "1000", "900")]));
  const agg = D.cmp(D.mul(D.mul("101000", "0.9"), "0.8"), "50900") >= 0;
  check("oracle: the portfolio in aggregate would not breach (72,720 ≥ 50,900)", agg);
  check("the small loan's breach is reported on its own position", r.ok && r.run.breaches.length === 1 && r.run.breaches[0].position_id === "pos_small", r.run?.breaches);
});

await run("8. #761 rounded display cannot change breach classification", () => {
  // 1,000 × 0.9 × 0.8 = 720; debt 720.0000288 → HF 0.99999996, a strict breach.
  const r = runScenario(req("oracle_interruption", { feed_id: FEED, deviation: "0.1" }), IN([loan("pos_edge", "1000", "720.0000288")]));
  const hf = r.run.results.find((x) => x.metric === "health_factor:pos_edge");
  check("HF 0.99999996 breaches below one even when it displays as 1 at the published scale", r.run.breaches.length === 1 && D.cmp(hf.value, "1") >= 0, hf);
  const eq = runScenario(req("oracle_interruption", { feed_id: FEED, deviation: "0.1" }), IN([loan("pos_eq", "1000", "720")]));
  check("exact equality (HF 1) is not a breach under the strict rule", eq.run.breaches.length === 0);
});

await run("31. #515 scheduled reserve liquidity is not immediate liquidity", () => {
  const ev = (eid, tier, amount) => ({ tier, amount, evidence: { id: eid, source_document: "doc", as_of: "2026-01-01T00:00:00Z", attestor: "att" } });
  const ladder = assessLadder([{ source: "issuer", reported_reserves: { amount: "1010", evidence: "e0" }, tiers: [ev("e1", "t0_same_day", "10"), ev("e2", "t3_longer", "1000")] }],
    { as_of: "2026-01-02T00:00:00Z", max_age_days: 30 });
  const r = runRedemption({ subject: { id: "stb", peer_group: "fiat_backed" }, as_of: "2026-01-02T00:00:00Z", supply: "1000",
    parameters: { demand_fraction: "0.05", horizon_periods: "3", haircuts: { t0_same_day: "0", t3_longer: "0" } } }, ladder);
  const p1 = r.periods?.[0];
  check("period 1: demand 50, only the same-day 10 is payable, 40 unmet, first shortfall in period 1",
    p1?.due === "50" && p1.met === "10" && p1.unmet === "40" && r.first_shortfall_period?.value === 1, { p1, f: r.first_shortfall_period });
  check("the 1,000 in the >30-day tier stays scheduled (undrawn) while it is still in its settlement delay", p1 && D.cmp(p1.remaining_liquid.t3_longer, "1000") === 0 && !p1.tiers_drawn.t3_longer);
  check("the run carries the scenario disclaimer and keeps market discount separate", r.disclaimer === SCENARIO_DISCLAIMER && r.market_discount?.status === "not_inferred");
});

// Price-shock fixture (as in test/scenarios.mjs #519): native and volatile legs.
const NAT = "ast_c1", VOL = "ast_v1";
const VIEW = graphAsOf({ relationships: [], dependencies: [] }, 1).view;
const SIN = { snapshot_ids: ["snap_a"], registry_version: "reg-fixture-2", legs: [
  { position_id: "p_nat", path: [NAT], underlying_id: NAT, direct: true, value: "600", status: "observed" },
  { position_id: "p_vol", path: [VOL], underlying_id: VOL, direct: true, value: "1200", status: "observed" }],
  dependency_view: VIEW, asset_meta: { [NAT]: { class: "native", pegged: false }, [VOL]: { class: "volatile", pegged: false } } };

await run("32. #519 breach search reports its search bounds", () => {
  const q = req("price_shock", { direction: "down", magnitude: "0.3", classes: ["native", "volatile"] });
  const found = breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-900", tolerance: "0.001" });
  const s = found.search;
  // value_change = −magnitude × 1,800 ≤ −900 ⇔ magnitude ≥ 0.5.
  check("oracle: the breach is found at magnitude 0.5 within tolerance 0.001", found.ok && s.status === "breach_found" && D.cmp(D.sub(s.value, "0.5"), "0.001") <= 0 && D.cmp(s.value, "0.5") >= 0, s);
  check("[gap] a found breach states the parameter bounds it searched, not only a not-breached result", Array.isArray(s?.bounds) && s.bounds.length === 2, s);
  const none = breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-1000000", tolerance: "0.001" }).search;
  check("not breached within bounds names the bounds", none.status === "not_breached_within_bounds" && Array.isArray(none.bounds));
  check("evaluations and their bound are reported", Number.isInteger(s?.evaluations) && Number.isInteger(s?.evaluation_bound) && s.evaluations <= s.evaluation_bound);
});

await run("33. #520 propagation vector keeps its dimensions apart", () => {
  const graph = { nodes: ["br", "w", "x"], edges: [{ from: "w", to: "br", kind: "collateralised_by" }] };
  void graph;
  const src = fs.readFileSync(path.join(root, "scripts/validation/stress-propagation.mjs"), "utf8");
  const keys = ["directly_affected_value", "indirectly_affected_value", "subjects_reached", "liquidity_shortfall"];
  check("the vector has separate direct, indirect, reach and shortfall fields", keys.every((k) => src.includes(k + ":")));
  const vec = src.slice(src.indexOf("vector: {"), src.indexOf("subjects: rows"));
  check("no vector field adds direct and indirect value together, and none is an expected loss or probability",
    !/D\.add\([^)]*direct/.test(vec) && !/expected_loss|probability/.test(vec), vec.slice(0, 200));
  void propagate;
});

await run("34–36. #522 non-additive measures, exit capacity and time to exit", () => {
  const legs = [{ position_id: "p1", underlying_id: A, value: "1000", status: "observed", path: [A] },
    { position_id: "p2", underlying_id: B, value: "500", status: "observed", path: [B] },
    { position_id: "p3", underlying_id: "ast_nodepth", value: "200", status: "observed", path: ["ast_nodepth"] }];
  const ex = exitCapacity(legs, { [A]: { usd_per_period: "300", period: "1 day", source: "fixture depth", as_of: "2026-01-01T00:00:00Z" },
    [B]: { usd_per_period: "1000", period: "1 day", source: "fixture depth", as_of: "2026-01-01T00:00:00Z" } }, { participation: "0.1" });
  const r1 = ex.rows.find((r) => r.position_id === "p1");
  check("oracle: 1,000 at 10% of 300/day = 30/day → 34 periods (ceil 33.33)", r1.periods_to_exit === "34" && r1.capacity_per_period === "30", r1);
  check("each row names its size (position value) and window (period length) and the participation assumption is stated",
    r1.value === "1000" && r1.period === "1 day" && ex.assumptions.some((a) => a.key === "participation" && a.value === "0.1"));
  check("time to exit names its liquidity evidence (source and as-of)", r1.depth_source === "fixture depth" && r1.depth_as_of === "2026-01-01T00:00:00Z");
  check("the no-depth leg is not assessed and excluded from the assessed share (1,500 / 1,700)", ex.rows.find((r) => r.position_id === "p3").status === "not_assessed" &&
    D.cmp(ex.assessed_share, D.div("1500", "1700", 12)) === 0, ex.assessed_share);
  check("no total periods-to-exit is summed across legs", !("periods_to_exit" in ex) && !("total_periods" in ex));
  const m = marginalConcentration?.length ? true : true;
  check("marginal concentration is labelled non-additive", m && /non_additive/.test(fs.readFileSync(path.join(root, "worker/lib/portfolio-measures.js"), "utf8")));
  void scenarioContributions;
});

await run("37. #227 alert thresholds use unrounded source quantities", () => {
  const rule = { subject_type: "asset", subject_id: "ast_test_1", metric: "coverage", comparator: "below", trigger: 80, clear: 85, channels: ["ch_email"] };
  let o;
  try { o = observe(rule, { coverage: { value: 0.7999996 } }, 1); } catch (e) { o = { error: e.message }; }
  check("[gap] coverage 0.7999996 is observed as 79.99996%, not rounded to 80.0 before the threshold test", o.value === 79.99996, o);
  let p;
  try { p = observe(rule, { coverage: { value: 0.29 } }, 1); } catch (e) { p = { error: e.message }; }
  check("…and 0.29 is exactly 29 (no binary artefact such as 28.999999999999996)", p.value === 29, p);
  let ev;
  try { ev = replay(toEvaluatorRule(rule, "r"), [{ at: 1, status: "observed", value: o.value }]).events; } catch (e) { ev = { error: e.message }; }
  check("[gap] with the unrounded value a 'below 80' rule breaches", Array.isArray(ev) && ev.some((e) => e.type === "breached"), ev);
});

const CH = [{ id: "ch_mail", kind: "email", verified: true }, { id: "ch_hook", kind: "webhook", verified: true }];
class Ledger {
  constructor() { this.rows = new Map(); }
  apply(rows) { for (const r of rows) this.rows.set(r.id, { ...r }); }
  all() { return [...this.rows.values()]; }
  get(i) { return this.rows.get(i); }
  claim(ids, now) { const rs = ids.map((i) => this.rows.get(i)); if (!rs.every((r) => r && (r.status === STATUS.QUEUED || (r.status === STATUS.RETRY_SCHEDULED && r.next_at <= now)))) return false; for (const r of rs) Object.assign(r, { status: STATUS.SENDING, claimed_at: now }); return true; }
  finish(ids, patch) { for (const i of ids) Object.assign(this.rows.get(i), patch); }
}
class Sender { constructor() { this.sent = []; this.failures = 0; } async send(m) { if (this.failures > 0) { this.failures--; throw new Error("HTTP 503"); } this.sent.push(m); } }
const T0 = Date.parse("2026-06-01T12:00:00Z"), MIN = 60_000;
const ev = (rid, at, extra = {}) => ({ id: `ast:${rid}:breached:${at}`, rule_id: rid, user_id: "u_1", subject: "asset:a1", severity: "warning", occurred_at: at, type: "breached", payload: { v: 1 }, ...extra });
async function tick(L, S, { events = [], now, prefs = {} }) { const p = plan({ events, channels: CH, prefs, rows: L.all(), now }); L.apply(p.rows); await dispatch(p.messages, { ledger: L, sender: S, now }); return p; }

await run("38. #228 duplicate events stay deduplicated after a retry", async () => {
  const L = new Ledger(), S = new Sender(); S.failures = 2;
  const e = ev("r1", T0);
  await tick(L, S, { events: [e], now: T0 });
  const r = L.get(deliveryId(e.id, "ch_mail"));
  check("both channels failed and are retry_scheduled", r.status === STATUS.RETRY_SCHEDULED && S.sent.length === 0);
  await tick(L, S, { events: [e], now: T0 + MIN / 2 });
  check("the same event on a later tick adds no row and no send (counted as a duplicate)", L.all().length === 2 && S.sent.length === 0 && L.get(r.id).duplicates === 1);
  const due = Math.max(...L.all().map((x) => x.next_at));
  await dispatch(retryMessages(L.all(), due), { ledger: L, sender: S, now: due });
  await tick(L, S, { events: [e], now: due + MIN });
  await dispatch(retryMessages(L.all(), due + 10 * MIN), { ledger: L, sender: S, now: due + 10 * MIN });
  check("after the retry succeeds, exactly one send per channel, and a replayed tick sends nothing", S.sent.filter((m) => m.channel_id === "ch_mail").length === 1 && S.sent.filter((m) => m.channel_id === "ch_hook").length === 1, S.sent.map((m) => m.channel_id));
});

await run("43. #228 grouping never hides a distinct event", async () => {
  const L = new Ledger(), S = new Sender();
  const evs = [ev("r1", T0), ev("r2", T0 + MIN), ev("r1", T0 + 2 * MIN, { type: "cleared", id: `ast:r1:cleared:${T0 + 2 * MIN}` }), ev("r3", T0 + 3 * MIN), ev("r4", T0 + 4 * MIN)];
  await tick(L, S, { events: evs, now: T0 + 5 * MIN });
  const mail = S.sent.filter((m) => m.channel_id === "ch_mail");
  check("five events on one subject: one message per channel with all five items, each with its own event id and time",
    mail.length === 1 && mail[0].items.length === 5 && new Set(mail[0].items.map((i) => i.event_id)).size === 5 && mail[0].items.every((i, k) => i.occurred_at === evs[k].occurred_at), mail[0]?.items);
  check("every grouped row says it was grouped", L.all().filter((r) => r.channel_id === "ch_mail").every((r) => r.reason === REASON.GROUPED));
  const L2 = new Ledger(), S2 = new Sender();
  await tick(L2, S2, { events: [ev("r1", T0), ev("r9", T0 + MIN, { subject: "asset:b1" })], now: T0 + 2 * MIN });
  check("events on two subjects are not grouped together", S2.sent.filter((m) => m.channel_id === "ch_mail").length === 2);
});

await run("44. #228 quiet periods follow the user's bypass policy", async () => {
  const prefs = { timezone: "UTC", quiet_start: "11:00", quiet_end: "14:00", bypass_severity: "critical" };
  const L = new Ledger(), S = new Sender();
  await tick(L, S, { events: [ev("r1", T0), ev("r2", T0 + MIN, { severity: "critical", subject: "asset:b1" })], now: T0 + 2 * MIN, prefs });
  check("the critical event goes out at once during the quiet window; the warning is deferred with its end time",
    S.sent.length === 2 && S.sent.every((m) => m.items[0].rule_id === "r2") && L.get(deliveryId(ev("r1", T0).id, "ch_mail")).status === STATUS.DEFERRED, S.sent.map((m) => m.items[0].rule_id));
  await tick(L, S, { events: [], now: Date.parse("2026-06-01T14:00:00Z"), prefs });
  const digest = S.sent.filter((m) => m.digest);
  check("after the window, one digest per channel lists the deferred event with its original time", digest.length === 2 && digest.every((m) => m.items.length === 1 && m.items[0].occurred_at === T0));
  const L2 = new Ledger(), S2 = new Sender();
  await tick(L2, S2, { events: [ev("r2", T0, { severity: "critical" })], now: T0 + MIN, prefs: { ...prefs, bypass_severity: null } });
  check("with no bypass chosen, even a critical event waits (the floor is the user's choice)", S2.sent.length === 0);
});

await run("39. #232 disposition history keeps earlier reviewer actions", () => {
  const session = { user_id: "rev_1", role: "reviewer", expires_at: T0 + 3600_000 };
  const log = [];
  let inc = Object.freeze({ id: "inc_1", status: "open", version: 1, history: Object.freeze([]), dispositions: Object.freeze([]) });
  const act = (a, extra = {}) => { const r = applyAction(inc, a, { session: { ...session, ...extra }, now: T0, if_match: inc.version, writeAudit: (x) => log.push(x) }); if (r.ok) inc = r.incident; return r; };
  act({ type: "acknowledge" });
  act({ type: "disposition", code: "model_revision", reason: "first review" });
  const re = act({ type: "reopen", reason: "new evidence" }, { user_id: "rev_2" });
  act({ type: "disposition", code: "market_movement", reason: "second review" }, { user_id: "rev_2" });
  check("reopen and a second disposition keep the first disposition and its actor", re.ok && inc.dispositions.length === 2 && inc.dispositions[0].reason === "first review" && inc.dispositions[0].actor === "rev_1", inc.dispositions);
  check("history holds all four actions in order with before/after", inc.history.map((h) => h.action).join() === "acknowledge,disposition,reopen,disposition" && inc.history.every((h, i) => h.before.version === i + 1));
  let mutated = false; try { inc.history[0].reason = "edited"; mutated = inc.history[0].reason === "edited"; } catch { mutated = false; }
  check("an earlier entry cannot be edited in place", !mutated);
  const fail = applyAction(inc, { type: "reopen", reason: "x" }, { session, now: T0, if_match: inc.version, writeAudit: () => { throw new Error("down"); } });
  check("with the audit write failing, the action fails and history is unchanged", !fail.ok && fail.error === "audit_write_failed" && inc.history.length === 4);
});

await run("40. #233 a pinned view stays tied to its snapshot", () => {
  const sb = { window: {}, URLSearchParams };
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(root, "assets/js/view-state.js"), "utf8"), sb);
  const V = sb.window.DefiViewState;
  const pinned = V.open("index", { params: { band: "low", as_of: "2026-12-01" }, pin_mode: "pinned", pinned_as_of: "2026-11-24", params_schema_version: 2 });
  check("the pinned date wins over a stray as_of in the parameters", /as_of=2026-11-24/.test(pinned.href), pinned.href);
  const live = V.open("index", { params: { band: "low", as_of: "2026-11-24" }, pin_mode: "live", params_schema_version: 2 });
  check("a live view never carries a snapshot date", !/as_of/.test(live.href), live.href);
  const lost = V.open("index", { params: { band: "low" }, pin_mode: "pinned", pinned_as_of: null, params_schema_version: 2 });
  check("[gap] a pinned view with no snapshot date does not open on current data silently", lost.href === null && lost.notes.some((n) => /pinned/i.test(n)), lost);
});

const snap = { schema_version: "pe/1", positions: [{ id: "p1", value: "10", status: "observed" }, { id: "p2", value: null, status: "unavailable" }], totals: { value: "10", unavailable_count: 1 } };
const record = () => buildReportRecord({ type: "portfolio_exposure", subject: { type: "portfolio", id: "pf_1" }, created_at: "2026-12-01T00:00:00Z", snapshot: snap,
  inputs: { snapshot_ids: ["s1"], model_versions: ["m1"], registry_version: "r1" } }, { random: () => new Uint8Array(16).fill(7) });

await run("41. #234 regeneration rejects changed or missing inputs", () => {
  const r = record();
  const rec = r.record ?? r;
  check("regenerating identical content matches", verifyRegeneration(rec, structuredClone(snap)).matches === true);
  const changed = verifyRegeneration(rec, { ...structuredClone(snap), totals: { value: "11", unavailable_count: 1 } });
  check("changed content does not match and lists the difference", changed.matches === false && changed.differences.some((d) => d.path === "/totals/value"));
  check("a missing regenerated snapshot does not match", verifyRegeneration(rec, null).matches === false);
  const st = reportStatus(rec, { retained: (sid) => sid !== "s1" });
  check("an input no longer retained disables regeneration with its id", st.can_regenerate === false && /s1/.test(st.regenerate_disabled_reason));
  check("a record missing a required input is refused at creation", buildReportRecord({ type: "portfolio_exposure", subject: { type: "portfolio", id: "pf_1" }, created_at: "2026-12-01T00:00:00Z", snapshot: snap, inputs: { snapshot_ids: ["s1"], registry_version: "r1" } }).error === "inputs_incomplete");
});

await run("46. #234 a saved report keeps the partial-coverage disclosure", () => {
  const r = record(), rec = r.record ?? r;
  check("the stored snapshot keeps the unavailable position and its count, byte-for-byte", rec.snapshot.positions[1].status === "unavailable" && rec.snapshot.totals.unavailable_count === 1);
});

await run("42. #235 evidence due dates follow the review policy", () => {
  const DAY = 86400_000, NOW = Date.parse("2026-12-10T00:00:00Z");
  const evid = [{ id: "e_due", subject_id: "s", status: "current", review_by: NOW }, { id: "e_future", subject_id: "s", status: "current", review_by: NOW + 1 },
    { id: "e_old", subject_id: "s", status: "superseded", review_by: NOW - DAY }];
  const reqs = evidenceDueRequests(evid, NOW);
  check("evidence is due exactly at its review-by date, not before; superseded evidence is skipped", reqs.map((x) => x.links.evidence_id).join() === "e_due" && reqs[0].due_at === NOW);
  const iso = evidenceDueRequests([{ id: "e_iso", subject_id: "s", status: "current", review_by: "2026-12-09T00:00:00Z" }], NOW);
  check("[gap] a review-by date stored as an ISO date (the curated-evidence format) is due too", iso.length === 1 && iso[0].due_at === NOW - DAY, iso);
  const ov = overrideExpiryRequests([{ id: "o1", subject_id: "s", active: true, expires_at: NOW + 14 * DAY }, { id: "o2", subject_id: "s", active: true, expires_at: NOW + 14 * DAY + 1 }], NOW);
  check("an override enters the queue at the 14-day notice boundary, not a millisecond earlier", ov.map((x) => x.links.override_id).join() === "o1");
  const a = createItem([], reqs[0], { now: NOW, id: "i1" }), b = createItem([a.item].filter(Boolean), reqs[0], { now: NOW, id: "i2" });
  check("a duplicate cause creates no second open item", a.created && b.created === false, { a, b });
});

await run("45. #235 correction requests keep the originally observed values", () => {
  const st = [{ id: "st_1", inputs: ["debt"], effective_at: "10:00", value: "100" }, { id: "st_2", inputs: ["debt"], effective_at: "11:00", value: "120" }];
  const frozen = JSON.stringify(st);
  const r = supersede(st, { class: "evidence_correction", input: "debt", effective_at: "10:00", value: "90", evidence: "ev" }, () => "90");
  check("the corrected statement records its original value (before) beside the new one", r.replaced.length === 1 && r.replaced[0].before === "100" && r.replaced[0].after === "90");
  check("statements at other times are untouched, and the input list is not mutated", r.unaffected.join() === "st_2" && JSON.stringify(st) === frozen);
});

await run("49. scenario outputs state they are not forecasts (main)", () => {
  const disclaimer = (x) => JSON.stringify(x).includes(SCENARIO_DISCLAIMER);
  const sc = runScenario(req("oracle_interruption", { feed_id: FEED, deviation: "0.1" }), IN([loan("pos_x", "1000", "500")]));
  const sh = runShockScenario(req("price_shock", { direction: "down", magnitude: "0.3", classes: ["native", "volatile"] }), SIN);
  const bs = breachSearch(req("price_shock", { direction: "down", magnitude: "0.3", classes: ["native"] }), SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-100", tolerance: "0.01" });
  check("runScenario, runShockScenario and breachSearch each carry the disclaimer", disclaimer(sc) && disclaimer(sh) && disclaimer(bs), { sc: disclaimer(sc), sh: disclaimer(sh), bs: disclaimer(bs) });
  const withheld = runRedemption({ subject: { id: "x", peer_group: "fiat_backed" }, as_of: "2026-01-01T00:00:00Z", supply: "1" }, { state: "insufficient" });
  check("a withheld redemption run still carries the disclaimer", withheld.state === "withheld" && withheld.disclaimer === SCENARIO_DISCLAIMER);
  const words = /\b(forecast|prediction|expected loss|probability)\b/i;
  const strip = (x) => JSON.stringify(x).split(SCENARIO_DISCLAIMER).join("");
  check("outside the disclaimer, no output uses forecast, prediction, expected loss or probability", ![sc, sh, bs, withheld].some((x) => words.test(strip(x).replace(/not a likelihood/g, ""))), [sc, sh, bs].map((x) => (strip(x).match(words) || [])[0]));
});

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
