// #245 point-in-time archive: fixture format and as-of acceptance.
//
// Pure and offline: builds the synthetic 30-subject, 60-day fixture in
// memory (validation/fixtures/pit-archive/generate.mjs) and checks the
// bitemporal rules of validation/lib/pit-archive.js. No D1, no network.
// SYNTHETIC DATA ONLY: nothing here describes a real asset.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ARCHIVE_FORMAT, OBSERVATION_FIELDS, STORAGE_CLASS_FOR_LICENCE, MEMBERSHIP_FIELDS, ArchiveError,
  valueHash, admit, buildArchive, knownAt, observationsAsOf, valueAt, cohortAsOf,
  cohortManifest, resolveManifest, publicationGate, lateArrivals, exportReplay, importReplay,
} from "../validation/lib/pit-archive.js";
import { canonicalJson, seededRandom } from "../validation/lib/canonical.js";
import {
  generateDeliveries, depthBucket, dayDate, SOURCES, UNIVERSE, EVENTS, START,
} from "../validation/fixtures/pit-archive/generate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
function throwsCode(fn, code) {
  try { fn(); return false; } catch (e) { return e instanceof ArchiveError && e.code === code; }
}

const opts = { licences: SOURCES, derive: depthBucket };
const { subjects, successor, deliveries } = generateDeliveries();
const build = (rows) => buildArchive(rows.map((r) => admit(r, opts)));
const archive = build(deliveries);

const delisted = subjects[EVENTS.delistIndex - 1];
const migrated = subjects[EVENTS.migrateIndex - 1];
const restated = subjects[EVENTS.restateIndex - 1];
const eod = (day) => `${dayDate(day)}T23:59:59.999Z`;

// --- fixture shape ---------------------------------------------------------
check("fixture: 30 subjects in the starting universe", cohortAsOf(archive, UNIVERSE, START).active.length === 30);
check("fixture: first archive date is the first ingestion date", archive.first_archive_date === START, archive.first_archive_date);
check("fixture: generation is deterministic", canonicalJson(generateDeliveries().deliveries) === canonicalJson(deliveries));

// --- the remembered view (knownAt keeps the last one per archive) --------------
{
  const times = [10, 40, 10, 25, 59].map(eod);
  const hashes = (a, t) => knownAt(a, t).entries.map((e) => e.content_hash).join();
  check("as-of reads in any order equal a read on a fresh archive", times.every((t) => hashes(archive, t) === hashes(build(deliveries), t)));
  const before = hashes(archive, times[0]);
  knownAt(archive, times[0]).entries.length = 0;
  check("changing a returned view does not change the next read", hashes(archive, times[0]) === before && before.length > 0);
  let reads = 0;
  knownAt(archive, times[0], { onRead: () => { reads += 1; } });
  check("a remembered view still reports every read to the guard", reads === before.split(",").length, reads);
  const open = { ...archive, entries: archive.entries.slice(0, 50) };
  const n = knownAt(open, times[4]).entries.length;
  open.entries.push(archive.entries[50]);
  check("an archive that can still change is never remembered", knownAt(open, times[4]).entries.length === n + 1);
}

// --- delisted membership -----------------------------------------------------
const c15 = cohortAsOf(archive, UNIVERSE, dayDate(15));
const c25 = cohortAsOf(archive, UNIVERSE, dayDate(25));
check("as-of day 15 returns the later-delisted subject as active",
  c15.active.some((s) => s.subject_id === delisted) && !c15.ended.length, c15.ended);
const e25 = c25.ended.find((s) => s.subject_id === delisted);
check("as-of day 25 returns it as ended with its reason",
  e25 && e25.end_reason === "delisted" && e25.valid_to === dayDate(EVENTS.delistDay), e25);
check("day 15 cohort, re-read with day-25 knowledge, still contains the delisted subject (no survivorship)",
  cohortAsOf(archive, UNIVERSE, dayDate(15), { knowledge_time: eod(25) }).active.some((s) => s.subject_id === delisted));
const pre = cohortAsOf(archive, UNIVERSE, dayDate(20), { knowledge_time: `${dayDate(20)}T06:00:00.000Z` });
check("ingestion-time cutoff: the delisting is unknown before it was ingested (day 20 06:00)",
  pre.active.some((s) => s.subject_id === delisted) && !pre.ended.length);
const c41 = cohortAsOf(archive, UNIVERSE, dayDate(41));
const m41 = c41.ended.find((s) => s.subject_id === migrated);
check("contract migration ends the old subject with reason and successor; successor is active",
  m41 && m41.end_reason === "migrated" && m41.successor_id === successor && c41.active.some((s) => s.subject_id === successor), m41);
check("membership counts: day 41 has 29 active and 2 ended", c41.active.length === 29 && c41.ended.length === 2,
  { active: c41.active.length, ended: c41.ended.length });

// --- appended corrections (restatement) --------------------------------------
const q = { subject_id: restated, dataset: "price_usd", effective_date: dayDate(EVENTS.restateDay) };
const v32 = observationsAsOf(archive, eod(32), q);
const v35 = observationsAsOf(archive, eod(EVENTS.restateArrivesDay), q);
const allVersions = archive.entries.filter((e) => e.kind === "observation" && e.subject_id === restated && e.effective_date === q.effective_date && e.dataset === "price_usd");
check("restatement appended as version 2; version 1 kept unchanged",
  allVersions.length === 2 && allVersions[0].version === 1 && allVersions[1].version === 2
  && allVersions[1].supersedes === allVersions[0].content_hash && allVersions[0].value !== allVersions[1].value, allVersions.map((e) => e.version));
check("as-of before its ingestion time does not return the day-30 restatement",
  v32.length === 1 && v32[0].version === 1, v32.map((e) => e.version));
check("as-of after its ingestion time returns the restated value",
  v35.length === 1 && v35[0].version === 2 && v35[0].value === allVersions[1].value);
check("as-of entries carry no forward link to their replacement",
  v32.every((e) => !("superseded_by" in e)) && !JSON.stringify(v32).includes(allVersions[1].content_hash));

// --- reproducibility: duplicates and out-of-order delivery -------------------
const shuffled = (() => {
  const r = seededRandom(7); const a = deliveries.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
})();
const withExtraDupes = [...deliveries, ...deliveries.slice(100, 160).map((r) => ({ ...r, ingested_at: r.ingested_at.replace("00:05:00", "02:00:00") }))];
const manifestAt = (a, day) => cohortManifest(a, { universe: UNIVERSE, date: dayDate(day) });
const days = [15, 25, 30, 35, 45, 51];
const ref = days.map((d) => manifestAt(archive, d).manifest_hash);
check("replaying the fixture twice yields identical archive and manifest hashes",
  build(deliveries).hash === archive.hash && days.every((d, i) => manifestAt(build(deliveries), d).manifest_hash === ref[i]));
check("shuffled (out-of-order) delivery yields identical archive and manifest hashes",
  build(shuffled).hash === archive.hash && days.every((d, i) => manifestAt(build(shuffled), d).manifest_hash === ref[i]));
check("extra duplicate deliveries yield identical archive and manifest hashes",
  build(withExtraDupes).hash === archive.hash && days.every((d, i) => manifestAt(build(withExtraDupes), d).manifest_hash === ref[i]));
const dupKey = { subject_id: subjects[EVENTS.duplicateIndex - 1], dataset: "price_usd", effective_date: dayDate(EVENTS.duplicateDay) };
const dupEntries = archive.entries.filter((e) => e.kind === "observation" && e.subject_id === dupKey.subject_id && e.dataset === dupKey.dataset && e.effective_date === dupKey.effective_date);
check("fixture duplicate delivery collapses to one entry with the earliest ingestion time",
  dupEntries.length === 1 && dupEntries[0].ingested_at.endsWith("00:05:00.000Z"), dupEntries.map((e) => e.ingested_at));
const ooo = observationsAsOf(archive, eod(EVENTS.outOfOrderDay), { effective_date: dayDate(EVENTS.outOfOrderDay - 1), dataset: "price_usd" });
check("out-of-order delivery: day 50 is complete once delivered", ooo.length === 29, ooo.length);
check("two different values for one key at the same ingestion time are refused",
  throwsCode(() => build([deliveries.find((r) => r.kind === "observation"), { ...deliveries.find((r) => r.kind === "observation"), value: 123 }]), "ambiguous_restatement"));
const aba = (() => {
  const o = deliveries.find((r) => r.kind === "observation" && r.dataset === "price_usd");
  return build([o, { ...o, value: 9, ingested_at: "2026-02-01T00:00:00.000Z" }, { ...o, ingested_at: "2026-02-02T00:00:00.000Z" }]);
})();
check("a correction back to the original value is a third version, not a dropped duplicate",
  aba.entries.length === 3 && observationsAsOf(aba, "2026-02-03T00:00:00.000Z")[0].version === 3);

// --- explicit gaps, no silent carry-forward ----------------------------------
const outage = observationsAsOf(archive, eod(EVENTS.outageDay), { effective_date: dayDate(EVENTS.outageDay), dataset: "price_usd" });
check("outage day: every live subject has an explicit gap record",
  outage.length === 29 && outage.every((e) => e.status === "unavailable" && e.reason === "provider_outage" && e.value === null), outage.length);
const gap = valueAt(archive, { subject_id: subjects[0], dataset: "price_usd" }, `${dayDate(EVENTS.outageDay)}T12:00:00.000Z`);
check("value at the outage day is unavailable, not the previous value",
  gap.status === "unavailable" && gap.value === null && gap.reason === "provider_outage", gap);
check("the previous value is only offered under `carried`, marked stale with its age",
  gap.carried && gap.carried.status === "stale" && gap.carried.age_ms === 36 * 3600 * 1000 && gap.carried.as_of.startsWith(dayDate(EVENTS.outageDay - 1)), gap.carried);
const aged = valueAt(archive, { subject_id: delisted, dataset: "price_usd" }, `${dayDate(30)}T00:00:00.000Z`, { max_age_ms: 2 * 86400000 });
check("a usable value older than its budget is returned as stale with its age, never as fresh",
  aged.status === "stale" && aged.reason === "older_than_budget" && aged.age_ms === 10 * 86400000, aged);
{
  const at = (d, opts) => valueAt(archive, { subject_id: delisted, dataset: "price_usd" }, d, opts), last = aged.as_of, DAYMS = 86400000;
  const plus = (n) => new Date(Date.parse(last) + n).toISOString();
  check("with no budget stated, a value from an earlier date is stale, not observed", at(`${dayDate(30)}T00:00:00.000Z`).status === "stale" && at(`${dayDate(30)}T00:00:00.000Z`).reason === "no_age_budget", at(`${dayDate(30)}T00:00:00.000Z`));
  check("…the same value is observed on its own date, and at any age once Infinity is stated", at(`${last.slice(0, 10)}T23:59:59.000Z`).status === "observed" && at(`${dayDate(30)}T00:00:00.000Z`, { max_age_ms: Infinity }).status === "observed");
  check("a budget holds to the millisecond", at(plus(2 * DAYMS), { max_age_ms: 2 * DAYMS }).status === "observed" && at(plus(2 * DAYMS + 1), { max_age_ms: 2 * DAYMS }).status === "stale");
  check("a budget that is not a number is refused", [NaN, -1, "soon"].every((max_age_ms) => { try { at(plus(1), { max_age_ms }); return false; } catch (e) { return e instanceof RangeError; } }));
}
check("nothing known is unavailable/no_record, not zero",
  valueAt(archive, { subject_id: successor, dataset: "price_usd" }, `${dayDate(10)}T00:00:00.000Z`).reason === "no_record");
check("as-of before the first archive date is explicit, not an empty world",
  knownAt(archive, "2025-12-31T00:00:00.000Z").before_archive === true);

// --- manifests resolve by hash; late arrivals flagged ------------------------
const m30 = cohortManifest(archive, { universe: UNIVERSE, date: dayDate(30), cutoff: `${dayDate(30)}T23:59:59.999Z` });
const r30 = resolveManifest(archive, m30);
check("100% of inputs referenced by a snapshot manifest resolve to archive entries by hash",
  r30.total > 0 && r30.resolved === r30.total && !r30.missing.length, r30);
check("a manifest with a foreign input hash reports it missing",
  resolveManifest(archive, { ...m30, inputs: [...m30.inputs, "sha256:" + "0".repeat(64)] }).missing.length === 1);
// #588 applied to the archive: identity and ingestion time before an input counts.
const outsider = archive.entries.find((e) => e.kind === "observation" && !m30.subjects.includes(e.subject_id) && e.ingested_at <= m30.cutoff);
const rForeign = resolveManifest(archive, { ...m30, inputs: [...m30.inputs, outsider.content_hash] });
check("an input observed for a subject outside the manifest is foreign, not resolved (identity)",
  !rForeign.ok && rForeign.foreign.length === 1 && rForeign.foreign[0].subject_id === outsider.subject_id && rForeign.resolved === m30.inputs.length, rForeign.foreign);
const memberRec = archive.entries.find((e) => e.kind === "membership" && m30.subjects.includes(e.subject_id));
const rMember = resolveManifest(archive, { ...m30, inputs: [...m30.inputs, memberRec.content_hash] });
check("a membership record of a manifest subject is not an input (same id, other kind)", !rMember.ok && rMember.foreign.length === 1 && rMember.foreign[0].kind === "membership");
const rLate = resolveManifest(archive, { ...m30, inputs: [...m30.inputs, allVersions[1].content_hash] });
check("the restatement ingested on day 35, cited by the day-30 manifest, is late (ingestion time)",
  !rLate.ok && rLate.late.length === 1 && rLate.late[0].ingested_at > m30.cutoff, rLate.late);
const m40 = cohortManifest(archive, { universe: UNIVERSE, date: dayDate(40), cutoff: eod(40) });
const rSup = resolveManifest(archive, { ...m40, inputs: [...m40.inputs, allVersions[0].content_hash] });
check("an explicitly cited input already superseded before the cutoff is accepted and listed (#588 decision)",
  rSup.ok && rSup.superseded.length === 1 && rSup.superseded[0].superseded_by === allVersions[1].content_hash && rSup.resolved === rSup.total, rSup);
check("the same superseded input cited for a subject outside the manifest is still refused",
  !resolveManifest(archive, { ...m40, subjects: m40.subjects.filter((x) => x !== restated), inputs: [allVersions[0].content_hash] }).ok);
check("a normally built manifest passes every check and cites nothing superseded", r30.ok && !r30.superseded.length && !r30.foreign.length && !r30.late.length);

// Publication gate: a failed archive write or an unresolved input blocks
// publication; the last complete cohort stays served, labelled stale.
const m29 = cohortManifest(archive, { universe: UNIVERSE, date: dayDate(29), cutoff: eod(29) });
const okGate = publicationGate({ archive, manifest: m30, write: { ok: true }, lastComplete: m29 });
check("publication: a written archive and a resolved manifest publish the new cohort",
  okGate.publish && okGate.serve.manifest_hash === m30.manifest_hash && okGate.serve.status === "observed");
const wf = publicationGate({ archive, manifest: m30, write: { ok: false, error: "D1 write timeout" }, lastComplete: m29 });
check("publication: an archive write failure blocks it and keeps the last complete cohort, labelled stale",
  !wf.publish && wf.reasons[0].code === "archive_write_failed" && wf.serve.manifest_hash === m29.manifest_hash && wf.serve.status === "stale" && wf.serve.stale_since === m30.date, wf);
const ur = publicationGate({ archive, manifest: { ...m30, inputs: [...m30.inputs, allVersions[1].content_hash] }, write: { ok: true }, lastComplete: m29 });
check("publication: an unresolved input (late) blocks it, naming the count", !ur.publish && ur.reasons.some((r) => r.code === "inputs_unresolved" && r.late === 1) && ur.serve.status === "stale");
const first = publicationGate({ archive, manifest: m30, write: { ok: false, error: "x" } });
check("publication: with no complete cohort yet the answer is unavailable, never an empty or partial cohort",
  !first.publish && first.serve.status === "unavailable" && first.serve.manifest_hash === null);
check("publication: a missing write result is a failure, not a pass", !publicationGate({ archive, manifest: m30 }).publish);

const late = lateArrivals(archive, m30);
check("the day-30 restatement arriving on day 35 is flagged late against the day-30 snapshot",
  late.length === 1 && late[0].subject_id === restated && late[0].restatement === true, late);
check("manifest lists ended subjects with reasons alongside active ones",
  m30.ended.length === 1 && m30.ended[0].end_reason === "delisted" && m30.subjects.length === 29);

// --- licence-restricted source -----------------------------------------------
const depth = archive.entries.filter((e) => e.source === "src_fixture_depth");
const rawDepth = deliveries.filter((r) => r.source === "src_fixture_depth").map((r) => r.value);
check("hash-only source stores the value hash and derived features only",
  depth.length > 0 && depth.every((e) => e.value === null && /^sha256:[0-9a-f]{64}$/.test(e.value_hash) && e.derived && e.derived.depth_bucket));
const depthJson = JSON.stringify(depth);
check("no raw licence-restricted value appears anywhere in the stored entries",
  rawDepth.every((v) => !depthJson.includes(`:${v},`) && !depthJson.includes(`:${v}}`)));

const unk = admit({ ...deliveries.find((r) => r.source === "src_fixture_depth"), source: "src_unknown_terms" },
  { licences: { src_unknown_terms: STORAGE_CLASS_FOR_LICENCE.unknown } });
check("an unknown or restricted #194 licence maps to hash_only by default (fail-safe)",
  STORAGE_CLASS_FOR_LICENCE.unknown === "hash_only" && STORAGE_CLASS_FOR_LICENCE.vendor_terms_restricted === "hash_only" && unk.value === null && unk.value_hash);

// --- schema: no wallet-level personal data -----------------------------------
const personal = /wallet|address|user|email|ip_?addr|account/i;
check("archive schema has no wallet/address/user field", ![...OBSERVATION_FIELDS, ...MEMBERSHIP_FIELDS].some((f) => personal.test(f)));
check("an extra wallet field is refused at admission",
  throwsCode(() => admit({ ...deliveries.find((r) => r.kind === "observation"), wallet: "0xabc" }, opts), "unknown_field"));
check("a wallet address as subject_id is refused (only canonical #149 ids)",
  throwsCode(() => admit({ ...deliveries.find((r) => r.kind === "observation"), subject_id: "0x" + "ab".repeat(20) }, opts), "bad_subject_id"));
check("statuses outside the storable #119 set are refused (stale is read-time; demo is never archived)",
  throwsCode(() => admit({ ...deliveries.find((r) => r.kind === "observation"), status: "stale", reason: "x" }, opts), "bad_status")
  && throwsCode(() => admit({ ...deliveries.find((r) => r.kind === "observation"), status: "demo", reason: "x" }, opts), "bad_status"));
// S28-F10: observed and observed_zero deliveries require a value, before licence redaction.
const delivered = deliveries.find((r) => r.kind === "observation" && r.status === "observed");
for (const status of ["observed", "observed_zero"]) {
  check(`missing ${status} value is refused`, throwsCode(() => admit({ ...delivered, status, value: null }, opts), "missing_value"));
  check(`absent ${status} value is refused`, throwsCode(() => admit({ ...delivered, status, value: undefined }, opts), "missing_value"));
}
check("a genuine observed zero is preserved", admit({ ...delivered, status: "observed_zero", value: 0 }, opts).value === 0);
check("a gap record cannot carry a value",
  throwsCode(() => admit({ ...deliveries.find((r) => r.kind === "observation"), status: "unavailable", reason: "provider_outage" }, opts), "value_without_observation"));
check("a source with no licence class is refused",
  throwsCode(() => admit({ ...deliveries.find((r) => r.kind === "observation"), source: "src_unregistered" }, { licences: SOURCES }), "unknown_licence"));

// --- replay export -----------------------------------------------------------
const exp = exportReplay(archive, { from: dayDate(1), to: dayDate(30) });
const exp2 = exportReplay(build(shuffled), { from: dayDate(1), to: dayDate(30) });
check("replay export is byte-identical across delivery orders", exp === exp2);
const header = JSON.parse(exp.split("\n")[0]);
check("replay export header states format, range, cutoff and first archive date",
  header.format === ARCHIVE_FORMAT && header.from === dayDate(1) && header.to === dayDate(30) && header.first_archive_date === START && /cannot start before/.test(header.note));
check("replay export header note states the first-archive-date caveat: no earlier window unless a licensed historical dataset is added (#245)",
  /cannot start before first_archive_date unless a licensed historical dataset is added/.test(header.note), header.note);
check("replay export as of day 30 excludes the restatement ingested on day 35",
  !exp.includes(allVersions[1].content_hash) && exp.includes(allVersions[0].content_hash));
const back = importReplay(exportReplay(archive, { from: dayDate(1), to: dayDate(60) }));
check("replay export round-trips: same manifest hashes after import",
  days.every((d, i) => manifestAt(back.archive, d).manifest_hash === ref[i]));

// --- what an export and a cohort must keep out ---------------------------------
{
  const [idA, idB] = subjects;
  const at = (day, time = "00:05:00.000") => `${dayDate(day)}T${time}Z`;
  const obs = (storage_class, value, o = {}) => admit({ kind: "observation", subject_id: idA, source: `fixture_${storage_class}`, dataset: "price_usd", observed_at: at(5, "00:00:00.000"), effective_date: dayDate(5),
    unit: "usd", value, status: "observed", storage_class, ingested_at: at(5), ...o });
  const member = (subject_id, universe, day = 1) => admit({ kind: "membership", subject_id, universe, valid_from: dayDate(day), evidence: "fixture", ingested_at: at(day) });
  const lines = (a, o) => exportReplay(a, o).trim().split("\n").slice(1).map((l) => JSON.parse(l));

  const licensed = buildArchive([obs("full", 111.25), obs("internal", 222.5), obs("hash_only", 333.75)]);
  const span = { from: dayDate(5), to: dayDate(5) };
  const { internal: kept, full: open } = Object.fromEntries(lines(licensed, span).map((e) => [e.storage_class, e]));
  check("export: an internal value leaves as its hash only; a full value leaves as it is", kept.value === null && !!kept.value_hash && open.value === 111.25, { kept, open });
  check("export: no licensed value appears anywhere in the text", !/222\.5|333\.75/.test(exportReplay(licensed, span)) && licensed.entries.find((e) => e.storage_class === "internal").value === 222.5);

  const days3 = buildArchive([4, 5, 6].map((d) => obs("full", d, { observed_at: at(d, "00:00:00.000"), effective_date: dayDate(d), ingested_at: at(d) })));
  check("export: both end dates are inside the range and the days around it are not", lines(days3, { ...span, knowledge_time: at(9) }).map((e) => e.effective_date).join() === dayDate(5)
    && lines(days3, { from: dayDate(4), to: dayDate(6), knowledge_time: at(9) }).length === 3);
  const two = buildArchive([member(idA, UNIVERSE, 5), member(idB, "another-universe", 6)]);
  check("export: a membership that starts on the last day is in, one that starts later is not", lines(two, { ...span, knowledge_time: at(9) }).map((e) => e.subject_id).join() === idA);
  check("cohort: a member of another universe is never counted", cohortAsOf(two, UNIVERSE, dayDate(9)).active.map((m) => m.subject_id).join() === idA && cohortAsOf(two, "another-universe", dayDate(9)).active.map((m) => m.subject_id).join() === idB);

  // Both arrive after the day they describe; one exactly at the cutoff, one a millisecond later.
  const onTime = buildArchive([member(idA, UNIVERSE), obs("full", 1, { ingested_at: at(5, "23:59:59.999") })]);
  const late = buildArchive([member(idA, UNIVERSE), obs("full", 1, { ingested_at: at(6, "00:00:00.000") })]);
  const flagged = (a) => lateArrivals(a, cohortManifest(a, { universe: UNIVERSE, date: dayDate(5) })).length;
  check("late arrivals: an entry received at the cutoff is on time, one a millisecond later is late", flagged(onTime) === 0 && flagged(late) === 1, [flagged(onTime), flagged(late)]);
  const age = (ms) => valueAt(onTime, { subject_id: idA, dataset: "price_usd" }, at(5, "23:59:59.999"), { max_age_ms: ms }).status;
  check("a freshness limit of 0 is a limit, not no limit", age(0) === "stale" && age(null) === "observed", [age(0), age(null)]);

  check("a delivered hash that is not the value's is refused, and the right one is accepted", throwsCode(() => obs("full", 1, { value_hash: valueHash(2) }), "value_hash_mismatch") && obs("full", 1, { value_hash: valueHash(1) }).value === 1);
  check("a time without a zone and a date with a time are refused", throwsCode(() => obs("full", 1, { ingested_at: "2026-01-05" }), "bad_time") && ["2026-1-05", at(5)].every((d) => throwsCode(() => obs("full", 1, { effective_date: d }), "bad_date")));
}

// --- example file in the contract doc is valid ---------------------------------
const example = fs.readFileSync(path.join(root, "validation/fixtures/pit-archive/example.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
let exampleOk = true;
try { buildArchive(example.map((r) => admit(r, opts))); } catch (e) { exampleOk = e.message; }
check("example.jsonl admits cleanly", exampleOk === true, exampleOk);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
