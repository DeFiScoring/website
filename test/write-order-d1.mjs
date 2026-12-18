/* Delivery order and replay on the D1 observation store (#197; data and
 * migration track items 40-41).
 *
 * test/ingest-contract.mjs proves reversed and shuffled delivery against the
 * in-memory reference store; test/observation-store-d1.mjs proves D1 equals
 * that store on its own scenarios. This runs the order and replay cases on
 * the D1 store itself (worker/lib/observation-store-d1.js over every
 * migration, node:sqlite shim):
 *   - the same facts delivered in order, in reverse batch order, and shuffled
 *     inside each batch leave identical observation rows (keys, ids,
 *     revisions, content hashes, states) and the same latest value, chosen by
 *     effective time, not arrival;
 *   - delivering the whole sequence twice more adds no observation row;
 *   - a replayed attempt id returns its recorded result and adds no attempt.
 * Synthetic envelopes only; no network.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { applyBatch, latestOf, seriesKey, canonical, BATCH_STATUS } from "../worker/lib/ingest-contract.js";
import { d1ObservationStore } from "../worker/lib/observation-store-d1.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const BASE = { licence_id: "synthetic-v1", raw_ref: null, status: "observed", unit: "USD", evidence_type: "market_feed",
  sub_kind: "spot_price", source_id: "synthetic_feed", dataset: "price_usd", locator: "fixture:order/price" };
const fact = (subject, hour, v) => ({ envelope: { ...BASE, subject_id: subject, observed_at: `2026-01-01T${String(hour).padStart(2, "0")}:00:00Z`, value: v } });
// Three pages; page 3 repeats one fact of page 1 (a redelivered transfer).
const PAGES = [
  [fact("asset-a", 9, "1.00"), fact("asset-b", 9, "10.00"), fact("asset-a", 10, "1.10")],
  [fact("asset-a", 11, "1.20"), fact("asset-b", 10, "10.50")],
  [fact("asset-b", 11, "11.00"), fact("asset-a", 9, "1.00"), fact("asset-a", 8, "0.90")],
];
const INGESTED = "2026-01-01T12:00:00Z";

const fresh = () => { const db = new D1(path.join(root, "migrations")); return { db, store: d1ObservationStore(db) }; };
async function deliver(store, pages, tag) {
  const out = [];
  for (let i = 0; i < pages.length; i++) out.push(await applyBatch(store, pages[i], { run_id: `run-${tag}`, attempt_id: `${tag}-${i}`, ingested_at: INGESTED }));
  return out;
}
// Order-independent facts of a row; ingested_at is one value for every delivery.
const facts = async (store) => (await store.scanAll(() => true)).map((r) => canonical({
  id: r.observation_id, key: r.key, revision: r.revision, content_hash: r.content_hash, state: r.state, late: !!r.late, envelope: r.envelope,
})).sort();
const shuffle = (a) => [a[1], a[0], ...a.slice(2)].reverse();
const count = (db, t) => Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);

const fwd = fresh(), rev = fresh(), shuf = fresh();
await deliver(fwd.store, PAGES, "fwd");
await deliver(rev.store, [...PAGES].reverse(), "rev");
await deliver(shuf.store, PAGES.map(shuffle), "shuf");
const F = await facts(fwd.store), R = await facts(rev.store), S = await facts(shuf.store);
check("D1: reverse page order leaves the same observation rows (ids, revisions, hashes, states)", canonical(F) === canonical(R), { F, R });
check("D1: facts shuffled inside each page leave the same observation rows", canonical(F) === canonical(S), { F, S });
check("D1: the redelivered fact is stored once (8 facts delivered, 7 distinct)", F.length === 7 && count(fwd.db, "observations") === 7, F.length);
for (const subject of ["asset-a", "asset-b"]) {
  const series = seriesKey(fact(subject, 0, "0").envelope);
  const vals = await Promise.all([fwd, rev, shuf].map(async (x) => (await latestOf(x.store, series)).envelope.value));
  const want = subject === "asset-a" ? "1.20" : "11.00";
  check(`D1: latest ${subject} is the latest effective time (${want}) whatever the arrival order`, vals.every((v) => v === want), vals);
}

{
  const before = canonical(await facts(fwd.store));
  const obs0 = count(fwd.db, "observations");
  const r2 = await deliver(fwd.store, PAGES, "again");
  const r3 = await deliver(fwd.store, [...PAGES].reverse(), "again-rev");
  check("D1 replay: delivering the whole sequence twice more adds no observation row",
    count(fwd.db, "observations") === obs0 && canonical(await facts(fwd.store)) === before, { obs0, now: count(fwd.db, "observations") });
  check("D1 replay: every replayed fact is counted a duplicate, none new or revised",
    [...r2, ...r3].every((r, i) => r.counts.new === 0 && r.counts.revision === 0
      && r.counts.duplicate === (i < 3 ? PAGES[i] : [...PAGES].reverse()[i - 3]).length), [...r2, ...r3].map((r) => r.counts));
  const attempts0 = count(fwd.db, "observation_attempts");
  const again = await applyBatch(fwd.store, PAGES[0], { run_id: "run-fwd", attempt_id: "fwd-0", ingested_at: INGESTED });
  check("D1 replay: a repeated attempt id returns its recorded result and records no new attempt",
    again.status === BATCH_STATUS.DUPLICATE && again.replayed_attempt && count(fwd.db, "observation_attempts") === attempts0, { again, attempts0 });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} write-order-d1 checks passed`);
process.exitCode = failed.length ? 1 : 0;
