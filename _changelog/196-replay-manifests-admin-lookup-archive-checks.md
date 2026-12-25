## Unreleased — Replay-dataset manifests, admin evidence lookup, archive coverage and retention checks (#196, #245)

- `worker/lib/evidence-store.js`: `freezeReplayManifest` / `verifyReplayManifest`. A replay
  dataset is a sorted list of exact `evidence/` refs stored as a content-addressed,
  create-only `replay/` object; freezing refuses missing, tampered, expired or
  non-evidence members, and verification reports a changed member by name.
  Documented in `docs/data-contracts/evidence-store.md` §Replay manifests.
- `worker/handlers/admin/evidence.js`: read-only admin hash lookup (metadata and
  verification state, never bytes), tested directly by `test/admin-evidence.mjs`.
  The route line is an S03 request (#200).
- `test/evidence-runtime.mjs`: preview-vs-production evidence bucket rule, inert
  until the owner adds the `EVIDENCE_BUCKET` binding (#80).
- `test/risk-cohort-packet.mjs` (#245): every observation evidence link on every
  published `risk_snapshot_items` row maps to exactly one archive entry with a
  matching `value_hash`; one dropped delivery is reported missing.
  `scripts/risk-cohort-packet.mjs` exports `runOnce`/`assign`; the packet body is unchanged.
- `test/archive-retention.mjs` (#245): the daily retention cron leaves the
  archive-class tables untouched (old rows seeded), prunes `health_scores` as the
  control, and none of those tables has a wallet, address or user column.
  Provisional until #114 adds the durable archive table.

**Market ingestion needs its evidence store.** Without one, a run used to write
prices and supplies with only a hash of the source body. It now fails as
`evidence_unavailable` before any request, and the market sink refuses the
write. Market ingestion is off, so nothing changes today.
