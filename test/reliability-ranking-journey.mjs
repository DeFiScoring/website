// test/reliability-ranking-journey.mjs — Reliability E7 (#759), seeded ranking journey.
// ----------------------------------------------------------------------------
// test/reliability-release-gate.mjs drives the release-gate kernel with
// hand-written payload objects. This suite reads the real /api/v1 handlers
// (worker/handlers/v1/index.js) over the real migrations, with the seeded
// synthetic cohort of test/lib/v1-world.mjs, and judges the whole journey
// with worker/lib/reliability/ranking-journey.js:
//
//   ranking → snapshot list → coverage → corrections → each ranked member's
//   capitalization detail and history, all tied to one release and snapshot.
//
// Each scenario injects one fault and checks that it yields its own hold
// reason while every route still answers HTTP 200. Two kinds of injection:
//   db        the fixture database is altered after publication, as a restored
//             table or a writer that bypassed the guards would leave it. The
//             immutability triggers are dropped on this in-memory copy only.
//   response  the body is altered between the handler and the reader, as a
//             cache, alias or proxy fault would.
//
// Synthetic only: nothing is fetched, deployed or published, and the verdict
// never counts toward user success. The rendered research page (E7/6) is not
// exercised here.
//
//   node test/reliability-ranking-journey.mjs                 run
//   node test/reliability-ranking-journey.mjs --record <file> also write the record
// ----------------------------------------------------------------------------
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { rankingJourneyFindings } from "../scripts/release-evidence.mjs";
import { buildV1World, NOW, T } from "./lib/v1-world.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { journeyPlan, evaluateJourney, JOURNEY_HOLD, RANKING_JOURNEY_VERSION } from "../worker/lib/reliability/ranking-journey.js";
import { HOLD_REASON, ROUTE_CLASS, inspectRanking } from "../worker/lib/reliability/release-gate.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RECORD = path.join(root, "docs/rehearsals/2026-12-18-ranking-journey.json");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const REVISION = "rev:fixture-759";
const H = 3600000, DAY = 24 * H;
// The seeded world's observations are taken at T − 1 h and the journey reads
// at NOW = T + 2 days, so every fact is 2 days 1 hour old at the seeded clock.
const FACT_AGE_S = (NOW - (T - H)) / 1000;

// Drop every trigger on the throwaway in-memory database, so a scenario can
// leave it as a restore or a guard-bypassing writer would.
function bypassGuards(db) {
  for (const { name } of db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) db.db.exec(`DROP TRIGGER "${name}"`);
}

// The release evidence is taken from the database at publication, not from
// the routes under test.
async function releaseEvidence(db) {
  const h = await db.prepare("SELECT * FROM rank_snapshots WHERE cohort_id = 'fungible' AND status = 'published'").first();
  const rows = (await db.prepare("SELECT subject_id FROM rank_snapshot_rows WHERE snapshot_id = ? AND row_status = 'ranked' ORDER BY rank").bind(h.snapshot_id).all()).results;
  return {
    release_revision: REVISION, cohort: h.cohort_id, snapshot_id: h.snapshot_id, content_hash: h.content_hash, ranked: h.n_ranked,
    policy_versions: { inclusion: h.inclusion_policy_version, source: h.source_policy_version, netting: h.netting_policy_version, arithmetic: h.arithmetic_version, builder: h.builder_version },
    subjects: rows.map((r) => r.subject_id),
  };
}

async function readJourney(db, expected, { now = NOW } = {}) {
  const out = {};
  for (const p of journeyPlan({ cohort: expected.cohort, subjects: expected.subjects })) {
    const res = await handleV1(new Request("https://journey.invalid" + p.path), { HEALTH_DB: db }, { now: () => now });
    out[p.key] = { status: res.status, content_type: res.headers.get("content-type") || "", text: await res.text() };
  }
  return out;
}

const editBody = (r, fn) => { const b = JSON.parse(r.text); fn(b); return { ...r, text: JSON.stringify(b) }; };
const all200 = (v) => v.route_verdicts.every((x) => x.http_status === 200);

// One scenario: a fresh world, its release evidence, an optional db fault, the
// real routes, an optional response fault, then the verdict.
async function scenario({ db: dbFault, response: resFault, expect: patchExpected, revision = REVISION, budget_s = FACT_AGE_S, clock = NOW } = {}) {
  const w = await buildV1World();
  const expected = await releaseEvidence(w.db);
  if (dbFault) { bypassGuards(w.db); await dbFault(w.db, expected); }
  let responses = await readJourney(w.db, expected, { now: clock });
  if (resFault) responses = resFault(responses, expected) || responses;
  const exp = patchExpected ? patchExpected({ ...expected }) : expected;
  return { verdict: evaluateJourney({ responses, expected: exp, revision_identity: revision, clock_ms: clock, budget_s }), expected, responses };
}

const record = { schema: "ranking-journey-record/1", issue: "#759", session: "DFS-20261218-S34", journey_version: RANKING_JOURNEY_VERSION,
  simulation: "local: real /api/v1 handlers over node:sqlite with the repository migrations; not a preview, not a remote run",
  seeded_clock: new Date(NOW).toISOString(), fixture: "test/lib/v1-world.mjs (seeded ids)", scenarios: [] };
function keep(name, injection, v, extra = {}) {
  record.scenarios.push({ name, injection, pass: v.pass, hold_reasons: v.hold_reasons, all_routes_200: all200(v),
    identities: v.identities, ...extra });
}

// ---------------------------------------------------------------------------
// Baseline: the coherent journey passes, at the inclusive boundary.
// ---------------------------------------------------------------------------
const base = await scenario();
{
  const v = base.verdict;
  check("baseline: every journey route answers HTTP 200 with JSON", all200(v) && v.route_verdicts.every((x) => x.class === ROUTE_CLASS.OK), v.route_verdicts);
  check("baseline: the journey covers ranking, snapshots, coverage, corrections and a detail and history read per ranked member",
    v.route_verdicts.length === 4 + 2 * base.expected.subjects.length && base.expected.subjects.length === 4, v.route_verdicts.map((x) => x.key));
  check("baseline: a coherent journey passes with no hold", v.pass && v.holds.length === 0, v.holds);
  check("baseline: observed identities equal the release evidence", JSON.stringify(v.identities.observed) === JSON.stringify(v.identities.expected), v.identities);
  check("baseline: every served value is reproduced from the served price and supply", !v.hold_reasons.includes(JOURNEY_HOLD.VALUE_NOT_REPRODUCIBLE), v.holds);
  check("baseline: a fact exactly at the budget is fresh (inclusive)", v.facts.every((f) => f.fact_age_s === FACT_AGE_S && f.fresh), v.facts);
  check("baseline: the verdict is synthetic and never counts toward user success",
    v.synthetic === true && v.counts_toward_user_success === false && v.route_verdicts.every((x) => x.counts_toward_user_success === false), v);
  keep("baseline", "none", v, { budget_s: FACT_AGE_S });
  const again = await scenario();
  const digest = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
  check("baseline: two runs of the seeded journey give the same verdict and the same response bytes",
    digest(again.verdict) === digest(v) && digest(again.responses) === digest(base.responses), null);
  record.baseline_digest = { verdict: digest(v).slice(0, 16), responses: digest(base.responses).slice(0, 16) };
}

// ---------------------------------------------------------------------------
// E7/1 through the real routes: the boundary and republication.
// ---------------------------------------------------------------------------
{
  const v = (await scenario({ budget_s: FACT_AGE_S - 1 })).verdict;
  check("E7/1: one second past the budget fails freshness for every member, with all routes 200",
    !v.pass && all200(v) && v.holds.filter((h) => h.reason === JOURNEY_HOLD.STALE_FACT).length === 4 && v.hold_reasons.length === 1, v.hold_reasons);
  keep("budget-plus-one-second", "budget set 1 s below the fact age", v, { budget_s: FACT_AGE_S - 1 });
}
{
  // A seven-day-old price republished one second before the seeded clock.
  const { verdict: v, responses } = await scenario({
    db: async (db, e) => {
      const ids = JSON.parse((await db.prepare("SELECT inputs FROM rank_snapshot_rows WHERE subject_id = ? AND snapshot_id = ?").bind(e.subjects[0], e.snapshot_id).first()).inputs);
      await db.prepare("UPDATE price_observations SET observed_at = ? WHERE obs_id = ?").bind(NOW - 7 * DAY, ids.price_obs_id).run();
      await db.prepare("UPDATE rank_snapshots SET published_at = ? WHERE snapshot_id = ?").bind(new Date(NOW - 1000).toISOString(), e.snapshot_id).run();
    },
  });
  const rk = JSON.parse(responses.ranking.text);
  const stale = v.holds.filter((h) => h.reason === JOURNEY_HOLD.STALE_FACT);
  check("E7/1: republishing a seven-day-old observation one second ago does not renew its fact age",
    rk.meta.coverage.snapshot.published_at === new Date(NOW - 1000).toISOString() && stale.length === 1 && stale[0].subject === base.expected.subjects[0]
      && stale[0].observed === `${7 * 86400} s` && all200(v), { stale, published_at: rk.meta.coverage.snapshot.published_at });
  keep("republished-stale-fact", "db: price observed 7 days ago, snapshot published 1 s ago", v);
}

// ---------------------------------------------------------------------------
// E7/2 through the real routes: each injected inconsistency, all routes 200.
// ---------------------------------------------------------------------------
const E72 = [
  // Storage cannot hold a duplicate (UNIQUE (snapshot_id, rank), checked
  // below), so a duplicate reaches a reader only on the response path.
  ["duplicate ranks", "response: rank 3 served as rank 2 (page merge in transit)", HOLD_REASON.DUPLICATE_RANK,
    { response: (r) => ({ ...r, ranking: editBody(r.ranking, (b) => { b.data[2].rank = 2; }) }) }],
  ["reordered ranks", "response: the first two ranking rows swapped in transit", HOLD_REASON.REORDERED_RANKS,
    { response: (r) => ({ ...r, ranking: editBody(r.ranking, (b) => { [b.data[0], b.data[1]] = [b.data[1], b.data[0]]; }) }) }],
  ["missing timestamp", "response: the ranking's as_of dropped", HOLD_REASON.MISSING_TIMESTAMP,
    { response: (r) => ({ ...r, ranking: editBody(r.ranking, (b) => { b.meta.as_of = null; }) }) }],
  ["changed cohort denominator", "db: the withheld member counted as ranked (n_ranked 4 → 5, n_withheld 1 → 0)", HOLD_REASON.CHANGED_DENOMINATOR,
    { db: async (db, e) => db.prepare("UPDATE rank_snapshots SET n_ranked = 5, n_withheld = 0 WHERE snapshot_id = ?").bind(e.snapshot_id).run() }],
  ["unexpected policy revision", "db: inclusion policy 1.0.0 → 1.1.0 on the published header", HOLD_REASON.UNEXPECTED_POLICY_REVISION,
    { db: async (db, e) => db.prepare("UPDATE rank_snapshots SET inclusion_policy_version = '1.1.0' WHERE snapshot_id = ?").bind(e.snapshot_id).run() }],
  ["mismatched snapshot hash", "db: content_hash replaced on the published header", HOLD_REASON.MISMATCHED_SNAPSHOT_HASH,
    { db: async (db, e) => db.prepare("UPDATE rank_snapshots SET content_hash = ? WHERE snapshot_id = ?").bind("f".repeat(64), e.snapshot_id).run() }],
];
{
  const w = await buildV1World();
  const e = await releaseEvidence(w.db);
  bypassGuards(w.db);
  let refused = null;
  try { await w.db.prepare("UPDATE rank_snapshot_rows SET rank = 2 WHERE snapshot_id = ? AND rank = 3").bind(e.snapshot_id).run(); } catch (err) { refused = String(err.message); }
  check("E7/2: storage refuses a duplicate rank even with the update guards dropped (unique snapshot_id, rank)", /UNIQUE constraint failed/.test(refused || ""), refused);
}
for (const [label, injection, reason, s] of E72) {
  const v = (await scenario(s)).verdict;
  check(`E7/2: ${label} yields ${reason} while every route returns 200`, !v.pass && all200(v) && v.hold_reasons.includes(reason), v.hold_reasons);
  keep(label, injection, v);
}

// ---------------------------------------------------------------------------
// Financially wrong releases that answer 200 everywhere.
// ---------------------------------------------------------------------------
{
  // Ranks 1 and 2 swapped in storage: the route serves 1, 2, 3, 4 in order, so
  // the rank sequence looks perfect. Only the values show the error.
  const s = { db: async (db, e) => {
    await db.prepare("UPDATE rank_snapshot_rows SET rank = 99 WHERE snapshot_id = ? AND rank = 1").bind(e.snapshot_id).run();
    await db.prepare("UPDATE rank_snapshot_rows SET rank = 1 WHERE snapshot_id = ? AND rank = 2").bind(e.snapshot_id).run();
    await db.prepare("UPDATE rank_snapshot_rows SET rank = 2 WHERE snapshot_id = ? AND rank = 99").bind(e.snapshot_id).run();
  } };
  const { verdict: v, responses } = await scenario(s);
  const served = JSON.parse(responses.ranking.text).data.filter((r) => r.rank_status === "ranked").map((r) => r.rank);
  check("financial: swapped ranks in storage are served as a perfect 1..4 sequence", JSON.stringify(served) === "[1,2,3,4]", served);
  check("financial: the inverted order yields rank_value_inversion with all routes 200",
    !v.pass && all200(v) && v.hold_reasons.includes(JOURNEY_HOLD.RANK_VALUE_INVERSION) && !v.hold_reasons.includes(HOLD_REASON.REORDERED_RANKS), v.hold_reasons);
  check("financial: the served subject order no longer matches the release evidence", v.hold_reasons.includes(JOURNEY_HOLD.COHORT_IDENTITY_MISMATCH), v.hold_reasons);
  keep("rank-value inversion", "db: ranks 1 and 2 swapped", v);
}
{
  // A cap value rewritten in storage, header untouched: order, hash, counts,
  // policies and timestamps all still agree. Only recomputation catches it.
  const s = { db: async (db, e) => db.prepare("UPDATE rank_snapshot_rows SET cap_value = '10600000.000000' WHERE snapshot_id = ? AND rank = 1").bind(e.snapshot_id).run() };
  const { verdict: v, responses } = await scenario(s);
  check("financial: a silently rewritten value yields value_not_reproducible and nothing else, with all routes 200",
    !v.pass && all200(v) && JSON.stringify(v.hold_reasons) === JSON.stringify([JOURNEY_HOLD.VALUE_NOT_REPRODUCIBLE]), v.hold_reasons);
  // Control: the release-gate kernel alone, fed the same served payload, passes it.
  const rk = JSON.parse(responses.ranking.text), snap = rk.meta.coverage.snapshot;
  const payload = { ranks: rk.data.filter((r) => r.rank != null).map((r) => r.rank), timestamp: rk.meta.as_of, cohort_denominator: snap.universe.ranked,
    expected_denominator: base.expected.ranked, policy_revision: snap.policy_versions.inclusion, expected_policy_revision: base.expected.policy_versions.inclusion,
    snapshot_hash: snap.content_hash, expected_snapshot_hash: base.expected.content_hash };
  check("financial (control): the release-gate kernel alone passes the same corrupt payload, so the journey check is load-bearing", inspectRanking(payload) === null, inspectRanking(payload));
  keep("silent value corruption", "db: rank 1 cap_value 10500000 → 10600000, header untouched", v);
}
{
  // A stale cache serves an old capitalization detail beside a fresh ranking.
  const s = { response: (r, e) => ({ ...r, [`detail:${e.subjects[1]}`]: editBody(r[`detail:${e.subjects[1]}`], (b) => { b.data.circulating_market_cap.value = "8400000.000000"; }) }) };
  const v = (await scenario(s)).verdict;
  check("cross-route: a detail that disagrees with the ranking yields cross_route_mismatch with all routes 200",
    !v.pass && all200(v) && v.holds.some((h) => h.reason === JOURNEY_HOLD.CROSS_ROUTE_MISMATCH && h.field === "value"), v.holds);
  keep("stale detail cache", "response: one detail value changed", v);
}
{
  const s = { response: (r, e) => ({ ...r, [`history:${e.subjects[2]}`]: editBody(r[`history:${e.subjects[2]}`], (b) => { b.data[0].rank = 4; }) }) };
  const v = (await scenario(s)).verdict;
  check("cross-route: a history point that disagrees with the ranking yields cross_route_mismatch",
    !v.pass && v.holds.some((h) => h.reason === JOURNEY_HOLD.CROSS_ROUTE_MISMATCH && h.route.endsWith("/history")), v.holds);
  keep("history disagrees", "response: one history rank changed", v);
}
{
  // Only the ranking carries the wrong hash; the snapshot list is right. Each
  // route's hash is checked on its own, not only through the other.
  const v = (await scenario({ response: (r) => ({ ...r, ranking: editBody(r.ranking, (b) => { b.meta.coverage.snapshot.content_hash = "e".repeat(64); }) }) })).verdict;
  check("identity: a ranking whose hash differs from its own snapshot list entry yields mismatched_snapshot_hash on the ranking route",
    !v.pass && v.holds.some((h) => h.reason === HOLD_REASON.MISMATCHED_SNAPSHOT_HASH && h.route === "/api/v1/rankings/fungible")
      && !v.holds.some((h) => h.reason === HOLD_REASON.MISMATCHED_SNAPSHOT_HASH && h.route.endsWith("/snapshots")), v.holds);
  keep("ranking hash differs from snapshot list", "response: ranking content_hash changed in transit", v);
}
{
  const v = (await scenario({ expect: (e) => ({ ...e, snapshot_id: e.snapshot_id.replace(/:r1$/, ":r2") }) })).verdict;
  check("identity: evidence for a different snapshot than the one served yields cohort_identity_mismatch", !v.pass && v.hold_reasons.includes(JOURNEY_HOLD.COHORT_IDENTITY_MISMATCH), v.hold_reasons);
  keep("evidence for another snapshot", "release evidence names snapshot r2", v);
}

// ---------------------------------------------------------------------------
// E7/3 and E7/4 through the journey: route classes, missing results, revision.
// ---------------------------------------------------------------------------
{
  const v = (await scenario({ response: (r) => ({ ...r, ranking: { status: 200, content_type: "text/html; charset=utf-8", text: "<!doctype html><title>Error</title>" } }) })).verdict;
  const rv = v.route_verdicts.find((x) => x.key === "ranking");
  check("E7/3: a ranking route answering 200 with HTML is classified api_html_failure and is a missing result",
    rv.class === ROUTE_CLASS.API_HTML_FAILURE && rv.http_status === 200 && v.hold_reasons.includes(HOLD_REASON.MISSING_APPLICABLE_RESULT), { rv, reasons: v.hold_reasons });
  keep("ranking API returns HTML", "response: ranking body replaced by an HTML error page, status 200", v);
}
{
  const v = (await scenario({ response: (r) => { const o = { ...r }; delete o.corrections; return o; } })).verdict;
  check("E7/4: a missing applicable result (corrections not read) fails the journey", !v.pass && JSON.stringify(v.hold_reasons) === JSON.stringify([HOLD_REASON.MISSING_APPLICABLE_RESULT]), v.hold_reasons);
  keep("missing applicable result", "response: corrections route not read", v);
}
{
  const v = (await scenario({ revision: "rev:other-build" })).verdict;
  check("E7/4: evidence from another build fails on inconsistent_revision_identity", !v.pass && JSON.stringify(v.hold_reasons) === JSON.stringify([HOLD_REASON.INCONSISTENT_REVISION_IDENTITY]), v.hold_reasons);
  keep("inconsistent revision identity", "candidate reports another revision", v);
}
{
  // Every hold carries an expected response and the owning issue.
  const v = (await scenario({ db: async (db, e) => db.prepare("UPDATE rank_snapshots SET n_ranked = 5, n_withheld = 0 WHERE snapshot_id = ?").bind(e.snapshot_id).run() })).verdict;
  check("runbook: every hold carries an effect, a first action and the owning issue",
    v.holds.length > 0 && v.holds.every((h) => h.expected_response && h.expected_response.effect && h.expected_response.action && h.expected_response.owner_issue === "#759"), v.holds);
}

// ---------------------------------------------------------------------------
// The release evidence report reads the verdict (scripts/release-evidence.mjs).
// ---------------------------------------------------------------------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journey-"));
  const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof text === "string" ? text : JSON.stringify(text)); return f; };
  const env = { ...process.env }; delete env.GITHUB_STEP_SUMMARY;
  const serving = file("att.json", { state: "match", checked_at: new Date(NOW).toISOString(), worker: { sha: REVISION }, site: { sha: REVISION } });
  const report = (...args) => {
    const out = path.join(dir, "evidence.json"); fs.rmSync(out, { force: true });
    const x = spawnSync(process.execPath, [path.join(root, "scripts/release-evidence.mjs"), "report", "--attestation", serving, "--out", out, ...args], { encoding: "utf8", env });
    const ev = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
    return { status: x.status, stdout: x.stdout, stderr: x.stderr, ev, codes: (ev?.findings || []).map((f) => f.code).filter((c) => c.startsWith("ranking-journey")) };
  };
  const brief = (x) => ({ status: x.status, codes: x.codes, err: x.stderr.slice(0, 300) });

  let x = report();
  check("report: without a verdict the row says not run, and nothing changes", x.status === 0 && x.codes.length === 0 && !("ranking_journey" in x.ev) && x.stdout.includes("| Ranking journey | not run |"), brief(x));
  x = report("--ranking-journey", file("pass.json", base.verdict));
  check("report: a passing journey for the served revision adds no finding; routes, ids and seeded clock are attached and labelled synthetic",
    x.status === 0 && x.codes.length === 0 && x.ev.ranking_journey.route_verdicts.length === base.verdict.route_verdicts.length
      && x.ev.ranking_journey.identities.observed.snapshot_id && x.ev.ranking_journey.seeded_clock.now && /Ranking journey \| passed.*synthetic/.test(x.stdout), brief(x));

  const missing = (await scenario({ response: (rs) => { delete rs.corrections; } })).verdict;
  x = report("--ranking-journey", file("missing.json", missing));
  check("report: a missing applicable result fails the check", x.status === 1 && x.codes[0] === "ranking-journey-held" && x.stdout.includes(HOLD_REASON.MISSING_APPLICABLE_RESULT) && x.stdout.includes("hold the release"), brief(x));
  const other = (await scenario({ revision: "rev:other" })).verdict;
  x = report("--ranking-journey", file("other.json", other));
  check("report: an inconsistent revision identity fails the check, as a hold and against the served revision",
    x.status === 1 && JSON.stringify(x.codes) === JSON.stringify(["ranking-journey-held", "ranking-journey-other-revision"]), brief(x));
  const wrong = (await scenario({ db: async (db, e) => db.prepare("UPDATE rank_snapshots SET n_ranked = 5, n_withheld = 0 WHERE snapshot_id = ?").bind(e.snapshot_id).run() })).verdict;
  x = report("--ranking-journey", file("wrong.json", wrong));
  check("report: a wrong ranking fails the check although every route answered 200", all200(wrong) && x.status === 1 && x.ev.verdict === "attention" && x.stdout.includes("hold publication"), brief(x));

  for (const [label, f] of [["absent file", path.join(dir, "none.json")], ["not JSON", file("bad.json", "<html>")], ["empty object", file("empty.json", {})],
    ["pass with holds", file("forged.json", { ...missing, pass: true })], ["no routes read", file("noroutes.json", { ...base.verdict, route_verdicts: [] })]]) {
    x = report("--ranking-journey", f);
    check(`report: ${label} is unread and fails, never a pass`, x.status === 1 && JSON.stringify(x.codes) === JSON.stringify(["ranking-journey-unread"]), brief(x));
  }
  for (const args of [["--ranking-journey"], ["--ranking-journey", "--fail-on", "schedule-gap"]]) {
    x = report(...args);
    check(`report: ${args.join(" ")} without a file is a usage error`, x.status === 2 && x.ev === null, brief(x));
  }
  check("report: with no served revision known, a passing journey is unmatched, not accepted",
    rankingJourneyFindings(base.verdict, { servedRevision: null })[0]?.code === "ranking-journey-unmatched");
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// The committed record matches this run.
// ---------------------------------------------------------------------------
const recordArg = process.argv.indexOf("--record");
if (recordArg > 0) {
  fs.writeFileSync(process.argv[recordArg + 1] || RECORD, JSON.stringify(record, null, 2) + "\n");
  console.log("record written");
}
if (fs.existsSync(RECORD)) {
  const committed = JSON.parse(fs.readFileSync(RECORD, "utf8"));
  const shape = (r) => r.scenarios.map((s) => [s.name, s.pass, s.hold_reasons, s.all_routes_200]);
  check("record: docs/rehearsals/2026-12-18-ranking-journey.json matches this run's scenarios and verdicts",
    JSON.stringify(shape(committed)) === JSON.stringify(shape(record)) && committed.baseline_digest?.verdict === record.baseline_digest.verdict, { committed: shape(committed), now: shape(record) });
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
