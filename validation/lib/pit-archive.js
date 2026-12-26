// Point-in-time (bitemporal) input archive: export/fixture format and the
// as-of rules (#245). Contract: docs/data-contracts/pit-archive.md.
//
// This module is pure: no I/O, no clock, no network. It defines what an
// archive *means*, so the storage owner (#114) can map it onto D1/R2 and
// every consumer (walk-forward #248, outcomes #249, baselines #251, history
// #252, benchmark #253) reads the past the same way.
//
// Two times on every observation:
//   observed_at  — when the world was in the stated state (valid time)
//   ingested_at  — when the archive learned it (knowledge time)
// An as-of read at knowledge time T sees only entries with ingested_at <= T.
// A restatement is a new version appended later; nothing is overwritten.
import { canonicalJson, contentHash } from "./canonical.js";

export const ARCHIVE_FORMAT = "pit-archive/1";

// #119 data-status words that may be *stored*. "stale" is a read-time
// judgement (age vs budget), "insufficient"/"unpriced" are model outcomes and
// "demo" is never archived, so ingest refuses them.
export const STORABLE_STATUSES = Object.freeze(["observed", "observed_zero", "partial", "unavailable", "conflicting"]);
const VALUE_BEARING = new Set(["observed", "observed_zero", "partial"]);

// Storage classes (#245 scope: licence constraint field). This says what the
// archive may keep; the licence terms themselves are #194/#195's
// licence_class, mapped below.
//   full        — value may be stored and included in replay exports
//   internal    — value may be stored, but exports carry its hash only
//   hash_only   — terms forbid long-term storage: archive keeps value_hash
//                 and whitelisted derived features, never the value
export const STORAGE_CLASSES = Object.freeze(["full", "internal", "hash_only"]);

// Fail-safe default mapping from the #194 provisional licence classes
// (worker/lib/evidence.js, session 12). A source whose terms explicitly allow
// internal storage is registered as "internal" in the source register; an
// unknown or restricted licence never stores the value.
export const STORAGE_CLASS_FOR_LICENCE = Object.freeze({
  synthetic: "full",
  public_domain: "full",
  open_attribution: "full",
  vendor_terms_restricted: "hash_only",
  unknown: "hash_only",
});

// Membership end reasons, aligned with the registry lifecycle operations of
// #152 (delist, migrate, redenominate, merge, split, withdraw).
export const END_REASONS = Object.freeze(["delisted", "migrated", "redenominated", "merged", "split", "withdrawn"]);

// Closed field sets. Anything else is refused, which is also the schema
// check that keeps wallet-level data out of the archive.
export const OBSERVATION_FIELDS = Object.freeze([
  "kind", "subject_id", "source", "dataset", "observed_at", "effective_date", "unit",
  "value", "value_hash", "derived", "status", "reason", "storage_class", "ingested_at",
]);
export const MEMBERSHIP_FIELDS = Object.freeze([
  "kind", "universe", "subject_id", "valid_from", "valid_to", "end_reason", "successor_id",
  "evidence", "ingested_at",
]);

// Canonical subject id shape of #149 (worker/lib/ids.js in #266): prefix plus
// 26 lower-case Crockford base32 characters. A wallet address cannot match.
export const SUBJECT_ID_RE = /^(ast|dep|col|ent|prt)_[0-9a-hjkmnp-tv-z]{26}$/;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class ArchiveError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

function fail(code, msg, detail) { throw new ArchiveError(code, msg, detail); }

function isoTime(v, field) {
  if (typeof v !== "string" || !ISO_RE.test(v) || Number.isNaN(Date.parse(v))) {
    fail("bad_time", `${field} must be ISO-8601 UTC (…Z)`, { field, value: v });
  }
  return new Date(v).toISOString();
}
function isoDate(v, field) {
  if (typeof v !== "string" || !DATE_RE.test(v) || Number.isNaN(Date.parse(v + "T00:00:00Z"))) {
    fail("bad_date", `${field} must be YYYY-MM-DD`, { field, value: v });
  }
  return v;
}
function closed(raw, fields, kind) {
  for (const k of Object.keys(raw)) {
    if (!fields.includes(k)) fail("unknown_field", `${kind} field not in the archive schema: ${k}`, { field: k });
  }
}
function subjectId(v, field = "subject_id") {
  if (typeof v !== "string" || !SUBJECT_ID_RE.test(v)) {
    fail("bad_subject_id", `${field} must be a canonical #149 id`, { field, value: v });
  }
  return v;
}

/** Hash of a value on its own; kept even when the value itself is not. */
export function valueHash(value) {
  return contentHash({ value });
}

/**
 * Admit one observation delivery. `licences` maps source -> storage class
 * (the single source register of #161/#195 will supply it; see
 * STORAGE_CLASS_FOR_LICENCE for the default from a #194 licence class). For hash_only
 * sources, `derive(value)` may return whitelisted derived features; the raw
 * value is dropped before the entry exists.
 */
export function admitObservation(raw, { licences = {}, derive = null } = {}) {
  closed(raw, OBSERVATION_FIELDS, "observation");
  if (raw.kind !== undefined && raw.kind !== "observation") fail("bad_kind", "kind must be observation");
  const status = raw.status;
  if (!STORABLE_STATUSES.includes(status)) fail("bad_status", `status not storable: ${status}`, { status });
  if ((status === "observed" || status === "observed_zero") && raw.value == null) fail("missing_value", `status ${status} requires a delivered value`);
  if (!VALUE_BEARING.has(status) && raw.value != null) fail("value_without_observation", `status ${status} carries no value`);
  if (status !== "observed" && status !== "observed_zero" && !raw.reason) fail("missing_reason", `status ${status} needs a reason`);
  if (typeof raw.source !== "string" || !raw.source) fail("bad_source", "source required");
  if (typeof raw.dataset !== "string" || !raw.dataset) fail("bad_dataset", "dataset required");
  if (typeof raw.unit !== "string" || !raw.unit) fail("bad_unit", "unit required");
  const storage_class = licences[raw.source] ?? raw.storage_class;
  if (!STORAGE_CLASSES.includes(storage_class)) fail("unknown_licence", `no storage class for source ${raw.source}`, { source: raw.source });
  if (raw.value != null && typeof raw.value !== "number" && typeof raw.value !== "string") {
    fail("bad_value", "value must be a number, a string or null");
  }

  const value = raw.value ?? null;
  const entry = {
    kind: "observation",
    subject_id: subjectId(raw.subject_id),
    source: raw.source,
    dataset: raw.dataset,
    observed_at: isoTime(raw.observed_at, "observed_at"),
    effective_date: isoDate(raw.effective_date, "effective_date"),
    unit: raw.unit,
    status,
    reason: raw.reason ?? null,
    storage_class,
    value_hash: value === null ? null : valueHash(value),
    value: storage_class === "hash_only" ? null : value,
    derived: null,
    ingested_at: isoTime(raw.ingested_at, "ingested_at"),
  };
  if (storage_class === "hash_only" && value !== null && derive) {
    const d = derive(value);
    if (d != null) {
      if (typeof d !== "object" || Array.isArray(d)) fail("bad_derived", "derived features must be an object");
      entry.derived = d;
    }
  }
  if (raw.value_hash != null && entry.value_hash != null && raw.value_hash !== entry.value_hash) {
    fail("value_hash_mismatch", "delivered value_hash does not match value");
  }
  entry.content_hash = observationContentHash(entry);
  return Object.freeze(entry);
}

/** Content hash covers everything except ingested_at, so redeliveries collapse. */
export function observationContentHash(e) {
  const { ingested_at, content_hash, ...rest } = e;
  return contentHash({ format: ARCHIVE_FORMAT, ...rest });
}

export function admitMembership(raw) {
  closed(raw, MEMBERSHIP_FIELDS, "membership");
  if (raw.kind !== undefined && raw.kind !== "membership") fail("bad_kind", "kind must be membership");
  if (typeof raw.universe !== "string" || !raw.universe) fail("bad_universe", "universe required");
  const valid_to = raw.valid_to == null ? null : isoDate(raw.valid_to, "valid_to");
  const end_reason = raw.end_reason ?? null;
  if ((valid_to === null) !== (end_reason === null)) fail("end_reason_pairing", "valid_to and end_reason are set together");
  if (end_reason !== null && !END_REASONS.includes(end_reason)) fail("bad_end_reason", `unknown end reason ${end_reason}`);
  const entry = {
    kind: "membership",
    universe: raw.universe,
    subject_id: subjectId(raw.subject_id),
    valid_from: isoDate(raw.valid_from, "valid_from"),
    valid_to,
    end_reason,
    successor_id: raw.successor_id == null ? null : subjectId(raw.successor_id, "successor_id"),
    evidence: raw.evidence ?? null,
    ingested_at: isoTime(raw.ingested_at, "ingested_at"),
  };
  if (valid_to !== null && valid_to < entry.valid_from) fail("bad_interval", "valid_to before valid_from");
  const { ingested_at, ...rest } = entry;
  entry.content_hash = contentHash({ format: ARCHIVE_FORMAT, ...rest });
  return Object.freeze(entry);
}

export function admit(raw, opts) {
  return raw.kind === "membership" ? admitMembership(raw) : admitObservation(raw, opts);
}

const obsKey = (e) => [e.subject_id, e.source, e.dataset, e.observed_at].join("|");
const memKey = (e) => [e.universe, e.subject_id, e.valid_from].join("|");
const keyOf = (e) => (e.kind === "membership" ? "m|" + memKey(e) : "o|" + obsKey(e));
const byTime = (a, b) => (a.ingested_at < b.ingested_at ? -1 : a.ingested_at > b.ingested_at ? 1 : 0);

/**
 * Build an archive from admitted entries in any delivery order, with any
 * number of duplicate deliveries. For each version key the entries are
 * ordered by ingested_at; an entry whose content equals the version before it
 * is a redelivery and is dropped (the earliest ingestion wins). Two different
 * contents for one key at the same ingested_at are refused: knowledge time
 * must order every restatement.
 */
export function buildArchive(entries) {
  const groups = new Map();
  for (const e of entries) {
    if (!e || !e.content_hash) fail("not_admitted", "entries must come from admit()");
    const k = keyOf(e);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const out = [];
  for (const [k, list] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    list.sort((a, b) => byTime(a, b) || (a.content_hash < b.content_hash ? -1 : a.content_hash > b.content_hash ? 1 : 0));
    let prev = null;
    let version = 0;
    for (const e of list) {
      if (prev && prev.content_hash === e.content_hash) continue; // redelivery
      if (prev && prev.ingested_at === e.ingested_at) {
        fail("ambiguous_restatement", `two contents for ${k} at ${e.ingested_at}`, { key: k, ingested_at: e.ingested_at });
      }
      version += 1;
      out.push(Object.freeze({ ...e, version, supersedes: prev ? prev.content_hash : null }));
      prev = e;
    }
  }
  const sorted = out.sort((a, b) => byTime(a, b) || (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : a.version - b.version));
  const first = sorted.length ? sorted[0].ingested_at : null;
  const archive = {
    format: ARCHIVE_FORMAT,
    first_ingested_at: first,
    first_archive_date: first ? first.slice(0, 10) : null,
    entries: Object.freeze(sorted),
  };
  archive.hash = contentHash({ format: ARCHIVE_FORMAT, entries: sorted.map((e) => [e.content_hash, e.ingested_at]) });
  return Object.freeze(archive);
}

// The last view computed per archive. A ranking reads every subject at one
// decision time, and rebuilding the same view for each made that quadratic.
// Only a frozen archive is remembered, so a view can never be out of date.
const lastView = new WeakMap();
function latestKnown(archive, t) {
  const seen = lastView.get(archive);
  if (seen && seen.t === t) return seen.entries;
  const latest = new Map();
  for (const e of archive.entries) {
    if (e.ingested_at > t) continue;
    const k = keyOf(e);
    const cur = latest.get(k);
    if (!cur || e.ingested_at >= cur.ingested_at) latest.set(k, e);
  }
  const entries = [...latest.values()];
  if (Object.isFrozen(archive) && Object.isFrozen(archive.entries)) lastView.set(archive, { t, entries });
  return entries;
}

/**
 * Build an archive from entries read back from storage (0079). Each entry's
 * hash is recomputed, so a row changed in storage is refused, not read.
 */
export function archiveFromStored(entries) {
  return buildArchive(entries.map((e) => {
    const { ingested_at, content_hash, ...rest } = e;
    if (contentHash({ format: ARCHIVE_FORMAT, ...rest }) !== content_hash) fail("stored_entry_changed", "a stored entry does not match its hash", { content_hash });
    return Object.freeze({ ...e });
  }));
}

/**
 * The read guard. Every as-of read goes through this; with `onRead` the
 * walk-forward harness (#248) records which entries a fold touched.
 */
export function knownAt(archive, T, { onRead = null } = {}) {
  const t = isoTime(T, "as_of");
  if (archive.first_ingested_at && t < archive.first_ingested_at) {
    // Nothing was archived yet. Not an empty world: an explicit "before archive".
    return { before_archive: true, entries: [] };
  }
  const entries = latestKnown(archive, t).slice();
  if (onRead) for (const e of entries) onRead(e, t);
  // Entries carry only backward links (version, supersedes), so an as-of
  // view cannot learn that a later restatement exists.
  return { before_archive: false, entries };
}

/** Latest-known version of each observation, as known at T, filtered. */
export function observationsAsOf(archive, T, filter = {}, opts) {
  const { entries } = knownAt(archive, T, opts);
  return entries.filter((e) => e.kind === "observation"
    && (!filter.subject_id || e.subject_id === filter.subject_id)
    && (!filter.dataset || e.dataset === filter.dataset)
    && (!filter.source || e.source === filter.source)
    && (!filter.effective_date || e.effective_date === filter.effective_date)
    && (!filter.observed_before || e.observed_at <= filter.observed_before));
}

/**
 * The value of one series at decision time D, as known at knowledge time T
 * (default T = D). Never carries a value forward silently:
 *  - an explicit gap record on the latest observation date is returned as
 *    "unavailable" with its reason, and the last usable value (if any) is
 *    attached only under `carried`, marked stale with its age;
 *  - a usable value older than `max_age_ms` is returned as status "stale";
 *  - when the caller states no budget, a value from an earlier UTC date is
 *    "stale"/"no_age_budget": it was carried forward, and nobody said how far
 *    that is acceptable. `Infinity` states that any age is;
 *  - nothing known at all is "unavailable"/"no_record", not zero.
 */
export function valueAt(archive, { subject_id, dataset, source = null }, D, { knowledge_time = D, max_age_ms = null, onRead = null } = {}) {
  if (max_age_ms != null && !(max_age_ms >= 0)) throw new RangeError("max_age_ms must be a number of milliseconds, 0 or more");
  const d = isoTime(D, "decision_time");
  const rows = observationsAsOf(archive, knowledge_time, { subject_id, dataset, source, observed_before: d }, { onRead })
    .sort((a, b) => (a.observed_at < b.observed_at ? 1 : a.observed_at > b.observed_at ? -1 : 0));
  if (!rows.length) return { status: "unavailable", value: null, reason: "no_record", as_of: null };
  const latest = rows[0];
  const lastUsable = rows.find((r) => VALUE_BEARING.has(r.status));
  const ageOf = (r) => Date.parse(d) - Date.parse(r.observed_at);
  if (!VALUE_BEARING.has(latest.status)) {
    const out = { status: latest.status, value: null, reason: latest.reason, as_of: latest.observed_at, content_hash: latest.content_hash };
    if (lastUsable) {
      out.carried = { status: "stale", value: lastUsable.value, derived: lastUsable.derived, as_of: lastUsable.observed_at, age_ms: ageOf(lastUsable), content_hash: lastUsable.content_hash };
    }
    return out;
  }
  const age = ageOf(latest);
  const old = max_age_ms == null ? (latest.observed_at.slice(0, 10) < d.slice(0, 10) ? "no_age_budget" : null) : age > max_age_ms ? "older_than_budget" : null;
  return {
    status: old ? "stale" : latest.status,
    value: latest.value,
    derived: latest.derived,
    reason: old ?? latest.reason,
    as_of: latest.observed_at,
    age_ms: age,
    content_hash: latest.content_hash,
  };
}

/**
 * Universe membership on date D, as known at knowledge time T (default: end
 * of D). Subjects whose membership ended on or before D are returned under
 * `ended` with their reason and successor, so a cohort never silently loses
 * the subjects that later failed.
 */
export function cohortAsOf(archive, universe, D, { knowledge_time = null, onRead = null } = {}) {
  const date = isoDate(D, "date");
  const T = knowledge_time ?? `${date}T23:59:59.999Z`;
  const { entries, before_archive } = knownAt(archive, T, { onRead });
  const active = [];
  const ended = [];
  for (const m of entries) {
    if (m.kind !== "membership" || m.universe !== universe || m.valid_from > date) continue;
    if (m.valid_to === null || m.valid_to > date) active.push({ subject_id: m.subject_id, valid_from: m.valid_from });
    else ended.push({ subject_id: m.subject_id, valid_from: m.valid_from, valid_to: m.valid_to, end_reason: m.end_reason, successor_id: m.successor_id });
  }
  const bySubject = (a, b) => (a.subject_id < b.subject_id ? -1 : a.subject_id > b.subject_id ? 1 : 0);
  return { universe, date, knowledge_time: T, before_archive, active: active.sort(bySubject), ended: ended.sort(bySubject) };
}

/**
 * Frozen cohort manifest for a snapshot published at `cutoff` (knowledge
 * time) for decision date `date`: the active subject ids and the content
 * hashes of every input the snapshot could see for them on that date. Its
 * hash is independent of delivery order and duplicates by construction.
 */
export function cohortManifest(archive, { universe, date, cutoff = null, datasets = null }) {
  const c = cohortAsOf(archive, universe, date, { knowledge_time: cutoff });
  const ids = new Set(c.active.map((s) => s.subject_id));
  const inputs = observationsAsOf(archive, c.knowledge_time, { effective_date: date })
    .filter((e) => ids.has(e.subject_id) && (!datasets || datasets.includes(e.dataset)))
    .map((e) => e.content_hash)
    .sort();
  const manifest = {
    format: ARCHIVE_FORMAT,
    universe,
    date,
    cutoff: c.knowledge_time,
    subjects: c.active.map((s) => s.subject_id),
    ended: c.ended,
    inputs,
  };
  return { ...manifest, manifest_hash: contentHash(manifest) };
}

/**
 * Every manifest input must resolve to an archive entry by hash, and that
 * entry must be one the snapshot could have used (#588, applied to the
 * archive):
 *   identity      the entry is an observation of a subject in the manifest
 *                 (`foreign` otherwise; a membership record is not an input);
 *   availability  it was ingested at or before the manifest's cutoff (`late`).
 * An input that a restatement ingested before the cutoff had already
 * superseded is accepted, because the manifest cites it by hash explicitly
 * (owner decision, #588/#684); it is listed in `superseded` so a reader sees
 * the newer version existed. `resolved` counts inputs that pass all checks;
 * `ok` is true only when every input does.
 */
export function resolveManifest(archive, manifest) {
  const byHash = new Map(archive.entries.map((e) => [e.content_hash, e]));
  const subjects = new Set(manifest.subjects || []);
  const cutoff = manifest.cutoff;
  const missing = [], foreign = [], late = [], superseded = [];
  for (const h of manifest.inputs) {
    const e = byHash.get(h);
    if (!e) { missing.push(h); continue; }
    if (e.kind !== "observation" || !subjects.has(e.subject_id)) { foreign.push({ content_hash: h, subject_id: e.subject_id || null, kind: e.kind }); continue; }
    if (cutoff && e.ingested_at > cutoff) { late.push({ content_hash: h, subject_id: e.subject_id, ingested_at: e.ingested_at }); continue; }
    const newer = archive.entries.find((x) => x.supersedes === h && (!cutoff || x.ingested_at <= cutoff));
    if (newer) superseded.push({ content_hash: h, subject_id: e.subject_id, superseded_by: newer.content_hash, superseded_at: newer.ingested_at });
  }
  const bad = missing.length + foreign.length + late.length;
  return { total: manifest.inputs.length, resolved: manifest.inputs.length - bad, ok: bad === 0, missing, foreign, late, superseded };
}

/**
 * Publication guard (#245): a snapshot is published only when its archive
 * write succeeded and every manifest input resolves. Otherwise publication is
 * blocked and the last complete cohort stays the one served, labelled stale
 * from the blocked date; with no complete cohort yet the answer is
 * "unavailable", never an empty or partial cohort.
 *
 *   write          the archive write result: { ok: true } or { ok: false, error }
 *   lastComplete   the manifest of the last published cohort, or null
 */
export function publicationGate({ archive, manifest, write, lastComplete = null }) {
  const reasons = [];
  if (!write || write.ok !== true) reasons.push({ code: "archive_write_failed", detail: (write && write.error) || "no write result" });
  if (!archive || !manifest) reasons.push({ code: "no_manifest" });
  else {
    const r = resolveManifest(archive, manifest);
    if (!r.ok) reasons.push({ code: "inputs_unresolved", missing: r.missing.length, foreign: r.foreign.length, late: r.late.length });
  }
  if (!reasons.length) return { publish: true, manifest_hash: manifest.manifest_hash, date: manifest.date, serve: { manifest_hash: manifest.manifest_hash, date: manifest.date, status: "observed" } };
  return {
    publish: false, reasons, blocked_date: manifest ? manifest.date : null,
    serve: lastComplete
      ? { manifest_hash: lastComplete.manifest_hash, date: lastComplete.date, status: "stale", stale_since: manifest ? manifest.date : null }
      : { manifest_hash: null, date: null, status: "unavailable" },
  };
}

/**
 * Entries that describe the snapshot's world (observed on or before its date)
 * but arrived after its cutoff: late arrivals and restatements to flag.
 */
export function lateArrivals(archive, manifest) {
  const ids = new Set(manifest.subjects);
  const end = `${manifest.date}T23:59:59.999Z`;
  return archive.entries.filter((e) => e.kind === "observation" && ids.has(e.subject_id)
    && e.observed_at <= end && e.ingested_at > manifest.cutoff)
    .map((e) => ({ subject_id: e.subject_id, dataset: e.dataset, observed_at: e.observed_at, ingested_at: e.ingested_at, restatement: e.version > 1, content_hash: e.content_hash }));
}

/**
 * Replay export for effective dates [from, to], as known at `knowledge_time`
 * (default: end of `to`). Deterministic JSONL: a header line then one entry
 * per line in archive order. `internal` values are exported as hashes only;
 * `hash_only` values were never stored.
 */
export function exportReplay(archive, { from, to, knowledge_time = null }) {
  isoDate(from, "from"); isoDate(to, "to");
  const T = knowledge_time ?? `${to}T23:59:59.999Z`;
  const rows = archive.entries.filter((e) => e.ingested_at <= T && (e.kind === "membership"
    ? e.valid_from <= to
    : e.effective_date >= from && e.effective_date <= to))
    .map((e) => (e.kind === "observation" && e.storage_class === "internal" ? { ...e, value: null } : e));
  const header = {
    format: ARCHIVE_FORMAT,
    from, to, knowledge_time: T,
    first_archive_date: archive.first_archive_date,
    count: rows.length,
    entries_hash: contentHash(rows.map((r) => [r.content_hash, r.ingested_at])),
    note: "Windows cannot start before first_archive_date unless a licensed historical dataset is added (#245); no historical backfill is claimed.",
  };
  return [header, ...rows].map(canonicalJson).join("\n") + "\n";
}

/** Parse a replay export back into an archive (round-trip check). */
export function importReplay(text) {
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  const [header, ...rows] = lines;
  if (header.format !== ARCHIVE_FORMAT) fail("bad_format", `expected ${ARCHIVE_FORMAT}`);
  return { header, archive: buildArchive(rows.map(({ version, supersedes, ...e }) => Object.freeze(e))) };
}
