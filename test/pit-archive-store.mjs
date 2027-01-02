/* D1 store of the point-in-time input archive, and the publication gate (#245).
 *
 * Real migrations on the node:sqlite D1 shim, synthetic data only. The fixture
 * archive must round-trip byte for byte, and once the archive is open no
 * snapshot becomes current unless every input behind it is archived.
 * Standalone: `node test/pit-archive-store.mjs`. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS, NEGATIVE_FIXTURE_KINDS } from "../worker/lib/class-gate.js";
import { recordObservation, recordFeature } from "../worker/lib/lineage.js";
import { runPublicationJob, currentPointer } from "../worker/lib/snapshot.js";
import { PT_FEATURES, protocolTokenFeatureEvaluator } from "../worker/lib/risk-cohort.js";
import { archiveOpening, openArchive, writeEntries, storedEntries, archiveStatus } from "../worker/lib/pit-archive-store.js";
import { runRetentionPrune } from "../worker/lib/retention-prune.js";
import { admit, admitObservation, buildArchive, archiveFromStored, exportReplay, cohortAsOf, cohortManifest, valueAt } from "../validation/lib/pit-archive.js";
import { generateDeliveries, depthBucket, dayDate, SOURCES, UNIVERSE, EVENTS } from "../validation/fixtures/pit-archive/generate.mjs";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { FIXTURE_PARAMS, DECIDE_PARAMS } from "./fixtures/class-protocol-token/dossiers.mjs";
import { AS_OF, FRESH, MEMBERS } from "./fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
const check = (name, ok, got) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${String(JSON.stringify(got)).slice(0, 600)}`}`); };
const refusal = async (fn) => { try { await fn(); return null; } catch (e) { return `${e.code || ""} ${e.message}`; } };
const count = (db, t) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
const T0 = "2026-11-01T00:00:00.000Z";
const ROLE = { actor_role: "model_owner", reason: "fixture" };

// ── 1. the fixture archive survives storage ─────────────────────────────────
{
  const db = new D1(path.join(root, "migrations"));
  check("nothing stored: closed, no entries and no first date", JSON.stringify(await archiveStatus(db)) === JSON.stringify({ open: false, opened_at: null, entries: 0, first_archive_date: null }), await archiveStatus(db));
  const { subjects, deliveries } = generateDeliveries();
  const entries = deliveries.map((d) => admit(d, { licences: SOURCES, derive: depthBucket }));
  const reference = buildArchive(entries);
  const range = { from: dayDate(0), to: dayDate(59) };
  const mid = Math.floor(entries.length / 3);
  await writeEntries(db, [...entries.slice(mid).reverse()], T0);
  await writeEntries(db, entries.slice(0, mid), T0);
  const n = count(db, "pit_archive_entries");
  await writeEntries(db, entries, T0);
  check("a full redelivery adds no row", n > 0 && count(db, "pit_archive_entries") === n, n);
  const stored = archiveFromStored(await storedEntries(db));
  check("the replay export from storage is byte-identical to the reference, whatever the write order", exportReplay(stored, range) === exportReplay(reference, range) && stored.hash === reference.hash);
  check("the first archive date is the first stored ingestion", (await archiveStatus(db)).first_archive_date === reference.first_archive_date);
  const delisted = subjects[EVENTS.delistIndex - 1];
  check("the later-delisted subject is active as of day 15 and ended, with its reason, as of day 25",
    cohortAsOf(stored, UNIVERSE, dayDate(15)).active.some((s) => s.subject_id === delisted) && cohortAsOf(stored, UNIVERSE, dayDate(25)).ended.find((s) => s.subject_id === delisted)?.end_reason === "delisted");
  const known = await storedEntries(db, { known_at: `${dayDate(25)}T23:59:59.999Z` });
  check("a read as known on day 25 returns nothing ingested later", known.length > 0 && known.length < n && known.every((e) => e.ingested_at <= `${dayDate(25)}T23:59:59.999Z`));
  check("its cohort manifest equals the reference", cohortManifest(archiveFromStored(known), { universe: UNIVERSE, date: dayDate(25) }).manifest_hash === cohortManifest(reference, { universe: UNIVERSE, date: dayDate(25) }).manifest_hash);
  check("the outage stays an explicit gap", stored.entries.some((e) => e.status === "unavailable" && e.value === null && e.reason));
  const hashOnly = db.db.prepare("SELECT entry_json FROM pit_archive_entries WHERE storage_class = 'hash_only'").all().map((r) => JSON.parse(r.entry_json));
  check("hash-only sources: no stored value, the hash is kept", hashOnly.length > 0 && hashOnly.every((e) => e.value === null) && hashOnly.some((e) => e.value_hash), hashOnly[0]);

  // retention: the real job, with everything past its window
  const before = count(db, "pit_archive_entries");
  db.db.exec("INSERT INTO intel_events (id, hashed_wallet, event_type, created_at) VALUES ('fixture', 'fixture', 'score_render', 1)");
  const pruned = await runRetentionPrune({ HEALTH_DB: db, DATA_RETENTION_DAYS: "0" });
  check("the retention job prunes old telemetry and leaves every archive entry", pruned.deleted.intel_events === 1 && count(db, "pit_archive_entries") === before, pruned);
  const columns = ["pit_archive_entries", "pit_snapshot_inputs", "pit_archive_opening"].flatMap((t) => db.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  check("no wallet or address column", columns.length > 10 && !columns.some((c) => /wallet|address|user|account/i.test(c)), columns);

  // the database refuses what admission refuses
  const good = entries.find((e) => e.kind === "observation" && e.storage_class === "full" && e.value !== null);
  const raw = (over, cols = {}) => {
    const e = { ...good, content_hash: `sha256:${"a".repeat(64)}`, observed_at: "2027-01-01T00:00:00.000Z", ...over };
    const row = { h: e.content_hash, t: e.ingested_at, k: e.kind, s: e.subject_id, v: ["o", e.subject_id, e.source, e.dataset, e.observed_at].join("|"), c: e.storage_class, ...cols };
    return () => db.db.prepare("INSERT INTO pit_archive_entries VALUES (?,?,?,?,?,?,?,?)").run(row.h, row.t, row.k, row.s, row.v, row.c, JSON.stringify(e), T0);
  };
  const wallet = `0x${"11".repeat(20)}`;
  for (const [name, fn, want] of [
    ["an unknown field (wallet)", raw({ wallet }), /not in the archive schema/],
    ["a wallet address as the subject", raw({ subject_id: wallet }), /CHECK/],
    ["a value from a hash-only source", raw({ storage_class: "hash_only" }), /CHECK/],
    ["a column that disagrees with the entry", raw({}, { s: subjects[3] === good.subject_id ? subjects[4] : subjects[3] }), /CHECK/],
    ["a version key that disagrees with the entry", raw({}, { v: "o|other" }), /CHECK/],
    ["an unreadable ingestion time", raw({ ingested_at: "yesterday" }), /CHECK/],
    ["two contents at one ingestion time", raw({ observed_at: good.observed_at }), /ambiguous/],
    ["an update", () => db.db.exec("UPDATE pit_archive_entries SET recorded_at = 'x'"), /append-only/],
    ["a delete", () => db.db.exec("DELETE FROM pit_archive_entries"), /append-only/],
  ]) { const got = await refusal(fn); check(`refused: ${name}`, want.test(got || ""), got); }
  check("control: the same direct insert without a fault is accepted", (await refusal(raw({}))) === null);
  db.db.prepare("INSERT OR REPLACE INTO pit_archive_entries SELECT content_hash, ingested_at, kind, subject_id, version_key, storage_class, entry_json, 'replaced' FROM pit_archive_entries").run();
  check("INSERT OR REPLACE rewrites nothing", db.db.prepare("SELECT COUNT(*) AS n FROM pit_archive_entries WHERE recorded_at = 'replaced'").get().n === 0);
  check("a stored entry that no longer matches its hash is refused on read", /stored_entry_changed/.test(await refusal(async () => archiveFromStored(await storedEntries(db)))));
}

// ── 2. publication ──────────────────────────────────────────────────────────
const A = "0123456789abcdefghjkmnpqrstvwxyz";
const canon = (i) => `ast_${"0".repeat(24)}${A[i >> 5]}${A[i & 31]}`;
const PT = MEMBERS.filter((m) => m.class === "protocol_token").slice(0, 3).map((m, i) => ({ ...m, subject_id: canon(i + 1) }));
const SUBJECTS = PT.map((m) => ({ subject_type: "asset", subject_id: m.subject_id }));
async function world({ status = null } = {}) {
  const db = new D1(path.join(root, "migrations"));
  await registerFamily(db, { family_id: "protocol-token-risk", quantity: "risk_severity", description: "#245 fixture", outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: "protocol-token-risk", version: "0.1.0-draft", class_label: "protocol_token", subject_types: ["asset"],
    params: { ...DECIDE_PARAMS, class_params: FIXTURE_PARAMS }, author_role: "risk_research", card_ref: "docs/models/cards/protocol-token.md" }, T0);
  await transition(db, v.version_id, "shadow", { ...ROLE, at: T0 });
  const art = JSON.parse(read("docs/models/classes/protocol-token/artifacts.json"));
  const content = { model_card: { markdown: read("docs/models/cards/protocol-token.md") }, exclusions: art.exclusions, source_hierarchy: art.source_hierarchy, confidence_rules: art.confidence_rules,
    fixtures: { positive: { count: 8, passed: 8, failed: 0 }, negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, { count: 1, passed: 1, failed: 0 }])) } };
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, content[a], { author_role: "risk_research", reviewer_role: "synthetic_fixture_reviewer", at: T0 });
  for (const s of ["canary", "active"]) await transition(db, v.version_id, s, { ...ROLE, at: T0, gate: gateFor(db) });
  await recordGateEvent(db, "protocol_token", "passed", { version_id: v.version_id, actor_role: "synthetic_fixture_reviewer", reason: "fixture only", at: T0 });
  let first = true;
  for (const m of PT) for (const [key, [value, at]] of Object.entries(m.features(FRESH))) {
    const gap = first && status; first = false;
    const s = { subject_type: "asset", subject_id: m.subject_id };
    const o = await recordObservation(db, { ...s, metric_key: key, unit: PT_FEATURES[key], source_id: "synthetic_collector", source_class: "indexer", evidence: syntheticEvidence("indexer"),
      ...(gap ? { status } : { value_text: value, status: "observed" }), observed_at: at, ingested_at: at });
    await recordFeature(db, { ...s, feature_key: key, definition_version: "1", value_text: gap ? null : value, unit: PT_FEATURES[key], status: gap ? status : "observed",
      window_start: at, window_end: at, sampling: {}, computed_at: at, age_seconds: 0, missingness: [], disagreement: null }, [o.observation_id]);
  }
  return db;
}
const archive = { admit: admitObservation, storageClassFor: () => "full" };
const C = "archive-cohort";
const publish = (db, as_of, extra = {}) => runPublicationJob(db, { cohort_id: C, family_id: "protocol-token-risk", class_label: "protocol_token", subjects: SUBJECTS, as_of, published_at: as_of,
  evaluators: { "protocol-token-risk": protocolTokenFeatureEvaluator }, contextFor: async () => ({ class: "protocol_token", coverage: 1, sources: 3, history_days: 60 }), ...extra });
const later = (h) => new Date(Date.parse(AS_OF) + h * 3600e3).toISOString();

{
  const db = await world();
  const p0 = await publish(db, AS_OF);
  check("not open: a run without an archive publishes as before", p0.state === "published" && p0.current && count(db, "pit_snapshot_inputs") === 0, p0);
  const plain = await world();
  const same = await publish(plain, AS_OF, { archive });
  check("archiving does not change the snapshot id or content hash", same.snapshot_id === p0.snapshot_id && same.content_hash === p0.content_hash);

  for (const [name, o] of [["an email as the actor", { ...ROLE, actor_role: "a@example.com", at: T0 }], ["no reason", { ...ROLE, reason: "", at: T0 }], ["no time", { ...ROLE }]]) check(`opening refused: ${name}`, await refusal(() => openArchive(db, o)) !== null && !(await archiveOpening(db)));
  await openArchive(db, { ...ROLE, at: later(0) });
  check("opening is recorded once", /already_open/.test(await refusal(() => openArchive(db, { ...ROLE, at: T0 }))) && /recorded once/.test(await refusal(() => db.db.exec("INSERT OR REPLACE INTO pit_archive_opening VALUES (1,'x','model_owner','x')"))) && /recorded once/.test(await refusal(() => db.db.exec("DELETE FROM pit_archive_opening"))));

  const p1 = await publish(db, later(1));
  check("open: a run without an archive fails and the last snapshot stays current", p1.state === "failed" && p1.problems.includes("archive_required") && (await currentPointer(db, C)).snapshot_id === p0.snapshot_id, p1);

  const p2 = await publish(db, later(2), { archive });
  const inputs = db.db.prepare(`SELECT COUNT(DISTINCT fi.observation_id) AS n FROM risk_snapshot_items i JOIN evaluation_inputs ei ON ei.evaluation_id = i.evaluation_id JOIN feature_inputs fi ON fi.feature_id = ei.feature_id WHERE i.snapshot_id = ?`).get(p2.snapshot_id).n;
  const linked = db.db.prepare("SELECT COUNT(*) AS n FROM pit_snapshot_inputs l JOIN pit_archive_entries e USING (content_hash, ingested_at) WHERE snapshot_id = ?").get(p2.snapshot_id).n;
  check("open: with an archive it publishes, and 100% of its inputs resolve to an entry by hash", p2.state === "published" && p2.current && inputs > 0 && linked === inputs, { p2, inputs, linked });
  const entries = count(db, "pit_archive_entries");
  const p3 = await publish(db, later(3), { archive });
  check("the next snapshot reuses unchanged entries and links them again", p3.current && count(db, "pit_archive_entries") === entries && count(db, "pit_snapshot_inputs") === 2 * inputs, p3);
  const arch = archiveFromStored(await storedEntries(db));
  const one = arch.entries[0];
  check("an archived input reads back with its value and time", valueAt(arch, { subject_id: one.subject_id, dataset: one.dataset }, one.ingested_at, { max_age_ms: Infinity }).content_hash === one.content_hash);

  // write failures
  for (const [name, a, code] of [
    ["an input the archive refuses", { ...archive, admit: () => { throw Object.assign(new Error("no"), { code: "bad_status" }); } }, "archive_write_failed:bad_status"],
    ["a source without a storage class", { ...archive, storageClassFor: () => undefined }, "archive_write_failed:unknown_licence"],
  ]) {
    const n = count(db, "pit_archive_entries");
    const p = await publish(db, later(4), { archive: a });
    check(`${name} blocks the publication; the last complete snapshot stays current`, p.state === "failed" && p.problems.includes(code) && (await currentPointer(db, C)).snapshot_id === p3.snapshot_id && count(db, "pit_archive_entries") === n, p);
  }
  // An entry that is not the observation: the value is altered before admission.
  const snaps = count(db, "risk_snapshots");
  const forged = await refusal(() => publish(db, later(5), { archive: { ...archive, admit: (d, o) => admitObservation({ ...d, ingested_at: later(5), ...(d.value ? { value: "123456" } : {}) }, o) } }));
  check("an entry that is not the observation is refused and nothing of the run is stored", /not this observation/.test(forged || "") && count(db, "risk_snapshots") === snaps && count(db, "pit_archive_entries") === entries && (await currentPointer(db, C)).snapshot_id === p3.snapshot_id, forged);
  const fresh = await world();
  await openArchive(fresh, { ...ROLE, at: T0 });
  const altered = await refusal(() => publish(fresh, AS_OF, { archive: { ...archive, admit: (d, o) => admitObservation({ ...d, ...(d.value ? { value: "123456" } : {}) }, o) } }));
  check("an entry with the right time but another value is refused too", /not this observation/.test(altered || ""), altered);

  // straight to the database: a published snapshot without links cannot be made current
  const raw = await refusal(() => db.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run(C, p0.snapshot_id, later(6)));
  check("a direct pointer insert to an unarchived snapshot is refused", /not in the point-in-time archive/.test(raw || ""), raw);
  check("control: a direct pointer insert to an archived snapshot is accepted", (await refusal(() => db.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run(C, p2.snapshot_id, later(6)))) === null);
  for (const sql of ["UPDATE pit_snapshot_inputs SET content_hash = 'x'", "DELETE FROM pit_snapshot_inputs", "INSERT OR REPLACE INTO pit_snapshot_inputs SELECT * FROM pit_snapshot_inputs"]) check(`links are append-only: ${sql.split(" ").slice(0, 3).join(" ")}`, /append-only/.test(await refusal(() => db.db.exec(sql))));
}
{
  // A correction of an earlier snapshot goes the same way: its inputs, its kind and the snapshot in one batch.
  const db = await world();
  await openArchive(db, { ...ROLE, at: T0 });
  const first = await publish(db, AS_OF, { archive });
  const fix = { revision_of: first.snapshot_id, revision_reason: "synthetic correction", revision: { revision_kind: "data_correction", actor_role: "model_owner" } };
  const links = (id) => db.db.prepare("SELECT COUNT(*) AS n FROM pit_snapshot_inputs WHERE snapshot_id = ?").get(id).n;
  const bare = await publish(db, later(1), fix);
  check("open: a correction without an archive fails, and no kind is stored for it", bare.state === "failed" && bare.problems.includes("archive_required") && count(db, "risk_snapshot_revision_kinds") === 0, bare);
  const done = await publish(db, later(2), { ...fix, archive });
  check("open: a correction with an archive publishes with its kind and all its inputs, and the first one keeps its own",
    done.state === "published" && done.snapshot_id !== first.snapshot_id && count(db, "risk_snapshot_revision_kinds") === 1 && links(first.snapshot_id) > 0 && links(done.snapshot_id) === links(first.snapshot_id), done);
}
{
  const db = await world({ status: "insufficient" });
  await openArchive(db, { ...ROLE, at: T0 });
  const p = await publish(db, AS_OF, { archive });
  const gap = (await storedEntries(db)).find((e) => e.status === "unavailable");
  check("an input the collector could not assess is archived as an explicit gap that names its status", p.state === "published" && gap?.reason === "collector_insufficient" && gap.value === null, { p, gap });
}
{
  const db = await world();
  db.db.exec("PRAGMA foreign_keys=OFF");
  db.db.exec("DROP TRIGGER risk_snapshot_pointer_inputs_archived; DROP TABLE pit_snapshot_inputs; DROP TABLE pit_archive_entries; DROP TABLE pit_archive_opening");
  const p = await publish(db, AS_OF);
  check("a database without 0079 still publishes, and reports the archive as closed", p.state === "published" && (await archiveStatus(db)).open === false && (await archiveStatus(db)).first_archive_date === null, p);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
