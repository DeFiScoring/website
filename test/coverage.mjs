/* Entity and cap-weighted coverage (#167). Standalone: `node test/coverage.mjs`.
 * Synthetic snapshots only. Per-chain legs are shaped like #164's
 * nettedSupply().legs, so the kernel takes netting output without copying it.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { computeCoverage, splitByChain, persistCoverage, coverageSeries, ALL_CHAINS, WORDING, COVERAGE_RULES_VERSION } from "../worker/lib/coverage.js";
import { buildSnapshot, persistSnapshot as persistChecked } from "../worker/lib/rank-snapshot.js";
// These fixtures publish snapshots built from declared inputs that are not
// stored as observations, so the publication precondition (#589: ranked rows
// reconcile with the stored observations they cite) is switched off here,
// explicitly. test/rank-snapshot.mjs section "publication reconciles" covers it.
const persistSnapshot = (db, b, o = {}) => persistChecked(db, b, { reconcile: false, ...o });
import { handleV1Coverage } from "../worker/handlers/v1/coverage.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";
import { parseDecimal } from "../worker/lib/cap-math.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIG = path.join(root, "migrations");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const iso = (t) => new Date(t).toISOString();
const T1 = Date.parse("2026-11-01T00:00:00Z"), DAY = 86400000;
const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
const E18 = "000000000000000000";
const pad = (n) => String(n).padStart(3, "0");
const sid = (n) => "ast_" + ("0".repeat(23) + pad(n)).slice(-26).replace(/[ilou]/g, "0");
const ETH = "eip155:1", ARB = "eip155:42161", SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

// 30 eligible: 25 ranked, 5 withheld (3 no supply, 2 stale); plus 2 excluded, 1 pending.
function cohort(t = T1) {
  const members = [];
  for (let i = 1; i <= 25; i++) members.push({ subject_type: "asset", subject_id: sid(i), decision: "eligible",
    price: { amount: String(i), currency: "USD", observed_at: iso(t) }, supply: { base: "1000" + E18, decimals: 18, observed_at: iso(t) }, inputs: null });
  for (let i = 26; i <= 28; i++) members.push({ subject_type: "asset", subject_id: sid(i), decision: "eligible",
    price: { amount: "1", currency: "USD", observed_at: iso(t) }, inputs: null });
  for (let i = 29; i <= 30; i++) members.push({ subject_type: "asset", subject_id: sid(i), decision: "eligible",
    price: { amount: "1", currency: "USD", observed_at: iso(t - 3 * DAY) }, supply: { base: "1" + E18, decimals: 18, observed_at: iso(t - 3 * DAY) }, inputs: null });
  members.push({ subject_type: "asset", subject_id: sid(31), decision: "excluded", reason: "spam-name", inputs: null });
  members.push({ subject_type: "asset", subject_id: sid(32), decision: "excluded", reason: "inclusion-policy", inputs: null });
  members.push({ subject_type: "asset", subject_id: sid(33), decision: "pending", inputs: null });
  return buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(t), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members });
}
// Asset 1 native on three chains; 2–25 on Ethereum only; one bridged leg that never counts.
function chainInputs() {
  const chains = new Map(), legs = new Map();
  for (let i = 1; i <= 33; i++) chains.set(sid(i), [ETH]);
  chains.set(sid(1), [ETH, ARB, SOL]);
  legs.set(sid(1), [
    { chain: ETH, leg: "native", counted: true, supply: { base: "500" + E18, decimals: 18 } },
    { chain: ARB, leg: "native", counted: true, supply: { base: "300" + E18, decimals: 18 } },
    { chain: SOL, leg: "native", counted: true, supply: { base: "200000000000", decimals: 9 } },
    { chain: ARB, leg: "bridged", counted: false, supply: { base: "900" + E18, decimals: 18 } },
  ]);
  for (let i = 2; i <= 25; i++) legs.set(sid(i), [{ chain: ETH, leg: "native", counted: true, supply: { base: "1000" + E18, decimals: 18 } }]);
  return { chains, legs };
}
const toRows = (built) => built.rows.map((r) => ({ ...r }));
const find = (res, chain, metric) => res.metrics.find((m) => m.chain === chain && m.metric === metric);

/* ---------------------------------------------------------------- kernel */
{
  const built = await cohort();
  const { chains, legs } = chainInputs();
  const ref = { total: "500000", source: "src:reference-fixture", as_of: iso(T1 - DAY), licence: "fixture-open", scope: "full" };
  const res = computeCoverage({ header: built.header, rows: toRows(built), chains, legs, references: { [ALL_CHAINS]: ref } });
  const e = find(res, ALL_CHAINS, "entity");
  check("entity coverage 25/30 with both numbers", e.status === "computed" && e.numerator === "25" && e.denominator === "30" && e.ratio === "0.833333", e);
  check("remainder by reason code sums to 5", Object.values(e.remainder).reduce((a, b) => a + b, 0) === 5 && e.remainder["withheld:no-attributable-supply"] === 3 && e.remainder["withheld:stale-input"] === 2, e.remainder);
  const c = find(res, ALL_CHAINS, "entity_catalogued");
  check("wider ratio against all catalogued (25/33)", c.numerator === "25" && c.denominator === "33" && c.remainder["excluded:spam-name"] === 1 && c.remainder["pending:inclusion-pending"] === 1, c);
  check("counts reconcile to the snapshot universe", Number(e.denominator) === built.header.n_eligible && Number(c.denominator) === built.header.n_catalogued);
  const cw = find(res, ALL_CHAINS, "cap_weighted");
  // sum of caps = 1000 * (1+...+25) = 325000
  check("cap-weighted names its reference and ratio", cw.status === "computed" && cw.numerator === "325000.000000" && cw.denominator === "500000.000000" && cw.ratio === "0.650000" && cw.reference_source === "src:reference-fixture" && cw.reference_as_of === ref.as_of, cw);
  check("per-chain caps sum exactly to the cohort cap", res.invariants.chain_sum_exact && res.invariants.chain_attributed_sum === res.invariants.cohort_cap_sum, res.invariants);
  check("per-chain cap rows exist for each chain", [ETH, ARB, SOL].every((ch) => find(res, ch, "cap_weighted")), res.metrics.map((m) => m.chain));
  const sumChains = [ETH, ARB, SOL].map((ch) => parseDecimal(find(res, ch, "cap_weighted").numerator).int).reduce((a, b) => a + b, 0n);
  check("chain numerators sum exactly to the cohort numerator", sumChains === parseDecimal(cw.numerator).int, String(sumChains));
  check("per-chain cap without its own reference is not-available, never 1", [ETH, ARB, SOL].every((ch) => find(res, ch, "cap_weighted").status === "not-available" && find(res, ch, "cap_weighted").ratio === null));
  check("entity coverage per chain (ARB: 1/1)", find(res, ARB, "entity").numerator === "1" && find(res, ARB, "entity").denominator === "1");
}

/* multichain split */
{
  const { legs } = chainInputs();
  const s = splitByChain("1000.000000", legs.get(sid(1)));
  const by = Object.fromEntries(s.shares.map((x) => [x.chain, x.value]));
  check("three native legs: 50/30/20 split, bridged leg ignored", by[ETH] === "500.000000" && by[ARB] === "300.000000" && by[SOL] === "200.000000", by);
  const odd = splitByChain("0.000010", [
    { chain: "a:1", leg: "native", counted: true, supply: { base: "1", decimals: 0 } },
    { chain: "b:1", leg: "native", counted: true, supply: { base: "1", decimals: 0 } },
    { chain: "c:1", leg: "native", counted: true, supply: { base: "1", decimals: 0 } }]);
  const tot = odd.shares.reduce((a, x) => a + parseDecimal(x.value).int, 0n);
  check("indivisible cap: largest remainder keeps the exact sum (10 micro over 3)", tot === 10n && odd.shares[0].value === "0.000004", odd.shares);
  check("no counted leg: not-attributable", splitByChain("5", [{ chain: ETH, leg: "bridged", counted: false, supply: { base: "1", decimals: 0 } }]).status === "not-attributable");
  let threw = false; try { splitByChain(5, []); } catch { threw = true; }
  check("a JavaScript number for a cap throws", threw);
}

/* references */
{
  const built = await cohort();
  const rows = toRows(built);
  const none = computeCoverage({ header: built.header, rows });
  check("no reference total: not-available with reason", find(none, ALL_CHAINS, "cap_weighted").status === "not-available" && find(none, ALL_CHAINS, "cap_weighted").reason === "no-reference-total" && find(none, ALL_CHAINS, "cap_weighted").ratio === null);
  const small = computeCoverage({ header: built.header, rows, references: { [ALL_CHAINS]: { total: "100000", source: "src:r", as_of: iso(T1) } } });
  const sm = find(small, ALL_CHAINS, "cap_weighted");
  check("reference smaller than the ranked sum: partial-reference, ratio not capped", sm.status === "partial-reference" && sm.ratio === "3.250000" && sm.reason === "ranked-sum-exceeds-reference", sm);
  const part = computeCoverage({ header: built.header, rows, references: { [ALL_CHAINS]: { total: "900000", source: "src:r", as_of: iso(T1), scope: "partial" } } });
  check("stated partial scope: partial-reference", find(part, ALL_CHAINS, "cap_weighted").status === "partial-reference");
  const stale = computeCoverage({ header: built.header, rows, references: { [ALL_CHAINS]: { total: "900000", source: "src:r", as_of: iso(T1 - 40 * DAY) } } }, { referenceBudgetSeconds: 30 * 86400 });
  check("reference older than budget: stale-reference", find(stale, ALL_CHAINS, "cap_weighted").status === "stale-reference");
  let threw = false; try { computeCoverage({ header: built.header, rows, references: { [ALL_CHAINS]: { total: "1" } } }); } catch { threw = true; }
  check("a reference without source and date is refused", threw);
  const zero = computeCoverage({ header: built.header, rows, references: { [ALL_CHAINS]: { total: "0", source: "src:r", as_of: iso(T1) } } });
  check("zero reference: not-available, not a division", find(zero, ALL_CHAINS, "cap_weighted").status === "not-available");
}

/* empty cohort, reconciliation guard */
{
  const empty = await buildSnapshot({ cohort_id: "nft", snapshot_at: iso(T1), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: [] });
  const r = computeCoverage({ header: empty.header, rows: [] });
  check("empty cohort: not-applicable, not 0% or 100%", ["entity", "entity_catalogued"].every((m) => find(r, ALL_CHAINS, m).status === "not-applicable" && find(r, ALL_CHAINS, m).ratio === null));
  const built = await cohort();
  let threw = false; try { computeCoverage({ header: built.header, rows: toRows(built).slice(1) }); } catch { threw = true; }
  check("rows that do not reconcile with the header are refused", threw);
}

/* storage, immutability, series and read routes */
{
  const db = new D1(MIG);
  const b1 = await cohort(T1);
  const p1 = await persistSnapshot(db, b1, { now: iso(T1 + 3600000) });
  const h1 = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(p1.snapshot_id).first();
  const { chains, legs } = chainInputs();
  const ref = { total: "500000", source: "src:reference-fixture", as_of: iso(T1 - DAY), licence: "fixture-open" };
  const c1 = computeCoverage({ header: h1, rows: toRows(b1), chains, legs, references: { [ALL_CHAINS]: ref } });
  const w = await persistCoverage(db, h1, c1, { now: iso(T1 + 3600000) });
  check("coverage stored for the published snapshot", w.result === "applied" && w.rows === c1.metrics.length, w);
  check("second write is a no-op", (await persistCoverage(db, h1, c1)).result === "no-op");
  let blocked = false; try { await db.prepare("UPDATE coverage_metrics SET ratio = '1.000000'").run(); } catch { blocked = true; }
  check("stored coverage cannot be updated", blocked);
  blocked = false; try { await db.prepare("DELETE FROM coverage_metrics").run(); } catch { blocked = true; }
  check("stored coverage cannot be deleted", blocked);
  blocked = false;
  try { await db.prepare(`INSERT INTO coverage_metrics (snapshot_id, cohort_id, snapshot_at, chain, metric, status, numerator, denominator, ratio, rules_version, recorded_at) VALUES ('rsn:x', 'fungible', 'x', '*', 'entity', 'computed', '1', '1', '1.000000', '1.0.0', 'x')`).run(); } catch { blocked = true; }
  check("coverage for an unpublished snapshot is refused", blocked);
  blocked = false;
  try { await db.prepare(`INSERT INTO coverage_metrics (snapshot_id, cohort_id, snapshot_at, chain, metric, status, numerator, denominator, ratio, rules_version, recorded_at) VALUES (?, 'fungible', 'x', 'z:1', 'cap_weighted', 'computed', '1', '1', '1.000000', '1.0.0', 'x')`).bind(h1.snapshot_id).run(); } catch { blocked = true; }
  check("a cap-weighted ratio without a named reference is refused by the table", blocked);

  const get = async (u, now = T1 + 5 * DAY) => {
    const res = await handleV1Coverage(new Request("https://x.test" + u), { HEALTH_DB: db }, { now: () => now });
    return res && { status: res.status, text: await res.text(), headers: res.headers };
  };
  const before = await get(`/api/v1/coverage?snapshot=${encodeURIComponent(h1.snapshot_id)}`);
  // A newer snapshot and its coverage.
  const b2 = await cohort(T1 + DAY);
  const p2 = await persistSnapshot(db, b2, { now: iso(T1 + DAY + 3600000) });
  const h2 = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(p2.snapshot_id).first();
  await persistCoverage(db, h2, computeCoverage({ header: h2, rows: toRows(b2), chains, legs }), { now: iso(T1 + DAY + 3600000) });
  const after = await get(`/api/v1/coverage?snapshot=${encodeURIComponent(h1.snapshot_id)}`, T1 + 9 * DAY);
  check("past snapshot's coverage is byte-identical after a newer publication", before.text === after.text && before.headers.get("etag") === after.headers.get("etag"));
  const series = JSON.parse((await get("/api/v1/coverage?cohort=fungible&metric=cap_weighted")).text);
  check("series by cohort: one point per snapshot, oldest first", series.data.length === 2 && series.data[0].snapshot_at < series.data[1].snapshot_at, series.data.map((d) => d.snapshot_at));
  check("series carries the reference or not-available", series.data[0].reference.source === "src:reference-fixture" && series.data[1].status === "not-available");
  check("series wording names the reference, not the market", series.data.every((d) => d.wording === WORDING.cap_weighted) && !/share of the market\b(?! unless)/.test(WORDING.cap_weighted));
  const byChain = JSON.parse((await get(`/api/v1/coverage?cohort=fungible&chain=${encodeURIComponent(ARB)}&metric=entity`)).text);
  check("series by chain", byChain.data.length === 2 && byChain.data.every((d) => d.chain === ARB));
  const ranged = JSON.parse((await get(`/api/v1/coverage?cohort=fungible&metric=entity&from=${iso(T1 + 3600000)}`)).text);
  check("series by time range", ranged.data.length === 1 && ranged.data[0].snapshot_id === h2.snapshot_id);
  const dbSeries = await coverageSeries(db, { cohort: "fungible", metric: "entity" });
  check("library series matches the route", dbSeries.length === 2);
  check("cohort or snapshot required", (await get("/api/v1/coverage")).status === 400);
  check("bad metric is a 400", (await get("/api/v1/coverage?cohort=fungible&metric=market")).status === 400);
  check("unknown snapshot is a 404", (await get("/api/v1/coverage?snapshot=rsn:x")).status === 404);
  check("other paths return null", (await get("/api/v1/coveragex")) === null);
  const down = await handleV1Coverage(new Request("https://x.test/api/v1/coverage?cohort=fungible"), { HEALTH_DB: { prepare() { throw new Error("down"); } } }, { now: () => T1 });
  check("D1 failure: 503, not zero coverage", down.status === 503 && down.headers.get("cache-control") === "no-store");

  const rk = await handleV1Rankings(new Request(`https://x.test/api/v1/rankings/fungible?snapshot=${encodeURIComponent(h1.snapshot_id)}`), { HEALTH_DB: db }, { now: () => T1 + 9 * DAY });
  const rb = JSON.parse(await rk.text());
  const cm = rb.meta.coverage.snapshot.coverage_metrics;
  check("#166 ranking metadata carries the snapshot's coverage", Array.isArray(cm) && cm.find((m) => m.metric === "entity").numerator === "25" && cm.find((m) => m.metric === "cap_weighted").reference_source === "src:reference-fixture", cm);
}

// Size cut in the eligible denominator (owner decision on #169, 2026-12-10; rules 1.1.0).
{
  const row = (i, row_status, reason = null, cap_value = null) => ({ subject_id: `ast_${String(i).padStart(26, "0")}`, row_status, reason, cap_value, rank: row_status === "ranked" ? i : null });
  const rows = [row(1, "ranked", null, "300.000000"), row(2, "ranked", null, "200.000000"), row(3, "withheld", "stale-input"),
    row(4, "excluded", "outside-cohort-size"), row(5, "excluded", "outside-cohort-size"), row(6, "excluded", "identity-unresolved"), row(7, "pending", "inclusion-pending")];
  const header = { snapshot_at: "2026-12-01T00:00:00.000Z", n_catalogued: 7, n_eligible: 3, n_ranked: 2 };
  const res = computeCoverage({ header, rows });
  const e = res.metrics.find((m) => m.chain === ALL_CHAINS && m.metric === "entity");
  const c = res.metrics.find((m) => m.chain === ALL_CHAINS && m.metric === "entity_catalogued");
  check("size cut: rules 1.1.0; entity 2/5 = ranked 2 + withheld 1 + size-cut 2, other exclusions and pending left out",
    COVERAGE_RULES_VERSION === "1.1.0" && e.numerator === "2" && e.denominator === "5" && e.ratio === "0.400000" &&
    e.remainder["excluded:outside-cohort-size"] === 2 && e.remainder["withheld:stale-input"] === 1 && !("excluded:identity-unresolved" in e.remainder) && !("pending:inclusion-pending" in e.remainder), e);
  check("size cut: catalogued stays 2/7, and the snapshot's own n_eligible (3) still reconciles", c.denominator === "7" && c.ratio === "0.285714");
  let threw = false; try { computeCoverage({ header: { ...header, n_eligible: 5 }, rows }); } catch { threw = true; }
  check("size cut: a header that counts size-cut rows in n_eligible does not reconcile (the snapshot is unchanged)", threw);
  check("size cut: the entity wording names subjects outside the cohort size", /outside the cohort size/.test(WORDING.entity));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} coverage checks passed`);
process.exit(failed.length ? 1 : 0);
