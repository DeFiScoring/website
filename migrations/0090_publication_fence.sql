-- 0090: the write itself tests the recovery generation (#755).
--
-- The recovery control record lives outside D1, so a publication could pass
-- its check there, pause, and still write after a whole recovery. Here D1
-- keeps a copy of that record's generation, and every publishing batch must
-- first insert a permit for its own generation. The permit is refused unless
-- that generation is current and open, and the whole batch rolls back with it.
--
-- The copy is written only by syncWriteFence (worker/lib/publication-fence.js).
-- A D1 restore rewinds it, so recovery writes it again before it compares what
-- is public. Without a row no permit is given: nothing can be published until
-- the control record exists and was copied.
--
-- Additive: two tables and triggers. No existing row is read or changed.
-- Rollback: drop the triggers named trg_publication_*, then the two tables.

CREATE TABLE IF NOT EXISTS publication_fence (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  generation      INTEGER NOT NULL CHECK (generation >= 1),
  state           TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  control_version INTEGER NOT NULL CHECK (control_version >= 1), -- the control record's version this copies
  synced_at       TEXT NOT NULL
);

-- An older copy never replaces a newer one, so a delayed sync cannot reopen.
CREATE TRIGGER IF NOT EXISTS trg_publication_fence_forward
BEFORE UPDATE ON publication_fence
WHEN NEW.id IS NOT OLD.id OR NEW.generation < OLD.generation OR NEW.control_version < OLD.control_version
  OR (NEW.control_version = OLD.control_version AND (NEW.generation IS NOT OLD.generation OR NEW.state IS NOT OLD.state))
BEGIN
  SELECT RAISE(ABORT, 'publication_fence: moves forward only');
END;

CREATE TRIGGER IF NOT EXISTS trg_publication_fence_no_delete
BEFORE DELETE ON publication_fence
BEGIN
  SELECT RAISE(ABORT, 'publication_fence: never deleted');
END;

-- Which generation wrote a snapshot. Not a foreign key: the permit is the
-- first statement of the batch, before the snapshot exists.
CREATE TABLE IF NOT EXISTS publication_permits (
  snapshot_id TEXT NOT NULL,
  generation  INTEGER NOT NULL,
  granted_at  TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, generation)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS trg_publication_permit_current
BEFORE INSERT ON publication_permits
WHEN NOT EXISTS (SELECT 1 FROM publication_fence WHERE id = 1 AND state = 'open' AND generation = NEW.generation)
BEGIN
  SELECT RAISE(ABORT, 'publication_fence: generation is not current');
END;

CREATE TRIGGER IF NOT EXISTS trg_publication_permit_no_update
BEFORE UPDATE ON publication_permits
BEGIN
  SELECT RAISE(ABORT, 'publication_permits: append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_publication_permit_no_delete
BEFORE DELETE ON publication_permits
BEGIN
  SELECT RAISE(ABORT, 'publication_permits: append-only');
END;

-- Once the copy exists, a write without a current permit is refused too, so a
-- code path that forgets the permit cannot publish.
CREATE TRIGGER IF NOT EXISTS trg_publication_snapshot_permit
BEFORE UPDATE OF status ON rank_snapshots
WHEN NEW.status = 'published' AND OLD.status IS NOT 'published'
  AND EXISTS (SELECT 1 FROM publication_fence)
  AND NOT EXISTS (SELECT 1 FROM publication_permits p JOIN publication_fence f
                   ON f.state = 'open' AND f.generation = p.generation WHERE p.snapshot_id = NEW.snapshot_id)
BEGIN
  SELECT RAISE(ABORT, 'publication_fence: no permit for this snapshot');
END;

CREATE TRIGGER IF NOT EXISTS trg_publication_snapshot_insert
BEFORE INSERT ON rank_snapshots
WHEN NEW.status IN ('published', 'superseded', 'restated') AND EXISTS (SELECT 1 FROM publication_fence)
BEGIN
  SELECT RAISE(ABORT, 'publication_fence: a snapshot is written as building first');
END;

CREATE TRIGGER IF NOT EXISTS trg_publication_coverage_permit
BEFORE INSERT ON coverage_metrics
WHEN EXISTS (SELECT 1 FROM publication_fence)
  AND NOT EXISTS (SELECT 1 FROM publication_permits p JOIN publication_fence f
                   ON f.state = 'open' AND f.generation = p.generation WHERE p.snapshot_id = NEW.snapshot_id)
BEGIN
  SELECT RAISE(ABORT, 'publication_fence: no permit for this snapshot');
END;
