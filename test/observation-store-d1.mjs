/* D1 observation store (#175 table, #197 store interface).
 * Differential: each scenario runs applyBatch()/reconcileReorg() from
 * worker/lib/ingest-contract.js against the in-memory reference store
 * (test/lib/fake-observation-store.mjs) and against the D1 store over the real
 * migrations (node:sqlite shim), and requires the same results, rows and dead
 * letters. Then the D1-only properties: one transaction per batch, a racing
 * batch fails whole, facts immutable, state only moves forward.
 * Synthetic envelopes only; no network. Standalone: `node test/observation-store-d1.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { createFakeObservationStore } from "./lib/fake-observation-store.mjs";
import { applyBatch, reconcileReorg, latestOf, seriesKey, canonical, BATCH_STATUS, OBS_STATE } from "../worker/lib/ingest-contract.js";
import { d1ObservationStore, observationIdFor } from "../worker/lib/observation-store-d1.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function rejects(fn, re) { try { await fn(); return false; } catch (e) { return re.test(e.message); } }

const BASE = { licence_id: "synthetic-v1", raw_ref: null, status: "observed", unit: "USD" };
const price = (at, v, over = {}) => ({ envelope: { ...BASE, evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed",
  subject_id: "synthetic-asset", dataset: "price_usd", observed_at: at, value: v, locator: "fixture:store/price", ...over } });
const block = (n, hash) => ({ envelope: { ...BASE, evidence_type: "chain_state", sub_kind: "block_tip", source_id: "synthetic_rpc", subject_id: "eip155:1",
  dataset: "block_tip", unit: "block", chain_id: 1, block_number: n, block_hash: hash, finality: "latest", observed_at: `2026-01-01T00:0${n % 10}:00Z`,
  value: String(n), locator: "fixture:store/block" } });
const H = (c) => "0x" + c.repeat(64);

function pair() {
  const db = new D1(path.join(root, "migrations"));
  return { fake: createFakeObservationStore(), d1: d1ObservationStore(db), db };
}
const norm = (rows) => rows.map((r) => canonical({ key: r.key, series: r.series, revision: r.revision, content_hash: r.content_hash,
  supersedes: r.supersedes ?? null, state: r.state, state_reason: r.state_reason ?? null, late: !!r.late, ingested_at: r.ingested_at,
  run_id: r.run_id, reason: r.reason ?? null, envelope: r.envelope })).sort();
async function same(name, p, extra = true) {
  const f = norm(p.fake.rows), d = norm(await p.d1.scanAll(() => true));
  const fd = p.fake.dead.map((x) => canonical(x)).sort(), dd = (await p.d1.deadLetters()).map((x) => canonical(x)).sort();
  check(`${name}: D1 rows and dead letters equal the reference store's`, extra && canonical(f) === canonical(d) && canonical(fd) === canonical(dd), { f, d, fd, dd });
}
async function both(p, items, ctx) {
  const a = await applyBatch(p.fake, items, ctx), b = await applyBatch(p.d1, items, ctx);
  return { a, b, equal: canonical(a) === canonical(b) };
}

// ── 1. clean batch, lost-ack replay, reused attempt id ──────────────────────
{
  const p = pair();
  const items = [price("2026-01-01T10:00:00Z", "1.00"), price("2026-01-01T11:00:00Z", "1.01")];
  const r1 = await both(p, items, { run_id: "r1", attempt_id: "a1", ingested_at: "2026-01-01T12:00:00Z" });
  check("[clean] same result from both stores (success, 2 new)", r1.equal && r1.b.status === BATCH_STATUS.SUCCESS && r1.b.counts.new === 2, r1);
  const r2 = await both(p, items, { run_id: "r1", attempt_id: "a1", ingested_at: "2026-01-01T12:00:00Z" });
  check("[lost-ack] the same attempt replays its recorded result and writes nothing", r2.equal && r2.b.replayed_attempt && r2.b.status === BATCH_STATUS.DUPLICATE, r2);
  const r3 = await both(p, [price("2026-01-01T10:00:00Z", "9.99")], { run_id: "r1", attempt_id: "a1", ingested_at: "2026-01-01T12:00:00Z" });
  check("[reused-attempt] a reused attempt id with other facts is refused", r3.equal && r3.b.status === BATCH_STATUS.REFUSED && r3.b.reason === "attempt_id_reused", r3);
  await same("[clean]", p);
  const ids = (await p.d1.scanAll(() => true)).map((r) => r.observation_id);
  check("[clean] D1 row ids are sha256(obs_key, revision)", (await p.d1.scanAll(() => true)).every((r) => r.observation_id === observationIdFor(r.key, r.revision)) && new Set(ids).size === 2);
}

// ── 2. redelivery, restatement, ambiguous restatement ───────────────────────
{
  const p = pair();
  await both(p, [price("2026-01-01T10:00:00Z", "1.00")], { run_id: "r1", attempt_id: "b1", ingested_at: "2026-01-01T10:05:00Z" });
  const dup = await both(p, [price("2026-01-01T10:00:00Z", "1.00", { locator: "fixture:store/price?page=2" })], { run_id: "r2", attempt_id: "b2", ingested_at: "2026-01-01T11:00:00Z" });
  check("[redelivery] the same fact later is a duplicate, no row", dup.equal && dup.b.counts.duplicate === 1);
  const rest = await both(p, [price("2026-01-01T10:00:00Z", "0.98")], { run_id: "r3", attempt_id: "b3", ingested_at: "2026-01-01T12:00:00Z" });
  check("[restatement] a new value is revision 2", rest.equal && rest.b.counts.revision === 1);
  const rows = (await p.d1.scanAll(() => true)).sort((x, y) => x.revision - y.revision);
  check("[restatement] revision 1 is superseded and kept; revision 2 names it", rows.length === 2 && rows[0].state === OBS_STATE.SUPERSEDED &&
    rows[1].supersedes === rows[0].content_hash && rows[0].envelope.value === "1.00");
  const amb = await both(p, [price("2026-01-01T10:00:00Z", "0.97")], { run_id: "r4", attempt_id: "b4", ingested_at: "2026-01-01T12:00:00Z" });
  check("[ambiguous] two values at one ingested_at are dead-lettered, batch failed", amb.equal && amb.b.status === BATCH_STATUS.FAILED && amb.b.counts.dead_letter === 1);
  await same("[restatement]", p);
}

// ── 3. poison input, late data, within-run provenance ───────────────────────
{
  const p = pair();
  const poison = await both(p, [price("2026-01-01T10:00:00Z", "1.00"), { malformed: { reason: "malformed_record", detail: "truncated" } },
    { envelope: { ...price("2026-01-01T10:00:00Z", "1").envelope, evidence_type: "nope" } }], { run_id: "r", attempt_id: "c1", ingested_at: "2026-01-01T10:05:00Z" });
  check("[poison] a malformed and an invalid record are dead-lettered, batch partial", poison.equal && poison.b.status === BATCH_STATUS.PARTIAL && poison.b.counts.dead_letter === 2);
  const late = await both(p, [price("2026-01-01T09:00:00Z", "0.50")], { run_id: "r", attempt_id: "c2", ingested_at: "2026-01-01T13:00:00Z", publishedAsOf: () => "2026-01-01T12:00:00Z" });
  check("[late] an observation before the published as_of is stored and flagged late", late.equal && late.b.counts.late === 1 &&
    (await p.d1.scanAll((r) => r.late)).length === 1);
  const prov = await both(p, [price("2026-01-01T08:00:00Z", "1.00", { locator: "fixture:store/z" }), price("2026-01-01T08:00:00Z", "1.00", { locator: "fixture:store/a" })],
    { run_id: "r", attempt_id: "c3", ingested_at: "2026-01-01T13:30:00Z" });
  const kept = (await p.d1.scanAll((r) => r.envelope.observed_at === "2026-01-01T08:00:00Z"));
  check("[provenance] within one run the canonically smaller locator is kept", prov.equal && kept.length === 1 && kept[0].envelope.locator === "fixture:store/a");
  await same("[poison/late/provenance]", p);
}

// ── 4. reorganisation ────────────────────────────────────────────────────────
{
  const p = pair();
  await both(p, [block(1, H("a")), block(2, H("b"))], { run_id: "c1", attempt_id: "d1", ingested_at: "2026-01-01T00:10:00Z" });
  const recF = await reconcileReorg(p.fake, { chain_id: 1, canonical: { 2: H("c") }, from_block: 1, to_block: 2, run_id: "c2" });
  const recD = await reconcileReorg(p.d1, { chain_id: 1, canonical: { 2: H("c") }, from_block: 1, to_block: 2, run_id: "c2" });
  await both(p, [block(2, H("c"))], { run_id: "c2", attempt_id: "d2", ingested_at: "2026-01-01T00:20:00Z" });
  check("[reorg] the replaced block is kept and marked orphaned in both stores", recF.orphaned === 1 && recD.orphaned === 1);
  const series = seriesKey(block(2, H("c")).envelope);
  check("[reorg] latest comes from the canonical hash", (await latestOf(p.d1, series)).envelope.block_hash === H("c"));
  const again = await reconcileReorg(p.d1, { chain_id: 1, canonical: { 2: H("c") }, from_block: 1, to_block: 2, run_id: "c3" });
  check("[reorg] reconciling again changes nothing", again.orphaned === 0);
  await same("[reorg]", p);
}

// ── 5. D1 only: one transaction per batch ───────────────────────────────────
{
  const db = new D1(path.join(root, "migrations"));
  const store = d1ObservationStore(db);
  // The contract accepts an "observed" envelope without a value; the D1 schema
  // refuses it (a missing input is never a value). The whole batch, its first
  // row and its attempt record included, must roll back.
  const bad = { envelope: { ...price("2026-01-01T11:00:00Z", "1").envelope } };
  delete bad.envelope.value;
  const threw = await rejects(() => applyBatch(store, [price("2026-01-01T10:00:00Z", "1.00"), bad], { run_id: "r", attempt_id: "e1", ingested_at: "2026-01-01T12:00:00Z" }), /CHECK constraint/);
  const n = db.db.prepare("SELECT (SELECT COUNT(*) FROM observations) + (SELECT COUNT(*) FROM observation_attempts) + (SELECT COUNT(*) FROM observation_dead_letters) n").get().n;
  check("[atomic] a refused row fails the whole batch: no row, no attempt, no dead letter", threw && n === 0, { threw, n });
}

// ── 6. D1 only: a racing batch fails whole, nothing partial ─────────────────
{
  const db = new D1(path.join(root, "migrations"));
  const s = d1ObservationStore(db);
  await applyBatch(s, [price("2026-01-01T10:00:00Z", "1.00")], { run_id: "r", attempt_id: "f0", ingested_at: "2026-01-01T10:05:00Z" });
  // Batch A reads revision 1, then batch B commits revision 2 before A does.
  const racing = {
    async batch(fn) {
      return s.batch(async (tx) => {
        const r = await fn(tx);
        await applyBatch(d1ObservationStore(db), [price("2026-01-01T10:00:00Z", "0.90")], { run_id: "rb", attempt_id: "fB", ingested_at: "2026-01-01T11:00:00Z" });
        return r;
      });
    },
    scanAll: s.scanAll,
  };
  const threw = await rejects(() => applyBatch(racing, [price("2026-01-01T10:00:00Z", "0.95")], { run_id: "ra", attempt_id: "fA", ingested_at: "2026-01-01T11:30:00Z" }), /UNIQUE|constraint/);
  const rows = db.db.prepare("SELECT revision, state, value_text FROM observations ORDER BY revision").all();
  check("[race] the losing batch throws and writes nothing; the winner's revision stands",
    threw && rows.length === 2 && rows[1].value_text === "0.90" && rows[0].state === "superseded" &&
    !db.db.prepare("SELECT 1 FROM observation_attempts WHERE attempt_id = 'fA'").get(), { threw, rows });
  const retry = await applyBatch(s, [price("2026-01-01T10:00:00Z", "0.95")], { run_id: "ra", attempt_id: "fA", ingested_at: "2026-01-01T11:30:00Z" });
  check("[race] the caller's retry applies once, as revision 3", retry.counts.revision === 1 && db.db.prepare("SELECT MAX(revision) m FROM observations").get().m === 3);
}

// ── 7. D1 only: schema guards ───────────────────────────────────────────────
{
  const db = new D1(path.join(root, "migrations"));
  const s = d1ObservationStore(db);
  await applyBatch(s, [price("2026-01-01T10:00:00Z", "1.00")], { run_id: "r", attempt_id: "g1", ingested_at: "2026-01-01T10:05:00Z" });
  await applyBatch(s, [price("2026-01-01T10:00:00Z", "0.99")], { run_id: "r", attempt_id: "g2", ingested_at: "2026-01-01T11:05:00Z" });
  check("[schema] a fact column cannot be updated", await rejects(() => db.prepare("UPDATE observations SET value_text = '5'").run(), /append-only/));
  check("[schema] an observation cannot be deleted", await rejects(() => db.prepare("DELETE FROM observations").run(), /append-only/));
  check("[schema] a superseded row cannot become current again", await rejects(() => db.prepare("UPDATE observations SET state = 'current' WHERE revision = 1").run(), /forward/));
  await db.prepare("UPDATE observations SET state = 'orphaned', state_reason = 'reorg:x' WHERE revision = 2").run();
  check("[schema] an orphaned row stays orphaned", await rejects(() => db.prepare("UPDATE observations SET state = 'superseded' WHERE revision = 2").run(), /forward/));
  await applyBatch(s, [{ malformed: { reason: "malformed_record" } }], { run_id: "r", attempt_id: "g3", ingested_at: "2026-01-01T12:05:00Z" });
  check("[schema] attempts and dead letters are append-only",
    await rejects(() => db.prepare("DELETE FROM observation_attempts").run(), /append-only/) &&
    await rejects(() => db.prepare("UPDATE observation_dead_letters SET reason = 'x'").run(), /append-only/));
  check("[schema] revision 1 has no supersedes_id; later revisions must",
    await rejects(() => db.prepare("INSERT INTO observations (observation_id,obs_key,series_key,revision,content_hash,state,late,envelope_json,subject_id,metric_key,evidence_type,value_text,unit,status,source_id,observed_at,ingested_at,job_run_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind("e".repeat(64), "k", "s", 2, "h", "current", 0, "{}", "x", "m", "market_feed", "1", "USD", "observed", "s", "t", "t", "r").run(), /CHECK constraint/));
}

// ── 8. who writes observations ──────────────────────────────────────────────
{
  const WRITE_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["`]?observations\b/i;
  const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith(".js") ? [path.join(dir, d.name)] : []);
  const writers = walk("worker").filter((f) => WRITE_RE.test(fs.readFileSync(path.join(root, f), "utf8")));
  check("only the D1 store module holds observation write SQL", canonical(writers) === canonical([path.join("worker", "lib", "observation-store-d1.js")]), writers);
  const users = walk("worker").filter((f) => !f.endsWith("observation-store-d1.js") && /d1ObservationStore\b/.test(fs.readFileSync(path.join(root, f), "utf8")));
  const src = (f) => fs.readFileSync(path.join(root, "worker/lib", f), "utf8");
  const direct = /store\.(batch|scanAll)\(|d1ObservationStore\([^()]*\)\s*\./;
  check("the store's only users (the ingestion contract sink and lineage.js) hand it to applyBatch and call none of its methods",
    canonical(users.sort()) === canonical(["ingest-contract-sink.js", "lineage.js"].map((f) => path.join("worker", "lib", f))) &&
    /applyBatch\(store,/.test(src("lineage.js")) && /applyBatch\(d1ObservationStore\(env\.HEALTH_DB\),/.test(src("ingest-contract-sink.js")) &&
    !users.some((f) => direct.test(fs.readFileSync(path.join(root, f), "utf8"))) && direct.test("d1ObservationStore(env.HEALTH_DB).batch("), users);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
if (failed) process.exitCode = 1;
