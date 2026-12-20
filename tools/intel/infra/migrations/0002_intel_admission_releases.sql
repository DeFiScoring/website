-- tools/intel/infra/migrations/0002_intel_admission_releases.sql  (INT-019, #1087)
-- Candidates (proposed knowledge), their evidence, independent admission
-- decisions, and versioned releases built only from admitted candidates.
-- Admission semantics follow INT-025 (#1093) / INT-026 (#1094) when those
-- land; the database enforces the invariants those issues rely on:
-- append-only decisions, proposer != reviewer, release members admitted.

CREATE TABLE IF NOT EXISTS ei_candidates (
  id              TEXT    PRIMARY KEY CHECK (id GLOB 'cnd_*' AND length(id) BETWEEN 8 AND 64),
  kind            TEXT    NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
  content_bucket  TEXT    NOT NULL DEFAULT 'evidence' CHECK (content_bucket = 'evidence'),
  content_digest  TEXT    NOT NULL,
  proposer_role   TEXT    NOT NULL CHECK (proposer_role = 'processor'),
  proposer_id     TEXT    NOT NULL CHECK (length(proposer_id) BETWEEN 1 AND 128),
  proposed_at     INTEGER NOT NULL,
  FOREIGN KEY (content_bucket, content_digest) REFERENCES ei_artifacts (bucket, digest),
  UNIQUE (kind, content_digest)
);
CREATE TRIGGER IF NOT EXISTS trg_ei_candidates_no_update BEFORE UPDATE ON ei_candidates
BEGIN SELECT RAISE(ABORT, 'ei_candidates is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_candidates_no_delete BEFORE DELETE ON ei_candidates
BEGIN SELECT RAISE(ABORT, 'ei_candidates is append-only'); END;

CREATE TABLE IF NOT EXISTS ei_candidate_evidence (
  candidate_id TEXT NOT NULL REFERENCES ei_candidates (id),
  evidence_id  TEXT NOT NULL REFERENCES ei_evidence (id),
  PRIMARY KEY (candidate_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_ei_candidate_evidence_evidence ON ei_candidate_evidence (evidence_id);
-- A candidate may cite only admitted evidence.
CREATE TRIGGER IF NOT EXISTS trg_ei_candidate_evidence_admitted BEFORE INSERT ON ei_candidate_evidence
WHEN (SELECT state FROM ei_evidence WHERE id = NEW.evidence_id) IS NOT 'admitted'
BEGIN SELECT RAISE(ABORT, 'a candidate may cite only admitted evidence'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_candidate_evidence_no_update BEFORE UPDATE ON ei_candidate_evidence
BEGIN SELECT RAISE(ABORT, 'ei_candidate_evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_candidate_evidence_no_delete BEFORE DELETE ON ei_candidate_evidence
BEGIN SELECT RAISE(ABORT, 'ei_candidate_evidence is append-only'); END;

-- Append-only decision log. The current decision for a candidate is its row
-- with the highest seq; a revocation is a later row, never an edit.
CREATE TABLE IF NOT EXISTS ei_admission_decisions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id   TEXT    NOT NULL REFERENCES ei_candidates (id),
  seq            INTEGER NOT NULL CHECK (seq >= 1),
  decision       TEXT    NOT NULL CHECK (decision IN ('admitted', 'rejected', 'revoked')),
  reviewer_role  TEXT    NOT NULL CHECK (reviewer_role = 'reviewer'),
  reviewer_id    TEXT    NOT NULL CHECK (length(reviewer_id) BETWEEN 1 AND 128),
  reason         TEXT    NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  decided_at     INTEGER NOT NULL,
  UNIQUE (candidate_id, seq)
);
-- Separation of duties: the reviewer is never the proposer.
CREATE TRIGGER IF NOT EXISTS trg_ei_decisions_separation BEFORE INSERT ON ei_admission_decisions
WHEN NEW.reviewer_id = (SELECT proposer_id FROM ei_candidates WHERE id = NEW.candidate_id)
BEGIN SELECT RAISE(ABORT, 'separation of duties: the reviewer cannot be the proposer'); END;
-- seq is contiguous; revoked only follows admitted.
CREATE TRIGGER IF NOT EXISTS trg_ei_decisions_sequence BEFORE INSERT ON ei_admission_decisions
WHEN NEW.seq <> COALESCE((SELECT MAX(seq) FROM ei_admission_decisions WHERE candidate_id = NEW.candidate_id), 0) + 1
  OR (NEW.decision = 'revoked' AND (SELECT decision FROM ei_admission_decisions
        WHERE candidate_id = NEW.candidate_id ORDER BY seq DESC LIMIT 1) IS NOT 'admitted')
BEGIN SELECT RAISE(ABORT, 'admission decisions: seq must be contiguous; revoked only follows admitted'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_decisions_no_update BEFORE UPDATE ON ei_admission_decisions
BEGIN SELECT RAISE(ABORT, 'ei_admission_decisions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_decisions_no_delete BEFORE DELETE ON ei_admission_decisions
BEGIN SELECT RAISE(ABORT, 'ei_admission_decisions is append-only'); END;

-- Releases: a versioned, signed manifest (bytes in the releases bucket).
CREATE TABLE IF NOT EXISTS ei_releases (
  id               TEXT    PRIMARY KEY CHECK (id GLOB 'rel_*' AND length(id) BETWEEN 8 AND 64),
  version          INTEGER NOT NULL UNIQUE CHECK (version >= 1),
  manifest_bucket  TEXT    NOT NULL DEFAULT 'releases' CHECK (manifest_bucket = 'releases'),
  manifest_digest  TEXT    NOT NULL UNIQUE,
  signer_role      TEXT    NOT NULL CHECK (signer_role = 'release'),
  signer_key_id    TEXT    NOT NULL CHECK (length(signer_key_id) BETWEEN 1 AND 128),
  created_at       INTEGER NOT NULL,
  FOREIGN KEY (manifest_bucket, manifest_digest) REFERENCES ei_artifacts (bucket, digest)
);
CREATE TRIGGER IF NOT EXISTS trg_ei_releases_no_update BEFORE UPDATE ON ei_releases
BEGIN SELECT RAISE(ABORT, 'ei_releases is immutable; a new release supersedes'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_releases_no_delete BEFORE DELETE ON ei_releases
BEGIN SELECT RAISE(ABORT, 'ei_releases is immutable'); END;

CREATE TABLE IF NOT EXISTS ei_release_members (
  release_id   TEXT    NOT NULL REFERENCES ei_releases (id),
  candidate_id TEXT    NOT NULL REFERENCES ei_candidates (id),
  decision_id  INTEGER NOT NULL REFERENCES ei_admission_decisions (id),
  PRIMARY KEY (release_id, candidate_id)
);
CREATE INDEX IF NOT EXISTS idx_ei_release_members_candidate ON ei_release_members (candidate_id);
-- A member must cite the candidate's CURRENT decision, and it must be admitted.
CREATE TRIGGER IF NOT EXISTS trg_ei_release_members_admitted BEFORE INSERT ON ei_release_members
WHEN (SELECT id FROM ei_admission_decisions WHERE candidate_id = NEW.candidate_id ORDER BY seq DESC LIMIT 1) IS NOT NEW.decision_id
  OR (SELECT decision FROM ei_admission_decisions WHERE id = NEW.decision_id) IS NOT 'admitted'
BEGIN SELECT RAISE(ABORT, 'a release member must cite the candidate''s current decision, and it must be admitted'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_release_members_no_update BEFORE UPDATE ON ei_release_members
BEGIN SELECT RAISE(ABORT, 'ei_release_members is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_release_members_no_delete BEFORE DELETE ON ei_release_members
BEGIN SELECT RAISE(ABORT, 'ei_release_members is immutable'); END;

INSERT INTO ei_schema_versions (version, name, applied_note) VALUES (2, '0002_intel_admission_releases', 'candidates, admission decisions, releases');
