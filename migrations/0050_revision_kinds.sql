-- 0050 revision kinds (#252). Slot allocated by session 03 on #200; moved from
-- test/fixtures/model-history/, header rewritten and the no_replace trigger added.
-- Exercised by test/model-history.mjs.
--
-- Why a revision was published, as a code (S10's REVISION_REASONS). A
-- separate append-only table, not a column on risk_snapshots: snapshots are
-- immutable (0021 triggers) and their content hashes must not change.
CREATE TABLE IF NOT EXISTS risk_snapshot_revision_kinds (
  snapshot_id            TEXT PRIMARY KEY REFERENCES risk_snapshots(snapshot_id),
  revision_kind          TEXT NOT NULL CHECK (revision_kind IN ('data_correction','source_restatement','model_rollback')),
  rolled_back_version_id TEXT REFERENCES model_versions(version_id),
  actor_role             TEXT NOT NULL CHECK (actor_role GLOB '[a-z]*' AND actor_role NOT GLOB '*[^a-z0-9_]*'),
  recorded_at            TEXT NOT NULL,
  CHECK ((revision_kind = 'model_rollback') = (rolled_back_version_id IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS risk_snapshot_revision_kinds_only_revisions
BEFORE INSERT ON risk_snapshot_revision_kinds
WHEN (SELECT revision_of FROM risk_snapshots WHERE snapshot_id = NEW.snapshot_id AND state = 'published') IS NULL
BEGIN SELECT RAISE(ABORT, 'risk_snapshot_revision_kinds: only a published revision has a kind'); END;
CREATE TRIGGER IF NOT EXISTS risk_snapshot_revision_kinds_no_update BEFORE UPDATE ON risk_snapshot_revision_kinds BEGIN SELECT RAISE(ABORT, 'risk_snapshot_revision_kinds: append-only'); END;
CREATE TRIGGER IF NOT EXISTS risk_snapshot_revision_kinds_no_delete BEFORE DELETE ON risk_snapshot_revision_kinds BEGIN SELECT RAISE(ABORT, 'risk_snapshot_revision_kinds: append-only'); END;
-- INSERT OR REPLACE deletes the stored row without firing the delete trigger.
CREATE TRIGGER IF NOT EXISTS risk_snapshot_revision_kinds_no_replace BEFORE INSERT ON risk_snapshot_revision_kinds
WHEN EXISTS (SELECT 1 FROM risk_snapshot_revision_kinds WHERE snapshot_id = NEW.snapshot_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: risk_snapshot_revision_kinds (append-only, this row is already recorded)'); END;
