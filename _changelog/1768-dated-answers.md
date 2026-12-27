## Unreleased — What was recorded later no longer reaches a dated answer (#1768, #149, #153, #157, #166)

- A read pinned to a date and a knowledge time now shows only what was on record
  then. Before, a later migration changed a deployment's status and end date in it,
  and a later withdrawal removed the deployment and its chain, in the asset record,
  in `resolve` and in the chains of a published ranking.
- `known_at` alone no longer shows an inclusion decision made after it.
- A steward's inclusion override that has run out no longer counts. The asset is
  pending until the policy has been applied again; it was still ranked before.
- Renewing an override with a new expiry, reason or steward is stored. It was
  silently ignored.
