-- 0064: saved views (#233).
-- Slot claimed by DFS-20261222-S08 on #200 (issuecomment-7968849520), first
-- free after 0063.
--
-- A saved view is a named set of screen parameters, live or pinned to a
-- snapshot. The screen URL stays the source of truth. A row holds parameters
-- and a name only: no result rows, ratings or balances.
-- Contract: docs/data-contracts/saved-views.md.
--
-- Additive only. Account deletion removes the rows through the users(id)
-- cascade; worker/lib/account-delete.js and account-export.js list the table
-- explicitly as well. Rollback: leave SAVED_VIEWS_API_ENABLED unset.

CREATE TABLE IF NOT EXISTS saved_views (
  id                     TEXT PRIMARY KEY,             -- vw_<26 base32>
  user_id                TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind                   TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 40),
  name                   TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  -- Canonical parameters of assets/js/view-state.js, without the pin.
  params_json            TEXT NOT NULL CHECK (json_valid(params_json) AND length(params_json) <= 4096),
  params_schema_version  INTEGER NOT NULL CHECK (params_schema_version >= 1),
  pin_mode               TEXT NOT NULL CHECK (pin_mode IN ('live', 'pinned')),
  pinned_as_of           TEXT CHECK (pinned_as_of IS NULL OR pinned_as_of GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  pinned_snapshot_id     TEXT,                         -- the snapshot that date named when the view was saved
  is_default             INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  last_opened_at         INTEGER,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  UNIQUE (user_id, kind, name),
  -- A live view carries no pin; a pinned view names its date and its snapshot.
  CHECK ((pin_mode = 'pinned') = (pinned_snapshot_id IS NOT NULL)),
  CHECK ((pin_mode = 'pinned') = (pinned_as_of IS NOT NULL))
);
-- At most one default per screen.
CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_views_default ON saved_views (user_id, kind) WHERE is_default = 1;
