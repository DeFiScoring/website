# Claim dossier: holder-specific redemption rights (R5, #764)

Module `worker/lib/risk/claim-dossier.js` (`claim-dossier/1`); test `test/risk-claim-dossier.mjs`.

`evaluateDossier(dossier, { cutoff })` joins an existing issuer review to the holder's category history, the register, the attestation, NAV, freeze, permission, the private agreement, payment destination, remedies and data rights. It returns **four separate decisions**:

| Decision | States | Rule |
|---|---|---|
| `backing` | per field: `evidenced` / `unknown` | An asset attestation shows assets only. Seniority needs priority evidence; segregation and net backing need liability evidence. Each unknown is listed with its reviewer and document vintage. |
| `redemption` | `eligible` / `ineligible` / `unverified` / `suspended` | Only a verified holder whose category at the cutoff is eligible may enter direct redemption. The amount is capped by `route_limit`. |
| `secondary_sale` | `separate` | Secondary sale is never part of the redemption decision. |
| `settlement` | `documented` / `unknown` / `suspended` | Needs a payment destination and remedies on file. |
| `recovery` | `supported` / `withheld` / `suspended` | Withheld without both liability and priority evidence. |

Suspension reasons propagate to `report.suspended_reasons`: `stale_nav`, `freeze_applies`, `permission_expired`, `register_conflict`, `private_agreement_unavailable`.

`holderCategoryAt(history, cutoff)` uses only records both effective and recorded by the cutoff, so evaluating an earlier cutoff again never picks up a later reclassification. `data_rights.redistribution` concerns the supporting data only and is independent of rights in the asset.
Synthetic fixtures only; this is no legal opinion.
