-- Populated-upgrade seed (#594), applied once 0021 has run: rows in the job
-- state (0016), registry (0018) and lineage (0020) tables, so every later
-- migration is compared against existing values in them, not only against
-- the 0010/0014-era tables. Synthetic values only.

-- 0016 job state (shapes follow test/fixtures/workerd/populated-0016.sql)
INSERT INTO job_runs (job, trigger, started_at, lease_expires_at, finished_at, outcome, items_attempted, items_succeeded, items_failed) VALUES
  ('rescore', 'cron', 1767225600000, 1767225900000, 1767225650000, 'ok', 2, 2, 0),
  ('alert-scan', 'cron', 1767225600000, 1999999999000, NULL, NULL, 0, 0, 0);
INSERT INTO job_checkpoints (job, partition_key, cursor, as_of, version, updated_at) VALUES
  ('alert-scan', 'chain:1', '{"block":19000000}', 1767225600000, 3, 1767225600000);
INSERT INTO work_items (job, subject_type, subject_id, partition_key, state, due_at, attempts, parked_reason, created_at, updated_at) VALUES
  ('rescore', 'wallet', '0x1111111111111111111111111111111111111111', 'acct:1', 'due', 1767225600000, 0, NULL, 1767225600000, 1767225600000),
  ('rescore', 'wallet', '0x2222222222222222222222222222222222222222', 'acct:1', 'failed_parked', 1767225600000, 5, '5 consecutive failures; last: rate_limited', 1767225600000, 1767225600000);

-- 0018 registry: one issuer, one fungible asset, a current and a closed name
INSERT INTO registry_entities (id, kind, status, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator, evidence_hash) VALUES
  ('ent_01jf00000000000000000000e1', 'issuer', 'active', 1767225600000, 'steward:fixture', 1767225600000, 1767225600000, 'steward:fixture', 'fixture://registry/ent-1', NULL);
INSERT INTO registry_assets (id, asset_kind, status, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator, evidence_hash) VALUES
  ('ast_01jf00000000000000000000a1', 'fungible', 'active', 1767225600000, 'steward:fixture', 1767225600000, 1767225600000, 'steward:fixture',
   'fixture://registry/ast-1', '0000000000000000000000000000000000000000000000000000000000000001');
INSERT INTO registry_names (subject_id, name_kind, value, state, valid_from, valid_to, closed_at, source_ref, observed_at, recorded_at, recorded_by, evidence_locator) VALUES
  ('ast_01jf00000000000000000000a1', 'ticker', 'FXA', 'closed', 1767225600000, 1767312000000, 1767312000000, 'steward:fixture', 1767225600000, 1767225600000, 'steward:fixture', 'fixture://registry/name-1'),
  ('ast_01jf00000000000000000000a1', 'ticker', 'FXB', 'current', 1767312000000, NULL, NULL, 'steward:fixture', 1767312000000, 1767312000000, 'steward:fixture', 'fixture://registry/name-2');

-- 0020 lineage: an ingest attempt and the dead letter it produced
INSERT INTO observation_attempts (attempt_id, batch_digest, result_json) VALUES
  ('att_fixture_1', 'sha256:fixture', '{"accepted":0,"dead_lettered":1}');
INSERT INTO observation_dead_letters (run_id, attempt_id, ingested_at, reason, raw_ref, detail, record_json) VALUES
  ('run_fixture_1', 'att_fixture_1', '2026-01-01T00:00:00.000Z', 'schema', NULL, 'missing metric_key', '{"subject_id":"x"}');

-- 0019 model registry (#82): a family, a version registered as draft and moved
-- to shadow through a model_transitions row, so 0025's recreated edge and
-- change-control triggers are created over existing transitions.
INSERT INTO model_families (family_id, quantity, description, outside_gate, created_at) VALUES
  ('fixturefamily', 'risk_severity', 'populated-upgrade fixture family', 0, '2026-01-01T00:00:00.000Z');
INSERT INTO model_versions (version_id, family_id, version, class_label, subject_types, quantity, params_json, params_hash, code_revision, card_ref, author_role, reviewer_role, created_at) VALUES
  ('fixturefamily@1', 'fixturefamily', '1', '_protocol', '["protocol"]', 'risk_severity', '{"w":1}',
   '0000000000000000000000000000000000000000000000000000000000000002', NULL, NULL, 'model_author', NULL, '2026-01-01T00:00:00.000Z');
INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES
  ('fixturefamily@1', 'draft', 'shadow', 'model_steward', 'fixture: start shadow run', '2026-01-02T00:00:00.000Z');
UPDATE model_versions SET state = 'shadow' WHERE version_id = 'fixturefamily@1';

-- 0015 account identities, so 0076's triggers are created over existing rows
INSERT INTO account_identities (provider, subject, user_id) VALUES
  ('email', 'fixture@example.test', 'usr_free'),
  ('google', 'fixture-subject-1', 'usr_pro');
