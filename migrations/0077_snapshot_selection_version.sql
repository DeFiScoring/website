-- 0077: the selection rules a rank snapshot was assembled with (#169).
-- Slot claimed by DFS-20261224-S04R on #200 (issuecomment-8030009149).
--
-- The header cites the inclusion, source and netting versions, but not the
-- version of the procedure that chose which assets fill the cohort
-- (docs/methodology/first-cohort-selection.md). This adds that citation.
--
-- Additive only: one nullable column. NULL means "not recorded": every
-- existing row keeps NULL, and its content hash does not change, because the
-- hash covers this field only when it is set (worker/lib/rank-snapshot.js).
-- The frozen-content trigger of 0023 lists the columns it protects, so it is
-- replaced by the same trigger with the new column added.
--
-- Rollback: stop building with a selection version; stored snapshots stay
-- readable and keep their hashes.

ALTER TABLE rank_snapshots ADD COLUMN selection_version TEXT
  CHECK (selection_version IS NULL OR length(selection_version) > 0);

DROP TRIGGER IF EXISTS trg_rank_snapshots_frozen;
CREATE TRIGGER IF NOT EXISTS trg_rank_snapshots_frozen
BEFORE UPDATE ON rank_snapshots
WHEN OLD.status IS NOT 'building' AND (
  NEW.snapshot_id IS NOT OLD.snapshot_id OR NEW.cohort_id IS NOT OLD.cohort_id OR
  NEW.revision IS NOT OLD.revision OR NEW.snapshot_at IS NOT OLD.snapshot_at OR
  NEW.measure IS NOT OLD.measure OR NEW.max_observation_age_s IS NOT OLD.max_observation_age_s OR
  NEW.tie_policy IS NOT OLD.tie_policy OR
  NEW.inclusion_policy_version IS NOT OLD.inclusion_policy_version OR
  NEW.source_policy_version IS NOT OLD.source_policy_version OR
  NEW.netting_policy_version IS NOT OLD.netting_policy_version OR
  NEW.selection_version IS NOT OLD.selection_version OR
  NEW.arithmetic_version IS NOT OLD.arithmetic_version OR
  NEW.builder_version IS NOT OLD.builder_version OR
  NEW.n_catalogued IS NOT OLD.n_catalogued OR NEW.n_eligible IS NOT OLD.n_eligible OR
  NEW.n_ranked IS NOT OLD.n_ranked OR NEW.n_withheld IS NOT OLD.n_withheld OR
  NEW.n_excluded IS NOT OLD.n_excluded OR NEW.n_pending IS NOT OLD.n_pending OR
  NEW.coverage IS NOT OLD.coverage OR NEW.content_hash IS NOT OLD.content_hash OR
  NEW.incomplete_reason IS NOT OLD.incomplete_reason OR
  NEW.supersedes IS NOT OLD.supersedes OR
  NEW.restatement_note IS NOT OLD.restatement_note OR
  NEW.created_at IS NOT OLD.created_at OR NEW.published_at IS NOT OLD.published_at OR
  (OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS NOT OLD.superseded_by)
)
BEGIN
  SELECT RAISE(ABORT, 'rank_snapshots: snapshot is frozen');
END;
