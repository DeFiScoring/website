# Lending deployment and redemption-route admission (#747, evidence G4)

- **Module:** `worker/lib/economic-admission.js` (pure).
- **Tests:** `test/economic-admission.mjs` (suite prints its count).
- **Fixture:** `test/fixtures/admission/packets.json`.
- **Proposed tables:** `test/fixtures/admission/proposed-economic-coverage.sql`. This is not a migration; a slot is requested on #200.
- **Contract:** `1.1.0`. **Matrix:** `admission-matrix/1`.

**Status: fixture only.** The deployment, implementation and configuration ids are fixture labels, not real addresses or hashes. No real Aave V3 position or issuer route is qualified here; the no-go is recorded below. Records whose evidence is `synthetic` resolve with `fixture_only: true` and `usable: false` unless a test passes `allowSynthetic`. A fixture verdict therefore cannot switch on production data.

## Coverage record

A record admits exactly one economic use. It is keyed by:
- `chain_id` (CAIP-2), `deployment`, `implementation_hash`, `config_hash`;
- `asset` (asset or share class), `route` (`borrow`, `supply` or `redeem`);
- `holder_class`, `purpose`.

It also carries:
- `effective_from` and `effective_until`;
- `evidence`: manifest, implementation verified, fee behaviour, reconciled, collected time, synthetic flag;
- `review`: reviewer and time, plus `next_review`;
- `exclusions[]`;
- the use's terms. Lending records hold `collateral_config` (LTV, liquidation threshold and bonus, debt asset, interest mode). Redemption records hold `redemption_terms` (fee, settlement, minimum, queue). The two are never mixed.

## Resolver

`resolve(records, query, { at, upgrades, endpoint, model, allowSynthetic })` returns `{ verdict, reason, record_id, blocked_by, usable, exposure: null, fixture_only, detail? }`.

| Verdict | When |
|---|---|
| `unsupported` | No record matches **every** key field. The reason names the first mismatch: `other_network`, `other_deployment`, `other_version`, `other_configuration`, `other_asset_or_share_class`, `route_not_covered`, `holder_unsupported`, `purpose_not_covered`. Also returned when no record is in force at `at`, and when the use leaves a key field out (`claim_incomplete`, with `detail.missing`). Hex addresses and hashes are compared without regard to letter case. |
| `withdrawn` | The record was withdrawn at or before `at`. The reason is recorded. Of two records with one key and one start, a withdrawn one decides. |
| `suspended` | A material change of the same chain and deployment to another implementation, or to another `config_hash` when the change states one, at or before `at`. A change from before the record took effect counts too, unless a later one came back to what the record covers. `detail.suspended_from` is the time of the change. |
| `suspended`, `upgrade_unresolved` | Such an upgrade whose materiality, chain or deployment is not stated or whose date cannot be read. Only `material: false`, or a date after `at`, leaves the use admitted. |
| `candidate` | Something is missing (`detail.gaps`): evidence manifest, implementation evidence, known fee behaviour, a reconciled packet, a recorded review, a next review date, or the review is overdue. A review or evidence with no readable date, or a date after `at`, counts as missing (`review_date_invalid`, `evidence_date_invalid`), and so does a review from before the evidence (`review_before_evidence`). The route's own terms must be recorded (`terms_missing`) and the other route's must not (`terms_mixed`). Two records with one key and one start (`records_conflict`), or a record with an unreadable effective date (`effective_date_invalid`), admit nothing. A reinstatement also needs evidence collected and a review recorded after the upgrade, or after the withdrawal of an earlier record for the same use. The upgrade history decides that a record is a reinstatement; `reinstates` alone also does, from its own effective start. |
| `admitted` | None of the above. |

`blocked_by` is separate from the verdict:
- `endpoint_unavailable`: the data could not be read, or the caller did not state `endpoint: 'ok'` and an upgrade list (which may be empty); the verdict is unchanged;
- `claim_unsupported`;
- `model_unapproved`: the model is not approved, or no model was stated.

A blocked or non-admitted use is `usable: false`. Its exposure is `null`: never `0`, never "safe", never borrowed from another chain.

Evidence that does not state `synthetic: false` is treated as synthetic. A withdrawal whose date cannot be read withdraws the use.

## Reconciliation

`reconcileLedger` checks, in native units:

`opening + in − out − fees + rounding = closing`

The check is exact. It also requires:
- a receipt reference for every movement, and no receipt used by two movements, in any letter case;
- the unit's stated decimals, no amount finer than them, and no negative balance;
- a direction of `in` or `out` for every movement (anything else is refused, not counted as an outflow);
- known fee behaviour, and every fee a non-negative decimal;
- rounding no finer than the unit's decimals, and no larger than one native unit. A non-zero rounding needs the stated `decimals`.

Before 2026-12-17 (DFS-20261218-S02), a rounding of `5`, a negative fee, a misspelt direction or a reused receipt could make a broken ledger reconcile. `test/evidence-oracles.mjs` pins each of these cases.

`reconcileRedemption` keeps the six stages apart: eligibility, claim, request, entitlement, transfer and settled receipt.
- A request with no settlement receipt is `pending`.
- A missing or negative amount, or a receipt or request with no readable time, is `unreconciled`.
- A settlement receipt with no `ref`, or with a `status` other than `success`, a request for nothing, or one below a stated `minimum`, is `unreconciled`.
- Otherwise: entitlement = request − fee, transfer = entitlement, receipt = transfer, and the receipt must not come before the request.

## Matrix `admission-matrix/1` (fixture)

| Use | Chain | Route | Holder class | Terms | Fixture verdict (2026-12-05) | Exclusions |
|---|---|---|---|---|---|---|
| Lending pool (Aave V3 Core shape), USDC debt against WETH | eip155:1 | borrow | eoa_self_custody | LTV 0.80, LT 0.825, bonus 0.05, variable rate | admitted (fixture only) | isolation mode, e-mode, GHO |
| Tokenised bill share A | eip155:1 | redeem | qualified_purchaser | fee 5, T+1, minimum 100, FIFO queue | admitted (fixture only) | in-kind redemption, non-USD settlement |
| Any other chain, version, holder class, route or share class | — | — | — | — | unsupported | — |

## Decision log (fixture)

| Time (UTC) | Record | Verdict | Reason |
|---|---|---|---|
| 2026-11-02 | cov_borrow_v1 | admitted | reviewed; packet reconciles |
| 2026-11-02 | cov_redeem_v1 | admitted | reviewed; packet reconciles |
| 2026-12-10 12:00 | cov_borrow_v1 | suspended | material upgrade to impl_a2. The redemption route is unaffected, and evidence dated before 12:00 still resolves admitted. |
| 2026-12-13 | cov_borrow_v2 | admitted | reinstated: evidence collected 2026-12-12 06:00, review 2026-12-13 |

The proposed `economic_coverage_decisions` table is append-only: triggers refuse update and delete.

## No-go and retest trigger

**No-go:** a real Ethereum Aave V3 Core position or issuer redemption route cannot be qualified from permitted, Cloudflare-only evidence today. Qualification needs:
- implementation and configuration hashes;
- reserve configuration;
- per-movement receipts read from the chain.

#747 limits evidence to a Cloudflare-only runtime with no external RPC. The owner-operated nodes and hosted RPC contracts that would supply these reads are still `undecided` (`docs/architecture/prerequisites.md`).

**Retest trigger:** an approved Cloudflare-permitted evidence source exists for the deployment (for example, the `owner-operated-nodes` or `hosted-rpc-contract` prerequisite once the owner decides it), together with a qualified reviewer. Until then every real use resolves `unsupported` or `candidate`. Nothing is admitted from fixture evidence.

## Not claimed

No route, no migration, no production data. Real records, reviews and the table's migration slot are follow-ups. Coverage of #153's inclusion policy (`worker/lib/inclusion.js`) and #258's deployment evidence (`worker/lib/deployment-evidence.js`) is unchanged: this module adds the economic-use layer on top of them.
