// Market-data residual checks across #153–#172 and #512 (S03, 2026-12-16).
//
// Each probe here covers a check that no existing suite pinned on its own.
// The checks that existing suites already pin are mapped in
// docs/handoffs/2026-12-16/market-data-verification-S03.md, which names
// the suite and check for each one.
// Deterministic fixtures only: synthetic ids and amounts, fixed clocks, the
// real migrations on the node:sqlite D1 shim, and no network or live feed.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { circulatingCapUsd, roundHalfEven, formatFixed, OUTPUT_SCALE, CAP_STATUS } from "../worker/lib/cap-math.js";
import { buildSnapshot, explainRankChanges, diffSnapshots, persistSnapshot, restateSnapshot, loadSnapshot } from "../worker/lib/rank-snapshot.js";
import { applyBatch, reconcileReorg, canonical, OBS_STATE } from "../worker/lib/ingest-contract.js";
import { d1ObservationStore } from "../worker/lib/observation-store-d1.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const db = () => new D1(path.join(root, "migrations"));

// ── 1, 2, 15. Schema: provider, separate times, FX pair ───────────────────────
{
  const d = db();
  const cols = (t) => Object.fromEntries(d.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => [c.name, c]));
  const OBS = ["price_observations", "supply_observations", "fx_observations", "tvl_observations"];
  const bad1 = OBS.filter((t) => !cols(t).source_id || cols(t).source_id.notnull !== 1);
  check("1: every market observation table requires a provider (source_id NOT NULL)", bad1.length === 0, bad1);
  const staging = cols("ingest_staging");
  check("1: the ingestion staging table requires a provider too", staging.source_id && staging.source_id.notnull === 1);
  const bad2 = OBS.filter((t) => { const c = cols(t); return !(c.observed_at?.notnull === 1 && c.ingested_at?.notnull === 1); });
  check("2: observation time and fetch time are two required columns in every observation table", bad2.length === 0, bad2);
  const fx = cols("fx_observations");
  check("15: an FX observation stores its base and quote currencies, both required", fx.base?.notnull === 1 && fx.quote?.notnull === 1);
  const ins = (base, quote) => {
    try {
      d.db.prepare(`INSERT INTO fx_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, status, base, quote, rate, fx_date)
        VALUES (?, 'fx_pair', ?, 1, 2, 0, 'fixture-fx', 'fixture:fx', 'observed', ?, ?, '1.08', '2026-11-01')`).run(`fx-${base}-${quote}`, `${base}/${quote}`, base, quote);
      return true;
    } catch { return false; }
  };
  check("15: a pair whose subject does not name base/quote, or with base = quote, is refused",
    ins("EUR", "USD") === true && ins("USD", "USD") === false
    && (() => { try { d.db.prepare(`INSERT INTO fx_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, status, base, quote, rate, fx_date) VALUES ('fx-x', 'fx_pair', 'USD/EUR', 1, 2, 0, 's', 'l', 'observed', 'EUR', 'USD', '1', '2026-11-01')`).run(); return false; } catch { return true; } })());
  const row = d.db.prepare("SELECT base, quote FROM fx_observations WHERE obs_id = 'fx-EUR-USD'").get();
  check("15: the stored row reads back with its base and quote", row && row.base === "EUR" && row.quote === "USD", row);
}

// ── 17. Capitalization uses the unrounded quantity ───────────────────────────
// Reference arithmetic independent of cap-math: BigInt over scaled integers.
const pow10 = (n) => 10n ** BigInt(n);
const scaled = (s) => { const [i, f = ""] = s.split("."); return { int: BigInt(i + f), scale: f.length }; };
{
  // 1.234567890123456789 tokens (18 decimals) × 3.3333333
  const supply = { base: "1234567890123456789", decimals: 18 };
  const price = { amount: "3.3333333", currency: "USD" };
  const r = circulatingCapUsd(supply, price);
  const p = scaled(price.amount);
  const exactInt = BigInt(supply.base) * p.int, exactScale = 18 + p.scale;
  check("17: the exact product uses every one of the 18 quantity decimals",
    r.status === CAP_STATUS.computed && r.exact === formatFixed(exactInt, exactScale).replace(/0+$/, "").replace(/\.$/, ""), { exact: r.exact });
  check("17: the published value rounds that exact product once",
    r.value === formatFixed(roundHalfEven(exactInt, exactScale, OUTPUT_SCALE), OUTPUT_SCALE), r.value);
  // Rounding the quantity to the published precision first gives another figure:
  const preRounded = roundHalfEven(BigInt(supply.base), 18, OUTPUT_SCALE) * p.int;
  const viaRounded = formatFixed(roundHalfEven(preRounded, OUTPUT_SCALE + p.scale, OUTPUT_SCALE), OUTPUT_SCALE);
  check("17: a quantity rounded first would publish a different value (the probe can tell them apart)", viaRounded !== r.value, { viaRounded, value: r.value });
  // Raw base units at 36 decimals: no loss in the quantity either.
  const big = circulatingCapUsd({ base: "1" + "0".repeat(35) + "7", decimals: 36 }, { amount: "1", currency: "USD" });
  check("17: a quantity's last base unit at 36 decimals survives into the exact cap", big.exact === "1.000000000000000000000000000000000007", big.exact);
}

// ── 18. FX conversion precision is separate from display rounding ────────────
{
  const supply = { base: "1000000000000000000001", decimals: 18 };   // 1000.000000000000000001
  const price = { amount: "1.123456789", currency: "EUR" };
  const fx = { base: "EUR", quote: "USD", rate: "1.0876543219", date: "2026-11-01", kind: "fiat" };
  const r = circulatingCapUsd(supply, price, fx);
  const p = scaled(price.amount), f = scaled(fx.rate);
  const exactInt = BigInt(supply.base) * p.int * f.int, exactScale = 18 + p.scale + f.scale;
  const exactStr = formatFixed(exactInt, exactScale).replace(/0+$/, "").replace(/\.$/, "");
  check("18: conversion is exact: supply × price × rate carries every decimal of the rate (no intermediate rounding)", r.exact === exactStr, { got: r.exact, want: exactStr });
  check("18: display rounding happens once, at the end, half-even to 6 places", r.value === formatFixed(roundHalfEven(exactInt, exactScale, OUTPUT_SCALE), OUTPUT_SCALE) && r.rounding === "half-even" && r.scale === 6, r.value);
  // Converting the price to USD at 6 places first, then multiplying, differs:
  const usdPrice6 = roundHalfEven(p.int * f.int, p.scale + f.scale, OUTPUT_SCALE);
  const early = formatFixed(roundHalfEven(BigInt(supply.base) * usdPrice6, 18 + OUTPUT_SCALE, OUTPUT_SCALE), OUTPUT_SCALE);
  check("18: rounding the converted price before multiplying would publish another value (the two stages are distinguishable)", early !== r.value, { early, value: r.value });
  // Half-even tie at the display step, separate from conversion: 0.0000005 → 0.000000, 0.0000015 → 0.000002.
  const tie = (amt) => circulatingCapUsd({ base: "1", decimals: 0 }, { amount: "1", currency: "EUR" }, { ...fx, rate: amt }).value;
  check("18: the display step alone decides ties (half-even), whatever the conversion carried", tie("0.0000005") === "0.000000" && tie("0.0000015") === "0.000002", [tie("0.0000005"), tie("0.0000015")]);
  check("18: the FX used is reported with the cap (pair, rate and date)", r.fx && r.fx.base === "EUR" && r.fx.quote === "USD" && r.fx.rate === fx.rate && r.fx.date === fx.date, r.fx);
}

// ── 31. Rank changes trace to price, supply or eligibility ───────────────────
const AT = "2026-12-01T00:00:00.000Z", OBS_AT = "2026-11-30T23:00:00.000Z";
const id = (n) => "ast_" + String(n).padStart(26, "0");
const POL = { inclusion: "incl-fixture", source: "src-fixture", netting: "net-fixture" };
const member = (n, whole, usd, { sup = `s${n}`, pr = `p${n}`, decision = "eligible", reason } = {}) => ({
  subject_type: "asset", subject_id: id(n), decision, ...(reason ? { reason } : {}),
  supply: { base: whole + "0".repeat(18), decimals: 18, observed_at: OBS_AT },
  price: { amount: usd, currency: "USD", observed_at: OBS_AT },
  inputs: { supply_obs_id: `obs-${sup}`, price_obs_id: `obs-${pr}` },
});
const snap = (members, extra = {}) => buildSnapshot({ cohort_id: "fixture-verify", snapshot_at: AT, max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members, ...extra });
{
  // Caps: 1 → 9000, 2 → 8000, 3 → 7000, 4 → 6000, 5 → 5000, 6 → 4000.
  const before = await snap([member(1, "9000", "1"), member(2, "8000", "1"), member(3, "7000", "1"), member(4, "6000", "1"), member(5, "5000", "1"), member(6, "4000", "1")]);
  const after = await snap([
    member(1, "9000", "1"),
    member(2, "8000", "0.5", { pr: "p2b" }),             // price: 8000 → 4000
    member(3, "7000", "1"),
    member(4, "9500", "1", { sup: "s4b" }),              // supply: 6000 → 9500
    member(5, "5000", "1", { decision: "excluded", reason: "duplicate-representation" }), // eligibility
    member(6, "4000", "1"),
  ]);
  const ex = explainRankChanges(before, after);
  const of = (n) => ex.changes.find((c) => c.subject === "asset:" + id(n));
  check("31: a price change is attributed to price", of(2) && of(2).causes.join() === "price" && of(2).rank_before === 2 && of(2).rank_after === 4, of(2));
  check("31: an exact tie it lands on (4000 = 4000) is ordered by subject id", after.rows.find((r) => r.subject_id === id(6)).rank === 5);
  check("31: a supply change is attributed to supply", of(4) && of(4).causes.join() === "supply" && of(4).rank_before === 4 && of(4).rank_after === 1, of(4));
  check("31: leaving the ranking is attributed to eligibility", of(5) && of(5).causes.join() === "eligibility" && of(5).rank_after === null, of(5));
  check("31: a subject whose own inputs did not change is 'displaced', naming who crossed it", of(1) && of(1).causes.join() === "displaced" && of(1).by.includes("asset:" + id(4)) && of(6).causes.join() === "displaced", [of(1), of(6)]);
  check("31: every rank change is attributed; nothing is unattributed", ex.unattributed.length === 0 && ex.changes.every((c) => c.causes.length), ex);
  check("31: an unchanged subject at an unchanged rank is not listed", !of(3) || of(3).rank_before !== of(3).rank_after, of(3));
  // A cap that moved with no input change cannot pass as traced.
  const forged = { header: after.header, rows: after.rows.map((r) => (r.subject_id === id(3) ? { ...r, cap_value: "7001.000000" } : r)) };
  const fx2 = explainRankChanges(after, forged);
  check("31: a cap change with no changed input is reported unattributed", fx2.unattributed.includes("asset:" + id(3)), fx2);
  const pol = await snap([member(1, "9000", "1"), member(2, "8000", "1")], { policies: { ...POL, source: "src-fixture-2" } });
  const base2 = await snap([member(1, "9000", "1"), member(2, "8000", "1")]);
  check("31: a policy version change is named in the explanation", explainRankChanges(base2, pol).policy.includes("source_policy_version"));
  check("31: explanation and diff agree on which subjects changed",
    (() => { const d = diffSnapshots(before, after).rows.map((r) => r.subject).sort(); return ex.changes.map((c) => c.subject).sort().every((s) => d.includes(s)); })());
}

// ── 49. #828: membership and rank stability across supply revisions ─────────
{
  const d = db();
  const universe = (rev) => [
    member(1, "9000", "1"), member(2, "8000", "1"), member(3, "7000", "1"),
    // Subject 4's supply is restated in revision 2: 6000 → 7500 (a new supply observation).
    rev === 2 ? member(4, "7500", "1", { sup: "s4-r2" }) : member(4, "6000", "1"),
    member(5, "5000", "1"), member(6, "100", "1"),
  ];
  const r1 = await snap(universe(1));
  const w1 = await persistSnapshot(d, r1, { now: "2026-12-01T00:05:00.000Z", reconcile: false });
  const r2 = await snap(universe(2));
  const w2 = await restateSnapshot(d, w1.snapshot_id, r2, { note: "fixture: supply revision for subject 4", now: "2026-12-02T00:00:00.000Z", reconcile: false });
  check("49: both revisions are stored, the second restating the first", w1.result === "applied" && w2.result === "applied", { w1, w2 });
  const s1 = await loadSnapshot(d, w1.snapshot_id), s2 = await loadSnapshot(d, w2.snapshot_id);
  const top = (s, n) => s.rows.filter((r) => r.rank !== null && r.rank <= n).map((r) => r.subject_id).sort();
  check("49: the stored revisions load and keep their own content hashes", s1 && s2 && s1.header.content_hash === r1.header.content_hash && s2.header.content_hash === r2.header.content_hash);
  const ex = explainRankChanges(s1, s2);
  const of = (n) => ex.changes.find((c) => c.subject === "asset:" + id(n));
  check("49: membership of the top 3 is comparable across the revision: subject 4 enters, subject 3 leaves",
    top(s1, 3).join() === [id(1), id(2), id(3)].join() && top(s2, 3).join() === [id(1), id(2), id(4)].join(), [top(s1, 3), top(s2, 3)]);
  check("49: the revised subject's move is attributed to supply", of(4) && of(4).causes.join() === "supply" && of(4).rank_before === 4 && of(4).rank_after === 3, of(4));
  check("49: the subject it passed is displaced, not changed", of(3) && of(3).causes.join() === "displaced" && of(3).cap_before === of(3).cap_after, of(3));
  check("49: every other subject keeps its rank and cap (stability outside the revision)",
    [1, 2, 5, 6].every((n) => !of(n)) && ex.unattributed.length === 0, ex.changes);
  check("49: the ranked universe size is the same in both revisions", s1.header.n_ranked === s2.header.n_ranked && s1.header.n_eligible === s2.header.n_eligible);
  // A supply revision that moves nobody across a boundary leaves membership and ranks unchanged.
  const small = await snap(universe(1).map((m) => (m.subject_id === id(6) ? member(6, "120", "1", { sup: "s6-r2" }) : m)));
  const exs = explainRankChanges(r1, small);
  check("49: a revision that crosses no neighbour changes the cap only; membership and every rank are stable",
    exs.changes.length === 1 && exs.changes[0].rank_before === exs.changes[0].rank_after && exs.changes[0].causes.join() === "supply" && top(small, 3).join() === top(s1, 3).join(), exs);
}

// ── 39. Finalized observations survive an unrelated backfill ─────────────────
{
  const d = db();
  const store = d1ObservationStore(d);
  const BASE = { licence_id: "synthetic-v1", raw_ref: null, status: "observed" };
  const tip = (n, hash) => ({ envelope: { ...BASE, evidence_type: "chain_state", sub_kind: "block_tip", source_id: "synthetic_rpc", subject_id: "eip155:1",
    dataset: "block_tip", unit: "block", chain_id: 1, block_number: n, block_hash: hash, finality: "finalized", observed_at: `2026-01-01T00:0${n}:00Z`, value: String(n), locator: "fixture:verify/tip" } });
  const price = (subject, at, v) => ({ envelope: { ...BASE, unit: "USD", evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed",
    subject_id: subject, dataset: "price_usd", observed_at: at, value: v, locator: "fixture:verify/backfill" } });
  const H = (c) => "0x" + c.repeat(64);
  await applyBatch(store, [tip(1, H("a")), tip(2, H("b")), tip(3, H("c"))], { run_id: "fwd-1", attempt_id: "f1", ingested_at: "2026-01-01T00:10:00Z" });
  const snapshotRows = async () => canonical((await store.scanAll((r) => r.envelope.dataset === "block_tip")).map((r) => ({ id: r.observation_id, state: r.state, hash: r.content_hash, rev: r.revision })).sort((a, b) => (a.id < b.id ? -1 : 1)));
  const finalizedBefore = await snapshotRows();
  // An unrelated backfill: another dataset and subject, two pages, one page replayed, one restated value.
  const bf = [price("synthetic-other", "2025-12-01T00:00:00Z", "1.00"), price("synthetic-other", "2025-12-02T00:00:00Z", "1.10")];
  const b1 = await applyBatch(store, bf, { run_id: "backfill-1", attempt_id: "bf1", ingested_at: "2026-01-02T00:00:00Z" });
  await applyBatch(store, bf, { run_id: "backfill-1", attempt_id: "bf2", ingested_at: "2026-01-02T00:01:00Z" });
  await applyBatch(store, [price("synthetic-other", "2025-12-02T00:00:00Z", "1.20")], { run_id: "backfill-1", attempt_id: "bf3", ingested_at: "2026-01-02T00:02:00Z" });
  check("39: the backfill wrote its own rows", b1.counts.new === 2, b1);
  check("39: finalized block observations are byte-identical after the backfill (ids, state, hash, revision)", (await snapshotRows()) === finalizedBefore);
  // A reorg reconciliation for another chain, run by the backfill, does not reach them either.
  const rec = await reconcileReorg(store, { chain_id: 10, canonical: { 2: H("f") }, from_block: 1, to_block: 3, run_id: "backfill-1" });
  check("39: a reconciliation on another chain orphans nothing here", rec.orphaned === 0 && (await snapshotRows()) === finalizedBefore, rec);
  const live = await store.scanAll((r) => r.envelope.dataset === "block_tip" && r.state === OBS_STATE.CURRENT);
  check("39: all three finalized observations are still current", live.length === 3);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
