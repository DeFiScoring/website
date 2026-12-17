-- 0054_enrollment_transitions.sql — an endpoint reaches traffic only through shadow (#214).
-- Slot claimed on #200 (comment 7801785679), authorized by the repository owner.
--
-- Defence in depth for the rule updateEndpoint (worker/lib/provider-registry.js,
-- enrollmentTransition) enforces first. 0017's identity triggers only check the
-- network id and genesis before a traffic state, so a verified endpoint could go
-- from 'registered' or 'verifying' straight to 'canary', skipping the shadow
-- period the activation path requires (docs/architecture/prerequisites.json,
-- gate "shadow").
--
--   canary   may be entered only from shadow (or stay canary, or step back from serving)
--   serving  may be entered only from canary (or stay serving)
--
-- Inserts are not restricted: restoring a D1 export re-inserts rows that are already
-- canary or serving, and must not fail. No library path inserts endpoints.
--
-- Leaving a traffic state (to quarantined, retired, shadow, …) is unchanged, so an
-- emergency removal is never blocked. A quarantined endpoint returns to traffic
-- only by passing shadow again. Additive only: no table change, no data change.
CREATE TRIGGER IF NOT EXISTS trg_provider_endpoints_canary_needs_shadow
BEFORE UPDATE OF enrollment_state ON provider_endpoints
WHEN NEW.enrollment_state = 'canary' AND OLD.enrollment_state NOT IN ('shadow', 'canary', 'serving')
BEGIN
  SELECT RAISE(ABORT, 'enrollment_shadow_required');
END;

CREATE TRIGGER IF NOT EXISTS trg_provider_endpoints_serving_needs_canary
BEFORE UPDATE OF enrollment_state ON provider_endpoints
WHEN NEW.enrollment_state = 'serving' AND OLD.enrollment_state NOT IN ('canary', 'serving')
BEGIN
  SELECT RAISE(ABORT, 'enrollment_canary_required');
END;

