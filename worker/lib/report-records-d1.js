// worker/lib/report-records-d1.js
// ----------------------------------------------------------------------------
// D1 storage for report records (#234, migration 0072).
// Contract: docs/data-contracts/report-record.md ("Storage and routes").
//
//   create(record, { request_key, request_digest, expires_at })
//   byKey(user_id, key)     what a retried request made before, or null
//   get(id)                 the stored record, its tombstone, or null
//   listFor(user_id)        the owner's records without the snapshot
//   hashOf(id, now)         { content_hash, created_at } | null, for the public check
//   log(record, action, detail, at)
//   remove(record, at, action)  deletes the content, keeps the id
//   purgeExpired(now)       deletes the content of reports past their date
//   history(id), verifyChain(id)
//
// A change and its history entry are written in one batch, so neither exists
// without the other.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson } from "./report-record.js";

export const MAX_REPORTS = 200;              // engineering default, not a plan allowance
export const MAX_SNAPSHOT_BYTES = 512 * 1024;
const GENESIS = "sha256:" + "0".repeat(64);
const bytes = (s) => new TextEncoder().encode(s);
export const digest = (v) => "sha256:" + Array.from(sha256(bytes(canonicalJson(v))), (b) => b.toString(16).padStart(2, "0")).join("");
const isConflict = (e) => /UNIQUE|the entry exists/i.test(String(e?.message));

const fromRow = (r) => r && (r.deleted_at
  ? { id: r.id, record_schema: r.record_schema, type: r.type, requested_by: r.owner_user_id, created_at: r.created_at, deleted_at: r.deleted_at }
  : { id: r.id, record_schema: r.record_schema, type: r.type, subject: { type: r.subject_type, id: r.subject_id }, requested_by: r.owner_user_id,
    created_at: r.created_at, expires_at: r.expires_at, inputs: JSON.parse(r.inputs_json), snapshot_schema: r.snapshot_schema,
    ...(r.snapshot_json !== undefined && { snapshot: JSON.parse(r.snapshot_json) }), content_hash: r.content_hash });

export class D1ReportRecords {
  constructor(db) { this.db = db; }

  async create(record, { request_key, request_digest, expires_at }) {
    const snapshot = canonicalJson(record.snapshot);
    if (bytes(snapshot).length > MAX_SNAPSHOT_BYTES) return { ok: false, error: "report_too_large" };
    const prior = () => this.db.prepare("SELECT id, request_digest FROM report_records WHERE owner_user_id = ? AND request_key = ?").bind(record.requested_by, request_key).first();
    const again = async (row) => (row.request_digest === request_digest ? { ok: true, existing: true, record: await this.get(row.id) } : { ok: false, error: "request_key_reused" });
    const seen = await prior();
    if (seen) return again(seen);
    const event = this.#entry({ report_id: record.id, seq: 1, owner: record.requested_by, action: "created", detail: { type: record.type, content_hash: record.content_hash }, at: record.created_at, prev_hash: GENESIS });
    try {
      const [ins] = await this.db.batch([
        this.db.prepare(`INSERT INTO report_records (id, owner_user_id, record_schema, type, subject_type, subject_id, inputs_json, snapshot_schema, snapshot_json, content_hash, request_key, request_digest, created_at, expires_at)
          SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM report_records WHERE owner_user_id = ? AND deleted_at IS NULL) < ?`)
          .bind(record.id, record.requested_by, record.record_schema, record.type, record.subject.type, record.subject.id, canonicalJson(record.inputs), record.snapshot_schema, snapshot,
            record.content_hash, request_key, request_digest, record.created_at, expires_at, record.requested_by, MAX_REPORTS),
        this.#insert(event, "WHERE EXISTS (SELECT 1 FROM report_records WHERE id = ?)", [record.id]),
      ]);
      if (!ins.meta.changes) return { ok: false, error: "report_limit_reached" };
    } catch (e) {
      const won = isConflict(e) && await prior();
      if (won) return again(won);
      throw e;
    }
    return { ok: true, record: await this.get(record.id) };
  }

  /** What an earlier request with this key made, its tombstone included, or null. */
  async byKey(user_id, request_key) {
    return fromRow(await this.db.prepare("SELECT * FROM report_records WHERE owner_user_id = ? AND request_key = ?").bind(user_id, request_key).first());
  }

  async get(id) { return fromRow(await this.db.prepare("SELECT * FROM report_records WHERE id = ?").bind(id).first()); }

  async listFor(user_id, now) {
    const { results } = await this.db.prepare(`SELECT id, owner_user_id, record_schema, type, subject_type, subject_id, inputs_json, snapshot_schema, content_hash, created_at, expires_at, deleted_at
      FROM report_records WHERE owner_user_id = ? AND deleted_at IS NULL AND expires_at > ?`).bind(user_id, now).all();
    return results.map(fromRow);
  }

  hashOf(id, now) {
    return this.db.prepare("SELECT content_hash, created_at FROM report_records WHERE id = ? AND deleted_at IS NULL AND expires_at > ?").bind(id, now).first();
  }

  #entry({ report_id, seq, owner, action, detail, at, prev_hash }) {
    const body = { report_id, seq, owner_user_id: owner, action, detail, at, prev_hash };
    return { ...body, entry_hash: digest(body) };
  }
  #insert(e, where = "", extra = []) {
    return this.db.prepare(`INSERT INTO report_record_events (report_id, seq, owner_user_id, action, detail_json, at, prev_hash, entry_hash) SELECT ?,?,?,?,?,?,?,? ${where}`)
      .bind(e.report_id, e.seq, e.owner_user_id, e.action, canonicalJson(e.detail), e.at, e.prev_hash, e.entry_hash, ...extra);
  }

  /** Append one entry, with `also` statements in the same batch. Retries when another request appended first. */
  async log(record, action, detail, at, also = []) {
    for (let attempt = 0; ; attempt++) {
      const last = await this.db.prepare("SELECT seq, entry_hash FROM report_record_events WHERE report_id = ? ORDER BY seq DESC LIMIT 1").bind(record.id).first();
      const e = this.#entry({ report_id: record.id, seq: (last?.seq ?? 0) + 1, owner: record.requested_by, action, detail, at, prev_hash: last?.entry_hash ?? GENESIS });
      try { return await this.db.batch([...also, this.#insert(e, also.length ? "WHERE changes() = 1" : "")]); }
      catch (err) { if (!isConflict(err) || attempt >= 4) throw err; }
    }
  }

  /** True for the caller that deleted it; false when it was already gone. */
  async remove(record, at, action = "deleted") {
    const [gone] = await this.log(record, action, {}, at, [this.db.prepare(`UPDATE report_records SET deleted_at = ?, subject_type = NULL, subject_id = NULL, inputs_json = NULL, snapshot_schema = NULL,
      snapshot_json = NULL, content_hash = NULL, request_digest = NULL WHERE id = ? AND deleted_at IS NULL`).bind(at, record.id)]);
    return gone.meta.changes === 1;
  }

  async purgeExpired(now, limit = 100) {
    const { results } = await this.db.prepare("SELECT id, owner_user_id FROM report_records WHERE deleted_at IS NULL AND expires_at <= ? ORDER BY expires_at LIMIT ?").bind(now, limit).all();
    let purged = 0;
    for (const r of results) if (await this.remove({ id: r.id, requested_by: r.owner_user_id }, now, "expired")) purged++;
    return { purged, more: results.length === limit };
  }

  async history(id) {
    const { results } = await this.db.prepare("SELECT report_id, seq, owner_user_id, action, detail_json, at, prev_hash, entry_hash FROM report_record_events WHERE report_id = ? ORDER BY seq").bind(id).all();
    return results.map(({ detail_json, ...e }) => ({ ...e, detail: JSON.parse(detail_json) }));
  }
  async verifyChain(id) {
    let prev = GENESIS, seq = 0;
    for (const { entry_hash, ...body } of await this.history(id)) {
      if (body.seq !== ++seq || body.prev_hash !== prev || digest(body) !== entry_hash) return { ok: false, broken_at: body.seq };
      prev = entry_hash;
    }
    return { ok: seq > 0, length: seq };
  }
}

/** Daily clean-up of reports past their date. Off, and without a query, until the switch is on. */
export async function purgeReportRecords(env, now = Date.now()) {
  if (env?.REPORT_RECORDS_ENABLED !== "true" || !env.HEALTH_DB) return { skipped: true };
  return new D1ReportRecords(env.HEALTH_DB).purgeExpired(new Date(now).toISOString());
}
