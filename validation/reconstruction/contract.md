# Review interchange contract v1 (for #803 consumers)

The only document a consumer implementer receives, together with the fixtures in this folder.

- **Envelope.** `{ "schema": "review-interchange", "version": "MAJOR.MINOR", "records": [...] }`. Consumers support major version 1. Any other major version must stop with the result `unsupported_version`. Unknown optional fields in a supported version are preserved under `extra` or listed in `ignored`.
- **Record fields:** `asset` (canonical id), `chain`, `deployment`, `scope` (portfolio scope id), `snapshot`, `block` (integer), `units`, `amount` (exact decimal **string**, or null when not available), `observed_at` (ISO 8601), `method` (method version), `coverage` (`full` / `partial` / `none`), `state` (`available` / `stale` / `partial` / `withheld` / `corrected`), `reason` (string or null), `rights` (`internal` / `redistributable` / `restricted`), `revision` (integer), `record` (id).
- A null, blank or restricted amount is **never** zero.
- **CSV.** One header row with the same field names in any order, RFC 4180 quoting, and an empty cell for null.
- **Notifications** (JSON lines): `{ event, record, revision, kind: "correction" | "withdrawal", at }`.
  - A consumer acknowledges each (record, revision) successor once and ignores duplicates.
  - A revision older than the one it holds is kept as history and never made current.
  - A withdrawal marks the revision withdrawn; the most recent non-withdrawn revision becomes current again.
  - Notifications may arrive repeated and in any order. A consumer applies them in `(at, event)` order, whatever order they were delivered in, so two consumers given the same set reach the same state.
  - A withdrawal is final: a correction for a withdrawn revision, however late it arrives, is kept as history and never made current.
- **Snapshots** (`snapshots.json`). Each case says which inputs are still retained. A consumer classifies it as `full_replay` only when every input is retained, as `reference_only` when the snapshot is retained but a source is missing, and otherwise as `unavailable`.
