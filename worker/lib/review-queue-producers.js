/* DeFiScoring – scheduled review-queue producers (#235).
 *
 * Runs on the daily tick ("17 3 * * *", job `review-queue`). It reads the
 * stored records that carry a review or expiry date, turns them into queue
 * requests with the pure producers in review-queue.js, and inserts the new
 * items into D1 (migration 0053).
 *
 * Feeds wired here, read-only:
 *   evidence due   inclusion_decisions in force (superseded_at IS NULL) whose
 *                  review_by has passed, and risk_overrides in force whose
 *                  evidence review_by has passed. Both go through
 *                  evidenceDueRequests (reason "evidence reached its
 *                  review-by date").
 *   override expiry  recorded, unrevoked overrides → overrideExpiryRequests:
 *                  queued 14 days before expiry, while the override still
 *                  applies.
 *
 * Overrides are read with this module's own query and state rule
 * (overrideRows / overrideRowState), not through worker/lib/overrides.js:
 * worker/index.js may reach asset-risk modules only under /api/v1/
 * (test/api-legacy-shapes.mjs), and this job only needs ids and dates.
 * test/review-queue-producers.mjs holds the rule equal to overrideState().
 * Evidence items (0049) are not on main yet; they plug in as another entry in
 * EVIDENCE_FEEDS once their table exists.
 *
 * One item per cause, ever. A cause is the record id and the date that made
 * it due (`id@review_by`, `id@expires_at`), so a renewed date is a new cause.
 * A cause that already produced an item in any state is not raised again: a
 * reviewer who resolved or dismissed it has decided, and the daily run must
 * not reopen it. The unique partial index in 0053 still holds the
 * one-active-item rule if two runs race.
 *
 * Audit first: each new item and its history entry are written in one D1
 * batch, so an item never exists without its "create" entry.
 *
 * Without the 0053 tables the job is `skipped` with reason
 * `review_queue_tables_missing` and writes nothing. A feed whose table is
 * missing is reported in `feeds_unavailable` and the others still run.
 *
 * Contract: docs/data-contracts/review-queue-producers.md.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { createItem, evidenceDueRequests, overrideExpiryRequests } from "./review-queue.js";
import { canonicalJson } from "./report-record.js";
import { GENESIS } from "./reviewer-store.js";

export const REVIEW_QUEUE_JOB = "review-queue";
export const PRODUCER_SOURCE = "scheduled:review-queue";
export const OVERRIDE_NOTICE_MS = 14 * 86400_000;
const MAX_NEW_ITEMS_PER_RUN = 200;
const CAUSES_PER_READ = 90; // D1 binds at most 100 parameters
const ROWS_PER_READ = 500;

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
/** entry_hash of a review_queue_history row: sha256 of the canonical { seq, ref, prev_hash, entry }. */
export const hashOf = (o) => "sha256:" + hex(sha256(new TextEncoder().encode(canonicalJson(o))));
const missingTable = (e) => /no such table/i.test(String(e?.message || e));
const ms = (t) => (t == null ? NaN : typeof t === "number" ? t : Date.parse(t));

/** Recorded overrides with the fields the queue needs (ids and dates only; no severity). */
export async function overrideRows(db) {
  const { results } = await db.prepare(
    `SELECT o.override_id, o.subject_type, o.subject_id, o.starts_at, o.expires_at, o.review_by, a.at AS recorded_at,
            (SELECT MIN(e.at) FROM risk_override_events e WHERE e.override_id = o.override_id AND e.event = 'revoked') AS revoked_at
       FROM risk_overrides o JOIN risk_override_audit a ON a.override_id = o.override_id
      ORDER BY o.expires_at, o.override_id`).all();
  return results;
}

/** The same rule as overrides.js overrideState() for an audited row (soon = 0). */
export function overrideRowState(o, nowMs) {
  if (o.recorded_at && nowMs < ms(o.recorded_at)) return "proposed";
  if (o.revoked_at && ms(o.revoked_at) <= nowMs) return "revoked";
  if (nowMs >= ms(o.expires_at)) return "expired";
  if (nowMs < ms(o.starts_at)) return "proposed";
  return "active";
}

/** Stored records with a review-by date, as evidenceDueRequests reads them. */
export const EVIDENCE_FEEDS = Object.freeze([
  {
    name: "inclusion_decisions",
    async read(db) {
      const { results } = await db.prepare(
        `SELECT decision_id, subject_id, review_by FROM inclusion_decisions
          WHERE superseded_at IS NULL AND review_by IS NOT NULL`).all();
      return results.map((r) => ({ id: r.decision_id, subject_id: r.subject_id, review_by: ms(r.review_by), status: "current" }));
    },
  },
  {
    name: "risk_overrides",
    async read(db, now) {
      return (await overrideRows(db)).filter((o) => overrideRowState(o, now) === "active")
        .map((o) => ({ id: o.override_id, subject_id: o.subject_id, review_by: ms(o.review_by), status: "current" }));
    },
  },
  {
    // #507: the latest loss-event review of each subject, by the date it was
    // carried out, not the date it was entered. Past its review-by date the
    // subject reads review_stale, so someone has to search again. Dates are
    // compared as times because they are stored as given, offsets included.
    // Same rule as subjectStatus() in loss-events.js; the test holds them equal.
    name: "external_loss_event_reviews",
    async read(db, now) {
      const { results } = await db.prepare(
        "SELECT id, subject_id, reviewed_at, review_by FROM external_loss_event_reviews WHERE recorded_at <= ? ORDER BY id").bind(now).all();
      const latest = new Map();
      for (const r of results) {
        const kept = latest.get(r.subject_id);
        if (!kept || ms(r.reviewed_at) > ms(kept.reviewed_at)
          || (ms(r.reviewed_at) === ms(kept.reviewed_at) && ms(r.review_by) < ms(kept.review_by))) latest.set(r.subject_id, r);
      }
      return [...latest.values()].map((r) => ({ id: `loss_event_review:${r.id}`, subject_id: r.subject_id, review_by: ms(r.review_by), status: "current" }));
    },
  },
]);

/** Every queue request the stored records call for at `now` (ms). */
export async function collectRequests(db, now, { feeds = EVIDENCE_FEEDS, noticeMs = OVERRIDE_NOTICE_MS } = {}) {
  const requests = [];
  const unavailable = [];
  const evidence = [];
  for (const f of feeds) {
    try { evidence.push(...(await f.read(db, now)).map((e) => ({ ...e, feed: f.name }))); }
    catch (e) { if (missingTable(e)) unavailable.push(f.name); else throw e; }
  }
  for (const r of evidenceDueRequests(evidence, now)) {
    const feed = evidence.find((e) => e.id === r.links.evidence_id)?.feed;
    requests.push({ ...r, source: PRODUCER_SOURCE, links: { ...r.links, feed } });
  }
  try {
    // As toReviewQueueOverrides: "active" means recorded and not revoked; an
    // expired override stays in the feed so the queue can say it expired.
    const feed = (await overrideRows(db)).map((o) => {
      const st = overrideRowState(o, now);
      return { id: o.override_id, subject_id: o.subject_id, active: st === "active" || st === "expired", expires_at: ms(o.expires_at), state: st };
    });
    for (const r of overrideExpiryRequests(feed, now, noticeMs)) requests.push({ ...r, source: PRODUCER_SOURCE });
  } catch (e) { if (missingTable(e)) unavailable.push("risk_overrides:expiry"); else throw e; }
  return { requests, feeds_unavailable: [...new Set(unavailable)] };
}

export const rowToItem = (r) => ({
  id: r.id, type: r.type, subject_id: r.subject_id, cause_key: r.cause_key, reason: r.reason, source: r.source,
  links: JSON.parse(r.links_json), created_at: r.created_at, due_at: r.due_at, state: r.state,
  holder: r.holder_json ? JSON.parse(r.holder_json) : null, resolution: r.resolution_json ? JSON.parse(r.resolution_json) : null,
  version: r.version,
});

/** Every row after `from` in the order of one unique column, a block at a time. The SQL binds the last value read and the block size. */
export async function readInBlocks(db, sql, from, column, rowsPerRead = ROWS_PER_READ) {
  const rows = [];
  for (let after = from; ;) {
    const { results } = await db.prepare(sql).bind(after, rowsPerRead).all();
    rows.push(...results);
    if (results.length < rowsPerRead) return rows;
    after = results.at(-1)[column];
  }
}

/** The 0053 tables as the producer needs them: bounded reads, and insert-with-history in one batch. */
export function d1QueueStore(db, { rowsPerRead = ROWS_PER_READ } = {}) {
  const pages = (sql, from, column) => readInBlocks(db, sql, from, column, rowsPerRead);
  return {
    async ready() {
      try { await db.prepare("SELECT 1 FROM review_queue_items LIMIT 1").all(); await db.prepare("SELECT 1 FROM review_queue_history LIMIT 1").all(); return true; }
      catch (e) { if (missingTable(e)) return false; throw e; }
    },
    async scanItems() {
      const rows = await pages("SELECT * FROM review_queue_items WHERE id > ? ORDER BY id LIMIT ?", "", "id");
      return rows.map(rowToItem).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    },
    /** The items these causes already produced, in any state. */
    async itemsForCauses(causeKeys) {
      const keys = [...new Set(causeKeys)], items = [];
      for (let i = 0; i < keys.length; i += CAUSES_PER_READ) {
        const some = keys.slice(i, i + CAUSES_PER_READ);
        items.push(...(await db.prepare(`SELECT * FROM review_queue_items WHERE cause_key IN (${some.map(() => "?").join(", ")})`).bind(...some).all()).results.map(rowToItem));
      }
      return items;
    },
    async head() {
      const h = await db.prepare("SELECT seq, entry_hash FROM review_queue_history ORDER BY seq DESC LIMIT 1").first();
      return h ? { seq: h.seq, entry_hash: h.entry_hash } : { seq: 0, entry_hash: GENESIS };
    },
    /** Item and its "create" entry together, or neither. */
    async insertWithEntry(item, entry) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const head = await this.head();
        const body = { seq: head.seq + 1, ref: `item:${item.id}`, prev_hash: head.entry_hash, entry };
        const entry_hash = hashOf(body);
        try {
          await db.batch([
            db.prepare("INSERT INTO review_queue_history (seq, ref, entry_json, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?)")
              .bind(body.seq, body.ref, JSON.stringify(entry), body.prev_hash, entry_hash),
            db.prepare(`INSERT INTO review_queue_items (id, type, subject_id, cause_key, reason, source, links_json, created_at, due_at, state, holder_json, resolution_json, version)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`)
              .bind(item.id, item.type, item.subject_id, item.cause_key, item.reason, item.source, JSON.stringify(item.links), item.created_at, item.due_at, item.state, item.version),
          ]);
          return { ok: true, seq: body.seq };
        } catch (e) {
          const msg = String(e?.message || e);
          if (/review_queue_items|one_active_cause/.test(msg) && /UNIQUE/i.test(msg)) return { ok: false, error: "duplicate_cause" };
          if (/UNIQUE/i.test(msg) && /review_queue_history/.test(msg)) continue; // another writer took the seq: re-read the head
          throw e;
        }
      }
      return { ok: false, error: "history_contended" };
    },
    async history() {
      return (await pages("SELECT * FROM review_queue_history WHERE seq > ? ORDER BY seq LIMIT ?", 0, "seq"))
        .map((r) => ({ seq: r.seq, ref: r.ref, prev_hash: r.prev_hash, entry: JSON.parse(r.entry_json), entry_hash: r.entry_hash }));
    },
  };
}

/** Recompute the chain the producer writes (the same rule as MemoryReviewerStore.verifyChain). */
export function verifyQueueChain(rows) {
  let prev = GENESIS;
  for (const r of rows) {
    const { entry_hash, ...body } = r;
    if (r.prev_hash !== prev || hashOf(body) !== entry_hash) return { ok: false, broken_at: r.seq };
    prev = entry_hash;
  }
  return { ok: true, length: rows.length };
}

/**
 * The scheduled job. Returns the job result shape runScheduledJob records:
 * { ok, skipped?, reason?, attempted, succeeded, failed, created, already_raised, feeds_unavailable, capped }.
 */
export async function runReviewQueueProducers(env, { now = Date.now(), maxNew = MAX_NEW_ITEMS_PER_RUN } = {}) {
  const db = env.HEALTH_DB;
  if (!db) return { ok: true, skipped: true, reason: "no_database" };
  const store = d1QueueStore(db);
  if (!(await store.ready())) return { ok: true, skipped: true, reason: "review_queue_tables_missing" };

  const { requests, feeds_unavailable } = await collectRequests(db, now);
  const existing = await store.itemsForCauses(requests.map((r) => `${r.type}|${r.subject_id}|${r.cause_ref}`));
  const raised = new Set(existing.map((i) => i.cause_key));
  let created = 0, already = 0, failed = 0, attempted = 0;
  const errors = [];
  for (const r of requests) {
    const cause_key = `${r.type}|${r.subject_id}|${r.cause_ref}`;
    if (raised.has(cause_key)) { already++; continue; }
    if (created >= maxNew) break;
    attempted++;
    let made;
    try { made = createItem(existing, r, now); }
    catch (e) { failed++; errors.push({ cause_key, error: String(e?.message || e) }); continue; }
    const entry = { item_id: made.item.id, action: "create", actor: `producer:${PRODUCER_SOURCE}`, at: now,
      cause_key, after: { state: made.item.state, version: made.item.version } };
    const ins = await store.insertWithEntry(made.item, entry);
    if (ins.ok) { created++; raised.add(cause_key); existing.push(made.item); }
    else if (ins.error === "duplicate_cause") { already++; raised.add(cause_key); }
    else { failed++; errors.push({ cause_key, error: ins.error }); }
  }
  const capped = requests.filter((r) => !raised.has(`${r.type}|${r.subject_id}|${r.cause_ref}`)).length - failed > 0;
  return {
    ok: failed === 0,
    ...(capped ? { outcome: "aborted" } : {}),
    attempted, succeeded: created, failed,
    created, already_raised: already, requests: requests.length, feeds_unavailable, capped,
    ...(errors.length ? { errors: errors.slice(0, 10) } : {}),
  };
}
