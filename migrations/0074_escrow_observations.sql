-- Escrow observations (#164): the balance locked on the original chain behind
-- one bridged deployment. Contract: docs/data-contracts/escrow-observations.md.
--
-- A bridged leg is netted only when the locked balance is recorded and equals
-- the minted amount (owner decision, 2026-12-23). A missing row is not zero:
-- an affirmative zero is status observed_zero.
--
-- Append-only: rows are never updated, deleted or replaced (triggers). A
-- restatement is a new row whose `supersedes` names the row it replaces.
-- Quantities are exact integer strings in base units. Times are unix ms UTC.
--
-- Additive only. Rollback: the previous Worker ignores this table. It stays
-- empty until a collector exists; none does.

CREATE TABLE IF NOT EXISTS escrow_observations (
  obs_id                TEXT    PRIMARY KEY,
  bridged_deployment_id TEXT    NOT NULL REFERENCES registry_deployments(id), -- the minted leg
  escrow_deployment_id  TEXT    NOT NULL REFERENCES registry_deployments(id), -- the deployment whose tokens are locked
  escrow_account        TEXT    NOT NULL,         -- CAIP-10 account that holds them
  observed_at           INTEGER NOT NULL,         -- unix ms UTC: the block's own time
  ingested_at           INTEGER NOT NULL,         -- unix ms UTC: when we wrote it
  clock_skew            INTEGER NOT NULL CHECK (clock_skew = (observed_at > ingested_at)), -- flagged, never swapped
  source_id             TEXT    NOT NULL,         -- source register entry (#161/#195)
  evidence_locator      TEXT    NOT NULL,         -- raw evidence (R2 key per #114, URL, tx ref)
  evidence_hash         TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  status                TEXT    NOT NULL CHECK (status IN ('observed','observed_zero','stale','partial','unavailable','insufficient','conflicting')),  -- #119 vocabulary
  reason                TEXT,                     -- machine-readable, required unless observed/observed_zero
  supersedes            TEXT    REFERENCES escrow_observations(obs_id),
  amount_base           TEXT,                     -- integer string in base units
  decimals              INTEGER NOT NULL CHECK (decimals BETWEEN 0 AND 36),
  chain_ref             TEXT    NOT NULL,         -- CAIP-2 chain of the escrow
  block_ref             TEXT    NOT NULL,         -- finalized block the balance was read at
  CHECK (bridged_deployment_id <> escrow_deployment_id),
  CHECK (substr(escrow_account, 1, length(chain_ref) + 1) = chain_ref || ':' AND length(escrow_account) > length(chain_ref) + 1),
  -- One spelling per account: a second one would be added as a second balance.
  CHECK (chain_ref NOT GLOB 'eip155:*' OR escrow_account = lower(escrow_account)),
  CHECK (amount_base IS NULL OR (amount_base GLOB '[0-9]*' AND amount_base NOT GLOB '*[^0-9]*' AND (amount_base = '0' OR amount_base NOT GLOB '0*'))),
  CHECK ((status IN ('unavailable','insufficient')) = (amount_base IS NULL)),
  CHECK (status <> 'observed_zero' OR amount_base = '0'),
  CHECK (status = 'observed_zero' OR amount_base IS NULL OR amount_base <> '0'),
  CHECK (status IN ('observed','observed_zero') OR reason IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_escrow_obs_latest ON escrow_observations (bridged_deployment_id, escrow_account, observed_at);
CREATE INDEX IF NOT EXISTS idx_escrow_obs_supersedes ON escrow_observations (supersedes) WHERE supersedes IS NOT NULL;

-- Both deployments belong to one asset, and the balance is on the escrow's own chain.
CREATE TRIGGER IF NOT EXISTS trg_escrow_observations_deployments
BEFORE INSERT ON escrow_observations
WHEN NOT EXISTS (SELECT 1 FROM registry_deployments b JOIN registry_deployments e ON e.asset_id = b.asset_id
                  WHERE b.id = NEW.bridged_deployment_id AND e.id = NEW.escrow_deployment_id
                    AND e.chain_namespace || ':' || e.chain_reference = NEW.chain_ref)
BEGIN
  SELECT RAISE(ABORT, 'escrow_observations: the escrow must be a deployment of the same asset, on the stated chain');
END;

-- INSERT OR REPLACE does not fire a delete trigger, so it is refused here (#251).
CREATE TRIGGER IF NOT EXISTS trg_escrow_observations_no_replace
BEFORE INSERT ON escrow_observations
WHEN EXISTS (SELECT 1 FROM escrow_observations WHERE obs_id = NEW.obs_id)
BEGIN
  SELECT RAISE(ABORT, 'escrow_observations: append-only; this obs_id is already recorded');
END;

CREATE TRIGGER IF NOT EXISTS trg_escrow_observations_no_update
BEFORE UPDATE ON escrow_observations
BEGIN
  SELECT RAISE(ABORT, 'escrow_observations: append-only; restate with a new row');
END;

CREATE TRIGGER IF NOT EXISTS trg_escrow_observations_no_delete
BEFORE DELETE ON escrow_observations
BEGIN
  SELECT RAISE(ABORT, 'escrow_observations: append-only');
END;
