-- 0049 evidence items and their reviews (#184). Slot allocated by session 03 on
-- #200; moved from test/fixtures/evidence-items/, header rewritten and the no_replace triggers added.
-- Exercised by test/evidence.mjs. Additive; references evidence_objects (0032) and adds
-- no source registry (the documentation fields wait on the #200 ruling).
--
-- evidence_items: one row per submitted item, never updated or deleted.
-- evidence_item_reviews: accepted / rejected / resolved decisions, append-only.
-- superseded and link_broken are derived on read (worker/lib/evidence.js).
CREATE TABLE IF NOT EXISTS evidence_items (
  item_id             TEXT PRIMARY KEY CHECK (item_id GLOB 'evi_*' AND length(item_id) = 28),
  subject_type        TEXT NOT NULL,
  subject_id          TEXT NOT NULL,
  dimension           TEXT NOT NULL CHECK (length(dimension) > 0),
  evidence_type       TEXT NOT NULL CHECK (evidence_type IN ('chain_state','chain_index','market_feed','protocol_aggregate','marketplace','issuer_disclosure','curated_research','derived')),
  document_kind       TEXT NOT NULL CHECK (document_kind IN ('attestation','audit','filing','incident_report','dossier','catalog_entry','observation')),
  source_id           TEXT NOT NULL,
  stance              TEXT NOT NULL CHECK (stance IN ('supports','contradicts','context')),
  material            INTEGER CHECK (material IN (0,1)),
  contradicts_item_id TEXT REFERENCES evidence_items(item_id),
  published_at        TEXT NOT NULL,
  retrieved_at        TEXT NOT NULL,
  content_hash        TEXT NOT NULL CHECK (length(content_hash) = 64),
  storage_ref         TEXT NOT NULL REFERENCES evidence_objects(ref),
  reviewer_role       TEXT NOT NULL CHECK (reviewer_role GLOB '[a-z]*' AND reviewer_role NOT GLOB '*[^a-z0-9_]*'),
  summary             TEXT,
  doc_url             TEXT,
  supersedes_id       TEXT REFERENCES evidence_items(item_id),
  recorded_at         TEXT NOT NULL,
  CHECK (storage_ref = 'sha256:' || content_hash),
  CHECK ((stance = 'contradicts') = (material IS NOT NULL)),
  CHECK (stance = 'contradicts' OR contradicts_item_id IS NULL),
  CHECK (retrieved_at >= published_at)
);
CREATE INDEX IF NOT EXISTS evidence_items_by_subject ON evidence_items (subject_type, subject_id, dimension);

CREATE TABLE IF NOT EXISTS evidence_item_reviews (
  review_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id        TEXT NOT NULL REFERENCES evidence_items(item_id),
  decision       TEXT NOT NULL CHECK (decision IN ('accepted','rejected','resolved')),
  reviewer_role  TEXT NOT NULL CHECK (reviewer_role GLOB '[a-z]*' AND reviewer_role NOT GLOB '*[^a-z0-9_]*'),
  reason         TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  at             TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS evidence_items_no_update BEFORE UPDATE ON evidence_items BEGIN SELECT RAISE(ABORT, 'evidence_items: append-only'); END;
CREATE TRIGGER IF NOT EXISTS evidence_items_no_delete BEFORE DELETE ON evidence_items BEGIN SELECT RAISE(ABORT, 'evidence_items: append-only'); END;
CREATE TRIGGER IF NOT EXISTS evidence_item_reviews_no_update BEFORE UPDATE ON evidence_item_reviews BEGIN SELECT RAISE(ABORT, 'evidence_item_reviews: append-only'); END;
CREATE TRIGGER IF NOT EXISTS evidence_item_reviews_no_delete BEFORE DELETE ON evidence_item_reviews BEGIN SELECT RAISE(ABORT, 'evidence_item_reviews: append-only'); END;
-- INSERT OR REPLACE deletes the stored row without firing the delete trigger.
CREATE TRIGGER IF NOT EXISTS evidence_items_no_replace BEFORE INSERT ON evidence_items
WHEN EXISTS (SELECT 1 FROM evidence_items WHERE item_id = NEW.item_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: evidence_items (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS evidence_item_reviews_no_replace BEFORE INSERT ON evidence_item_reviews
WHEN EXISTS (SELECT 1 FROM evidence_item_reviews WHERE review_id = NEW.review_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: evidence_item_reviews (append-only, this row is already recorded)'); END;
