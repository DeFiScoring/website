## Unreleased — Field permissions from report preview to source exit, and a governance verification record (#744)

- `worker/lib/field-permissions.js`: one evaluator for preview, generation,
  download, regeneration and delivery. It returns allow, redact, withhold or
  deny with a reason code, policy version and replay class. Policy records
  narrow licences in the #195 source register; they do not form a second
  registry. Plan entitlement, tenant authorization and data rights stay
  separate checks.
- Recipient outputs carry no forbidden raw value. A permitted derivative or a
  revised subtotal (with its coverage stated) takes its place, and a
  mandatory attribution follows the field into every format. Recipient
  mismatch or revocation between enqueue and render leaves no download.
  Source exit reconciles each artifact to full-input, derivative-only,
  evidence-only or unavailable replay.
- Fixture-only. Synthetic policies are never in force in production mode,
  and every real register licence is listed as pending owner review.
  Proposed table: `test/fixtures/field-permissions/proposed-field-policies.sql`
  (no migration). Frames: `prototype/744/permissions-step.html`.
- `docs/verification/2026-12-16-governance.md` and
  `scripts/verification/governance-probes.mjs`: independent verification of
  #236–#244, #255 and #745–#752 at their current heads.
