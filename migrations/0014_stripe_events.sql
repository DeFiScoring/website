-- Stripe webhook event ledger: an atomic claim per event id.
--
-- The webhook used to write a "stripe_evt:<id>" marker into siwe_nonces BEFORE
-- applying the event. When applying failed it returned 500, Stripe retried,
-- the retry found the marker and was acked as a duplicate, and the event was
-- never applied, so the user's tier stayed stale. A plain marker cannot tell
-- "done" from "someone is working on it", so a concurrent duplicate was acked
-- too while the first copy could still fail.
--
-- One row per event id, claimed with a single INSERT so only one delivery can
-- hold it. `state` is 'processing' while a delivery owns the claim and 'done'
-- once the event has been applied; a failed attempt deletes its row so the
-- retry can claim it again. `claim_token` identifies the owning delivery, so a
-- delivery whose stale claim was taken over cannot release or complete the
-- newer owner's claim. `claimed_at` lets a claim abandoned by a crashed worker
-- be taken over after a timeout instead of blocking the event forever.
--
-- Additive only: the legacy siwe_nonces markers are left where they are and
-- simply stop being written or read.
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id     TEXT PRIMARY KEY,                  -- Stripe event id, evt_*
  state        TEXT NOT NULL CHECK (state IN ('processing', 'done')),
  claim_token  TEXT NOT NULL,                     -- random per delivery attempt
  claimed_at   INTEGER NOT NULL,                  -- unix ms
  completed_at INTEGER                            -- unix ms, set when state = 'done'
);
