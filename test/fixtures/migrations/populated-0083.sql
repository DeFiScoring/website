-- Rows present before 0086 adds guards to the replica controller's tables. Synthetic.
INSERT INTO ha_routes (chain_id, serving, epoch, preferred, routing, session_seq, version, commit_id, updated_at) VALUES
  ('fixture-ha', 'a2', 7, 'a1', 'enabled', 12, 5, 'hac_fixture', 1767225600);
INSERT INTO ha_drains (chain_id, instance_id, state, reason, requested_at, forced, updated_at) VALUES
  ('fixture-ha', 'a1', 'draining', 'os-update', 1767225600, 0, 1767225600),
  ('fixture-ha', 'b1', 'complete', 'disk-swap', 1767225500, 1, 1767225600);
INSERT INTO ha_drain_events (chain_id, seq, instance_id, state, reason, forced, at) VALUES
  ('fixture-ha', 0, 'b1', 'complete', 'disk-swap', 1, 1767225500);
