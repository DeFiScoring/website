/**
 * worker/lib/reviewer-store.js — repository contract and in-memory store for
 * reviewer records: report records (#234), incidents (#232), review-queue
 * items (#235), and one append-only, hash-chained history shared by all three.
 *
 * Fixture-only: no D1. `checkReviewerStoreContract()` is the conformance check
 * a D1 adapter must pass once session 03 allocates its tables on #200.
 *
 * Contract: docs/data-contracts/reviewer-api.md.
 *
 * @typedef {object} ReviewerStore
 * @property {(record) => Promise<{ok, error?}>} insertReport
 *   Insert-only: a second insert of the same id is refused (`exists`); a
 *   record whose content does not hash to its content_hash is refused.
 * @property {(id) => Promise<object|null>} getReport
 * @property {(id) => {content_hash, created_at}|null} lookupReportHash   synchronous, for publicVerify
 *   (null for a deleted report)
 * @property {(id, at) => Promise<{ok, error?}>} deleteReport
 *   User deletion (#234): the snapshot, inputs, subject and hash are removed;
 *   a tombstone { id, requested_by, type, created_at, deleted_at } stays so
 *   the id is never reused and the owner is told "deleted", not "not found".
 * @property {() => Promise<object[]>} scanReports   copies of every record and tombstone
 * @property {(incident) => Promise<{ok, error?}>} insertIncident
 * @property {(id) => Promise<object|null>} getIncident
 * @property {(id, expectedVersion, next) => Promise<boolean>} casIncident
 * @property {(item) => Promise<{ok, error?}>} insertItem
 * @property {(id) => Promise<object|null>} getItem
 * @property {(id, expectedVersion, next) => Promise<boolean>} casItem
 * @property {() => Promise<object[]>} scanIncidents   every incident (copies); list queries filter them
 * @property {() => Promise<object[]>} scanItems       every review-queue item (copies)
 *   insertItem refuses an item whose cause_key matches an open or claimed
 *   item (`duplicate_cause`), so two producers racing on one cause leave one
 *   active item. A D1 adapter enforces this with a unique partial index.
 * @property {(entry) => {seq, entry_hash}} append
 *   Synchronous so it can be the `writeAudit` of applyAction()/transition().
 *   There is no update or delete. Each entry stores prev_hash and entry_hash.
 * @property {(ref) => Promise<object[]>} history   entries whose ref matches, in seq order
 * @property {() => Promise<{ok, broken_at?}>} verifyChain
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson, verifyStored } from "./report-record.js";

export const REVIEWER_STORE_VERSION = "1.0.0";
export const GENESIS = "sha256:" + "0".repeat(64);

const ACTIVE_ITEM = new Set(["open", "claimed"]);
const clone = (v) => (v === undefined || v === null ? v : structuredClone(v));
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const hashOf = (o) => "sha256:" + hex(sha256(new TextEncoder().encode(canonicalJson(o))));

/** The record an audit entry is about, for history queries. */
export function refOf(entry) {
  if (entry.ref) return entry.ref;
  if (entry.incident_id) return `incident:${entry.incident_id}`;
  if (entry.item_id) return `item:${entry.item_id}`;
  if (entry.report_id) return `report:${entry.report_id}`;
  return "unscoped";
}

export class MemoryReviewerStore {
  constructor({ hooks = {} } = {}) {
    this.hooks = hooks;
    this.reports = new Map();
    this.incidents = new Map();
    this.items = new Map();
    this.log = [];
  }

  async insertReport(record) {
    if (this.reports.has(record.id)) return { ok: false, error: "exists" };
    if (!verifyStored(record).matches) return { ok: false, error: "content_hash_mismatch" };
    this.reports.set(record.id, clone(record));
    return { ok: true };
  }
  async getReport(id) { return clone(this.reports.get(id) ?? null); }
  lookupReportHash(id) {
    const r = this.reports.get(id);
    return r && !r.deleted_at ? { content_hash: r.content_hash, created_at: r.created_at } : null;
  }
  async deleteReport(id, at) {
    const r = this.reports.get(id);
    if (!r) return { ok: false, error: "not_found" };
    if (r.deleted_at) return { ok: false, error: "already_deleted" };
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) throw new TypeError("deleted_at must be an ISO time");
    this.reports.set(id, tombstone(r, at));
    return { ok: true };
  }
  async scanReports() { return [...this.reports.values()].map(clone); }

  async insertIncident(incident) { return insert(this.incidents, incident); }
  async getIncident(id) { return clone(this.incidents.get(id) ?? null); }
  async casIncident(id, expectedVersion, next) {
    if (this.hooks.beforeCas) await this.hooks.beforeCas("incident", id);
    return cas(this.incidents, id, expectedVersion, next);
  }

  async insertItem(item) {
    if (item?.cause_key && [...this.items.values()].some((i) => i.cause_key === item.cause_key && ACTIVE_ITEM.has(i.state))) {
      return { ok: false, error: "duplicate_cause" };
    }
    return insert(this.items, item);
  }
  async scanIncidents() { return [...this.incidents.values()].map(clone); }
  async scanItems() { return [...this.items.values()].map(clone); }
  async getItem(id) { return clone(this.items.get(id) ?? null); }
  async casItem(id, expectedVersion, next) {
    if (this.hooks.beforeCas) await this.hooks.beforeCas("item", id);
    return cas(this.items, id, expectedVersion, next);
  }

  append(entry) {
    if (this.hooks.failAppend && this.hooks.failAppend(entry)) throw new Error("append failed (injected)");
    const seq = this.log.length + 1;
    const prev_hash = this.log.length ? this.log[this.log.length - 1].entry_hash : GENESIS;
    const body = { seq, ref: refOf(entry), prev_hash, entry: clone(entry) };
    const stored = Object.freeze({ ...body, entry_hash: hashOf(body) });
    this.log.push(stored);
    return { seq, entry_hash: stored.entry_hash };
  }
  async history(ref) { return this.log.filter((e) => e.ref === ref).map(clone); }
  async verifyChain() {
    let prev = GENESIS;
    for (const e of this.log) {
      const { entry_hash, ...body } = e;
      if (e.prev_hash !== prev || hashOf(body) !== entry_hash) return { ok: false, broken_at: e.seq };
      prev = entry_hash;
    }
    return { ok: true, length: this.log.length, head: prev };
  }
}

/** What stays of a deleted report: no snapshot, inputs, subject or hash. */
export function tombstone(r, at) {
  return Object.freeze({ id: r.id, record_schema: r.record_schema, type: r.type, requested_by: r.requested_by,
    created_at: r.created_at, deleted_at: at });
}

function insert(map, obj) {
  if (!obj || typeof obj.id !== "string") throw new TypeError("id required");
  if (map.has(obj.id)) return { ok: false, error: "exists" };
  map.set(obj.id, clone(obj));
  return { ok: true };
}
function cas(map, id, expectedVersion, next) {
  const cur = map.get(id);
  if (!cur || cur.version !== expectedVersion) return false;
  if (next.id !== id || next.version !== expectedVersion + 1) throw new TypeError("next must keep the id and advance the version by one");
  map.set(id, clone(next));
  return true;
}

/** Conformance checks for any ReviewerStore. Returns [{ name, ok, detail }]. */
export async function checkReviewerStoreContract(makeStore, { validReport, tamperedReport }) {
  const results = [];
  const check = async (name, fn) => {
    try {
      const d = await fn(await makeStore());
      results.push({ name, ok: d === true, detail: d === true ? null : d });
    } catch (e) { results.push({ name, ok: false, detail: String(e?.message || e) }); }
  };
  await check("report insert is insert-only", async (s) => {
    const a = await s.insertReport(validReport);
    const b = await s.insertReport({ ...validReport });
    return (a.ok && !b.ok && b.error === "exists") || JSON.stringify({ a, b });
  });
  await check("report with a wrong content hash is refused", async (s) => {
    const r = await s.insertReport(tamperedReport);
    return (!r.ok && r.error === "content_hash_mismatch" && (await s.getReport(tamperedReport.id)) === null) || JSON.stringify(r);
  });
  await check("stored report is a copy", async (s) => {
    const r = structuredClone(validReport);
    await s.insertReport(r);
    r.snapshot.changed = true;
    const got = await s.getReport(r.id);
    got.snapshot.changed2 = true;
    return verifyStored(await s.getReport(r.id)).matches || "stored report changed through a caller's object";
  });
  await check("incident CAS: stale version refused, version must advance by one", async (s) => {
    await s.insertIncident({ id: "inc_x", version: 1, status: "open" });
    const ok = await s.casIncident("inc_x", 1, { id: "inc_x", version: 2, status: "acknowledged" });
    const stale = await s.casIncident("inc_x", 1, { id: "inc_x", version: 2, status: "open" });
    let threw = false;
    try { await s.casIncident("inc_x", 2, { id: "inc_x", version: 9, status: "open" }); } catch { threw = true; }
    return (ok && !stale && threw && (await s.getIncident("inc_x")).status === "acknowledged") || "CAS rule broken";
  });
  await check("item CAS mirrors incident CAS", async (s) => {
    await s.insertItem({ id: "rqi_x", version: 1, state: "open" });
    const ok = await s.casItem("rqi_x", 1, { id: "rqi_x", version: 2, state: "claimed" });
    const stale = await s.casItem("rqi_x", 1, { id: "rqi_x", version: 2, state: "open" });
    return (ok && !stale) || "item CAS rule broken";
  });
  await check("item insert refuses a second active item for one cause", async (s) => {
    const a = await s.insertItem({ id: "rqi_a", version: 1, state: "open", cause_key: "t|ast_1|c" });
    const b = await s.insertItem({ id: "rqi_b", version: 1, state: "open", cause_key: "t|ast_1|c" });
    await s.casItem("rqi_a", 1, { id: "rqi_a", version: 2, state: "resolved", cause_key: "t|ast_1|c" });
    const c = await s.insertItem({ id: "rqi_c", version: 1, state: "open", cause_key: "t|ast_1|c" });
    return (a.ok && !b.ok && b.error === "duplicate_cause" && c.ok) || JSON.stringify({ a, b, c });
  });
  await check("scans return copies of every record", async (s) => {
    await s.insertIncident({ id: "inc_s", version: 1, status: "open" });
    await s.insertItem({ id: "rqi_s", version: 1, state: "open" });
    const [i] = await s.scanIncidents();
    i.status = "changed";
    const [t] = await s.scanItems();
    t.state = "changed";
    return ((await s.getIncident("inc_s")).status === "open" && (await s.getItem("rqi_s")).state === "open") || "scan exposed stored objects";
  });
  await check("history is append-only and hash-chained", async (s) => {
    s.append({ incident_id: "inc_x", action: "acknowledge" });
    s.append({ item_id: "rqi_x", action: "claim" });
    s.append({ incident_id: "inc_x", action: "disposition" });
    const h = await s.history("incident:inc_x");
    const v = await s.verifyChain();
    const noMutators = !["update", "delete", "remove", "truncate"].some((m) => typeof s[m] === "function");
    return (h.length === 2 && h[0].seq < h[1].seq && v.ok && v.length === 3 && noMutators) || JSON.stringify({ h, v, noMutators });
  });
  await check("returned history entries cannot rewrite the log", async (s) => {
    s.append({ incident_id: "inc_x", action: "acknowledge", reason: "r" });
    const [e] = await s.history("incident:inc_x");
    try { e.entry.reason = "changed"; } catch { /* frozen is fine too */ }
    const [again] = await s.history("incident:inc_x");
    return (again.entry.reason === "r" && (await s.verifyChain()).ok) || "history changed through a returned entry";
  });
  await check("report delete leaves a tombstone with no content, and the id stays taken", async (s) => {
    await s.insertReport(validReport);
    const d = await s.deleteReport(validReport.id, "2026-12-15T00:00:00.000Z");
    const again = await s.deleteReport(validReport.id, "2026-12-15T00:00:01.000Z");
    const t = await s.getReport(validReport.id);
    const reinsert = await s.insertReport(validReport);
    const gone = ["snapshot", "inputs", "subject", "content_hash"].every((k) => !(k in t));
    return (d.ok && !again.ok && again.error === "already_deleted" && t.deleted_at && gone &&
      s.lookupReportHash(validReport.id) === null && !reinsert.ok && reinsert.error === "exists" &&
      (await s.deleteReport("rpt_missing", "2026-12-15T00:00:00.000Z")).error === "not_found") || JSON.stringify({ d, again, t, reinsert });
  });
  await check("report scan returns copies", async (s) => {
    await s.insertReport(validReport);
    const [r] = await s.scanReports();
    r.snapshot.changed = true;
    return verifyStored(await s.getReport(validReport.id)).matches || "scan exposed the stored report";
  });
  return results;
}
