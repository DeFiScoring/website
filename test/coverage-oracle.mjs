/* Independent #167 coverage oracle. Standalone: `node test/coverage-oracle.mjs`.
 *
 * Modes, reported on every line:
 *   fixture-only  the oracle's own arithmetic against its hand-worked literals
 *                 (test/fixtures/cap/coverage-oracle.mjs), and the #171/#172
 *                 cohort transforms against the same definitions.
 *   integrated    the same literals against session 04's kernel
 *                 (worker/lib/coverage.js, #397) and, where migration 0037 is
 *                 present, its persistence. Runs only when those files exist in
 *                 this tree; otherwise those lines are SKIP, never PASS.
 * Nothing here is live coverage: every number is synthetic.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as F from "./fixtures/cap/coverage-oracle.mjs";
import { circulatingCapUsd } from "../worker/lib/cap-math.js";
import { rankCohort, MEASURE, COHORT_STATUS } from "../worker/lib/cohort-transforms.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const modes = { "fixture-only": 0, integrated: 0, skipped: 0 };
function check(mode, name, cond, detail) {
  modes[mode]++;
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + `[${mode}] ` + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const skip = (name, why) => { modes.skipped++; console.log(`SKIP  [integrated] ${name}  (${why})`); };

/* ---------------------------------------------------------------- oracle arithmetic
 * Written independently of any kernel: rationals as BigInt pairs, micro-USD
 * integers, and a plain largest-remainder split. */
const MICRO = 1_000_000n;
const toMicro = (s) => {
  const [i, f = ""] = s.split(".");
  if (f.length > 6) throw new Error("more than 6 dp: " + s);
  return BigInt(i) * MICRO + BigInt((f + "000000").slice(0, 6));
};
const fromMicro = (m) => `${m / MICRO}.${String(m % MICRO).padStart(6, "0")}`;
const floorRatio = (n, d) => fromMicro((BigInt(n) * MICRO) / BigInt(d));
const scaled = (base, dec, to) => BigInt(base) * 10n ** BigInt(to - dec);

function oracleSplit(capValue, legs) {
  const counted = (legs || []).filter((l) => l.counted && l.leg === "native");
  if (!counted.length) return null;
  const to = Math.max(...counted.map((l) => l.supply.decimals));
  const w = {};
  for (const l of counted) w[l.chain] = (w[l.chain] || 0n) + scaled(l.supply.base, l.supply.decimals, to);
  const W = Object.values(w).reduce((a, b) => a + b, 0n);
  const total = toMicro(capValue);
  const parts = Object.keys(w).sort().map((c) => ({ c, q: (total * w[c]) / W, r: (total * w[c]) % W }));
  let left = total - parts.reduce((a, p) => a + p.q, 0n);
  for (const p of [...parts].sort((a, b) => (a.r === b.r ? (a.c < b.c ? -1 : 1) : a.r > b.r ? -1 : 1))) {
    if (left-- <= 0n) break;
    p.q += 1n;
  }
  return Object.fromEntries(parts.map((p) => [p.c, fromMicro(p.q)]));
}

function oracleRemainder(rs) {
  const m = {};
  for (const r of rs) if (r.row_status !== "ranked") m[`${r.row_status}:${r.reason}`] = (m[`${r.row_status}:${r.reason}`] || 0) + 1;
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function oracle({ rows, chains, legs, references, snapshotAt, budgetS }) {
  const eligible = (r) => r.row_status === "ranked" || r.row_status === "withheld";
  const out = {};
  const entity = (subset) => {
    const el = subset.filter(eligible), rk = subset.filter((r) => r.row_status === "ranked");
    return {
      entity: el.length ? { status: "computed", numerator: String(rk.length), denominator: String(el.length), ratio: floorRatio(rk.length, el.length), remainder: oracleRemainder(el) }
        : { status: "not-applicable", numerator: "0", denominator: "0", ratio: null },
      entity_catalogued: subset.length ? { status: "computed", numerator: String(rk.length), denominator: String(subset.length), ratio: floorRatio(rk.length, subset.length), remainder: oracleRemainder(subset) }
        : { status: "not-applicable", numerator: "0", denominator: "0", ratio: null },
    };
  };
  const capW = (sum, ref) => {
    if (!ref) return { status: "not-available", numerator: fromMicro(sum), denominator: null, ratio: null };
    const den = toMicro(ref.total);
    const ratio = floorRatio(sum, den);
    let status = "computed";
    if (ref.scope === "partial" || sum > den) status = "partial-reference";
    else if ((Date.parse(snapshotAt) - Date.parse(ref.as_of)) / 1000 > budgetS) status = "stale-reference";
    return { status, numerator: fromMicro(sum), denominator: fromMicro(den), ratio };
  };
  const ranked = rows.filter((r) => r.row_status === "ranked");
  const perChain = {}, splits = {}, unattributed = [];
  let sum = 0n;
  for (const r of ranked) {
    sum += toMicro(r.cap_value);
    const s = oracleSplit(r.cap_value, legs.get(r.subject_id));
    if (!s) { unattributed.push(r.subject_id); continue; }
    splits[r.subject_id] = s;
    for (const [c, v] of Object.entries(s)) perChain[c] = (perChain[c] || 0n) + toMicro(v);
  }
  out["*"] = { ...entity(rows), cap_weighted: capW(sum, references["*"]) };
  const all = new Set(Object.keys(perChain));
  for (const r of rows) for (const c of chains.get(r.subject_id) || []) all.add(c);
  for (const c of [...all].sort()) {
    out[c] = { ...entity(rows.filter((r) => (chains.get(r.subject_id) || []).includes(c))), cap_weighted: capW(perChain[c] || 0n, references[c]) };
  }
  const attributed = Object.values(perChain).reduce((a, b) => a + b, 0n);
  return { metrics: out, splits, unattributed: unattributed.sort(), cohort_cap_sum: fromMicro(sum), chain_attributed_sum: fromMicro(attributed), exact: attributed + ranked.filter((r) => unattributed.includes(r.subject_id)).reduce((a, r) => a + toMicro(r.cap_value), 0n) === sum };
}

const pick = (m, keys) => Object.fromEntries(keys.filter((k) => k in m).map((k) => [k, m[k]]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const E = F.EXPECTED;
const input = {
  rows: F.rows(), chains: F.chains(), legs: F.legsWithChain(F.nettingLegs()), references: F.references(),
  snapshotAt: F.SNAPSHOT_AT, budgetS: F.REFERENCE_BUDGET_S,
};

/* ---------------------------------------------------------------- fixture-only */
{
  const o = oracle(input);
  check("fixture-only", "fixture reconciles: 34 catalogued = 25 ranked + 5 withheld + 3 excluded + 1 pending; eligible 30",
    input.rows.length === 34 && same(["ranked", "withheld", "excluded", "pending"].map((s) => input.rows.filter((r) => r.row_status === s).length), [25, 5, 3, 1]));
  check("fixture-only", "cohort cap sum is exact: 325,000.000325", o.cohort_cap_sum === E.cohort_cap_sum, o.cohort_cap_sum);
  check("fixture-only", "per-chain caps + unattributed caps sum exactly to the cohort sum", o.exact && o.chain_attributed_sum === E.chain_attributed_sum, o);
  check("fixture-only", "a ranked subject with no counted leg is unattributed, not dropped from the cohort sum", same(o.unattributed, E.unattributed), o.unattributed);
  for (const [id, want] of Object.entries(E.splits)) {
    const got = o.splits[id];
    check("fixture-only", `split ${id.slice(-2)}: ${JSON.stringify(want)}`, same(got, want), got);
    check("fixture-only", `split ${id.slice(-2)} sums exactly to its cap`, fromMicro(Object.values(got).reduce((a, v) => a + toMicro(v), 0n)) === input.rows.find((r) => r.subject_id === id).cap_value);
  }
  check("fixture-only", "a bridged leg carries no cap share, even with a larger supply", !(F.BASE in o.splits[F.sid(2)]));
  for (const c of ["*", F.ETH, F.BASE, F.SOL]) for (const metric of ["entity", "entity_catalogued", "cap_weighted"]) {
    const want = E[c][metric], got = pick(o.metrics[c][metric], Object.keys(want));
    check("fixture-only", `${c === "*" ? "cohort" : c} ${metric}: ${want.status} ${want.numerator}/${want.denominator ?? "—"} = ${want.ratio ?? "—"}`, same(got, want), { got, want });
  }
  check("fixture-only", "coverage ratios are floored: 4/6 → 0.666666 (never rounded up to 0.666667)", o.metrics[F.BASE].entity_catalogued.ratio === "0.666666");
  check("fixture-only", "excluded and pending subjects are outside the eligible denominator, inside the catalogued one",
    o.metrics["*"].entity.denominator === "30" && o.metrics["*"].entity_catalogued.denominator === "34");
  const empty = oracle({ ...input, rows: [], chains: new Map(), legs: new Map(), references: {} });
  check("fixture-only", "empty cohort → entity not-applicable; cap-weighted not-available (no reference)",
    empty.metrics["*"].entity.status === "not-applicable" && empty.metrics["*"].cap_weighted.status === "not-available");
  const unmapped = F.legsWithChain(F.nettingLegs(), { ...F.DEPLOYMENT_CHAIN, dep_1b: undefined });
  check("fixture-only", "a #164 leg whose deployment has no chain mapping is visible as chain null (adapter gap, see report)",
    unmapped.get(F.sid(1)).some((l) => l.chain === null));
}

/* ---------------------------------------------------------------- #171/#172 cohorts on #167 definitions */
{
  const AS_OF = Date.parse(F.SNAPSHOT_AT), DAY = 86_400_000;
  const v = (usd) => circulatingCapUsd({ base: usd.replace(".", ""), decimals: usd.split(".")[1]?.length ?? 0 }, { amount: "1", currency: "USD" });
  const row = (n, status, value, reason) => ({ id: F.sid(n), measure: MEASURE.rwaDistributed, status, value: value ? v(value) : null, reason: reason ?? null });
  const rws = [row(1, "computed", "200.000000"), row(2, "computed", "100.000000"),
    row(3, "withheld", null, "no-evidence"), row(4, "excluded-spam", null, "excluded-spam"), row(5, "not-applicable")];
  const ref = (total, asOf, extra = {}) => ({ measure: MEASURE.rwaDistributed, total, source: "fixture:reference", asOf, ...extra });
  const c = (reference, opts = {}) => rankCohort("rwa-distributed", rws, { asOf: AS_OF, reference, referenceBudgetMs: 7 * DAY, ...opts });
  const base = c(ref("600", AS_OF - DAY));
  check("fixture-only", "cohort transform: denominator = eligible (ranked + withheld) = 3; excluded inside catalogued = 4; not-applicable in neither",
    base.coverage.denominator === 3 && base.coverage.catalogued === 4, base.coverage);
  check("fixture-only", "cohort transform: entity ratio floored 2/3 → 0.666666, catalogued 2/4 → 0.500000",
    base.coverage.ratio === "0.666666" && base.coverage.cataloguedRatio === "0.500000", base.coverage);
  check("fixture-only", "cohort transform: remainder by status and reason",
    same(base.coverage.remainder, { "excluded:excluded-spam": 1, "withheld:no-evidence": 1 }), base.coverage.remainder);
  check("fixture-only", "cohort transform: reference 600 → computed 300/600 = 0.500000",
    base.coverage.reference.status === "computed" && base.coverage.reference.ratio === "0.500000", base.coverage.reference);
  check("fixture-only", "cohort transform: reference smaller than the ranked sum → partial-reference, ratio above 1 not capped",
    (({ status, ratio }) => status === "partial-reference" && ratio === "1.500000")(c(ref("200", AS_OF - DAY)).coverage.reference));
  check("fixture-only", "cohort transform: reference stated as partial scope → partial-reference",
    c(ref("600", AS_OF - DAY, { scope: "partial" })).coverage.reference.status === "partial-reference");
  check("fixture-only", "cohort transform: reference older than its budget → stale-reference, ratio still shown",
    (({ status, ratio }) => status === "stale-reference" && ratio === "0.500000")(c(ref("600", AS_OF - 30 * DAY)).coverage.reference));
  check("fixture-only", "cohort transform: reference without source → not-available",
    c({ ...ref("600", AS_OF), source: "" }).coverage.reference.status === "not-available");
  check("fixture-only", "cohort transform: coverage ratio floors (300/450 → 0.666666), not half-even 0.666667",
    c(ref("450", AS_OF)).coverage.reference.ratio === "0.666666");
  const none = rankCohort("rwa-distributed", [], { asOf: AS_OF });
  check("fixture-only", "cohort transform: empty cohort → none-yet, entity ratio null, reference not-applicable",
    none.status === COHORT_STATUS.noneYet && none.coverage.ratio === null && none.coverage.reference.status === "not-applicable", none.coverage);
}

/* ---------------------------------------------------------------- integrated (#397) */
const has = (p) => fs.existsSync(path.join(root, p));
if (!has("worker/lib/coverage.js")) {
  for (const n of ["kernel metrics vs oracle literals", "kernel per-asset splits vs oracle", "kernel chain-sum invariant", "kernel empty cohort",
    "cohort transform ↔ kernel entity agreement", "past snapshot coverage unchanged after a newer snapshot"]) skip(n, "worker/lib/coverage.js (#397) not in this tree");
} else {
  const K = await import(pathToFileURL(path.join(root, "worker/lib/coverage.js")).href);
  const res = K.computeCoverage({ header: F.header(), rows: input.rows, chains: input.chains, legs: input.legs, references: input.references },
    { referenceBudgetSeconds: F.REFERENCE_BUDGET_S });
  for (const c of ["*", F.ETH, F.BASE, F.SOL]) for (const metric of ["entity", "entity_catalogued", "cap_weighted"]) {
    const want = E[c][metric], m = res.metrics.find((x) => x.chain === c && x.metric === metric);
    const got = m && pick(m, Object.keys(want));
    check("integrated", `#397 ${c === "*" ? "cohort" : c} ${metric} = oracle (${want.status} ${want.ratio ?? "—"})`, same(got, want), { got, want });
  }
  check("integrated", "#397 chain_sum_exact and sums equal the oracle", res.invariants.chain_sum_exact
    && res.invariants.cohort_cap_sum === E.cohort_cap_sum && res.invariants.chain_attributed_sum === E.chain_attributed_sum
    && same(res.invariants.unattributed, E.unattributed), res.invariants);
  for (const [id, want] of Object.entries(E.splits)) {
    const s = K.splitByChain(input.rows.find((r) => r.subject_id === id).cap_value, input.legs.get(id));
    const got = Object.fromEntries((s.shares || []).map((x) => [x.chain, x.value]));
    check("integrated", `#397 splitByChain ${id.slice(-2)} = oracle`, s.status === "computed" && same(got, want), { s, want });
  }
  let rawLegs;
  try { rawLegs = K.splitByChain("1.000000", F.nettingLegs().get(F.sid(1))); } catch (e) { rawLegs = { threw: e.message }; }
  check("integrated", "#397 refuses raw #164 legs (deploymentId, no chain): the deployment → chain join is required first", rawLegs?.status !== "computed", rawLegs);
  const empty = K.computeCoverage({ header: { ...F.header(), n_catalogued: 0, n_eligible: 0, n_ranked: 0 }, rows: [] });
  const em = (metric) => empty.metrics.find((x) => x.chain === "*" && x.metric === metric);
  check("integrated", "#397 empty cohort → entity not-applicable, cap-weighted not-available",
    em("entity").status === "not-applicable" && em("cap_weighted").status === "not-available");
  let threw = false;
  try { K.computeCoverage({ header: { ...F.header(), n_eligible: 31 }, rows: input.rows }); } catch { threw = true; }
  check("integrated", "#397 refuses rows that do not reconcile with the snapshot header", threw);

  // Same cohort through the #171/#172 transform and the #397 kernel: entity numbers agree.
  {
    const v = (usd) => circulatingCapUsd({ base: usd.replace(".", ""), decimals: 6 }, { amount: "1", currency: "USD" });
    const tr = input.rows.filter((r) => r.row_status !== "pending").map((r) => ({
      id: r.subject_id, measure: MEASURE.rwaDistributed,
      status: r.row_status === "ranked" ? "computed" : r.row_status === "excluded" ? "excluded-spam" : "withheld",
      value: r.cap_value ? v(r.cap_value) : null, reason: r.reason,
    }));
    const t = rankCohort("rwa-distributed", tr, { asOf: Date.parse(F.SNAPSHOT_AT) });
    const k = K.computeCoverage({ header: null, rows: input.rows.filter((r) => r.row_status !== "pending") });
    const ke = k.metrics.find((x) => x.chain === "*" && x.metric === "entity"), kc = k.metrics.find((x) => x.chain === "*" && x.metric === "entity_catalogued");
    check("integrated", "#171/#172 transform and #397 kernel agree: ranked/eligible and ranked/catalogued, numerator, denominator and floored ratio",
      String(t.coverage.ranked) === ke.numerator && String(t.coverage.denominator) === ke.denominator && t.coverage.ratio === ke.ratio
      && String(t.coverage.catalogued) === kc.denominator && t.coverage.cataloguedRatio === kc.ratio, { t: t.coverage, ke, kc });
    check("integrated", "#171/#172 transform total = #397 cohort cap sum", t.total.value === k.invariants.cohort_cap_sum, { t: t.total.value, k: k.invariants.cohort_cap_sum });
  }

  // Persistence: past coverage is immutable when a newer snapshot is published.
  if (!has("migrations/0037_coverage_metrics.sql") || !has("worker/lib/rank-snapshot.js")) {
    skip("past snapshot coverage unchanged after a newer snapshot", "migration 0037 or rank-snapshot.js not in this tree");
  } else {
    const { D1 } = await import("./d1.mjs");
    const RS = await import(pathToFileURL(path.join(root, "worker/lib/rank-snapshot.js")).href);
    const db = new D1(path.join(root, "migrations"));
    const members = (at, rankedTo) => input.rows.map((r, i) => {
      const n = i + 1, base = { subject_type: "asset", subject_id: r.subject_id, inputs: null };
      if (n <= rankedTo) return { ...base, decision: "eligible", price: { amount: "1", currency: "USD", observed_at: at }, supply: { base: String(n * 1_000_000_001), decimals: 6, observed_at: at } };
      if (r.row_status === "excluded") return { ...base, decision: "excluded", reason: r.reason };
      if (r.row_status === "pending") return { ...base, decision: "pending" };
      return { ...base, decision: "eligible", price: { amount: "1", currency: "USD", observed_at: at } }; // no supply → withheld
    });
    const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
    const publish = async (at, rankedTo) => {
      const b = await RS.buildSnapshot({ cohort_id: "fungible", snapshot_at: at, max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: members(at, rankedTo) });
      const p = await RS.persistSnapshot(db, b, { now: at, reconcile: false }); // declared, unstored inputs (#589 precondition off)
      const header = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(p.snapshot_id).first();
      const cov = K.computeCoverage({ header, rows: b.rows, chains: input.chains, legs: input.legs, references: input.references }, { referenceBudgetSeconds: F.REFERENCE_BUDGET_S });
      const w = await K.persistCoverage(db, header, cov, { now: at });
      return { header, cov, w };
    };
    const A = await publish(F.SNAPSHOT_AT, 25);
    const before = await K.coverageSeries(db, { snapshotId: A.header.snapshot_id });
    const B = await publish(F.LATER_AT, 26);
    const after = await K.coverageSeries(db, { snapshotId: A.header.snapshot_id });
    const ent = (rs) => rs.find((x) => x.chain === "*" && x.metric === "entity");
    check("integrated", "real snapshot A (25 of 30 eligible) stores entity 25/30 = 0.833333",
      A.w.result === "applied" && ent(before)?.numerator === "25" && ent(before)?.denominator === "30" && ent(before)?.ratio === "0.833333", { w: A.w, e: ent(before) });
    check("integrated", "newer snapshot B (26 of 30) stored separately", B.w.result === "applied" && B.header.snapshot_id !== A.header.snapshot_id
      && ent(await K.coverageSeries(db, { snapshotId: B.header.snapshot_id }))?.numerator === "26");
    check("integrated", "past snapshot A coverage byte-identical after B is published", before.length > 0 && same(before, after), { before: before.length, after: after.length });
    check("integrated", "re-persisting A is a no-op", (await K.persistCoverage(db, A.header, A.cov)).result === "no-op");
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\nModes: fixture-only ${modes["fixture-only"]}, integrated ${modes.integrated}, skipped ${modes.skipped}`);
console.log(`${results.length - failed}/${results.length} passed${modes.skipped ? `, ${modes.skipped} skipped` : ""}`);
process.exit(failed ? 1 : 0);
