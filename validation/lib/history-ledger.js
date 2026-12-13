// What changed and why across model versions, pinned permalinks and
// tombstones for the public history records (#252).
// Contract: docs/validation/history-records.md §Change log, §Permalinks,
// §Tombstones.
//
// This file is pure: routes are #116/#108's and storage is the registry's
// (#176). It fixes what a history permalink means. A permalink names one
// record *and* its content hash, so it never silently shows different
// content. A record that is withdrawn leaves a tombstone, and a permalink to
// it resolves to that tombstone, never to a 404 and never to the
// replacement's content.
import { contentHash, canonicalJson } from "./canonical.js";
import { lintHistoryCopy } from "./history.js";

// ── what changed and why ─────────────────────────────────────────────────────

/** Flatten a version manifest to path → value (arrays of scalars kept whole). */
function flatten(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, p, out);
    else out[p] = v;
  }
  return out;
}

/**
 * Field-level difference between two version manifests (the published
 * parameters, dimension lists and source hierarchy of a version). Returns
 * sorted [{ path, change: added|removed|changed, before, after }].
 */
export function diffManifests(before, after) {
  const a = flatten(before), b = flatten(after);
  const paths = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const out = [];
  for (const p of paths) {
    if (!(p in a)) out.push({ path: p, change: "added", before: null, after: b[p] });
    else if (!(p in b)) out.push({ path: p, change: "removed", before: a[p], after: null });
    else if (canonicalJson(a[p]) !== canonicalJson(b[p])) out.push({ path: p, change: "changed", before: a[p], after: b[p] });
  }
  return out;
}

/**
 * One change entry per transition between consecutive dated periods of a
 * (subject_type, class). It is built from the manifests, so "what changed" is
 * computed, never typed. `why` comes from the author and must be present,
 * lint-clean, and must name each changed top-level section (or say
 * "no substantive change" when the diff is empty).
 *
 * manifests: { version: manifest }; why: { "<from>→<to>": text }.
 */
export function buildChangeLog(periods, manifests, why = {}) {
  const dated = periods.filter((p) => p.effective_from).sort((x, y) => Date.parse(x.effective_from) - Date.parse(y.effective_from));
  const entries = [], failures = [];
  for (let i = 1; i < dated.length; i++) {
    const from = dated[i - 1], to = dated[i];
    const key = `${from.version}→${to.version}`;
    if (!(from.version in manifests) || !(to.version in manifests)) { failures.push({ kind: "manifest_missing", transition: key }); continue; }
    const changes = from.version === to.version ? [] : diffManifests(manifests[from.version], manifests[to.version]);
    const sections = [...new Set(changes.map((c) => c.path.split(".")[0]))].sort();
    const text = why[key];
    const entry = {
      transition: key, effective_from: to.effective_from, to_status: to.status,
      manifest_hash_before: contentHash(manifests[from.version]), manifest_hash_after: contentHash(manifests[to.version]),
      sections, changes, why: text ?? null,
    };
    if (!text) failures.push({ kind: "why_missing", transition: key });
    else {
      const lint = lintHistoryCopy(text);
      if (lint.length) failures.push({ kind: "why_copy", transition: key, hits: lint });
      if (!changes.length && !/no substantive change/i.test(text)) failures.push({ kind: "empty_diff_unexplained", transition: key });
      for (const s of sections) if (!text.toLowerCase().includes(s.toLowerCase().replace(/_/g, " ")) && !text.includes(s)) failures.push({ kind: "section_unexplained", transition: key, section: s });
    }
    entries.push(entry);
  }
  return { ok: failures.length === 0, entries, failures, change_log_hash: contentHash(entries) };
}

// ── pinned permalinks ────────────────────────────────────────────────────────

export const RECORD_KINDS = Object.freeze(["model_period", "coverage_row", "revision", "change_entry"]);

/** Stable record id per kind, derived from identifying fields only (never from mutable content). */
export function recordId(kind, r) {
  switch (kind) {
    case "model_period": return `${r.subject_type}.${r.class}.${r.version}.${r.effective_from ?? "undated"}`;
    case "coverage_row": return `${r.cohort}.${r.chain}.${r.snapshot_date}`;
    case "revision": return r.revision_id;
    case "change_entry": return r.transition.replace("→", "..");
    default: throw new TypeError(`unknown record kind ${kind}`);
  }
}

/**
 * A pinned permalink: kind, id and the content hash of the exact record
 * shown. The href shape is a proposal for the route owners (#108/#116):
 * /history/<kind>/<id>@<hash12>.
 */
export function pin(kind, record) {
  if (!RECORD_KINDS.includes(kind)) throw new TypeError(`unknown record kind ${kind}`);
  const id = recordId(kind, record), hash = contentHash(record);
  return { kind, id, hash, href: `/history/${kind}/${encodeURIComponent(id)}@${hash12(hash)}` };
}

const hash12 = (h) => h.replace(/^sha256:/, "").slice(0, 12);

export function parseHref(href) {
  const m = /^\/history\/([a-z_]+)\/([^@/]+)@([0-9a-f]{12})$/.exec(href);
  return m ? { kind: m[1], id: decodeURIComponent(m[2]), hash12: m[3] } : null;
}

/**
 * Append-only ledger of published record versions and tombstones. Publishing
 * new content under an existing id adds a version, and older pins keep
 * resolving to the content they named.
 */
export function createLedger() {
  const versions = new Map(); // key kind/id → [{ hash, record, published_at }]
  const tombs = new Map();    // key kind/id → tombstone
  const k = (kind, id) => `${kind}/${id}`;
  return {
    publish(kind, record, published_at) {
      const p = pin(kind, record), key = k(kind, p.id);
      if (tombs.has(key)) return { ok: false, reason: "tombstoned", tombstone: tombs.get(key) };
      const list = versions.get(key) || [];
      if (list.some((v) => v.hash === p.hash)) return { ok: true, pin: p, duplicate: true };
      if (list.length && Date.parse(published_at) < Date.parse(list[list.length - 1].published_at)) return { ok: false, reason: "out_of_order" };
      list.push({ hash: p.hash, record: structuredClone(record), published_at });
      versions.set(key, list);
      return { ok: true, pin: p };
    },
    /**
     * Withdraw a record. The content stays hashed for audit, but it is shown
     * only when the storage class allows. A tombstone is final: the id cannot
     * be republished; a correction gets a new id and is linked as replaced_by.
     */
    tombstone(kind, id, { at, reason, explanation, replaced_by = null, storage_class = "full" }) {
      const key = k(kind, id), list = versions.get(key);
      if (!list) return { ok: false, reason: "unknown_record" };
      if (!TOMBSTONE_REASONS.includes(reason)) return { ok: false, reason: "bad_reason" };
      if (!explanation || lintHistoryCopy(explanation).length) return { ok: false, reason: "explanation_required" };
      if (replaced_by && !parseHref(replaced_by)) return { ok: false, reason: "replaced_by_not_a_permalink" };
      if (reason === "superseded_by_correction" && !replaced_by) return { ok: false, reason: "replaced_by_required" };
      const t = { kind, id, tombstoned_at: at, reason, explanation, replaced_by, last_hash: list[list.length - 1].hash,
        hashes: list.map((v) => v.hash), content_shown: storage_class === "full" && reason !== "licence_withdrawn" };
      tombs.set(key, t);
      return { ok: true, tombstone: t };
    },
    /**
     * Resolve a permalink. It returns exactly one of:
     *   found: the pinned content (plus `superseded_by` when a newer version exists)
     *   tombstoned: the tombstone, plus the pinned content only when content_shown
     *   hash_mismatch: the id exists but no version has that hash (never the latest)
     *   not_found: no such id was ever published
     */
    resolve(href) {
      const h = parseHref(href);
      if (!h) return { status: "bad_permalink" };
      const key = k(h.kind, h.id), list = versions.get(key);
      if (!list) return { status: "not_found" };
      const v = list.find((x) => hash12(x.hash) === h.hash12);
      const t = tombs.get(key);
      if (t) return { status: "tombstoned", tombstone: t, record: t.content_shown && v ? v.record : null };
      if (!v) return { status: "hash_mismatch", id: h.id, versions: list.length };
      const latest = list[list.length - 1];
      return { status: "found", record: v.record, published_at: v.published_at,
        superseded_by: latest.hash === v.hash ? null : pin(h.kind, latest.record).href };
    },
    /** Canonical, order-stable export for the API and for hashing. */
    export() {
      const rows = [...versions.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, list]) => ({
        key, versions: list.map((v) => ({ hash: v.hash, published_at: v.published_at })), tombstone: tombs.get(key) || null }));
      return { rows, ledger_hash: contentHash(rows) };
    },
  };
}

export const TOMBSTONE_REASONS = Object.freeze(["published_in_error", "superseded_by_correction", "licence_withdrawn", "subject_removed"]);
