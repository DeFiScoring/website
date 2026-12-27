/* The rank snapshot builder job and the immutable copy of each published
 * snapshot (#165; storage rules of #114 / #196).
 * Synthetic catalogue: test/lib/cohort-world.mjs, real migrations, an
 * in-memory bucket. No network, no live data. The records below exist only to
 * drive the code; no person reviewed or approved anything.
 * Standalone: `node test/build-snapshot.mjs`.
 */
import { TERMS } from "./lib/test-licences.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { cohortWorld, FIXTURE_POLICY, SOURCES, T, MIN, H, DAY, MAX_AGE_S } from "./lib/cohort-world.mjs";
import { createFakeR2 } from "./lib/fake-r2.mjs";
import { runSnapshotBuild, declarationProblems, crawlState, MAX_TIMES_PER_TICK } from "../worker/handlers/build-snapshot.js";
import { archiveSnapshot, verifySnapshotArchive, findSnapshotArchive, archiveText } from "../worker/lib/snapshot-archive.js";
import { evidenceStoreFromEnv } from "../worker/lib/evidence-runtime.js";
import { expire, readObject } from "../worker/lib/evidence-store.js";
import { createControlRecord } from "../worker/lib/recovery-fence.js";
import { advanceCheckpoint, readCheckpoint, withJobRun } from "../worker/lib/jobs.js";
import { buildSnapshot, loadSnapshot } from "../worker/lib/rank-snapshot.js";
import { submitRequest, stewardAction } from "../worker/lib/corrections.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iso = (t) => new Date(t).toISOString();
const quiet = async (fn) => { const { warn, error } = console; console.warn = console.error = () => {}; try { return await fn(); } finally { console.warn = warn; console.error = error; } };

const REG = { schema: "source-licences/1", reviewed_at: "2026-12-01", licences: ["src:venue", "src:agg", "src:chain"].map((s) => (
  { licence_id: `lic-${s}`, source: s, state: "active", redistribution: "api", attribution: null, upstreams: [s], effective: "2026-12-01", expires: null, decision_ref: "test-decision", terms: TERMS() })) };
const GATES = Object.fromEntries(Object.entries({ entity_coverage: "0.1", withheld_rate: "0.9", unexplained_rank_changes: "0" }).map(([k, threshold]) => [k, { threshold, decision_ref: "test-decision" }]));
const COHORT = { cohort_id: "fungible", size: 25, cadence_s: 86400, max_observation_age_s: MAX_AGE_S, gates: GATES, decision_ref: "test-decision" };
const declare = (o = {}) => ({ schema: "rank-publications/1", sources: SOURCES, cohorts: [COHORT], publications: [], ...o });
const recordsOf = (r, o = {}) => ({ cohort_id: "fungible", snapshot_at: r.snapshot_at,
  reconstruction: { content_hash: r.content_hash, rank_digest: r.rank_digest, reviewer_kind: "human", reviewer_role: "independent_reviewer", independent: true, completed_at: iso(Date.parse(r.snapshot_at) + 15 * MIN), evidence_ref: "test-record" },
  approval: { content_hash: r.content_hash, decision: "go", approver_role: "designated_owner", decided_at: iso(Date.parse(r.snapshot_at) + 16 * MIN), decision_ref: "test-decision" }, ...o });

async function setup() {
  const w = await cohortWorld(), r2 = createFakeR2(), control = createControlRecord();
  const env = { HEALTH_DB: w.db, EVIDENCE_BUCKET: r2, ENVIRONMENT: "production", RANK_SNAPSHOT_JOB_ENABLED: "1",
    INGEST_SOURCES: JSON.stringify(SOURCES.map((s) => ({ source_id: s.source_id, adapter: "synthetic", partitions: ["a", "b"] }))) };
  const crawled = async (asOf, { source = null, partition = null, state = "fresh" } = {}) => {
    for (const s of SOURCES) for (const p of ["a", "b"]) {
      if ((source && s.source_id !== source) || (partition && p !== partition)) continue;
      const key = `${s.source_id}:${p}`, cp = await readCheckpoint(env, "ingest", key);
      await advanceCheckpoint(env, "ingest", key, { expectedVersion: cp.version, cursor: JSON.stringify({ cursor: null, state, last_complete_as_of: asOf }), asOf, now: asOf ?? T });
    }
  };
  const count = async (t) => (await w.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n;
  const tick = (o = {}, e = env) => runSnapshotBuild(e, { now: T + 10 * MIN, declaration: declare(), register: REG, sourcePolicy: FIXTURE_POLICY, control, ...o });
  return { ...w, w, r2, control, env, crawled, count, tick };
}
/** An open correction request that a steward marked disputed at `now`. */
async function dispute(y, key, now) {
  const q = await submitRequest(y.db, { subject_id: y.ids[key], field: "supply", claimed_value: "1", evidence_links: ["https://evidence.example.invalid/1"] }, { now });
  const a = await stewardAction(y.db, q.request_id, { actor: "steward:fixture", state: "under-review", disputed: true }, { now });
  if ((a.result ?? a.status) === "rejected") throw new Error(JSON.stringify(a));
}
const only = (r) => r.cohorts?.[0]?.results?.[0];

/* ------------------------------------------------- off, and nothing declared */
const x = await setup();
{
  const { RANK_SNAPSHOT_JOB_ENABLED, ...off } = x.env;
  const throwing = { ...off, get HEALTH_DB() { throw new Error("read"); } };
  check("off by default: skipped as disabled, the database is not touched", (await x.tick({}, throwing)).skipped === "disabled" && (await x.tick({}, { ...off, RANK_SNAPSHOT_JOB_ENABLED: "true" })).skipped === "disabled");
  check("outside production it refuses, unless an isolated database is declared", (await x.tick({}, { ...x.env, ENVIRONMENT: "preview" })).skipped === "non_production"
    && (await x.tick({}, { ...x.env, ENVIRONMENT: undefined })).skipped === "non_production" && (await x.tick({}, { ...x.env, ENVIRONMENT: "preview", RANK_SNAPSHOT_ALLOW_NON_PRODUCTION: "1" })).skipped === undefined);
  const shipped = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/rank-publications.json"), "utf8"));
  check("the shipped declaration is valid and empty: no cohort, source or approval", declarationProblems(shipped).length === 0 && ["cohorts", "sources", "publications"].every((k) => shipped[k].length === 0));
  check("…so an enabled job builds nothing", (await runSnapshotBuild(x.env, { now: T })).skipped === "no_cohort_declared");
}

/* ------------------------------------------------------------ declaration */
for (const [name, d, want] of [
  ["another schema", { ...declare(), schema: "x" }, "schema"],
  ["a missing list", { schema: "rank-publications/1", cohorts: [], sources: [] }, "publications must be a list"],
  ["an RWA or NFT cohort", declare({ cohorts: [{ ...COHORT, cohort_id: "rwa" }] }), "not a cohort this job builds"],
  ["a cohort declared twice", declare({ cohorts: [COHORT, COHORT] }), "declared twice"],
  ["no size", declare({ cohorts: [{ ...COHORT, size: undefined }] }), "size must be"],
  ["an age of zero", declare({ cohorts: [{ ...COHORT, max_observation_age_s: 0 }] }), "max_observation_age_s must be"],
  ["values without a decision", declare({ cohorts: [{ ...COHORT, decision_ref: " " }] }), "no decision_ref"],
  ["an unknown gate", declare({ cohorts: [{ ...COHORT, gates: { coverage: {} } }] }), "unknown gate"],
  ["a cohort without sources", declare({ sources: [] }), "without a source register"],
  ["a source without a licence class", declare({ sources: [{ ...SOURCES[0], licence_class: "" }] }), "no licence_class"],
  ["a record for a time off the schedule", declare({ publications: [{ cohort_id: "fungible", snapshot_at: iso(T + H) }] }), "not a snapshot time"],
  ["a record without a full time", declare({ publications: [{ cohort_id: "fungible", snapshot_at: "2026-12-20" }] }), "ISO-8601"],
  ["a record for an undeclared cohort", declare({ publications: [{ cohort_id: "nft", snapshot_at: iso(T) }] }), "cohort is not declared"],
]) {
  const r = await x.tick({ declaration: d });
  check(`declaration refused: ${name}`, r.outcome === "failed" && r.errorClass === "declaration_invalid" && r.problems.some((p) => p.includes(want)), r);
}

/* -------------------------------------------------------- incomplete crawl */
{
  const none = only(await x.tick());
  check("no crawl recorded: nothing is built", none.state === "crawl-incomplete" && none.waiting.length === 8 && !none.content_hash, none);
  await x.crawled(T);
  await x.crawled(T - 1, { source: "src:chain", partition: "b" });
  const late = await x.tick();
  check("one partition complete only to a moment before: still incomplete, and it is named", only(late).state === "crawl-incomplete" && same(only(late).waiting, ["src:chain:b"]), only(late));
  check("waiting for the crawl is not a failure of the job", late.ok && late.outcome === "ok" && late.failed === 0 && late.published === 0);
  await x.crawled(null, { source: "src:chain", partition: "b", state: "unavailable" });
  check("a partition that never finished is not read as complete", only(await x.tick()).state === "crawl-incomplete");
  await x.crawled(T);
  const cfg = JSON.parse(x.env.INGEST_SOURCES);
  check("a declared source that ingestion does not read, or has disabled, makes it incomplete",
    same((await crawlState({ ...x.env, INGEST_SOURCES: JSON.stringify(cfg.slice(1)) }, SOURCES, T)).waiting, ["src:venue:not-configured"])
    && same((await crawlState({ ...x.env, INGEST_SOURCES: JSON.stringify(cfg.map((c, i) => (i ? c : { ...c, enabled: false }))) }, SOURCES, T)).waiting, ["src:venue:not-configured"])
    && (await crawlState({ ...x.env, INGEST_SOURCES: "not json" }, SOURCES, T)).complete === false);
  check("unreadable checkpoints are unavailable, not complete", await quiet(async () => (await crawlState({ ...x.env, HEALTH_DB: { prepare() { throw new Error("no such table: job_checkpoints"); } } }, SOURCES, T)).complete) === false);
  check("nothing was written while the crawl was incomplete", await x.count("rank_snapshots") === 0 && await x.count("evidence_objects") === 0 && x.r2.keys().length === 0);
}

/* ------------------------------------------------- a candidate for review */
const uncalibrated = only(await x.tick({ sourcePolicy: undefined }));
check("the published source policy, with unset thresholds, builds nothing", uncalibrated.state === "not-assembled" && uncalibrated.reason === "policy-not-calibrated", uncalibrated);
const cand = await x.tick(), c = only(cand);
check("complete crawl, no records: a candidate with its hash and rank digest, waiting for people", c.state === "awaiting-records" && c.snapshot_at === iso(T) && /^[0-9a-f]{64}$/.test(c.content_hash) && /^[0-9a-f]{64}$/.test(c.rank_digest)
  && same(c.gates, ["reconstruction", "owner-approval"]), c);
check("a candidate is not stored, in the database or in the bucket", await x.count("rank_snapshots") === 0 && x.r2.keys().length === 0 && cand.cohorts[0].current === null);
const again = only(await x.tick({ now: T + 20 * MIN }));
check("the same declared time gives the same content on a later tick", again.content_hash === c.content_hash && again.rank_digest === c.rank_digest);
{
  const bare = only(await x.tick({ declaration: declare({ cohorts: [{ ...COHORT, gates: undefined }] }), register: undefined }));
  check("with the repository's own licence register and no thresholds it is refused for those too", bare.state === "awaiting-records" && ["source-rights", "numeric"].every((g) => bare.gates.includes(g)), bare.gates);
  await withJobRun(x.env, "build-snapshot", () => x.tick({ declaration: declare({ cohorts: [{ ...COHORT, gates: undefined }] }), register: { ...REG, licences: [] } }));
  const row = await x.db.prepare("SELECT outcome, detail FROM job_runs WHERE job = 'build-snapshot' ORDER BY started_at DESC LIMIT 1").first();
  let d = null; try { d = JSON.parse(row.detail); } catch { /* cut off */ }
  check("the job_runs row keeps the hash, digest and open gates uncut", row.outcome === "ok" && d?.hash === c.content_hash && d?.digest === c.rank_digest && d?.gates === "source-rights,numeric,reconstruction,owner-approval", row);
}

/* ---------------------------------------------- the copy decides publication */
const APPROVED = declare({ publications: [recordsOf(c)] }), PUB1 = T + 20 * MIN;
{
  const noStore = await x.tick({ declaration: APPROVED, now: PUB1 }, { ...x.env, EVIDENCE_BUCKET: undefined });
  check("approved, but no immutable store: not published", only(noStore).state === "failed" && only(noStore).reason === "not-archived:no-immutable-store" && noStore.outcome === "failed" && await x.count("rank_snapshots") === 0, only(noStore));
  x.r2.failPuts(1);
  const broken = only(await x.tick({ declaration: APPROVED, now: PUB1 }));
  check("approved, but the bucket write fails: not published", broken.reason === "not-archived:bucket_write_failed" && await x.count("rank_snapshots") === 0 && await x.count("evidence_objects") === 0, broken);
  const nothing = async () => await x.count("rank_snapshots") === 0 && x.r2.keys().length === 0;
  const unbound = only(await x.tick({ declaration: APPROVED, now: PUB1, control: undefined }));
  check("approved, but no recovery record is bound (#755): it waits, and not even the copy is written", unbound.state === "awaiting-records" && same(unbound.gates, ["restoration-fence"]) && await nothing(), unbound);
  const restoring = only(await x.tick({ declaration: APPROVED, now: PUB1, control: createControlRecord({ state: "reconciling", generation: 2 }) }));
  check("approved, but a restore is being checked (#755): it waits", same(restoring.gates, ["restoration-fence"]) && await nothing(), restoring);
  const other = only(await x.tick({ declaration: declare({ publications: [recordsOf({ ...c, content_hash: "0".repeat(64) })] }), now: PUB1 }));
  check("records made for other content do not publish this one, and no copy is written", other.state === "awaiting-records" && other.failing.some((f) => f.reason === "other-snapshot") && x.r2.keys().length === 0, other);
}
const pub = await x.tick({ declaration: APPROVED, now: PUB1 }), p = only(pub);
check("approved and copied: published", p.state === "published" && pub.published === 1 && p.snapshot_id === `rsn:fungible:${iso(T)}:r1` && /^sha256:/.test(p.archive_ref), p);
{
  const s = await loadSnapshot(x.db, p.snapshot_id);
  check("the stored snapshot is the reviewed content, with its coverage rows", s.header.status === "published" && s.header.content_hash === c.content_hash && s.hash_verified && await x.count("coverage_metrics") > 0);
  const raw = x.r2.rawText(x.r2.keys()[0]);
  check("one object, named by the sha256 of its bytes, under replay/", x.r2.keys().length === 1 && x.r2.keys()[0] === `replay/sha256/${p.archive_ref.slice(7, 9)}/${p.archive_ref.slice(7)}` && `sha256:${createHash("sha256").update(raw).digest("hex")}` === p.archive_ref);
  const a = JSON.parse(raw);
  check("the copy holds the input, the header and every row as stored", a.header.content_hash === c.content_hash && a.rows.length === s.rows.length && a.input.members.length === s.rows.length && !("published_at" in a.header) && !("snapshot_id" in a.header));
  const netted = a.rows.find((r) => r.subject_id === x.ids.bridged);
  check("a bridged asset is ranked from its stored escrow balances, and the copy cites them", netted.row_status === "ranked" && netted.inputs.netted[0].escrow_obs_ids.length === 2, netted);
  const store = evidenceStoreFromEnv(x.env);
  const v = await verifySnapshotArchive(store, p.archive_ref);
  check("the copy rebuilds the published snapshot by itself", v.ok && v.content_hash === s.header.content_hash, v);
  check("the copy is found from the snapshot's own header", (await findSnapshotArchive(x.db, s.header)).ref === p.archive_ref && await findSnapshotArchive(x.db, { ...s.header, content_hash: "1".repeat(64) }) === null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rank-archive-")), f = path.join(dir, "a.json");
  try {
    fs.writeFileSync(f, raw);
    const out = execFileSync(process.execPath, ["--no-warnings", path.join(root, "scripts/replay-rank-snapshot.mjs"), f], { encoding: "utf8" });
    check("scripts/replay-rank-snapshot.mjs reads the stored bytes as they are", out.startsWith("MATCH") && out.includes(c.content_hash), out);
  } finally { fs.rmSync(dir, { recursive: true }); }
}

/* -------------------------------------------------------------- idempotent */
{
  const before = [await x.count("rank_snapshots"), await x.count("rank_snapshot_rows"), await x.count("coverage_metrics"), await x.count("evidence_objects")];
  const r = await x.tick({ declaration: APPROVED, now: PUB1 + 5 * MIN });
  check("the next tick has nothing to do", r.outcome === "ok" && r.attempted === 0 && r.cohorts[0].results.length === 0 && r.cohorts[0].current.snapshot_id === p.snapshot_id && JSON.parse(r.detail).state === "up-to-date", r);
  check("…and changes no row and no object", same(before, [await x.count("rank_snapshots"), await x.count("rank_snapshot_rows"), await x.count("coverage_metrics"), await x.count("evidence_objects")]) && [...x.r2.putCount.values()].every((n) => n === 1));
}

/* ------------------------------------- the next day, crawl not finished yet */
{
  const r = await x.tick({ declaration: APPROVED, now: T + DAY + 10 * MIN });
  check("next day, crawl unfinished: nothing published, yesterday's snapshot stays current with its age", only(r).state === "crawl-incomplete" && only(r).snapshot_at === iso(T + DAY) && r.cohorts[0].current.snapshot_id === p.snapshot_id && r.cohorts[0].current.age_s === 86400 + 600, r.cohorts[0]);
}

/* --------------------------------------------------- damage, and its repair */
{
  const y = await setup(); await y.crawled(T);
  const d = only(await y.tick()), decl = declare({ publications: [recordsOf(d)] });
  // The first two coverage writes fail: the snapshot is public, its coverage is not stored.
  let fails = 2;
  const flaky = { prepare: (sql) => { if (/INSERT INTO coverage_metrics/.test(sql) && fails-- > 0) throw new Error("fixture: write refused"); return y.db.prepare(sql); }, batch: (s) => y.db.batch(s) };
  const r1 = await quiet(() => y.tick({ declaration: decl, now: PUB1 }, { ...y.env, HEALTH_DB: flaky }));
  check("coverage could not be stored: the tick reports a failure", r1.outcome === "failed" && await y.count("rank_snapshots") === 1 && await y.count("coverage_metrics") === 0, r1);
  // A ranked asset is disputed after publication: read as known now, the snapshot would differ.
  await dispute(y, "tie-a", PUB1 + MIN);
  const r2 = only(await y.tick({ declaration: decl, now: PUB1 + 5 * MIN }));
  check("the next tick stores the missing coverage and nothing else", r2.state === "repaired" && same(r2.missing, ["coverage"]) && await y.count("rank_snapshots") === 1 && await y.count("coverage_metrics") > 0 && await y.count("evidence_objects") === 1, r2);
  check("…and the one after has nothing to do", (await y.tick({ declaration: decl, now: PUB1 + 10 * MIN })).attempted === 0);

  // A snapshot published without a copy (as before this job existed).
  const z = await setup(); await z.crawled(T);
  const e = only(await z.tick()), zd = declare({ publications: [recordsOf(e)] });
  const { publishSnapshot } = await import("../worker/lib/publication-gate.js"), { readUniverse, assembleCohort } = await import("../worker/lib/cohort-assembly.js");
  const asm = assembleCohort(await readUniverse(z.db, { at: T, knownAt: PUB1 }), z.options), built = await buildSnapshot(asm.input), rec = zd.publications[0];
  // A steward's inclusion that ran out before the snapshot time ranks nothing (#153).
  const id = asm.input.members.find((m) => m.decision === "eligible").subject_id, v = await setup(); await v.crawled(T);
  const { recordDecision } = await import("../worker/lib/inclusion.js");
  const mine = async () => { const r = assembleCohort(await readUniverse(v.db, { at: T, knownAt: PUB1 }), v.options).input.members.find((m) => m.subject_id === id); return [r.decision, r.reason ?? null].join(); };
  const override = (at, expires_at) => recordDecision(v.db, { subject: { subject_type: "asset", subject_id: id }, decided_at: at, override: { decision: "included", actor: "steward:fixture", reason: "fixture", expires_at } });
  await override(T - 2, T + 1);
  const inForce = await mine();
  await override(T - 1, T);
  check("an included override that has expired by the snapshot time leaves the asset pending, not eligible", inForce === "eligible," && await mine() === "pending,not-evaluated", [inForce, await mine()]);
  const direct = await publishSnapshot(z.db, built, { coverage: asm.coverage, register: REG, gates: GATES, reconstruction: rec.reconstruction, approval: rec.approval }, { now: iso(PUB1), control: createControlRecord() });
  check("publishSnapshot without the option still publishes, and says nothing about a copy", direct.result === "applied" && !("archive" in direct) && await z.count("evidence_objects") === 0);
  const back = only(await z.tick({ declaration: zd, now: PUB1 + 5 * MIN }));
  check("a published snapshot without a copy gets one", back.state === "repaired" && same(back.missing, ["archive"]) && (await verifySnapshotArchive(evidenceStoreFromEnv(z.env), back.archive_ref)).content_hash === e.content_hash, back);

  // The declaration changed since: the old snapshot can no longer be rebuilt from it.
  await z.db.prepare("DROP TRIGGER evidence_objects_no_delete").run(); await z.db.prepare("DELETE FROM evidence_objects").run();
  const changed = only(await z.tick({ declaration: { ...zd, cohorts: [{ ...COHORT, size: 24 }] }, now: PUB1 + 6 * MIN }));
  check("a published snapshot that no longer rebuilds is reported, and no copy of other content is written", changed.state === "failed" && changed.reason === "published-snapshot-does-not-rebuild" && await z.count("evidence_objects") === 0, changed);
}

/* --------------------------------- correction between review and publication */
{
  const y = await setup(); await y.crawled(T);
  const d = only(await y.tick());
  await dispute(y, "tie-a", T + 12 * MIN);
  const late = only(await y.tick({ declaration: declare({ publications: [recordsOf(d)] }), now: PUB1 }));
  check("an asset disputed after the review changes the content, so the approval no longer holds", late.state === "awaiting-records" && late.content_hash !== d.content_hash
    && late.failing.some((f) => f.gate === "owner-approval" && f.reason === "other-snapshot") && await y.count("rank_snapshots") === 0 && y.r2.keys().length === 0, late);
  const ok = only(await y.tick({ declaration: declare({ publications: [recordsOf(d), recordsOf(late)] }), now: PUB1 + MIN }));
  const row = await y.db.prepare("SELECT row_status, reason FROM rank_snapshot_rows WHERE subject_id = ?").bind(y.ids["tie-a"]).first();
  check("records made for the new content publish it, with the disputed asset withheld", ok.state === "published" && ok.content_hash === late.content_hash && row.row_status === "withheld" && row.reason === "under-correction", [ok, row]);
}

/* ------------------------------------------------------- times per tick */
{
  const y = await setup(); await y.crawled(T + 6 * DAY);
  const pubs = [-1, 0, 1, 2, 3].map((n) => ({ cohort_id: "fungible", snapshot_at: iso(T + n * DAY) }));
  const r = await y.tick({ declaration: declare({ publications: pubs }), now: T + 4 * DAY + H });
  check(`at most ${MAX_TIMES_PER_TICK} times per tick, the newest, in order`, same(r.cohorts[0].results.map((q) => q.snapshot_at), [2, 3, 4].map((n) => iso(T + n * DAY))), r.cohorts[0].results.map((q) => [q.snapshot_at, q.state]));
  check("a record for a later time is not built early", (await y.tick({ declaration: declare({ publications: [{ cohort_id: "fungible", snapshot_at: iso(T + 9 * DAY) }] }), now: T + H })).cohorts[0].results.every((q) => q.snapshot_at === iso(T)));
}

/* ------------------------------------------------------- two ticks at once */
{
  const y = await setup(); await y.crawled(T);
  const decl = declare({ publications: [recordsOf(only(await y.tick()))] });
  const both = await quiet(() => Promise.all([y.tick({ declaration: decl, now: PUB1 }), y.tick({ declaration: decl, now: PUB1 })]));
  check("two ticks at once publish one snapshot and one copy", both.every((r) => r.ok) && await y.count("rank_snapshots") === 1 && await y.count("evidence_objects") === 1 && y.r2.keys().length === 1, both.map(only));
}

/* ------------------------------------------------------------ the copy itself */
{
  const store = evidenceStoreFromEnv(x.env), s = await loadSnapshot(x.db, p.snapshot_id), key = x.r2.keys()[0];
  const { input } = JSON.parse(x.r2.rawText(key)), built = await buildSnapshot(input), now = iso(PUB1 + H);
  const twice = await archiveSnapshot(store, input, built, { now });
  check("writing the same snapshot again is a no-op with the same name", twice.ok && twice.state === "duplicate" && twice.ref === p.archive_ref && x.r2.putCount.get(key) === 1, twice);
  const rows = built.rows.map((r, i) => (i ? r : { ...r, cap_value: "1.000000" }));
  check("rows that the input does not rebuild are refused before anything is written", (await archiveSnapshot(store, input, { header: built.header, rows }, { now })).reason === "does-not-replay" && x.r2.keys().length === 1);
  check("another snapshot's input is refused", (await archiveSnapshot(store, { ...input, snapshot_at: iso(T - DAY) }, built, { now })).ok === false && x.r2.keys().length === 1);
  check("the text does not depend on key order", archiveText(Object.fromEntries(Object.entries(input).reverse()), built) === archiveText(input, built));
  const ref = await readObject(store, p.archive_ref);
  check("the copy records no licence class, so the store treats it as restricted", ref.row.licence_class === null && ref.row.source_id === "rank-cohort:fungible" && ref.row.observed_at === s.header.snapshot_at);

  const old = x.r2.rawText(key);
  x.r2.tamper(key, (b) => { b[b.length - 3] ^= 1; return b; });
  check("changed bytes are reported and not returned", same(await verifySnapshotArchive(store, p.archive_ref), { ok: false, reason: "tampered" }));
  check("…and are not written over", (await archiveSnapshot(store, input, built, { now })).ok === false && x.r2.putCount.get(key) === 1);
  x.r2.tamper(key, () => new TextEncoder().encode(old));
  check("the original bytes verify again", (await verifySnapshotArchive(store, p.archive_ref)).ok);
  check("an unknown name is missing", (await verifySnapshotArchive(store, `sha256:${"2".repeat(64)}`)).reason === "missing");
  await expire(store, p.archive_ref, { rule: "replay_frozen:retention", reason: "fixture", now });
  check("an expired copy stays on record as expired; the job does not write it again", (await findSnapshotArchive(x.db, s.header)).state === "expired" && (await x.tick({ declaration: APPROVED, now: PUB1 + H })).attempted === 0);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
