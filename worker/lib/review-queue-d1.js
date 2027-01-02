/**
 * worker/lib/review-queue-d1.js — the 0053 tables as the review routes need
 * them (#235): list, read, change with history, and record a refusal.
 *
 * A change and its history entry commit in one batch, and both statements
 * carry the same version condition. A writer that lost the race therefore
 * changes nothing and leaves no entry that claims it did.
 *
 * Items and the "create" entry are written by review-queue-producers.js,
 * which defines the row and hash format reused here.
 */

import { GENESIS } from "./reviewer-store.js";
import { hashOf, readInBlocks, rowToItem } from "./review-queue-producers.js";

const ATTEMPTS = 4;   // another writer may take the next history number

/** The hash-chained history of 0053, shared by queue items and incidents. */
export class ReviewHistory {
  constructor(db) { this.db = db; }

  /** Bind values for `entries` ([ref, entry] pairs) as the next rows of the chain. */
  async next(entries) {
    const h = await this.db.prepare("SELECT seq, entry_hash FROM review_queue_history ORDER BY seq DESC LIMIT 1").first();
    let seq = h?.seq ?? 0, prev_hash = h?.entry_hash ?? GENESIS;
    return entries.map(([ref, entry]) => {
      const row = [++seq, ref, JSON.stringify(entry), prev_hash, hashOf({ seq, ref, prev_hash, entry })];
      prev_hash = row[4];
      return row;
    });
  }

  /** Runs `fn` again when another writer took the history number it had read. */
  async retry(fn) {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (i + 1 >= ATTEMPTS || !/UNIQUE/i.test(String(e?.message)) || !/review_queue_history/.test(String(e?.message))) throw e;
      }
    }
  }

  insert(row) {
    return this.db.prepare("INSERT INTO review_queue_history (seq, ref, entry_json, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?)").bind(...row);
  }

  /** One entry with no change of state (a refusal). Throws when it cannot be written. */
  async append(ref, entry) {
    await this.retry(async () => { const [row] = await this.next([[ref, entry]]); return this.insert(row).run(); });
  }

  /** Whether this ref already has an entry at or after `since` (rate limit for refusals by non-staff). */
  async recorded(ref, since) {
    const r = await this.db.prepare("SELECT entry_json FROM review_queue_history WHERE ref = ? ORDER BY seq DESC LIMIT 1").bind(ref).first();
    return !!r && JSON.parse(r.entry_json).at >= since;
  }
}

export class D1ReviewQueue extends ReviewHistory {

  /** Items in the given states (or all). The list filters run on the result. */
  async items(states = null) {
    if (!states) {
      const rows = await readInBlocks(this.db, "SELECT * FROM review_queue_items WHERE id > ? ORDER BY id LIMIT ?", "", "id");
      return rows.map(rowToItem).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    }
    const st = this.db.prepare(`SELECT * FROM review_queue_items WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY created_at, id`).bind(...states);
    return ((await st.all()).results || []).map(rowToItem);
  }

  async item(id) {
    const r = await this.db.prepare("SELECT * FROM review_queue_items WHERE id = ?").bind(id).first();
    return r ? rowToItem(r) : null;
  }

  async history(id) {
    return ((await this.db.prepare("SELECT seq, entry_json FROM review_queue_history WHERE ref = ? ORDER BY seq").bind(`item:${id}`).all()).results || [])
      .map((r) => ({ seq: r.seq, ...JSON.parse(r.entry_json) }));
  }

  /** The changed item with its entry, or false when `from` is no longer the stored version. */
  async change(from, to, entry) {
    return this.retry(async () => {
      const [row] = await this.next([[`item:${from.id}`, entry]]);
      const [, upd] = await this.db.batch([
        this.db.prepare(`INSERT INTO review_queue_history (seq, ref, entry_json, prev_hash, entry_hash)
          SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM review_queue_items WHERE id = ? AND version = ?)`).bind(...row, from.id, from.version),
        this.db.prepare("UPDATE review_queue_items SET state = ?, holder_json = ?, resolution_json = ?, version = ? WHERE id = ? AND version = ?")
          .bind(to.state, to.holder == null ? null : JSON.stringify(to.holder), to.resolution == null ? null : JSON.stringify(to.resolution), to.version, from.id, from.version),
      ]);
      return upd.meta.changes === 1;
    });
  }
}

/**
 * The records that can resolve an item, by kind. Each lookup answers whether
 * the record exists for the item's subject. A kind without a store here
 * cannot be named: an item is never resolved by a record nobody can open.
 */
export const RESOLUTION_KINDS = Object.freeze({
  inclusion_decision: "SELECT 1 AS x FROM inclusion_decisions WHERE decision_id = ? AND subject_id = ?",
  risk_override: "SELECT 1 AS x FROM risk_overrides o JOIN risk_override_audit a ON a.override_id = o.override_id WHERE o.override_id = ? AND o.subject_id = ?",
  risk_override_revocation: "SELECT 1 AS x FROM risk_overrides o JOIN risk_override_events e ON e.override_id = o.override_id AND e.event = 'revoked' WHERE o.override_id = ? AND o.subject_id = ?",
});

/** null when the link resolves the item; else the reason it cannot. */
export async function resolutionProblem(db, item, link) {
  const sql = Object.hasOwn(RESOLUTION_KINDS, link.kind) ? RESOLUTION_KINDS[link.kind] : null;
  if (!sql) return "resolution_kind_not_supported";
  // The record that raised the item cannot also be what resolved it. A
  // revocation is a new record about the same override, so it can.
  if (link.kind !== "risk_override_revocation" && [item.links?.evidence_id, item.links?.override_id].includes(link.id)) return "resolution_is_the_cause";
  return (await db.prepare(sql).bind(link.id, item.subject_id).first()) ? null : "resolution_record_not_found";
}
