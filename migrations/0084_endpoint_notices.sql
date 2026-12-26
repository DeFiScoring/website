-- 0084: delivery state of operator notices for the automatic endpoint guard (#214).
--
-- endpoint_events (0035) is the outbox: one row per automatic quarantine. This
-- table holds what happened to its notice, so that it is sent once. A send
-- whose outcome is not known stays recorded as such and is not repeated.
-- No recipient, message text or provider error is stored.
-- Contract: docs/data-contracts/endpoint-enrollment.md, "Operator notices".

CREATE TABLE IF NOT EXISTS endpoint_notices (
  event_id     TEXT PRIMARY KEY,
  status       TEXT NOT NULL CHECK (status IN ('queued','sending','sent','retry_scheduled','failed')),
  reason       TEXT CHECK (reason IS NULL OR reason IN ('send_error','max_attempts','outcome_unknown')),
  attempt      INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  claimed_at   INTEGER,
  next_at      INTEGER,
  delivered_at INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  CHECK ((status = 'sent') = (delivered_at IS NOT NULL)),
  CHECK (status <> 'sending' OR claimed_at IS NOT NULL),
  CHECK (status <> 'retry_scheduled' OR next_at IS NOT NULL),
  CHECK (status <> 'failed' OR reason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_endpoint_notices_status ON endpoint_notices (status, next_at);

-- 'sent' and 'failed' are final: nothing reopens them, so nothing sends twice.
CREATE TRIGGER IF NOT EXISTS trg_endpoint_notices_final BEFORE UPDATE ON endpoint_notices
WHEN OLD.status IN ('sent','failed') OR NEW.event_id <> OLD.event_id
BEGIN
  SELECT RAISE(ABORT, 'endpoint_notice_final');
END;
CREATE TRIGGER IF NOT EXISTS trg_endpoint_notices_no_replace BEFORE INSERT ON endpoint_notices
WHEN EXISTS (SELECT 1 FROM endpoint_notices WHERE event_id = NEW.event_id)
BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER IF NOT EXISTS trg_endpoint_notices_no_delete BEFORE DELETE ON endpoint_notices
BEGIN
  SELECT RAISE(ABORT, 'endpoint_notice_append_only');
END;
