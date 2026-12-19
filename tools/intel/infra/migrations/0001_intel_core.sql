-- tools/intel/infra/migrations/0001_intel_core.sql  (INT-019, #1087)
-- Separate D1 database for the internal Local AI Engineering Intelligence
-- system. It is NOT the production HEALTH_DB: these files are never applied
-- by the site's `migrations/` pipeline and their numbering is independent.
--
-- 0001: artifacts (content-addressed bytes), provenance (who/where they came
-- from) and evidence (artifacts staged for, or admitted to, knowledge).
-- Table prefix ei_ (engineering intelligence): production migrations/ already
-- has unrelated market-intel tables named intel_* (0004_market_intel.sql).
-- Conventions: unix ms UTC integers; lowercase hex SHA-256 digests; admitted
-- and provenance rows are immutable (triggers); nothing is ever deleted.

CREATE TABLE IF NOT EXISTS ei_schema_versions (
  version      INTEGER PRIMARY KEY CHECK (version >= 1),
  name         TEXT    NOT NULL UNIQUE,
  applied_note TEXT    NOT NULL
);

-- One row per distinct byte sequence. digest = SHA-256 of the bytes, which is
-- also the R2 object key's tail (#1088). bucket names the private bucket that
-- holds it; the same digest may exist in quarantine and later in evidence.
CREATE TABLE IF NOT EXISTS ei_artifacts (
  digest        TEXT    NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  bucket        TEXT    NOT NULL CHECK (bucket IN ('quarantine', 'evidence', 'releases')),
  object_key    TEXT    NOT NULL CHECK (object_key = 'sha256/' || digest),
  size_bytes    INTEGER NOT NULL CHECK (size_bytes >= 0),
  media_type    TEXT    NOT NULL CHECK (length(media_type) BETWEEN 1 AND 128),
  schema_id     TEXT    CHECK (schema_id IS NULL OR length(schema_id) BETWEEN 1 AND 128), -- INT-007 record schema, e.g. "ci-run/1"
  stored_at     INTEGER NOT NULL,
  PRIMARY KEY (bucket, digest)
);
CREATE INDEX IF NOT EXISTS idx_ei_artifacts_digest ON ei_artifacts (digest);

CREATE TRIGGER IF NOT EXISTS trg_ei_artifacts_no_update BEFORE UPDATE ON ei_artifacts
BEGIN SELECT RAISE(ABORT, 'ei_artifacts is immutable: same digest, same bytes'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_artifacts_no_delete BEFORE DELETE ON ei_artifacts
BEGIN SELECT RAISE(ABORT, 'ei_artifacts rows are never deleted (reconciliation reports, it does not remove)'); END;

-- Where an artifact came from. Fields follow the INT-016 (#1084) provenance
-- manifest. One artifact can arrive from several runs; one run attempt names
-- an artifact once.
CREATE TABLE IF NOT EXISTS ei_provenance (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket             TEXT    NOT NULL,
  artifact_digest    TEXT    NOT NULL,
  repository         TEXT    NOT NULL CHECK (repository GLOB '?*/?*' AND repository NOT GLOB '* *'),
  commit_sha         TEXT    NOT NULL CHECK (length(commit_sha) = 40 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
  workflow_run_id    INTEGER NOT NULL CHECK (workflow_run_id > 0),
  run_attempt        INTEGER NOT NULL CHECK (run_attempt >= 1),
  artifact_name      TEXT    NOT NULL CHECK (length(artifact_name) BETWEEN 1 AND 256),
  collector_identity TEXT    NOT NULL CHECK (length(collector_identity) BETWEEN 1 AND 128), -- the submitting collector (key id), INT-004 role "collector"
  received_at        INTEGER NOT NULL,
  FOREIGN KEY (bucket, artifact_digest) REFERENCES ei_artifacts (bucket, digest),
  UNIQUE (repository, workflow_run_id, run_attempt, artifact_name)
);
CREATE INDEX IF NOT EXISTS idx_ei_provenance_artifact ON ei_provenance (artifact_digest);
CREATE INDEX IF NOT EXISTS idx_ei_provenance_commit   ON ei_provenance (repository, commit_sha);

CREATE TRIGGER IF NOT EXISTS trg_ei_provenance_no_update BEFORE UPDATE ON ei_provenance
BEGIN SELECT RAISE(ABORT, 'ei_provenance is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_provenance_no_delete BEFORE DELETE ON ei_provenance
BEGIN SELECT RAISE(ABORT, 'ei_provenance is append-only'); END;

-- Evidence: an artifact in the evidence bucket, staged for review and then
-- admitted or rejected exactly once. Admitted evidence never changes.
CREATE TABLE IF NOT EXISTS ei_evidence (
  id              TEXT    PRIMARY KEY CHECK (id GLOB 'evd_*' AND length(id) BETWEEN 8 AND 64),
  bucket          TEXT    NOT NULL DEFAULT 'evidence' CHECK (bucket = 'evidence'),
  artifact_digest TEXT    NOT NULL,
  provenance_id   INTEGER NOT NULL REFERENCES ei_provenance (id),
  kind            TEXT    NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
  state           TEXT    NOT NULL DEFAULT 'staged' CHECK (state IN ('staged', 'admitted', 'rejected')),
  staged_at       INTEGER NOT NULL,
  decided_at      INTEGER,
  CHECK ((state = 'staged') = (decided_at IS NULL)),
  FOREIGN KEY (bucket, artifact_digest) REFERENCES ei_artifacts (bucket, digest),
  UNIQUE (artifact_digest, kind)
);
CREATE INDEX IF NOT EXISTS idx_ei_evidence_state ON ei_evidence (state, staged_at);

-- Only staged → admitted | rejected, once; identity columns never change.
CREATE TRIGGER IF NOT EXISTS trg_ei_evidence_transition BEFORE UPDATE ON ei_evidence
WHEN OLD.state <> 'staged' OR NEW.state = 'staged'
  OR NEW.id <> OLD.id OR NEW.artifact_digest <> OLD.artifact_digest OR NEW.provenance_id <> OLD.provenance_id
  OR NEW.kind <> OLD.kind OR NEW.staged_at <> OLD.staged_at OR NEW.bucket <> OLD.bucket
BEGIN SELECT RAISE(ABORT, 'ei_evidence: only staged -> admitted|rejected, once; admitted evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_evidence_no_delete BEFORE DELETE ON ei_evidence
BEGIN SELECT RAISE(ABORT, 'ei_evidence rows are never deleted'); END;

INSERT INTO ei_schema_versions (version, name, applied_note) VALUES (1, '0001_intel_core', 'artifacts, provenance, evidence');
