-- 0079 point-in-time input archive (#245). Slot requested by DFS-20261224-S05 on #200.
-- Exercised by test/pit-archive-store.mjs. Format: docs/data-contracts/pit-archive.md.
--
-- Additive: three tables, their triggers and one trigger on
-- risk_snapshot_pointer_events. No existing row changes, and nothing is
-- enforced until pit_archive_opening holds its one row.
--
--   pit_archive_entries  admitted pit-archive/1 entries, one row per entry and ingestion time
--   pit_snapshot_inputs  which archive entry each input observation of a snapshot is
--   pit_archive_opening  one row: from then on a snapshot becomes current only when archived
--
-- There is no wallet column: subject ids must be canonical ids (#149) and the
-- entry's field set is closed. Rows are never deleted or rewritten, so the
-- retention job cannot prune them.

CREATE TABLE IF NOT EXISTS pit_archive_entries (
  content_hash   TEXT NOT NULL CHECK (length(content_hash) = 71 AND content_hash GLOB 'sha256:*'),
  ingested_at    TEXT NOT NULL CHECK (length(ingested_at) = 24 AND ingested_at GLOB '????-??-??T??:??:??.???Z'),
  kind           TEXT NOT NULL CHECK (kind IN ('observation','membership')),
  subject_id     TEXT NOT NULL CHECK (length(subject_id) = 30 AND substr(subject_id, 1, 4) IN ('ast_','dep_','col_','ent_','prt_')
                   AND substr(subject_id, 5) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'),
  version_key    TEXT NOT NULL,                       -- what a restatement restates
  storage_class  TEXT CHECK (storage_class IN ('full','internal','hash_only')),
  entry_json     TEXT NOT NULL CHECK (json_valid(entry_json)),
  recorded_at    TEXT NOT NULL,
  PRIMARY KEY (content_hash, ingested_at),
  UNIQUE (version_key, ingested_at),                  -- two contents at one ingestion time are ambiguous
  CHECK ((kind = 'observation') = (storage_class IS NOT NULL)),
  CHECK (json_extract(entry_json, '$.content_hash') IS content_hash AND json_extract(entry_json, '$.ingested_at') IS ingested_at
     AND json_extract(entry_json, '$.kind') IS kind AND json_extract(entry_json, '$.subject_id') IS subject_id
     AND json_extract(entry_json, '$.storage_class') IS storage_class),
  CHECK (version_key IS CASE kind
     WHEN 'observation' THEN 'o|' || subject_id || '|' || json_extract(entry_json, '$.source') || '|' || json_extract(entry_json, '$.dataset') || '|' || json_extract(entry_json, '$.observed_at')
     ELSE 'm|' || json_extract(entry_json, '$.universe') || '|' || subject_id || '|' || json_extract(entry_json, '$.valid_from') END),
  -- A source whose terms forbid storage keeps the hash and derived features only.
  CHECK (storage_class IS NOT 'hash_only' OR json_extract(entry_json, '$.value') IS NULL)
);
CREATE INDEX IF NOT EXISTS pit_archive_entries_by_time ON pit_archive_entries (ingested_at);

CREATE TABLE IF NOT EXISTS pit_snapshot_inputs (
  snapshot_id     TEXT NOT NULL REFERENCES risk_snapshots(snapshot_id),
  observation_id  TEXT NOT NULL REFERENCES observations(observation_id),
  content_hash    TEXT NOT NULL,
  ingested_at     TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, observation_id),
  FOREIGN KEY (content_hash, ingested_at) REFERENCES pit_archive_entries(content_hash, ingested_at)
);

CREATE TABLE IF NOT EXISTS pit_archive_opening (
  opening_id  INTEGER PRIMARY KEY CHECK (opening_id = 1),
  opened_at   TEXT NOT NULL,
  actor_role  TEXT NOT NULL CHECK (length(actor_role) <= 48 AND actor_role GLOB '[a-z]*' AND actor_role NOT GLOB '*[^a-z0-9_]*'),
  reason      TEXT NOT NULL CHECK (length(reason) > 0)
);

-- The closed field set of pit-archive/1: an unknown field, such as a wallet, is refused.
CREATE TRIGGER IF NOT EXISTS pit_archive_entries_closed_fields BEFORE INSERT ON pit_archive_entries
WHEN EXISTS (SELECT 1 FROM json_each(NEW.entry_json) WHERE key NOT IN ('kind','subject_id','ingested_at','content_hash')
  AND NOT (NEW.kind = 'observation' AND key IN ('source','dataset','observed_at','effective_date','unit','value','value_hash','derived','status','reason','storage_class'))
  AND NOT (NEW.kind = 'membership' AND key IN ('universe','valid_from','valid_to','end_reason','successor_id','evidence')))
BEGIN SELECT RAISE(ABORT, 'pit_archive_entries: field not in the archive schema'); END;

-- A repeated delivery changes nothing, also under INSERT OR REPLACE.
CREATE TRIGGER IF NOT EXISTS pit_archive_entries_redelivery BEFORE INSERT ON pit_archive_entries
WHEN EXISTS (SELECT 1 FROM pit_archive_entries WHERE content_hash = NEW.content_hash AND ingested_at = NEW.ingested_at)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS pit_archive_entries_ambiguous BEFORE INSERT ON pit_archive_entries
WHEN EXISTS (SELECT 1 FROM pit_archive_entries WHERE version_key = NEW.version_key AND ingested_at = NEW.ingested_at AND content_hash <> NEW.content_hash)
BEGIN SELECT RAISE(ABORT, 'pit_archive_entries: ambiguous restatement, two contents at one ingestion time'); END;

-- An input link must name an entry that is that observation.
CREATE TRIGGER IF NOT EXISTS pit_snapshot_inputs_same_observation BEFORE INSERT ON pit_snapshot_inputs
WHEN NOT EXISTS (
  SELECT 1 FROM observations o JOIN pit_archive_entries e ON e.content_hash = NEW.content_hash AND e.ingested_at = NEW.ingested_at
  WHERE o.observation_id = NEW.observation_id AND e.kind = 'observation'
    AND o.subject_id IN (e.subject_id, o.subject_type || ':' || e.subject_id)
    AND o.source_id = json_extract(e.entry_json, '$.source') AND o.metric_key = json_extract(e.entry_json, '$.dataset')
    AND julianday(o.observed_at) = julianday(json_extract(e.entry_json, '$.observed_at'))
    AND julianday(o.ingested_at) = julianday(e.ingested_at)
    AND (json_extract(e.entry_json, '$.value') IS NULL OR o.value_text IS CAST(json_extract(e.entry_json, '$.value') AS TEXT)))
BEGIN SELECT RAISE(ABORT, 'pit_snapshot_inputs: the archive entry is not this observation'); END;
CREATE TRIGGER IF NOT EXISTS pit_snapshot_inputs_no_replace BEFORE INSERT ON pit_snapshot_inputs
WHEN EXISTS (SELECT 1 FROM pit_snapshot_inputs WHERE snapshot_id = NEW.snapshot_id AND observation_id = NEW.observation_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: pit_snapshot_inputs (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS pit_archive_opening_no_replace BEFORE INSERT ON pit_archive_opening
WHEN EXISTS (SELECT 1 FROM pit_archive_opening)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: pit_archive_opening (recorded once)'); END;

CREATE TRIGGER IF NOT EXISTS pit_archive_entries_no_update BEFORE UPDATE ON pit_archive_entries BEGIN SELECT RAISE(ABORT, 'pit_archive_entries: append-only'); END;
CREATE TRIGGER IF NOT EXISTS pit_archive_entries_no_delete BEFORE DELETE ON pit_archive_entries BEGIN SELECT RAISE(ABORT, 'pit_archive_entries: append-only'); END;
CREATE TRIGGER IF NOT EXISTS pit_snapshot_inputs_no_update BEFORE UPDATE ON pit_snapshot_inputs BEGIN SELECT RAISE(ABORT, 'pit_snapshot_inputs: append-only'); END;
CREATE TRIGGER IF NOT EXISTS pit_snapshot_inputs_no_delete BEFORE DELETE ON pit_snapshot_inputs BEGIN SELECT RAISE(ABORT, 'pit_snapshot_inputs: append-only'); END;
CREATE TRIGGER IF NOT EXISTS pit_archive_opening_no_update BEFORE UPDATE ON pit_archive_opening BEGIN SELECT RAISE(ABORT, 'pit_archive_opening: recorded once'); END;
CREATE TRIGGER IF NOT EXISTS pit_archive_opening_no_delete BEFORE DELETE ON pit_archive_opening BEGIN SELECT RAISE(ABORT, 'pit_archive_opening: recorded once'); END;

-- Publication gate: once the archive is open, a snapshot becomes current only
-- when every input observation behind its items is linked to an archive entry.
CREATE TRIGGER IF NOT EXISTS risk_snapshot_pointer_inputs_archived BEFORE INSERT ON risk_snapshot_pointer_events
WHEN EXISTS (SELECT 1 FROM pit_archive_opening) AND EXISTS (
  SELECT 1 FROM risk_snapshot_items i
  JOIN evaluation_inputs ei ON ei.evaluation_id = i.evaluation_id
  JOIN feature_inputs fi ON fi.feature_id = ei.feature_id
  WHERE i.snapshot_id = NEW.snapshot_id
    AND NOT EXISTS (SELECT 1 FROM pit_snapshot_inputs l WHERE l.snapshot_id = i.snapshot_id AND l.observation_id = fi.observation_id))
BEGIN SELECT RAISE(ABORT, 'risk_snapshot_pointer_events: an input of this snapshot is not in the point-in-time archive'); END;
