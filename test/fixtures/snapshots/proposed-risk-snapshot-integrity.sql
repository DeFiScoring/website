-- PROPOSAL, NOT A MIGRATION. Slot to be allocated by session 03 on #200.
-- Schema hardening for published risk snapshots (#179), on top of
-- migrations/0021_risk_snapshots.sql (on main, immutable). test/snapshot.mjs
-- applies this after every file in migrations/ and replays the #179 audit
-- probes against it; when a slot is ruled, this file moves to
-- migrations/NNNN_risk_snapshot_integrity.sql unchanged.
-- ---------------------------------------------------------------------------
-- Additive only: two triggers and three nullable columns. No table rebuild,
-- no PRAGMA, no compound SELECT. Existing rows are untouched; the library
-- (worker/lib/snapshot.js) already writes every snapshot so that these
-- triggers pass, and keeps working before and after this lands.
-- ---------------------------------------------------------------------------

-- (a) A snapshot is closed once it holds as many items as its recorded
-- coverage.subjects, or once any pointer event names it. 0021 only checks
-- that the snapshot is published, so a raw INSERT could append a 26th item
-- to a published 25-subject snapshot without changing its content_hash
-- (audit probe P2). Items of one snapshot are written in the same batch as
-- the snapshot row, before its pointer event, so publication is unaffected.
CREATE TRIGGER IF NOT EXISTS risk_snapshot_items_closed
BEFORE INSERT ON risk_snapshot_items
WHEN (SELECT COUNT(*) FROM risk_snapshot_items WHERE snapshot_id = NEW.snapshot_id)
       >= (SELECT json_extract(coverage_json, '$.subjects') FROM risk_snapshots WHERE snapshot_id = NEW.snapshot_id)
  OR EXISTS (SELECT 1 FROM risk_snapshot_pointer_events WHERE snapshot_id = NEW.snapshot_id)
BEGIN SELECT RAISE(ABORT, 'risk_snapshot_items: the snapshot is complete; items cannot be added'); END;

-- (b) Only a complete snapshot can become current: its item count must equal
-- its recorded coverage.subjects. 0021 only checks COUNT(items) > 0, so a
-- published 1-of-25 snapshot could be made current by raw SQL (probe P3).
CREATE TRIGGER IF NOT EXISTS risk_snapshot_pointer_complete
BEFORE INSERT ON risk_snapshot_pointer_events
WHEN (SELECT COUNT(*) FROM risk_snapshot_items WHERE snapshot_id = NEW.snapshot_id)
       IS NOT (SELECT json_extract(coverage_json, '$.subjects') FROM risk_snapshots WHERE snapshot_id = NEW.snapshot_id)
BEGIN SELECT RAISE(ABORT, 'risk_snapshot_pointer_events: only a complete snapshot can become current'); END;

-- (c) A pointer move records why. `kind` is NULL on rows written before this
-- lands and by writers that do not set it; 'publish' is a publication,
-- 'repoint' a rollback by repointCurrent(), which must carry a reason and
-- the actor's role (roles, never personal names).
ALTER TABLE risk_snapshot_pointer_events ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('publish', 'repoint'));
ALTER TABLE risk_snapshot_pointer_events ADD COLUMN reason TEXT;
ALTER TABLE risk_snapshot_pointer_events ADD COLUMN actor_role TEXT;
CREATE TRIGGER IF NOT EXISTS risk_snapshot_pointer_repoint_reason
BEFORE INSERT ON risk_snapshot_pointer_events
WHEN NEW.kind = 'repoint' AND (NEW.reason IS NULL OR length(NEW.reason) = 0 OR NEW.actor_role IS NULL OR length(NEW.actor_role) = 0)
BEGIN SELECT RAISE(ABORT, 'risk_snapshot_pointer_events: a repoint needs a reason and an actor role'); END;

-- Not here: a structured revision_kind on risk_snapshots for #252
-- (data_correction | source_restatement | model_rollback). S05 proposed it
-- on #200; it needs the S11 history pages' agreement first.
