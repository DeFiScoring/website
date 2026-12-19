/* Freshness budgets per dataset and one stale/withhold evaluation (#146).
 *
 * Table-driven with a fixed clock: just inside, exactly at and just past
 * each threshold of every dataset; missing, unparsable and future as_of;
 * registry completeness; mapping onto the #119 data-status words; and a
 * source check that no other worker file compares against the thresholds.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DATASETS, FRESHNESS, STATUS_FOR, CLOCK_SKEW_MS, freshness, freshnessReport, budgetFor,
} from "../worker/lib/freshness.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

/* ---------- registry ---------- */
const REQUIRED = [
  "wallet_score", "price_observation", "supply_observation", "protocol_catalog",
  "governance_votes", "sanctions_list", "nft_floor", "rwa_dossier_review",
];
check("registry has a row for every dataset #146 lists",
  REQUIRED.every((d) => DATASETS[d]), REQUIRED.filter((d) => !DATASETS[d]));
for (const [name, b] of Object.entries(DATASETS)) {
  check(`${name}: owner job, consequence and basis stated`, b.owner_job && b.consequence && b.basis && b.owner_issue, b);
  check(`${name}: cadence ≤ stale_after < withhold_after, all positive`,
    b.cadence_ms > 0 && b.cadence_ms <= b.stale_after_ms && b.stale_after_ms < b.withhold_after_ms, b);
  check(`${name}: unapproved numbers are reported as provisional`,
    b.approved === true || freshness(name, NOW, NOW).budget === "provisional", b.approved);
}
let unset = "";
try { budgetFor("made_up_dataset"); } catch (e) { unset = e.message; }
check("a dataset without a budget throws (budget-unset), never defaults to fresh", /budget-unset/.test(unset), unset);
let unsetEval = false;
try { freshness("made_up_dataset", NOW, NOW); } catch { unsetEval = true; }
check("freshness() on an unregistered dataset throws", unsetEval);

/* ---------- thresholds, table-driven ---------- */
const table = [];
for (const [name, b] of Object.entries(DATASETS)) {
  table.push(
    [name, NOW, FRESHNESS.FRESH],
    [name, NOW - (b.stale_after_ms - 1), FRESHNESS.FRESH],
    [name, NOW - b.stale_after_ms, FRESHNESS.FRESH], // inclusive budget (#759)
    [name, NOW - (b.stale_after_ms + 1), FRESHNESS.STALE],
    [name, NOW - (b.withhold_after_ms - 1), FRESHNESS.STALE],
    [name, NOW - b.withhold_after_ms, FRESHNESS.EXPIRED],
    [name, NOW - (b.withhold_after_ms + 1), FRESHNESS.EXPIRED],
  );
}
const wrong = table.map(([d, at, want]) => ({ d, at, want, got: freshness(d, at, NOW).freshness })).filter((r) => r.got !== r.want);
check(`every dataset: inside / at / past both thresholds (${table.length} cases)`, wrong.length === 0, wrong.slice(0, 5));

const iso = freshness("wallet_score", new Date(NOW - 3 * 86400_000).toISOString(), NOW);
// #759 (owner decision 2026-12-16: budgets are inclusive). nft_floor's
// stale_after is 3,600 s: a fact at exactly 3,600 s passes, 3,601 s fails.
check("#759 inclusive 3,600 s budget: 3,600 s is fresh, 3,601 s is not",
  freshness("nft_floor", NOW - 3600_000, NOW).freshness === FRESHNESS.FRESH
    && freshness("nft_floor", NOW - 3601_000, NOW).freshness === FRESHNESS.STALE);
// Republishing a seven-day-old observation one second ago does not renew it:
// age is taken from the observation's as_of, never from publication time.
{
  const observed = NOW - 7 * 86400_000, published = NOW - 1000;
  const r = freshness("nft_floor", observed, NOW);
  check("#759 a 7-day-old fact republished 1 s ago keeps its 7-day age (expired)",
    r.freshness === FRESHNESS.EXPIRED && r.age_ms === NOW - observed && r.age_ms !== NOW - published, r);
}
check("ISO-8601 as_of is accepted and echoed as ISO", iso.freshness === FRESHNESS.STALE && iso.as_of === new Date(NOW - 3 * 86400_000).toISOString(), iso);
for (const missing of [null, undefined, "", "not a date", NaN]) {
  const r = freshness("wallet_score", missing, NOW);
  check(`as_of ${JSON.stringify(missing)} → unknown-age, unusable, status unavailable`,
    r.freshness === FRESHNESS.UNKNOWN_AGE && !r.usable && r.status === "unavailable" && r.age_ms === null, r);
}
const skew = freshness("price_observation", NOW + CLOCK_SKEW_MS - 1, NOW);
check("as_of slightly in the future (within clock skew) is fresh", skew.freshness === FRESHNESS.FRESH && skew.age_ms === 0, skew);
const future = freshness("price_observation", NOW + CLOCK_SKEW_MS + 1, NOW);
check("as_of beyond clock skew in the future is invalid and unusable", future.freshness === FRESHNESS.INVALID_AGE && !future.usable, future);

/* ---------- results usable by consumers ---------- */
const stale = freshness("protocol_catalog", NOW - 7 * 3600_000, NOW);
check("stale is served (usable) and labelled stale", stale.usable && stale.status === "stale", stale);
const expired = freshness("protocol_catalog", NOW - 4 * 86400_000, NOW);
check("expired is withheld (unusable) with its last as-of kept", !expired.usable && expired.status === "unavailable" && expired.as_of != null, expired);
// A cached value is judged by the as_of it carries, not by having been
// served from cache: past stale_after it is stale even though the cache
// TTL has not run out.
const cached = { value: 1.0, as_of: NOW - (DATASETS.price_observation.stale_after_ms + 60_000) };
check("a cached value past stale_after is labelled stale, not relabelled fresh",
  freshness("price_observation", cached.as_of, NOW).freshness === FRESHNESS.STALE);

/* ---------- #119 vocabulary ---------- */
const dsPath = path.join(root, "worker/lib/data-status.js");
if (fs.existsSync(dsPath)) {
  const ds = await import("../worker/lib/data-status.js");
  const words = Object.values(STATUS_FOR).filter(Boolean);
  check("every freshness status is a #119 data-status word", words.every((w) => ds.STATUSES.includes(w)), words);
} else {
  check("#119 vocabulary words used (stale, unavailable) until worker/lib/data-status.js lands",
    Object.values(STATUS_FOR).filter(Boolean).every((w) => w === "stale" || w === "unavailable"));
}

/* ---------- admin report ---------- */
const rep = freshnessReport({ wallet_score: NOW - 15 * 86400_000, price_observation: NOW - 1000, sanctions_list: NOW - 3 * 86400_000 }, NOW);
check("report covers every dataset, worst first", rep.length === Object.keys(DATASETS).length
  && rep[0].freshness === FRESHNESS.UNKNOWN_AGE && rep.at(-1).freshness === FRESHNESS.FRESH
  && rep.findIndex((r) => r.dataset === "wallet_score") < rep.findIndex((r) => r.dataset === "sanctions_list"), rep.map((r) => [r.dataset, r.freshness]));

/* ---------- the only place thresholds are compared ---------- */
function walk(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith(".js") ? [path.join(dir, d.name)] : []);
}
// Case-insensitive, and also catches local threshold identifiers such as
// STALE_AFTER_MS / staleAfter / withholdAfter / stale_after (#146): a file
// that names one is keeping its own freshness threshold.
const THRESHOLD_RE = /(stale|withhold)_?after/i;
// Explicit, reviewed exceptions. Each entry must still match (checked below),
// so a fixed file cannot leave a stale allowlist behind.
const THRESHOLD_ALLOWLIST = new Map([
  // #146: rankings compares the published ranking snapshot's cache age, in
  // seconds, against opts.staleAfterSeconds supplied by its caller. That is
  // the /v1 rankings envelope's own `stale` status (a separate surface with
  // its own contract), not one of the registry's per-dataset budgets.
  [path.join("worker", "handlers", "v1", "rankings.js"), "#146 rankings snapshot cache age (seconds), separate surface"],
]);
const matching = walk("worker").filter((f) => f !== path.join("worker", "lib", "freshness.js"))
  .filter((f) => THRESHOLD_RE.test(fs.readFileSync(path.join(root, f), "utf8")));
const offenders = matching.filter((f) => !THRESHOLD_ALLOWLIST.has(f));
check("no worker file other than freshness.js names a stale/withhold threshold (case-insensitive)", offenders.length === 0, offenders);
const staleAllow = [...THRESHOLD_ALLOWLIST.keys()].filter((f) => !matching.includes(f));
check("threshold allowlist holds only files that still match (no stale entries)", staleAllow.length === 0, staleAllow);
check("the lint pattern catches the identifiers it is meant to",
  ["STALE_AFTER_MS", "staleAfter", "withholdAfter", "stale_after_ms", "WITHHOLD_AFTER_MS"].every((w) => THRESHOLD_RE.test(w))
  && !THRESHOLD_RE.test("stale") && !THRESHOLD_RE.test("withheld_after"));

/* ---------- registry completeness: every dataset a handler names has a row (#146) ---------- */
// Literal dataset names passed to freshness()/budgetFor()/withholdSeconds(),
// keys of freshnessReport({...}) and values of a FRESHNESS_DATASET map must
// all be DATASETS keys. A call with a non-literal dataset must be listed
// below with how its value is bounded, so a new dynamic call cannot slip by.
function datasetRefs(code) {
  const src = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const lit = [], dynamic = [];
  for (const m of src.matchAll(/\b(freshness|budgetFor|withholdSeconds)\(\s*([^,)]+)/g)) {
    const arg = m[2].trim();
    const q = /^(["'`])([A-Za-z0-9_]+)\1$/.exec(arg);
    if (q) lit.push(q[2]);
    else dynamic.push(`${m[1]}(${arg})`);
  }
  for (const m of src.matchAll(/freshnessReport\(\s*\{([^}]*)\}/g)) for (const k of m[1].matchAll(/([A-Za-z0-9_]+)\s*:/g)) lit.push(k[1]);
  for (const m of src.matchAll(/FRESHNESS_DATASET\s*=\s*\{([^}]*)\}/g)) for (const v of m[1].matchAll(/:\s*["']([A-Za-z0-9_]+)["']/g)) lit.push(v[1]);
  for (const m of src.matchAll(/\bageCheck\([^,]+,\s*["']([A-Za-z0-9_]+)["']/g)) lit.push(m[1]);
  return { lit, dynamic };
}
const DYNAMIC_ALLOWLIST = new Map([
  [path.join("worker", "handlers", "ingest-market.js") + "|freshness(FRESHNESS_DATASET[kind])", "values of the FRESHNESS_DATASET literal map, checked above"],
  [path.join("worker", "lib", "source-policy.js") + "|freshness(dataset)", "ageCheck's argument; every ageCheck call passes a literal, checked above"],
  [path.join("worker", "lib", "score-freshness.js") + "|freshness(i.dataset)", "a score input's dataset; freshness() throws budget-unset for an unknown name (tested below)"],
  [path.join("worker", "lib", "source-monitor.js") + "|freshness(last.freshness_dataset)", "probe data_time.dataset; freshness() throws budget-unset for an unknown name, and probe definitions are not in the repository yet (#195, #201)"],
]);
{
  const sites = [];
  const unknown = [];
  for (const f of walk("worker").filter((f) => f !== path.join("worker", "lib", "freshness.js") && f !== path.join("worker", "lib", "chain", "health.js"))) {
    const src = fs.readFileSync(path.join(root, f), "utf8");
    if (!/freshness|budgetFor|withholdSeconds/.test(src)) continue;
    const { lit, dynamic } = datasetRefs(src);
    for (const d of lit) { sites.push(`${f}:${d}`); if (!(d in DATASETS)) unknown.push(`${f}:${d}`); }
    for (const d of dynamic) if (!DYNAMIC_ALLOWLIST.has(`${f}|${d}`) && !/^freshness\(\{/.test(d)) unknown.push(`${f}:dynamic ${d}`);
  }
  check("every dataset name a worker file passes to the freshness registry has a registry row (#146)", unknown.length === 0 && sites.length >= 6, { unknown, sites });
  const used = new Set(sites.map((x) => x.split(":").pop()));
  check("the scan finds the known users (price, supply, protocol catalog, sanctions)",
    ["price_observation", "supply_observation", "protocol_catalog", "sanctions_list"].every((d) => used.has(d)), [...used]);
  const probe = datasetRefs(`freshness("token_prices", t); freshnessReport({ wallet_scores: x }); const FRESHNESS_DATASET = { a: "nope" }; freshness(someVar, t);`);
  check("the scan catches an unregistered literal, report key and map value, and reports a dynamic call",
    ["token_prices", "wallet_scores", "nope"].every((d) => probe.lit.includes(d) && !(d in DATASETS)) && probe.dynamic.includes("freshness(someVar)"), probe);
  const staleDyn = [...DYNAMIC_ALLOWLIST.keys()].filter((k) => { const [f, d] = k.split("|"); return !fs.existsSync(path.join(root, f)) || !datasetRefs(fs.readFileSync(path.join(root, f), "utf8")).dynamic.includes(d); });
  check("the dynamic allowlist holds only calls that still exist", staleDyn.length === 0, staleDyn);
}

/* ---------- wallet score as_of / freshness and expired-input exclusion (#146) ---------- */
{
  const { scoreFreshness, excludeExpiredInputs, EXCLUSION_REASON } = await import("../worker/lib/score-freshness.js");
  const { coverageOf } = await import("../worker/lib/score.js");
  const W = DATASETS.wallet_score;
  const iso = (t) => new Date(t).toISOString();
  const fx = (age) => scoreFreshness(iso(NOW - age), NOW);
  const f0 = fx(0);
  check("scoreFreshness: a score computed now is fresh, as_of is its ISO time, age 0, provisional budget, wallet_score dataset",
    f0.as_of === iso(NOW) && f0.freshness.state === FRESHNESS.FRESH && f0.freshness.age_seconds === 0
      && f0.freshness.dataset === "wallet_score" && f0.freshness.budget === "provisional"
      && f0.freshness.stale_budget_seconds === W.withhold_after_ms / 1000, f0);
  check("scoreFreshness: exactly at the wallet_score stale budget is fresh (inclusive, #759); one ms later is stale",
    fx(W.stale_after_ms).freshness.state === FRESHNESS.FRESH && fx(W.stale_after_ms + 1).freshness.state === FRESHNESS.STALE);
  check("scoreFreshness: at the withhold budget it is expired",
    fx(W.withhold_after_ms).freshness.state === FRESHNESS.EXPIRED);
  const un = scoreFreshness(undefined, NOW);
  check("scoreFreshness: no as_of → as_of null, unknown-age, age null",
    un.as_of === null && un.freshness.state === FRESHNESS.UNKNOWN_AGE && un.freshness.age_seconds === null, un);
  check("scoreFreshness: a future as_of beyond clock skew is invalid-age",
    scoreFreshness(NOW + CLOCK_SKEW_MS + 1, NOW).freshness.state === FRESHNESS.INVALID_AGE);
  check("scoreFreshness: agrees with freshness() at every wallet_score boundary",
    [0, W.stale_after_ms - 1, W.stale_after_ms, W.stale_after_ms + 1, W.withhold_after_ms - 1, W.withhold_after_ms]
      .every((a) => fx(a).freshness.state === freshness("wallet_score", NOW - a, NOW).freshness));

  // API fixture shape: a scored wallet with one input past its withhold budget.
  const pillars = {
    loan_reliability:    { weight: 0.35, real: true, value: 80, rationale: "x" },
    portfolio_health:    { weight: 0.25, real: true, value: 70, rationale: "x" },
    liquidity_provision: { weight: 0.15, real: false, value: 50, rationale: "x" },
    governance:          { weight: 0.10, real: true, value: 55, voteCount: 2, rationale: "x" },
    account_age:         { weight: 0.15, real: true, value: 85, rationale: "x" },
  };
  const before = JSON.stringify(pillars);
  const G = DATASETS.governance_votes, P = DATASETS.price_observation;
  const inputs = [
    { input: "governance", pillar: "governance", dataset: "governance_votes", as_of: iso(NOW - G.withhold_after_ms - 1) },
    { input: "prices", pillar: "portfolio_health", dataset: "price_observation", as_of: iso(NOW - P.stale_after_ms - 1) },
    { input: "loans", pillar: "loan_reliability", dataset: "supply_observation", as_of: iso(NOW) },
  ];
  const r = excludeExpiredInputs(pillars, inputs, NOW);
  const ex = r.inputs_excluded;
  check("expired input: listed once with its reason, status unavailable and its last as_of",
    ex.length === 1 && ex[0].input === "governance" && ex[0].reason === "input_expired" && ex[0].status === "unavailable"
      && ex[0].freshness === FRESHNESS.EXPIRED && ex[0].as_of === inputs[0].as_of, ex);
  check("expired input: its pillar becomes a neutral placeholder (real:false, value 50), weight kept, reason on the pillar",
    r.pillars.governance.real === false && r.pillars.governance.value === 50 && r.pillars.governance.weight === 0.10
      && r.pillars.governance.excluded === "input_expired" && !("voteCount" in r.pillars.governance), r.pillars.governance);
  check("expired input: coverage drops by exactly the excluded pillar's weight",
    r.coverage === Number((coverageOf(pillars) - 0.10).toFixed(4)) && r.coverage === 0.75, { before: coverageOf(pillars), after: r.coverage });
  check("stale input: kept (pillar unchanged) and listed as stale, not excluded",
    r.pillars.portfolio_health.real === true && r.pillars.portfolio_health.value === 70
      && r.inputs_stale.length === 1 && r.inputs_stale[0].input === "prices" && r.inputs_stale[0].status === "stale", r.inputs_stale);
  check("fresh input: untouched and not listed", r.pillars.loan_reliability.value === 80 && !ex.concat(r.inputs_stale).some((x) => x.input === "loans"));
  check("the pillars passed in are not changed", JSON.stringify(pillars) === before);
  const noAge = excludeExpiredInputs(pillars, [{ input: "governance", pillar: "governance", dataset: "governance_votes" }], NOW);
  check("an input with no as_of is excluded as unknown-age (treated as expired)",
    noAge.inputs_excluded[0]?.reason === EXCLUSION_REASON["unknown-age"] && noAge.pillars.governance.real === false, noAge.inputs_excluded);
  const future = excludeExpiredInputs(pillars, [{ input: "governance", pillar: "governance", dataset: "governance_votes", as_of: NOW + CLOCK_SKEW_MS + 1 }], NOW);
  check("an input dated in the future is excluded as invalid-age", future.inputs_excluded[0]?.reason === "input_age_invalid", future.inputs_excluded);
  let threw = null;
  try { excludeExpiredInputs(pillars, [{ input: "x", pillar: "governance", dataset: "not_a_dataset", as_of: NOW }], NOW); } catch (e) { threw = e; }
  check("an input naming an unregistered dataset fails (budget-unset), never defaults to fresh", threw && /budget-unset/.test(threw.message), threw && threw.message);
  const none = excludeExpiredInputs(pillars, [], NOW);
  check("no dated inputs: nothing excluded, coverage as computed by the engine", none.inputs_excluded.length === 0 && none.coverage === coverageOf(pillars));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} freshness checks passed`);
process.exit(failed.length ? 1 : 0);
