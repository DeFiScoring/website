/* D1 implementation of the #508 control-event store
 * (docs/data-contracts/control-events.md, "Store interface"). It is the same
 * interface as createMemoryControlEventStore in control-events.js and passes
 * the same conformance cases (test/control-events-d1.mjs).
 *
 * The tables are in CONTROL_EVENTS_SCHEMA below, and
 * migrations/0043_control_events.sql creates them unchanged (slot reserved
 * on #200; test/control-events-d1.mjs keeps the two in step). The scheduled
 * entry point is ./control-events-job.js, which constructs this store only
 * when CONTROL_EVENTS_ENABLED is "1", a catalogue is supplied and the tables
 * exist.
 *
 * Write rules:
 *   - events are create-only. putEvent is INSERT OR IGNORE on the event key
 *     (chain:block_hash:log_index), so a replayed range never rewrites a row.
 *     A reorg marks rows superseded_by_reorg; it never deletes them. When the
 *     same block returns, restoreEvent marks its row observed again.
 *   - a consumer's hand-off (takeNew) advances a per-consumer high-water mark
 *     on the insertion sequence by compare-and-set. Two runs racing for the
 *     same consumer cannot both hand over the same events: the loser gets [].
 *   - cursors and coverage are one row per deployment, replaced whole.
 */

export const CONTROL_EVENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS control_event_cursors (
  deployment_id TEXT PRIMARY KEY,
  cursor_json   TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS control_events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key     TEXT NOT NULL UNIQUE,
  deployment_id TEXT NOT NULL,
  protocol      TEXT NOT NULL,
  family        TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('observed','superseded_by_reorg')),
  chain_id      INTEGER NOT NULL,
  block_number  INTEGER NOT NULL,
  block_hash    TEXT NOT NULL,
  observed_at   TEXT NOT NULL,
  ingested_at   TEXT NOT NULL,
  superseded_at TEXT,
  envelope_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS control_events_deployment_block ON control_events (deployment_id, state, block_number);
CREATE TABLE IF NOT EXISTS control_event_coverage (
  deployment_id TEXT PRIMARY KEY,
  state         TEXT NOT NULL CHECK (state IN ('monitored','lagging','not_monitored','source_unavailable')),
  checked_at    TEXT NOT NULL,
  row_json      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS control_event_runs (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT NOT NULL,
  run_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS control_event_consumers (
  consumer TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL
);
`;

function toEvent(r) {
  return {
    key: r.event_key, deployment_id: r.deployment_id, protocol: r.protocol, family: r.family, state: r.state,
    envelope: JSON.parse(r.envelope_json),
    ...(r.superseded_at ? { superseded_at: r.superseded_at } : {}),
  };
}

export function d1ControlEventStore(db, { now = () => new Date().toISOString() } = {}) {
  return {
    async getCursor(id) {
      const r = await db.prepare("SELECT cursor_json FROM control_event_cursors WHERE deployment_id = ?").bind(id).first();
      return r ? JSON.parse(r.cursor_json) : null;
    },
    async setCursor(id, c) {
      await db.prepare(
        `INSERT INTO control_event_cursors (deployment_id, cursor_json, updated_at) VALUES (?,?,?)
         ON CONFLICT(deployment_id) DO UPDATE SET cursor_json = excluded.cursor_json, updated_at = excluded.updated_at`,
      ).bind(id, JSON.stringify(c), now()).run();
    },
    async hasEvent(key) {
      return !!(await db.prepare("SELECT 1 AS x FROM control_events WHERE event_key = ?").bind(key).first());
    },
    async restoreEvent(key) {
      // A new place in the sequence, so that every consumer is handed the event: its mark may have passed the old place
      // while the event was superseded.
      const res = await db.prepare(
        `UPDATE control_events SET state = 'observed', superseded_at = NULL, seq = (SELECT MAX(seq) + 1 FROM control_events)
         WHERE event_key = ? AND state = 'superseded_by_reorg'`,
      ).bind(key).run();
      return Number(res.meta?.changes || 0) === 1;
    },
    async putEvent(rec) {
      const e = rec.envelope;
      const res = await db.prepare(
        `INSERT OR IGNORE INTO control_events (event_key, deployment_id, protocol, family, state, chain_id, block_number, block_hash,
           observed_at, ingested_at, superseded_at, envelope_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(rec.key, rec.deployment_id, rec.protocol, rec.family, rec.state, e.chain_id, e.block_number, e.block_hash,
        e.observed_at, e.ingested_at, rec.superseded_at ?? null, JSON.stringify(e)).run();
      return Number(res.meta?.changes || 0) === 1;
    },
    async supersedeAbove(deploymentId, number, at) {
      const res = await db.prepare(
        `UPDATE control_events SET state = 'superseded_by_reorg', superseded_at = ?
         WHERE deployment_id = ? AND state = 'observed' AND block_number > ?`,
      ).bind(at, deploymentId, number).run();
      return Number(res.meta?.changes || 0);
    },
    async putCoverage(id, row) {
      await db.prepare(
        `INSERT INTO control_event_coverage (deployment_id, state, checked_at, row_json) VALUES (?,?,?,?)
         ON CONFLICT(deployment_id) DO UPDATE SET state = excluded.state, checked_at = excluded.checked_at, row_json = excluded.row_json`,
      ).bind(id, row.state, row.checked_at ?? now(), JSON.stringify(row)).run();
    },
    async getCoverage(id) {
      const r = await db.prepare("SELECT row_json FROM control_event_coverage WHERE deployment_id = ?").bind(id).first();
      return r ? JSON.parse(r.row_json) : null;
    },
    async putRun(r) {
      await db.prepare("INSERT INTO control_event_runs (at, run_json) VALUES (?,?)").bind(r.at ?? now(), JSON.stringify(r)).run();
    },
    async listEvents() {
      const { results } = await db.prepare("SELECT * FROM control_events ORDER BY seq").all();
      return results.map(toEvent);
    },
    async takeNew(consumer) {
      const mark = await db.prepare("SELECT last_seq FROM control_event_consumers WHERE consumer = ?").bind(consumer).first();
      const from = mark ? Number(mark.last_seq) : 0;
      const top = await db.prepare("SELECT COALESCE(MAX(seq), 0) AS top FROM control_events").first();
      const to = Number(top.top);
      if (to <= from) return [];
      // Claim (from, to] first. If another run moved the mark, it owns them.
      const claim = mark
        ? await db.prepare("UPDATE control_event_consumers SET last_seq = ? WHERE consumer = ? AND last_seq = ?").bind(to, consumer, from).run()
        : await db.prepare("INSERT OR IGNORE INTO control_event_consumers (consumer, last_seq) VALUES (?,?)").bind(consumer, to).run();
      if (Number(claim.meta?.changes || 0) !== 1) return [];
      const { results } = await db.prepare(
        "SELECT * FROM control_events WHERE seq > ? AND seq <= ? AND state = 'observed' ORDER BY seq",
      ).bind(from, to).all();
      return results.map(toEvent);
    },
    /** Read-only list of recorded runs, oldest first (the memory store's `runs`). */
    async listRuns() {
      const { results } = await db.prepare("SELECT run_json FROM control_event_runs ORDER BY id").all();
      return results.map((r) => JSON.parse(r.run_json));
    },
  };
}
