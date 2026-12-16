/* Pilot-shaped validation cases (#580): per-feature applicability, missing inputs as
 * `unknown`, future-data exclusion, duplicate logs, stale prices, issuer grouping,
 * redemption queue and replay after restatement, on SYNTHETIC cases through the #245
 * archive guards. Standalone: `node test/validation-pilot-cases.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PILOT_FORMAT, FEATURES, fixtureProblems, caseArchive, resolveInputs, runFeature, dedupeLogs,
  redemptionAvailable, issuerGroups, reportLine, labelProblems,
} from "../validation/lib/pilot-cases.js";
import { FIXTURE, D, LATER, PRICE_BUDGET_MS, LOGS } from "../validation/fixtures/pilot-shaped/cases.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const OPTS = { max_age_ms: PRICE_BUDGET_MS };
const byCase = (run) => Object.fromEntries(run.resolved.map((r) => [r.case_id, r]));

// ── fixture ─────────────────────────────────────────────────────────────────
check("fixture is runnable: format, label, source, as-of, per-feature applicability", fixtureProblems(FIXTURE).length === 0, fixtureProblems(FIXTURE));
check("record count is stated and reproducible from the file (11 cases)", FIXTURE.count === 11 && FIXTURE.cases.length === 11 && FIXTURE.format === PILOT_FORMAT);
check("fixture is labelled synthetic and says it is not the external pilot list", FIXTURE.label === "synthetic" && /not the external pilot list/.test(FIXTURE.source));
{
  const bad = clone(FIXTURE); bad.cases[0].applicability.protocol_tvl = { applicable: false };
  check("a not-applicable feature without a reason is refused", fixtureProblems(bad).some((p) => /without a reason/.test(p)));
  const miscount = clone(FIXTURE); miscount.count = 12;
  check("a stated count that differs from the file is refused", fixtureProblems(miscount).some((p) => /count/.test(p)));
  const pii = clone(FIXTURE); pii.cases[0].attributes.wallet = "0x0";
  check("a personal-data field is refused", fixtureProblems(pii).some((p) => /personal-data/.test(p)));
  const unlabelled = clone(FIXTURE); unlabelled.label = "measured";
  check("a label other than synthetic or recorded is refused", fixtureProblems(unlabelled).includes("label"));
  let threw = false; try { runFeature(miscount, "peg_deviation", D); } catch { threw = true; }
  check("a fixture with problems cannot be run", threw);
}

// ── missing required input is unknown, named, excluded, counted ─────────────
const peg = runFeature(FIXTURE, "peg_deviation", D, OPTS);
check("peg: unknown cases are named with the missing input (c05 price, c06 price)",
  peg.unknown_count === 2 && peg.unknown.map((u) => `${u.case_id}:${u.missing.map((m) => m.input).join("+")}`).join() === "c05:price,c06:price", peg.unknown);
check("peg: unknown cases contribute to no metric (hand: n 6, sum 0.039, median 0.001, max 0.03)",
  peg.metric.n === 6 && peg.metric.sum === 0.039 && peg.metric.median === 0.001 && peg.metric.max === 0.03 && !peg.values.some((v) => ["c05", "c06"].includes(v.case_id)), peg.metric);
check("peg: not-applicable cases (the protocols c08, c09, c11) are counted apart", peg.not_applicable_count === 3);
{
  // The guard matters: a reader that defaulted missing input to zero would report a different figure.
  const naive = [...peg.values.map((v) => v.value), Math.abs(0 / 1 - 1), Math.abs(0 / 1 - 1)];
  check("a reader that read a missing price as 0 would report sum 2.039 instead of 0.039", Math.round(naive.reduce((s, x) => s + x, 0) * 1e9) / 1e9 === 2.039);
}
const noAttr = clone(FIXTURE); delete noAttr.cases[0].attributes.peg_reference;
check("a missing static attribute is unknown with its name", byCase(runFeature(noAttr, "peg_deviation", D, OPTS)).c01.missing[0].input === "peg_reference");
const noMap = clone(FIXTURE); delete noMap.cases[0].inputs.price;
check("an input with no mapping is unknown (no_input_mapping), never zero", byCase(runFeature(noMap, "peg_deviation", D, OPTS)).c01.missing[0].reason === "no_input_mapping");

const tvl = runFeature(FIXTURE, "protocol_tvl", D, OPTS);
check("TVL: an upstream answer without the field is unknown (c08, upstream_field_absent), not 0",
  tvl.unknown_count === 1 && byCase(tvl).c08.missing[0].reason === "upstream_field_absent" && !tvl.values.some((v) => v.case_id === "c08"), tvl.unknown);
check("TVL: an observed zero stays a zero and counts (hand: n 2, sum 5e6, values c09 0, c11 5e6)",
  tvl.metric.n === 2 && tvl.metric.sum === 5e6 && byCase(tvl).c09.values.tvl === 0, tvl.values);

// ── future-data exclusion ───────────────────────────────────────────────────
{
  const archive = caseArchive(FIXTURE);
  const read = [];
  const run = runFeature(FIXTURE, "peg_deviation", D, { ...OPTS, archive, onRead: (e) => read.push(e) });
  check("future data: an observation after the decision time is not read (c05 unknown, no_record)", byCase(run).c05.missing[0].reason === "no_record");
  check("future data: no entry ingested after the knowledge time is touched", read.length > 0 && read.every((e) => e.ingested_at <= D), read.filter((e) => e.ingested_at > D).map((e) => e.subject_id));
}

// ── duplicate deliveries ────────────────────────────────────────────────────
{
  const r = dedupeLogs(LOGS), rev = dedupeLogs([...LOGS].reverse());
  check("duplicate logs: same chain, tx hash (any case) and log index delivered twice is one log", r.delivered === 6 && r.unique.length === 3);
  check("duplicate logs: one key with differing content is conflicting, not merged or dropped", r.conflicting.length === 1 && r.conflicting[0].versions.length === 2 && /\|0$/.test(r.conflicting[0].key));
  check("duplicate logs: the same tx hash on another chain is a different log", r.unique.some((l) => l.chain === "eip155:10"));
  check("duplicate logs: result is independent of delivery order", JSON.stringify(r) === JSON.stringify(rev));
  const archive = caseArchive(FIXTURE);
  const p1 = archive.entries.filter((e) => e.subject_id === FIXTURE.cases[0].subject_id && e.dataset === "price");
  check("duplicate observation redelivery collapses to one archive version", p1.length === 1 && p1[0].version === 1);
}

// ── stale price at observation time ─────────────────────────────────────────
check("stale price: older than the budget at the decision time is unknown (older_than_budget)", byCase(peg).c06.missing[0].reason === "older_than_budget" && byCase(peg).c06.missing[0].status === "stale");
check("stale price: the budget is an argument; with none the same value is read", byCase(runFeature(FIXTURE, "peg_deviation", D)).c06.state === "ok");

// ── issuer grouping ─────────────────────────────────────────────────────────
const iss = runFeature(FIXTURE, "issuer_concentration", D, OPTS);
check("issuer grouping: two assets of one issuer are one group, not independent (2 groups over 3 assets)",
  iss.metric.independent_groups === 2 && iss.metric.assets === 3 && iss.metric.groups[0].cases.join() === "c01,c02", iss.metric);
check("issuer grouping: shares by issuer (hand: 800/1000 = 0.8, 200/1000 = 0.2)", iss.metric.groups.map((g) => g.share).join() === "0.8,0.2");
check("issuer grouping: an asset with no issuer is unknown and excluded, not its own issuer", iss.unknown_count === 1 && iss.unknown[0].case_id === "c04" && iss.unknown[0].missing[0].input === "issuer");
check("issuer grouping: empty input has no share", issuerGroups([]).groups.length === 0 && issuerGroups([]).independent_groups === 0);

// ── redemption queue ────────────────────────────────────────────────────────
const red = runFeature(FIXTURE, "redemption_liquidity", D, OPTS);
const redV = Object.fromEntries(red.values.map((v) => [v.case_id, v.value]));
check("redemption queue: queued redemptions are not available liquidity (c01: 100e6 reserve, 20e6 queued → 80e6)", redV.c01 === 80e6);
check("redemption queue: a queue larger than the reserve leaves nothing, and is flagged", redV.c03 === 0 && redemptionAvailable({ liquid_reserve: 10e6, redemption_queue: 12e6 }).queue_exceeds_reserve);
check("redemption queue: an observed empty queue is zero queued (c02 → 50e6)", redV.c02 === 50e6);
check("redemption queue: an unobserved queue is unknown, never an empty queue (c10)", red.unknown_count === 1 && red.unknown[0].case_id === "c10" && red.unknown[0].missing[0].input === "redemption_queue");
check("redemption queue: hand total 130e6 over n 3", red.metric.n === 3 && red.metric.sum === 130e6);

// ── replay after restatement ────────────────────────────────────────────────
{
  const archive = caseArchive(FIXTURE);
  const before = runFeature(FIXTURE, "peg_deviation", D, { ...OPTS, archive });
  const after = runFeature(FIXTURE, "peg_deviation", D, { ...OPTS, archive, knowledge_time: LATER });
  const v = (run, id) => run.values.find((x) => x.case_id === id)?.value;
  check("restatement: the decision at D, replayed with the restated archive, is unchanged (c07 0.03)", v(before, "c07") === 0.03);
  check("restatement: the restated value is visible only from its knowledge time (c07 0.01 as known later)", v(after, "c07") === 0.01);
  check("restatement: the restatement is a new archive version, not an overwrite",
    archive.entries.filter((e) => e.subject_id === FIXTURE.cases[6].subject_id && e.dataset === "price").map((e) => e.version).join() === "1,2");
  check("restatement: the same run twice is identical", JSON.stringify(runFeature(FIXTURE, "peg_deviation", D, OPTS)) === JSON.stringify(peg));
}

// ── labels ──────────────────────────────────────────────────────────────────
const runs = Object.keys(FEATURES).map((f) => runFeature(FIXTURE, f, D, OPTS));
const lines = runs.map(reportLine);
for (const l of lines) console.log("INFO  " + l);
check("every run and report line carries the synthetic label", runs.every((r) => r.label === "synthetic") && lines.every((l) => labelProblems(l, "synthetic").length === 0));
check("a synthetic report described as production performance is caught", labelProblems("[synthetic] peg n 6: production performance", "synthetic").includes("synthetic_described_as_production"));
check("a report line without its label is caught", labelProblems("peg n 6", "synthetic").includes("label_missing"));
check("every feature has at least one ok, one unknown and one not-applicable case in the fixture",
  runs.every((r) => r.resolved.some((x) => x.state === "ok") && r.unknown_count > 0 && r.not_applicable_count > 0));

// ── every validation suite is registered (S03 adds the line for this one, #200) ──
{
  const run = fs.readFileSync(path.join(root, "test/run.mjs"), "utf8");
  const registered = new Set([...run.matchAll(/\[\s*"([^"]+)"\s*,/g)].map((m) => m[1]));
  const suites = fs.readdirSync(path.join(root, "test")).filter((f) => /^validation-.*\.mjs$/.test(f)).map((f) => f.replace(/\.mjs$/, ""));
  const PENDING = new Set(["validation-pilot-cases"]); // requested on #200; remove once registered
  const unregistered = suites.filter((s) => !registered.has(s));
  check("every test/validation-*.mjs is registered in test/run.mjs, apart from suites pending on #200", unregistered.every((s) => PENDING.has(s)), unregistered);
  for (const s of PENDING) if (registered.has(s)) console.log(`INFO  ${s} is now registered; remove it from PENDING`);
}

// resolveInputs refuses an unknown feature
let threw = false; try { resolveInputs(caseArchive(FIXTURE), FIXTURE.cases[0], "nope", D); } catch { threw = true; }
check("an unknown feature name is refused", threw);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
