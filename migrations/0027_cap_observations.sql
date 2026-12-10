-- Price, supply, FX and capitalization observations (#160).
-- Contract: docs/data-contracts/capitalization.md, "Observations".
--
-- Append-only: rows are never updated or deleted (triggers). A restatement is
-- a new row whose `supersedes` names the row it replaces; "superseded" and
-- "restated" are read-time states derived from that link. Money and
-- quantities are TEXT exact decimal/integer strings, never REAL. Times are
-- unix ms UTC. Absence of a row is never read as zero: an affirmative zero is
-- status observed_zero.
--
-- Fully diluted valuation and protocol TVL have their own tables; neither can
-- be written into cap_observations, which accepts only a circulating supply
-- (trigger) and has no column for either.
--
-- Additive only. Rollback: the previous Worker ignores these tables.

CREATE TABLE IF NOT EXISTS price_observations (
  obs_id           TEXT    PRIMARY KEY,
  subject_type     TEXT    NOT NULL,              -- #156
  subject_id       TEXT    NOT NULL,
  observed_at      INTEGER NOT NULL,              -- unix ms UTC: the source's own timestamp
  ingested_at      INTEGER NOT NULL,              -- unix ms UTC: when we wrote it
  clock_skew       INTEGER NOT NULL CHECK (clock_skew = (observed_at > ingested_at)), -- flagged, never swapped
  source_id        TEXT    NOT NULL,              -- source register entry (#161/#195)
  evidence_locator TEXT    NOT NULL,              -- raw evidence (R2 key per #114, URL, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  status           TEXT    NOT NULL CHECK (status IN ('observed','observed_zero','stale','partial','unavailable','insufficient','conflicting')),  -- #119 vocabulary
  reason           TEXT,                          -- machine-readable, required unless observed/observed_zero
  -- supersedes: restatement, a new row naming the one it replaces
  supersedes       TEXT    REFERENCES price_observations(obs_id),
  quote_currency     TEXT    NOT NULL CHECK (length(quote_currency) = 3 AND quote_currency NOT GLOB '*[^A-Z]*'),
  price              TEXT,                        -- exact decimal string, per 1 whole unit
  source_kind        TEXT    NOT NULL CHECK (source_kind IN ('aggregator','venue','issuer_nav','oracle')),
  aggregation_method TEXT,                        -- as stated by the source, if any
  CHECK ((price IS NULL OR (price GLOB '[0-9]*' AND price NOT GLOB '*[^0-9.]*' AND price NOT GLOB '*.*.*' AND price NOT GLOB '*.' AND (price = '0' OR price GLOB '0.*' OR price NOT GLOB '0*')))),
  CHECK ((status IN ('unavailable','insufficient')) = (price IS NULL)),
  CHECK (status <> 'observed_zero' OR price = '0'),
  CHECK (status = 'observed_zero' OR price IS NULL OR price GLOB '*[1-9]*'),
  CHECK (status IN ('observed','observed_zero') OR reason IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS supply_observations (
  obs_id           TEXT    PRIMARY KEY,
  subject_type     TEXT    NOT NULL,              -- #156
  subject_id       TEXT    NOT NULL,
  observed_at      INTEGER NOT NULL,              -- unix ms UTC: the source's own timestamp
  ingested_at      INTEGER NOT NULL,              -- unix ms UTC: when we wrote it
  clock_skew       INTEGER NOT NULL CHECK (clock_skew = (observed_at > ingested_at)), -- flagged, never swapped
  source_id        TEXT    NOT NULL,              -- source register entry (#161/#195)
  evidence_locator TEXT    NOT NULL,              -- raw evidence (R2 key per #114, URL, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  status           TEXT    NOT NULL CHECK (status IN ('observed','observed_zero','stale','partial','unavailable','insufficient','conflicting')),  -- #119 vocabulary
  reason           TEXT,                          -- machine-readable, required unless observed/observed_zero
  -- supersedes: restatement, a new row naming the one it replaces
  supersedes       TEXT    REFERENCES supply_observations(obs_id),
  definition       TEXT    NOT NULL CHECK (definition IN ('circulating','total','max','distributed','represented','nft_eligible')),
  amount_base      TEXT,                          -- integer string in base units
  decimals         INTEGER NOT NULL CHECK (decimals BETWEEN 0 AND 36),
  units            TEXT    NOT NULL CHECK (units IN ('token','nft')),
  attribution      TEXT    NOT NULL CHECK (attribution IN ('issuer_reported','third_party_computed','chain_derived')),
  methodology_ref  TEXT    NOT NULL,
  chain_ref        TEXT,                          -- CAIP-2 chain id when chain-derived
  block_ref        TEXT,                          -- block number/hash when chain-derived
  CHECK (amount_base IS NULL OR (amount_base GLOB '[0-9]*' AND amount_base NOT GLOB '*[^0-9]*' AND (amount_base = '0' OR amount_base NOT GLOB '0*'))),
  CHECK ((status IN ('unavailable','insufficient')) = (amount_base IS NULL)),
  CHECK (status <> 'observed_zero' OR amount_base = '0'),
  CHECK (status = 'observed_zero' OR amount_base IS NULL OR amount_base <> '0'),
  CHECK (attribution <> 'chain_derived' OR (chain_ref IS NOT NULL AND block_ref IS NOT NULL)),
  CHECK (status IN ('observed','observed_zero') OR reason IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS fx_observations (
  obs_id           TEXT    PRIMARY KEY,
  subject_type     TEXT    NOT NULL,              -- #156
  subject_id       TEXT    NOT NULL,
  observed_at      INTEGER NOT NULL,              -- unix ms UTC: the source's own timestamp
  ingested_at      INTEGER NOT NULL,              -- unix ms UTC: when we wrote it
  clock_skew       INTEGER NOT NULL CHECK (clock_skew = (observed_at > ingested_at)), -- flagged, never swapped
  source_id        TEXT    NOT NULL,              -- source register entry (#161/#195)
  evidence_locator TEXT    NOT NULL,              -- raw evidence (R2 key per #114, URL, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  status           TEXT    NOT NULL CHECK (status IN ('observed','observed_zero','stale','partial','unavailable','insufficient','conflicting')),  -- #119 vocabulary
  reason           TEXT,                          -- machine-readable, required unless observed/observed_zero
  -- supersedes: restatement, a new row naming the one it replaces
  supersedes       TEXT    REFERENCES fx_observations(obs_id),
  base             TEXT    NOT NULL CHECK (length(base) = 3 AND base NOT GLOB '*[^A-Z]*'),
  quote            TEXT    NOT NULL CHECK (length(quote) = 3 AND quote NOT GLOB '*[^A-Z]*'),
  rate             TEXT,                          -- 1 base = rate quote
  fx_date          TEXT    NOT NULL CHECK (fx_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  CHECK (subject_type = 'fx_pair' AND subject_id = base || '/' || quote),
  CHECK (base <> quote),
  CHECK ((rate IS NULL OR (rate GLOB '[0-9]*' AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND (rate = '0' OR rate GLOB '0.*' OR rate NOT GLOB '0*')))),
  CHECK ((status IN ('unavailable','insufficient')) = (rate IS NULL)),
  CHECK (status <> 'observed_zero' OR rate = '0'),
  CHECK (status = 'observed_zero' OR rate IS NULL OR rate GLOB '*[1-9]*'),
  CHECK (status IN ('observed','observed_zero') OR reason IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS tvl_observations (
  obs_id           TEXT    PRIMARY KEY,
  subject_type     TEXT    NOT NULL,              -- #156
  subject_id       TEXT    NOT NULL,
  observed_at      INTEGER NOT NULL,              -- unix ms UTC: the source's own timestamp
  ingested_at      INTEGER NOT NULL,              -- unix ms UTC: when we wrote it
  clock_skew       INTEGER NOT NULL CHECK (clock_skew = (observed_at > ingested_at)), -- flagged, never swapped
  source_id        TEXT    NOT NULL,              -- source register entry (#161/#195)
  evidence_locator TEXT    NOT NULL,              -- raw evidence (R2 key per #114, URL, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  status           TEXT    NOT NULL CHECK (status IN ('observed','observed_zero','stale','partial','unavailable','insufficient','conflicting')),  -- #119 vocabulary
  reason           TEXT,                          -- machine-readable, required unless observed/observed_zero
  -- supersedes: restatement, a new row naming the one it replaces
  supersedes       TEXT    REFERENCES tvl_observations(obs_id),
  tvl_usd          TEXT,                          -- protocol TVL in USD; never a market cap
  CHECK (subject_type = 'protocol'),
  CHECK ((tvl_usd IS NULL OR (tvl_usd GLOB '[0-9]*' AND tvl_usd NOT GLOB '*[^0-9.]*' AND tvl_usd NOT GLOB '*.*.*' AND tvl_usd NOT GLOB '*.' AND (tvl_usd = '0' OR tvl_usd GLOB '0.*' OR tvl_usd NOT GLOB '0*')))),
  CHECK ((status IN ('unavailable','insufficient')) = (tvl_usd IS NULL)),
  CHECK (status <> 'observed_zero' OR tvl_usd = '0'),
  CHECK (status = 'observed_zero' OR tvl_usd IS NULL OR tvl_usd GLOB '*[1-9]*'),
  CHECK (status IN ('observed','observed_zero') OR reason IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS cap_observations (
  cap_id             TEXT    PRIMARY KEY,
  subject_type       TEXT    NOT NULL,            -- #156
  subject_id         TEXT    NOT NULL,
  effective_at       INTEGER NOT NULL,            -- unix ms UTC: the date the figure describes
  measure            TEXT    NOT NULL CHECK (measure = 'circulating_market_cap'),
  currency           TEXT    NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  value              TEXT,                        -- published, 6 dp half-even (#163)
  exact              TEXT,                        -- exact product
  sort_key           TEXT,                        -- order-preserving string key (#163)
  price_obs_id       TEXT    REFERENCES price_observations(obs_id),
  supply_obs_id      TEXT    REFERENCES supply_observations(obs_id),
  fx_obs_id          TEXT    REFERENCES fx_observations(obs_id),
  fx_staleness_ms    INTEGER CHECK (fx_staleness_ms IS NULL OR fx_staleness_ms >= 0),
  price_staleness_ms INTEGER CHECK (price_staleness_ms IS NULL OR price_staleness_ms >= 0),
  supply_staleness_ms INTEGER CHECK (supply_staleness_ms IS NULL OR supply_staleness_ms >= 0),
  arithmetic_version TEXT    NOT NULL,
  source_policy_version TEXT,                     -- #161 policy that chose the inputs; NULL only before #161
  status             TEXT    NOT NULL CHECK (status IN ('computed','withheld')),
  exclusion_reason   TEXT    CHECK (exclusion_reason IS NULL OR exclusion_reason IN ('no-price','no-supply','no-fx','price-unusable','supply-unusable','fx-unusable','stale-input','rejected-input','unit-mismatch','missing-fx','not-circulating','not-total-or-max')),
  recorded_at        INTEGER NOT NULL,
  supersedes         TEXT    REFERENCES cap_observations(cap_id),
  CHECK ((value IS NULL OR (value GLOB '[0-9]*' AND value NOT GLOB '*[^0-9.]*' AND value NOT GLOB '*.*.*' AND value NOT GLOB '*.' AND (value = '0' OR value GLOB '0.*' OR value NOT GLOB '0*')))),
  CHECK ((exact IS NULL OR (exact GLOB '[0-9]*' AND exact NOT GLOB '*[^0-9.]*' AND exact NOT GLOB '*.*.*' AND exact NOT GLOB '*.' AND (exact = '0' OR exact GLOB '0.*' OR exact NOT GLOB '0*')))),
  CHECK ((status = 'computed') = (exclusion_reason IS NULL)),
  CHECK (status <> 'computed' OR (value IS NOT NULL AND exact IS NOT NULL AND sort_key IS NOT NULL
         AND price_obs_id IS NOT NULL AND supply_obs_id IS NOT NULL
         AND price_staleness_ms IS NOT NULL AND supply_staleness_ms IS NOT NULL)),
  CHECK (status <> 'withheld' OR (value IS NULL AND exact IS NULL AND sort_key IS NULL))
);

-- Only a circulating supply observation can feed this table.
CREATE TRIGGER IF NOT EXISTS trg_cap_observations_supply_definition
BEFORE INSERT ON cap_observations
WHEN NEW.supply_obs_id IS NOT NULL AND
     (SELECT definition FROM supply_observations WHERE obs_id = NEW.supply_obs_id) NOT IN ('circulating')
BEGIN
  SELECT RAISE(ABORT, 'cap_observations: supply definition must be circulating');
END;

CREATE TABLE IF NOT EXISTS fdv_observations (
  fdv_id             TEXT    PRIMARY KEY,
  subject_type       TEXT    NOT NULL,            -- #156
  subject_id         TEXT    NOT NULL,
  effective_at       INTEGER NOT NULL,            -- unix ms UTC: the date the figure describes
  measure            TEXT    NOT NULL CHECK (measure = 'fully_diluted_valuation'),
  currency           TEXT    NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  value              TEXT,                        -- published, 6 dp half-even (#163)
  exact              TEXT,                        -- exact product
  sort_key           TEXT,                        -- order-preserving string key (#163)
  price_obs_id       TEXT    REFERENCES price_observations(obs_id),
  supply_obs_id      TEXT    REFERENCES supply_observations(obs_id),
  fx_obs_id          TEXT    REFERENCES fx_observations(obs_id),
  fx_staleness_ms    INTEGER CHECK (fx_staleness_ms IS NULL OR fx_staleness_ms >= 0),
  price_staleness_ms INTEGER CHECK (price_staleness_ms IS NULL OR price_staleness_ms >= 0),
  supply_staleness_ms INTEGER CHECK (supply_staleness_ms IS NULL OR supply_staleness_ms >= 0),
  arithmetic_version TEXT    NOT NULL,
  source_policy_version TEXT,                     -- #161 policy that chose the inputs; NULL only before #161
  status             TEXT    NOT NULL CHECK (status IN ('computed','withheld')),
  exclusion_reason   TEXT    CHECK (exclusion_reason IS NULL OR exclusion_reason IN ('no-price','no-supply','no-fx','price-unusable','supply-unusable','fx-unusable','stale-input','rejected-input','unit-mismatch','missing-fx','not-circulating','not-total-or-max')),
  recorded_at        INTEGER NOT NULL,
  supersedes         TEXT    REFERENCES fdv_observations(fdv_id),
  CHECK ((value IS NULL OR (value GLOB '[0-9]*' AND value NOT GLOB '*[^0-9.]*' AND value NOT GLOB '*.*.*' AND value NOT GLOB '*.' AND (value = '0' OR value GLOB '0.*' OR value NOT GLOB '0*')))),
  CHECK ((exact IS NULL OR (exact GLOB '[0-9]*' AND exact NOT GLOB '*[^0-9.]*' AND exact NOT GLOB '*.*.*' AND exact NOT GLOB '*.' AND (exact = '0' OR exact GLOB '0.*' OR exact NOT GLOB '0*')))),
  CHECK ((status = 'computed') = (exclusion_reason IS NULL)),
  CHECK (status <> 'computed' OR (value IS NOT NULL AND exact IS NOT NULL AND sort_key IS NOT NULL
         AND price_obs_id IS NOT NULL AND supply_obs_id IS NOT NULL
         AND price_staleness_ms IS NOT NULL AND supply_staleness_ms IS NOT NULL)),
  CHECK (status <> 'withheld' OR (value IS NULL AND exact IS NULL AND sort_key IS NULL))
);

-- Only a max or total supply observation can feed this table.
CREATE TRIGGER IF NOT EXISTS trg_fdv_observations_supply_definition
BEFORE INSERT ON fdv_observations
WHEN NEW.supply_obs_id IS NOT NULL AND
     (SELECT definition FROM supply_observations WHERE obs_id = NEW.supply_obs_id) NOT IN ('max','total')
BEGIN
  SELECT RAISE(ABORT, 'fdv_observations: supply definition must be max or total');
END;

-- "Latest per subject/source/definition as of T"
CREATE INDEX IF NOT EXISTS idx_price_obs_latest  ON price_observations (subject_type, subject_id, source_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_price_obs_subject ON price_observations (subject_type, subject_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_supply_obs_latest ON supply_observations (subject_type, subject_id, definition, source_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_supply_obs_def    ON supply_observations (subject_type, subject_id, definition, observed_at);
CREATE INDEX IF NOT EXISTS idx_fx_obs_pair       ON fx_observations (base, quote, fx_date, observed_at);
CREATE INDEX IF NOT EXISTS idx_tvl_obs_subject   ON tvl_observations (subject_type, subject_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_cap_obs_subject   ON cap_observations (subject_type, subject_id, effective_at);
CREATE INDEX IF NOT EXISTS idx_fdv_obs_subject   ON fdv_observations (subject_type, subject_id, effective_at);
-- Restatement links ("is this row superseded?")
CREATE INDEX IF NOT EXISTS idx_price_obs_supersedes  ON price_observations (supersedes);
CREATE INDEX IF NOT EXISTS idx_supply_obs_supersedes ON supply_observations (supersedes);
CREATE INDEX IF NOT EXISTS idx_fx_obs_supersedes     ON fx_observations (supersedes);
CREATE INDEX IF NOT EXISTS idx_tvl_obs_supersedes    ON tvl_observations (supersedes);
CREATE INDEX IF NOT EXISTS idx_cap_obs_supersedes    ON cap_observations (supersedes);
CREATE INDEX IF NOT EXISTS idx_fdv_obs_supersedes    ON fdv_observations (supersedes);

CREATE TRIGGER IF NOT EXISTS trg_price_observations_no_update
BEFORE UPDATE ON price_observations
BEGIN
  SELECT RAISE(ABORT, 'price_observations: append-only; restate with a new row');
END;

CREATE TRIGGER IF NOT EXISTS trg_price_observations_no_delete
BEFORE DELETE ON price_observations
BEGIN
  SELECT RAISE(ABORT, 'price_observations: append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_supply_observations_no_update
BEFORE UPDATE ON supply_observations
BEGIN
  SELECT RAISE(ABORT, 'supply_observations: append-only; restate with a new row');
END;

CREATE TRIGGER IF NOT EXISTS trg_supply_observations_no_delete
BEFORE DELETE ON supply_observations
BEGIN
  SELECT RAISE(ABORT, 'supply_observations: append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_fx_observations_no_update
BEFORE UPDATE ON fx_observations
BEGIN
  SELECT RAISE(ABORT, 'fx_observations: append-only; restate with a new row');
END;

CREATE TRIGGER IF NOT EXISTS trg_fx_observations_no_delete
BEFORE DELETE ON fx_observations
BEGIN
  SELECT RAISE(ABORT, 'fx_observations: append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_tvl_observations_no_update
BEFORE UPDATE ON tvl_observations
BEGIN
  SELECT RAISE(ABORT, 'tvl_observations: append-only; restate with a new row');
END;

CREATE TRIGGER IF NOT EXISTS trg_tvl_observations_no_delete
BEFORE DELETE ON tvl_observations
BEGIN
  SELECT RAISE(ABORT, 'tvl_observations: append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_cap_observations_no_update
BEFORE UPDATE ON cap_observations
BEGIN
  SELECT RAISE(ABORT, 'cap_observations: append-only; restate with a new row');
END;

CREATE TRIGGER IF NOT EXISTS trg_cap_observations_no_delete
BEFORE DELETE ON cap_observations
BEGIN
  SELECT RAISE(ABORT, 'cap_observations: append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_fdv_observations_no_update
BEFORE UPDATE ON fdv_observations
BEGIN
  SELECT RAISE(ABORT, 'fdv_observations: append-only; restate with a new row');
END;

CREATE TRIGGER IF NOT EXISTS trg_fdv_observations_no_delete
BEFORE DELETE ON fdv_observations
BEGIN
  SELECT RAISE(ABORT, 'fdv_observations: append-only');
END;
