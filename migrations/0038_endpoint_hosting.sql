-- 0038_endpoint_hosting.sql — where an endpoint runs (#244 console, S08-027/083).
-- Slot granted on #200 (Session 08, authorized by the repository owner).
--
-- NULL means "not recorded" and is what every existing row gets: the console
-- shows "Hosting not recorded" and never infers a value. An operator records
-- it through updateEndpoint, which versions and attributes the change like any
-- other endpoint field. Additive only: no backfill, no rebuild, no trigger.
--   on_prem       owner node on the owner's premises, behind an outbound connector
--   private_vm    owner node on a private cloud VM, behind an outbound connector
--   external_rpc  a third party's hosted RPC endpoint the Worker calls out to
ALTER TABLE provider_endpoints ADD COLUMN hosting TEXT
  CHECK (hosting IS NULL OR hosting IN ('on_prem', 'private_vm', 'external_rpc'));
