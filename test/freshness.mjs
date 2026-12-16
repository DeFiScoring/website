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

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} freshness checks passed`);
process.exit(failed.length ? 1 : 0);
