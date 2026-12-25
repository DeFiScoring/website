-- Populated-upgrade seed (#179), applied once 0026 has run: one published risk
-- snapshot of one withheld subject and the pointer that made it current, so
-- 0047's triggers and columns are created over existing rows. Uses the model
-- version seeded by populated-0021.sql. Synthetic values only.

INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, predecessor_id, revision_of, revision_reason, coverage_json, failure_json) VALUES
  ('00000000000000000000000000000000000000000000000000000000000000a1', 'fixture-cohort', '2026-01-03T00:00:00.000Z', '2026-01-03T00:05:00.000Z', 'published', '["fixturefamily@1"]',
   '00000000000000000000000000000000000000000000000000000000000000b1', NULL, NULL, NULL, '{"subjects":1,"rated":0,"withheld":1}', NULL);
INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, evaluation_id, version_id, as_of, state, item_json, evidence_json, item_hash) VALUES
  ('00000000000000000000000000000000000000000000000000000000000000a1', 'protocol', 'fixture-protocol', NULL, 'fixturefamily@1', '2026-01-03T00:00:00.000Z', 'withheld',
   '{"reasons":["class_model_not_ready"]}', '[{"rel":"model","href":"fixture://model"}]', '00000000000000000000000000000000000000000000000000000000000000c1');
INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES
  ('fixture-cohort', '00000000000000000000000000000000000000000000000000000000000000a1', '2026-01-03T00:05:00.000Z');
