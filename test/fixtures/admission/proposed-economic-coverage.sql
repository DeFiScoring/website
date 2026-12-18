-- Proposed (#747): economic coverage records and their decision log.
-- NOT a migration. No slot is taken; one is requested on #200. Shape only:
-- the resolver in worker/lib/economic-admission.js reads rows of this shape.
CREATE TABLE IF NOT EXISTS economic_coverage (
  id                  TEXT PRIMARY KEY,
  matrix_version      TEXT NOT NULL,                 -- 'admission-matrix/1'
  chain_id            TEXT NOT NULL,                 -- CAIP-2, e.g. eip155:1
  deployment          TEXT NOT NULL,
  implementation_hash TEXT NOT NULL,
  config_hash         TEXT NOT NULL,
  asset               TEXT NOT NULL,                 -- asset or share class
  route               TEXT NOT NULL CHECK (route IN ('borrow','supply','redeem')),
  holder_class        TEXT NOT NULL,
  purpose             TEXT NOT NULL,
  effective_from      TEXT NOT NULL,
  effective_until     TEXT,
  evidence_manifest   TEXT NOT NULL,
  evidence_json       TEXT NOT NULL,                 -- implementation_verified, fee_behavior, reconciled, collected_at, synthetic
  terms_json          TEXT,                          -- collateral_config (lending) or redemption_terms (redeem), kept apart
  exclusions_json     TEXT NOT NULL DEFAULT '[]',
  reviewer            TEXT,
  reviewed_at         TEXT,
  next_review         TEXT,
  reinstates          TEXT REFERENCES economic_coverage(id),
  withdrawn_at        TEXT,
  withdrawn_reason    TEXT,
  created_at          TEXT NOT NULL,
  UNIQUE (chain_id, deployment, implementation_hash, config_hash, asset, route, holder_class, purpose, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_economic_coverage_key
  ON economic_coverage (chain_id, deployment, asset, route, holder_class, purpose, effective_from);

-- Append-only decision log: every admission, suspension, withdrawal and reinstatement.
CREATE TABLE IF NOT EXISTS economic_coverage_decisions (
  id          TEXT PRIMARY KEY,
  coverage_id TEXT NOT NULL REFERENCES economic_coverage(id),
  verdict     TEXT NOT NULL CHECK (verdict IN ('candidate','admitted','suspended','withdrawn','unsupported')),
  reason      TEXT NOT NULL,
  cutoff      TEXT NOT NULL,                         -- when the verdict takes effect (an upgrade's time for a suspension)
  decided_by  TEXT NOT NULL,
  decided_at  TEXT NOT NULL,
  evidence_manifest TEXT
);
CREATE TRIGGER IF NOT EXISTS economic_coverage_decisions_no_update
  BEFORE UPDATE ON economic_coverage_decisions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER IF NOT EXISTS economic_coverage_decisions_no_delete
  BEFORE DELETE ON economic_coverage_decisions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
