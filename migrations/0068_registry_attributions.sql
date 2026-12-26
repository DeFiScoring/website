-- 0068_registry_attributions.sql: who operates a network participant (issue #513;
-- contract: docs/data-contracts/attribution.md). Slot claimed on #200.
--
-- Additive only: three new tables, their indexes and guard triggers. It alters
-- no existing table. registry_entities.kind has a CHECK that SQLite cannot
-- extend without rebuilding a referenced table, so the network roles of an
-- entity are rows of registry_entity_roles. One entity can hold several.
--
-- An attribution row is a fact as its source stated it and never changes. What
-- happens to it later (ended, disputed, superseded, withdrawn) is appended to
-- registry_attribution_events, so a read can say what was known on a date.
--
-- Participants are public network identifiers. There is no participant kind
-- for a customer wallet, and none may be added here (#513, out of scope).

CREATE TABLE IF NOT EXISTS registry_entity_roles (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id        TEXT    NOT NULL REFERENCES registry_entities(id),
  role             TEXT    NOT NULL CHECK (role IN ('staking_operator','mining_pool','sequencer_operator')),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  source_ref       TEXT    NOT NULL CHECK (source_ref <> ''),
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL CHECK (recorded_by <> ''),  -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL CHECK (evidence_locator <> ''),
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (recorded_at >= observed_at),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK (closed_at IS NULL OR closed_at >= recorded_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_registry_entity_roles_open ON registry_entity_roles (entity_id, role) WHERE valid_to IS NULL;

CREATE TRIGGER IF NOT EXISTS trg_registry_entity_roles_one_open BEFORE INSERT ON registry_entity_roles
WHEN EXISTS (SELECT 1 FROM registry_entity_roles WHERE id = NEW.id)
  OR (NEW.valid_to IS NULL AND EXISTS (SELECT 1 FROM registry_entity_roles WHERE entity_id = NEW.entity_id AND role = NEW.role AND valid_to IS NULL))
BEGIN SELECT RAISE(ABORT, 'registry_entity_roles: this role is already open'); END;
-- Evidence of a role that has ended, sent again, never opens it again.
CREATE TRIGGER IF NOT EXISTS trg_registry_entity_roles_no_overlap BEFORE INSERT ON registry_entity_roles
WHEN EXISTS (SELECT 1 FROM registry_entity_roles WHERE entity_id = NEW.entity_id AND role = NEW.role
    AND valid_to > NEW.valid_from AND (NEW.valid_to IS NULL OR valid_from < NEW.valid_to))
BEGIN SELECT RAISE(ABORT, 'registry_entity_roles: overlaps an ended period of this role'); END;
-- Nor may a period that is inserted already ended run into the open one.
CREATE TRIGGER IF NOT EXISTS trg_registry_entity_roles_no_overlap_open BEFORE INSERT ON registry_entity_roles
WHEN EXISTS (SELECT 1 FROM registry_entity_roles
    WHERE entity_id = NEW.entity_id AND role = NEW.role AND valid_to IS NULL AND valid_from < NEW.valid_to)
BEGIN SELECT RAISE(ABORT, 'registry_entity_roles: overlaps the open row'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_entity_roles_no_delete BEFORE DELETE ON registry_entity_roles
BEGIN SELECT RAISE(ABORT, 'registry_entity_roles: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_entity_roles_guard BEFORE UPDATE ON registry_entity_roles
WHEN OLD.valid_to IS NOT NULL
  OR NEW.id IS NOT OLD.id
  OR NEW.entity_id IS NOT OLD.entity_id
  OR NEW.role IS NOT OLD.role
  OR NEW.valid_from IS NOT OLD.valid_from
  OR NEW.source_ref IS NOT OLD.source_ref
  OR NEW.observed_at IS NOT OLD.observed_at
  OR NEW.recorded_at IS NOT OLD.recorded_at
  OR NEW.recorded_by IS NOT OLD.recorded_by
  OR NEW.evidence_locator IS NOT OLD.evidence_locator
  OR NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_entity_roles: a closed row, and every column except the closing ones, is immutable'); END;

CREATE TABLE IF NOT EXISTS registry_attributions (
  attribution_id   TEXT    PRIMARY KEY CHECK (length(attribution_id) = 68 AND substr(attribution_id, 1, 4) = 'atr_' AND substr(attribution_id, 5) NOT GLOB '*[^0-9a-f]*'),
  network_id       TEXT    NOT NULL CHECK (network_id GLOB '?*:?*'),  -- CAIP-2, as chains.expected_network_id
  participant_kind TEXT    NOT NULL CHECK (participant_kind IN ('validator_key','pool_tag','operator_address','sequencer_address')),
  participant      TEXT    NOT NULL CHECK (participant <> '' AND participant = trim(participant)),  -- normalized key
  entity_id        TEXT    NOT NULL REFERENCES registry_entities(id),
  level            TEXT    NOT NULL CHECK (level IN ('operator','entity')),
  method           TEXT    NOT NULL CHECK (method IN ('self_declared','source_declared','steward_reviewed','inferred')),
  confidence       TEXT    NOT NULL CHECK (confidence IN ('low','medium','high')),
  source_id        TEXT    NOT NULL CHECK (source_id <> ''),  -- provider registry id or steward review
  reviewed_by      TEXT    CHECK (reviewed_by IS NULL OR reviewed_by <> ''),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive
  valid_to         INTEGER,                     -- unix ms UTC, exclusive, as first stated; NULL = open
  source_ref       TEXT    NOT NULL CHECK (source_ref <> ''),  -- document or review reference
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL CHECK (recorded_by <> ''),  -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL CHECK (evidence_locator <> ''),
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (recorded_at >= observed_at),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK (method <> 'steward_reviewed' OR reviewed_by IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_registry_attributions_participant ON registry_attributions (network_id, level, participant, valid_from);
CREATE INDEX IF NOT EXISTS idx_registry_attributions_entity ON registry_attributions (entity_id);

CREATE TRIGGER IF NOT EXISTS trg_registry_attributions_no_replace BEFORE INSERT ON registry_attributions
WHEN EXISTS (SELECT 1 FROM registry_attributions WHERE attribution_id = NEW.attribution_id)
BEGIN SELECT RAISE(ABORT, 'registry_attributions: this attribution is already recorded'); END;
CREATE TRIGGER IF NOT EXISTS trg_registry_attributions_no_delete BEFORE DELETE ON registry_attributions
BEGIN SELECT RAISE(ABORT, 'registry_attributions: rows are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS trg_registry_attributions_no_update BEFORE UPDATE ON registry_attributions
BEGIN SELECT RAISE(ABORT, 'registry_attributions: rows never change; append an event'); END;

-- Each event states the whole new state of its attribution.
CREATE TABLE IF NOT EXISTS registry_attribution_events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  attribution_id   TEXT    NOT NULL REFERENCES registry_attributions(attribution_id),
  status           TEXT    NOT NULL CHECK (status IN ('current','superseded','disputed','withdrawn')),
  superseded_by    TEXT    REFERENCES registry_attributions(attribution_id),
  valid_to         INTEGER,
  reason           TEXT    NOT NULL CHECK (reason <> ''),
  source_ref       TEXT    NOT NULL CHECK (source_ref <> ''),
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL CHECK (recorded_by <> ''),  -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL CHECK (evidence_locator <> ''),
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (recorded_at >= observed_at),
  CHECK ((status = 'superseded') = (superseded_by IS NOT NULL)),
  CHECK (superseded_by IS NULL OR superseded_by <> attribution_id)
);

CREATE INDEX IF NOT EXISTS idx_registry_attribution_events ON registry_attribution_events (attribution_id, id);

CREATE TRIGGER IF NOT EXISTS trg_registry_attribution_events_order BEFORE INSERT ON registry_attribution_events
WHEN EXISTS (SELECT 1 FROM registry_attribution_events WHERE id = NEW.id)
  OR EXISTS (SELECT 1 FROM registry_attribution_events WHERE attribution_id = NEW.attribution_id AND recorded_at > NEW.recorded_at)
  OR EXISTS (SELECT 1 FROM registry_attributions WHERE attribution_id = NEW.attribution_id AND (recorded_at > NEW.recorded_at OR valid_from >= NEW.valid_to))
BEGIN SELECT RAISE(ABORT, 'registry_attribution_events: out of order, or ends before it starts'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_attribution_events_final BEFORE INSERT ON registry_attribution_events
WHEN EXISTS (SELECT 1 FROM registry_attribution_events WHERE attribution_id = NEW.attribution_id AND status IN ('superseded','withdrawn'))
BEGIN SELECT RAISE(ABORT, 'registry_attribution_events: superseded and withdrawn are final'); END;

-- A replacement is about the same participant at the same level, recorded by
-- then, and itself neither superseded nor withdrawn. So no cycle can form.
CREATE TRIGGER IF NOT EXISTS trg_registry_attribution_events_successor BEFORE INSERT ON registry_attribution_events
WHEN NEW.superseded_by IS NOT NULL AND (
  NOT EXISTS (SELECT 1 FROM registry_attributions o JOIN registry_attributions n
     ON n.network_id = o.network_id AND n.participant_kind = o.participant_kind AND n.participant = o.participant AND n.level = o.level
    WHERE o.attribution_id = NEW.attribution_id AND n.attribution_id = NEW.superseded_by AND n.recorded_at <= NEW.recorded_at)
  OR EXISTS (SELECT 1 FROM registry_attribution_events WHERE attribution_id = NEW.superseded_by AND status IN ('superseded','withdrawn')))
BEGIN SELECT RAISE(ABORT, 'registry_attribution_events: the replacement must be a live record of the same participant and level'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_attribution_events_no_delete BEFORE DELETE ON registry_attribution_events
BEGIN SELECT RAISE(ABORT, 'registry_attribution_events: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_registry_attribution_events_no_update BEFORE UPDATE ON registry_attribution_events
BEGIN SELECT RAISE(ABORT, 'registry_attribution_events: append-only'); END;
