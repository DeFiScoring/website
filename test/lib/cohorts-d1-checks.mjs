/* D1 cohort store (#198): migration 0061, compare-and-swap promotion and the
 * byte-identical KV rebuild. Run from test/cohorts.mjs, which passes its own
 * check(). D1 is test/d1.mjs over node:sqlite, built from the real
 * migrations/ directory. Synthetic, fictional subject ids only.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "../d1.mjs";
import {
  COHORT_STATE, REASON, newCohort, addItem, finalize, abandon, serializeCohort, cohortHash, selectServed,
} from "../../worker/lib/cohorts.js";
import {
  COHORTS_SCHEMA, COHORT_TABLES, STORE_REASON, MAX_BODY_BYTES, cohortKvKey, d1CohortStore,
} from "../../worker/lib/cohorts-d1.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = path.join(root, "migrations");
const FILE = path.join(MIGRATIONS, "0061_cohorts.sql");

const SUBJECTS = ["ast_fx01", "ast_fx02", "ast_fx03", "ast_fx04"];
const clock = () => "2026-12-19T00:00:00.000Z";

function built(dataset, id, as_of, { items = SUBJECTS, value = 1 } = {}) {
  let c = newCohort({ dataset, cohort_id: id, as_of, started_at: as_of });
  for (const s of items) c = addItem(c, { subject_id: s, status: "observed", value }).cohort;
  return c;
}
function complete(dataset, id, as_of, opts) {
  return finalize(built(dataset, id, as_of, opts), SUBJECTS, { completed_at: as_of }).cohort;
}
const rowOf = (db, dataset, id) => db.db.prepare("SELECT * FROM cohorts WHERE dataset = ? AND cohort_id = ?").get(dataset, id);
const pointerRow = (db, dataset) => db.db.prepare("SELECT * FROM current_cohort WHERE dataset = ?").get(dataset);

export async function cohortsD1Checks(check) {
  /* ---------- migration 0061 is COHORTS_SCHEMA, unchanged ---------- */
  const objects = (sql) => {
    const x = new DatabaseSync(":memory:");
    x.exec(sql);
    return x.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => ({ ...r }));
  };
  const fileText = readFileSync(FILE, "utf8");
  const fromFile = objects(fileText), fromConst = objects(COHORTS_SCHEMA);
  check("0061: the migration creates exactly COHORTS_SCHEMA's objects (2 tables, 1 index)",
    JSON.stringify(fromFile) === JSON.stringify(fromConst) && fromConst.length === 3, { fromFile, fromConst });
  check("0061: the file body, comments removed, is COHORTS_SCHEMA byte for byte",
    fileText.replace(/--[^\n]*\n/g, "").trim() === COHORTS_SCHEMA.trim());

  const db = new D1(MIGRATIONS);
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results.map((r) => r.name);
  check("0061: the real migrations create cohorts and current_cohort", COHORT_TABLES.every((t) => tables.includes(t)), tables);

  const store = d1CohortStore(db, { now: clock });
  const DS = "fixture-dataset";

  /* ---------- nothing promoted ---------- */
  const p0 = await store.readPointer(DS);
  check("store: a dataset with nothing promoted reads the empty pointer (version 0)", p0.current === null && p0.version === 0, p0);

  /* ---------- save, finalize, first promotion ---------- */
  const a = complete(DS, "c-a", "2026-12-18T00:00:00Z");
  let staging = built(DS, "c-a", "2026-12-18T00:00:00Z", { items: SUBJECTS.slice(0, 2) });
  check("store: a staging cohort is saved", (await store.saveCohort(staging)).ok);
  check("store: the same cohort, now complete, overwrites its staging row", (await store.saveCohort(a)).ok && rowOf(db, DS, "c-a").state === "complete");
  const r1 = await store.promoteCohort(DS, "c-a", { expectedVersion: 0 });
  const ptr1 = await store.readPointer(DS);
  check("promote: the first complete cohort is promoted; pointer version 1", r1.ok && ptr1.current === "c-a" && ptr1.version === 1 && ptr1.previous === null, { r1, ptr1 });
  check("promote: the stored pointer equals the pure promote() pointer", JSON.stringify(ptr1) === JSON.stringify(r1.pointer), { ptr1, p: r1.pointer });
  const rowA = rowOf(db, DS, "c-a");
  check("promote: the row holds serializeCohort(promoted) bytes and state promoted",
    rowA.state === "promoted" && rowA.body === serializeCohort(r1.promoted), rowA.state);
  check("promote: body_sha256 is cohortHash of the promoted cohort", "sha256:" + rowA.body_sha256 === await cohortHash(r1.promoted));

  /* ---------- second promotion supersedes the first ---------- */
  const b = complete(DS, "c-b", "2026-12-18T06:00:00Z", { value: 2 });
  await store.saveCohort(b);
  const r2 = await store.promoteCohort(DS, "c-b", { expectedVersion: 1 });
  const ptr2 = await store.readPointer(DS);
  check("promote: a newer cohort moves the pointer to version 2, previous = c-a",
    r2.ok && ptr2.current === "c-b" && ptr2.previous === "c-a" && ptr2.version === 2, ptr2);
  const rowA2 = rowOf(db, DS, "c-a");
  check("promote: the previous cohort is kept, superseded, with the pure superseded bytes",
    rowA2.state === "superseded" && rowA2.body === serializeCohort(r2.superseded), rowA2.state);

  /* ---------- immutability of promoted and superseded rows ---------- */
  const tamper = { ...a, state: COHORT_STATE.COMPLETE, items: { ...a.items } };
  check("save: a superseded row is never rewritten (immutable)", (await store.saveCohort(tamper)).reason === STORE_REASON.IMMUTABLE && rowOf(db, DS, "c-a").body === rowA2.body);
  check("save: the promoted row is never rewritten (immutable)",
    (await store.saveCohort({ ...b, state: COHORT_STATE.ABANDONED })).reason === STORE_REASON.IMMUTABLE && rowOf(db, DS, "c-b").state === "promoted");
  check("save: a promoted or superseded cohort can only reach the store through promoteCohort",
    (await store.saveCohort(r2.promoted)).reason === STORE_REASON.PROMOTE_VIA_STORE);

  /* ---------- stale compare-and-swap, races, older, not complete ---------- */
  const c = complete(DS, "c-c", "2026-12-18T12:00:00Z");
  await store.saveCohort(c);
  const stale = await store.promoteCohort(DS, "c-c", { expectedVersion: 1 });
  check("cas: a promotion with a stale version loses (pointer_moved); the pointer is unchanged",
    stale.reason === REASON.POINTER_MOVED && (await store.readPointer(DS)).version === 2, stale.reason);
  check("cas: the losing cohort is stored superseded with reason pointer_moved",
    rowOf(db, DS, "c-c").state === "superseded" && rowOf(db, DS, "c-c").reason === "pointer_moved");

  const d = complete(DS, "c-d", "2026-12-18T13:00:00Z"), e = complete(DS, "c-e", "2026-12-18T14:00:00Z");
  await store.saveCohort(d); await store.saveCohort(e);
  const [rd, re] = await Promise.all([
    store.promoteCohort(DS, "c-d", { expectedVersion: 2 }),
    store.promoteCohort(DS, "c-e", { expectedVersion: 2 }),
  ]);
  const ptr3 = await store.readPointer(DS);
  check("race: of two promotions from the same version exactly one wins",
    [rd.ok, re.ok].filter(Boolean).length === 1 && ptr3.version === 3, { rd: rd.reason, re: re.reason, ptr3 });
  const winner = rd.ok ? "c-d" : "c-e", loser = rd.ok ? "c-e" : "c-d";
  check("race: the pointer names the winner; the winner is promoted, the loser superseded",
    ptr3.current === winner && rowOf(db, DS, winner).state === "promoted" && rowOf(db, DS, loser).state === "superseded");
  const promotedCount = db.db.prepare("SELECT COUNT(*) AS n FROM cohorts WHERE dataset = ? AND state = 'promoted'").get(DS).n;
  check("race: exactly one row of the dataset is promoted", promotedCount === 1, promotedCount);

  const old = complete(DS, "c-old", "2026-12-01T00:00:00Z");
  await store.saveCohort(old);
  const ro = await store.promoteCohort(DS, "c-old", { expectedVersion: 3 });
  check("older: a cohort older than the current one never replaces it (older_than_current)",
    ro.reason === REASON.OLDER_THAN_CURRENT && (await store.readPointer(DS)).current === winner && rowOf(db, DS, "c-old").state === "superseded", ro.reason);

  const ab = abandon(built(DS, "c-ab", "2026-12-18T20:00:00Z"), REASON.CRAWL_FAILED).cohort;
  await store.saveCohort(ab);
  const rab = await store.promoteCohort(DS, "c-ab", { expectedVersion: 3 });
  check("not complete: an abandoned crawl is never promoted; pointer unchanged",
    rab.reason === REASON.NOT_COMPLETE && (await store.readPointer(DS)).version === 3, rab.reason);
  check("not found: promoting an unknown cohort is refused", (await store.promoteCohort(DS, "nope", { expectedVersion: 3 })).reason === STORE_REASON.NOT_FOUND);

  /* ---------- interleavings between the read and the batch ---------- */
  const interleave = (sql) => ({
    prepare: (q) => db.prepare(q),
    batch: async (s) => { db.db.exec(sql); return db.batch(s); },
  });
  const f = complete(DS, "c-f", "2026-12-18T21:00:00Z");
  await store.saveCohort(f);
  const movedStore = d1CohortStore(interleave(`UPDATE current_cohort SET version = version + 1 WHERE dataset = '${DS}'`), { now: clock });
  const rf = await movedStore.promoteCohort(DS, "c-f", { expectedVersion: 3 });
  const ptr4 = await store.readPointer(DS);
  check("interleave: a pointer moved after the read makes the promotion lose; the row is not promoted",
    rf.reason === REASON.POINTER_MOVED && ptr4.current === winner && rowOf(db, DS, "c-f").state === "superseded", { r: rf.reason, ptr4 });

  const g = complete(DS, "c-g", "2026-12-18T22:00:00Z");
  await store.saveCohort(g);
  const rowChanged = d1CohortStore(interleave(`UPDATE cohorts SET state = 'abandoned' WHERE dataset = '${DS}' AND cohort_id = 'c-g'`), { now: clock });
  const rg = await rowChanged.promoteCohort(DS, "c-g", { expectedVersion: ptr4.version });
  const ptr5 = await store.readPointer(DS);
  check("interleave: if the row stops being complete, the pointer does not move to it",
    !rg.ok && rg.reason === REASON.NOT_COMPLETE && ptr5.current === winner && ptr5.version === ptr4.version && rowOf(db, DS, "c-g").state === "abandoned", { rg, ptr5 });

  const DS0 = "fixture-first";
  const h = complete(DS0, "h-1", "2026-12-18T00:00:00Z");
  await store.saveCohort(h);
  const firstRace = d1CohortStore(interleave(
    `INSERT INTO current_cohort (dataset, cohort_id, previous_cohort_id, version, updated_at) VALUES ('${DS0}', 'other', NULL, 1, 'x')`), { now: clock });
  const rh = await firstRace.promoteCohort(DS0, "h-1", { expectedVersion: 0 });
  check("interleave: a first promotion racing another first promotion loses cleanly",
    rh.reason === REASON.POINTER_MOVED && pointerRow(db, DS0).cohort_id === "other" && rowOf(db, DS0, "h-1").state === "superseded", rh.reason);

  /* ---------- KV copy: byte-identical rebuild, untrusted reads ---------- */
  const kv = new KV();
  const key = cohortKvKey(DS);
  check("kv: the fixed key is cohort:<dataset>:current", key === `cohort:${DS}:current`);
  const cold = await store.readCurrent(kv, DS);
  check("kv: with KV empty the current cohort is read from D1", cold.source === "store" && cold.cohort.cohort_id === winner && cold.refused === null, cold.source);
  const rb = await store.rebuildCache(kv, DS);
  const kvText = await kv.get(key);
  const current = await store.getCohort(DS, winner);
  check("kv: rebuild writes the D1 row's bytes to KV unchanged", rb.ok && rb.action === "written" && kvText === rowOf(db, DS, winner).body, rb);
  check("kv: the rebuilt bytes are serializeCohort of the promoted cohort, same hash",
    kvText === serializeCohort(current) && "sha256:" + rb.body_sha256 === await cohortHash(current));
  await kv.delete(key);
  await store.rebuildCache(kv, DS);
  check("kv: emptied and rebuilt again, the bytes are identical", (await kv.get(key)) === kvText);
  const warm = await store.readCurrent(kv, DS);
  check("kv: a current, promoted copy is served from the cache", warm.source === "cache" && serializeCohort(warm.cohort) === kvText, warm.source);

  await kv.put(key, rowOf(db, DS, "c-a").body);
  const leftover = await store.readCurrent(kv, DS);
  check("kv: a superseded cohort left under the fixed key is refused (cached_not_current); D1 answers",
    leftover.refused === REASON.CACHED_NOT_CURRENT && leftover.source === "store" && leftover.cohort.cohort_id === winner, leftover.refused);
  await kv.put(key, "{not json");
  const garbage = await store.readCurrent(kv, DS);
  check("kv: unreadable cached bytes are refused (cached_unreadable); D1 answers", garbage.refused === REASON.CACHED_UNREADABLE && garbage.source === "store");
  const brokenKv = { get: async () => { throw new Error("kv down"); }, put: async () => { throw new Error("kv down"); }, delete: async () => { throw new Error("kv down"); } };
  const down = await store.readCurrent(brokenKv, DS);
  check("kv: a KV read error falls back to D1", down.source === "store" && down.cohort.cohort_id === winner);
  const rbDown = await store.rebuildCache(brokenKv, DS);
  check("kv: a KV write error is reported, never thrown", rbDown.ok === false && rbDown.reason === "kv_error", rbDown);

  await store.rebuildCache(kv, DS);
  const wd = (id) => id === winner;
  const rbW = await store.rebuildCache(kv, DS, { withdrawn: wd });
  const rdW = await store.readCurrent(kv, DS, { withdrawn: wd });
  check("withdrawn: rebuild deletes the key, and readers get no cohort (withdrawn)",
    rbW.action === "deleted" && (await kv.get(key)) === null && rdW.cohort === null && rdW.refused === REASON.WITHDRAWN, { rbW, r: rdW.refused });
  const none = await store.rebuildCache(kv, "fixture-empty");
  const noneRead = await store.readCurrent(kv, "fixture-empty");
  check("empty dataset: rebuild deletes the key; readers get null, not []",
    none.action === "deleted" && noneRead.cohort === null && noneRead.source === null);

  /* ---------- the store feeds selectServed unchanged ---------- */
  const ptr = await store.readPointer(DS);
  const servedCohort = await store.getCohort(DS, ptr.current);
  const served = selectServed({ pointer: ptr, getCohort: (id) => (id === servedCohort.cohort_id ? servedCohort : null),
    evaluate: () => ({ freshness: "fresh", usable: true, age_ms: 0 }) });
  check("selectServed: the D1 pointer and cohort give a fresh, usable view", served.view === "fresh" && served.cohort_id === winner && served.items !== null);

  /* ---------- integrity and size ---------- */
  db.db.prepare("UPDATE cohorts SET body = replace(body, '\"value\":1', '\"value\":9') WHERE dataset = ? AND cohort_id = 'c-a'").run(DS);
  let thrown = null;
  try { await store.getCohort(DS, "c-a"); } catch (err) { thrown = err.reason; }
  check("integrity: a row whose bytes no longer match body_sha256 is refused (corrupt_row)", thrown === STORE_REASON.CORRUPT_ROW, thrown);
  const big = "x".repeat(MAX_BODY_BYTES);
  const huge = finalize(addItem(newCohort({ dataset: DS, cohort_id: "c-big", as_of: "2026-12-19T00:00:00Z", started_at: "2026-12-19T00:00:00Z" }),
    { subject_id: SUBJECTS[0], status: "observed", value: big }).cohort, [SUBJECTS[0]]).cohort;
  check("size: a cohort over MAX_BODY_BYTES is refused before D1 (too_large)", (await store.saveCohort(huge)).reason === STORE_REASON.TOO_LARGE && !rowOf(db, DS, "c-big"));

  /* ---------- a database without 0061 ---------- */
  const tmp = mkdtempSync(path.join(tmpdir(), "cohorts-d1-"));
  try {
    copyFileSync(path.join(MIGRATIONS, "0001_init.sql"), path.join(tmp, "0001_init.sql"));
    const bare = d1CohortStore(new D1(tmp), { now: clock });
    let err = null;
    try { await bare.readPointer(DS); } catch (x) { err = x; }
    check("no migration: the store fails loudly (no table), it does not read as an empty dataset", err !== null);
  } finally { rmSync(tmp, { recursive: true, force: true }); }

  /* ---------- the contract names the store's reasons ---------- */
  const doc = readFileSync(path.join(root, "docs/data-contracts/cohorts.md"), "utf8");
  for (const r of Object.values(STORE_REASON)) check(`doc defines store reason ${r}`, doc.includes("`" + r + "`"), r);
  check("doc names migrations/0061_cohorts.sql and worker/lib/cohorts-d1.js",
    doc.includes("migrations/0061_cohorts.sql") && doc.includes("worker/lib/cohorts-d1.js"));
}
