-- Proposed migration (#588, #587): database guards for derived cap and FDV rows.
-- Not in migrations/: it moves there unchanged once #200 allocates a slot.
-- The helpers in worker/lib/observations.js already refuse these rows; the
-- triggers cover rows inserted with SQL outside them. Additive: new triggers
-- only, no table change, existing rows untouched.
--
-- Deliberately not included: a trigger comparing recorded_at with the
-- database clock. It would refuse every fixture that simulates time through
-- the helpers, and the D1 clock is not injectable. That is an owner decision
-- (see docs/handoffs/2026-12-14/S07.md).

-- Same subject: a price or supply input belongs to the derived row's subject.
CREATE TRIGGER IF NOT EXISTS trg_cap_observations_input_subject
BEFORE INSERT ON cap_observations
WHEN EXISTS (SELECT 1 FROM price_observations p WHERE p.obs_id = NEW.price_obs_id
               AND (p.subject_type <> NEW.subject_type OR p.subject_id <> NEW.subject_id))
  OR EXISTS (SELECT 1 FROM supply_observations s WHERE s.obs_id = NEW.supply_obs_id
               AND (s.subject_type <> NEW.subject_type OR s.subject_id <> NEW.subject_id))
BEGIN
  SELECT RAISE(ABORT, 'cap_observations: price and supply inputs must belong to the row subject');
END;

CREATE TRIGGER IF NOT EXISTS trg_fdv_observations_input_subject
BEFORE INSERT ON fdv_observations
WHEN EXISTS (SELECT 1 FROM price_observations p WHERE p.obs_id = NEW.price_obs_id
               AND (p.subject_type <> NEW.subject_type OR p.subject_id <> NEW.subject_id))
  OR EXISTS (SELECT 1 FROM supply_observations s WHERE s.obs_id = NEW.supply_obs_id
               AND (s.subject_type <> NEW.subject_type OR s.subject_id <> NEW.subject_id))
BEGIN
  SELECT RAISE(ABORT, 'fdv_observations: price and supply inputs must belong to the row subject');
END;

-- Known when recorded: every input was ingested by the row's recorded_at.
CREATE TRIGGER IF NOT EXISTS trg_cap_observations_input_ingested
BEFORE INSERT ON cap_observations
WHEN EXISTS (SELECT 1 FROM price_observations p WHERE p.obs_id = NEW.price_obs_id AND p.ingested_at > NEW.recorded_at)
  OR EXISTS (SELECT 1 FROM supply_observations s WHERE s.obs_id = NEW.supply_obs_id AND s.ingested_at > NEW.recorded_at)
  OR EXISTS (SELECT 1 FROM fx_observations f WHERE f.obs_id = NEW.fx_obs_id AND f.ingested_at > NEW.recorded_at)
BEGIN
  SELECT RAISE(ABORT, 'cap_observations: an input was ingested after recorded_at');
END;

CREATE TRIGGER IF NOT EXISTS trg_fdv_observations_input_ingested
BEFORE INSERT ON fdv_observations
WHEN EXISTS (SELECT 1 FROM price_observations p WHERE p.obs_id = NEW.price_obs_id AND p.ingested_at > NEW.recorded_at)
  OR EXISTS (SELECT 1 FROM supply_observations s WHERE s.obs_id = NEW.supply_obs_id AND s.ingested_at > NEW.recorded_at)
  OR EXISTS (SELECT 1 FROM fx_observations f WHERE f.obs_id = NEW.fx_obs_id AND f.ingested_at > NEW.recorded_at)
BEGIN
  SELECT RAISE(ABORT, 'fdv_observations: an input was ingested after recorded_at');
END;
