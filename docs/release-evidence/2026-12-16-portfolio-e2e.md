# End-to-end acceptance evidence, 2026-12-16: portfolios, reports, usage and connectors (#843)

A dated record of 49 end-to-end acceptance criteria for epic #843 (#844–#873) and
its neighbours (#761, #781, #811, #757), checked against `main` at `580e24bb`
with frozen synthetic fixtures. It says which criteria the code on `main`
meets, which it partly meets, which it does not implement, and which it
contradicts.

- **Run at:** 2026-12-16 UTC by a repository session.
- **Inputs:** three frozen fixtures under `test/fixtures/e2e-acceptance/`. They use synthetic addresses (`0x…01`), users, payers and webhook hosts (`hooks.example.com`), and fixed timestamps.
- **No paid or external service.**
  - Every `fetch` is stubbed: it records the host and refuses.
  - The Workers AI binding is a stub that counts calls.
  - The Stripe webhook is signed locally, with no API key.
  - Storage is the D1 shim (`test/d1.mjs`) with the real migrations.
  - Nothing was deployed, dispatched or written to production.
- **Determinism:** each suite was run twice and its output was byte-identical.

## How to reproduce

```
node test/e2e-portfolios.mjs          # C01–C16
node test/e2e-evidence-reports.mjs    # C17–C26, C41–C44
node test/e2e-usage-connectors.mjs    # C27–C40, C45–C49
```

Each suite prints one line per check:
- `PASS` or `FAIL`.
- `GAP` for a part of a criterion that `main` does not implement. A GAP is neither a pass nor a failure, and is never counted as one.

A `VERDICT` line follows for each criterion:
- **MET:** every check passes and there is no GAP.
- **PARTIAL:** the checks pass but GAPs remain.
- **GAP:** nothing on `main` to test.
- **FAIL:** existing code contradicts the criterion.

`--json` prints the same verdicts as an object. A suite exits 1 only on a FAIL.

## Results on `main` + this branch

| Suite | Checks | GAP lines | Exit |
|---|---|---|---|
| e2e-portfolios | 89/89 | 9 | 0 |
| e2e-evidence-reports | 73/76 | 13 | 1 (C25, C26: fixed by PR #906; with #906 it is 76/76) |
| e2e-usage-connectors | 58/58 | 15 | 0 |

**Verdicts across all 49 criteria:**

| Verdict | Count |
|---|---|
| MET | 15 |
| PARTIAL | 28 |
| GAP | 4 |
| FAIL on `main` | 2 (both pass with #906) |

### Two fixes made here (found by the suites)

1. **#846 AC2, proof of control.** `verifyErc1271Signature` (`worker/lib/auth.js`) judged a proof that names an unsupported chain against Ethereum mainnet state (`CHAINS_BY_CHAINID[chainId] || CHAINS_BY_CHAINID[1]`). #846 says "Never silently default to mainnet". An unsupported chain is now unverified (`false`). C05 checks this.
2. **Alert thresholds.** `ruleConfig` (`worker/lib/alert-state.js`) let the kind's default `trigger` (1.5 for health_factor, 1.1 for liquidation_risk) shadow a stored rule's own `threshold`, which is the key `worker/handlers/alerts.js` stores. A rule set at 1.2 was evaluated at 1.5. The rule's own level now wins. A regression check was added to `test/alert-state.mjs`.

## Per criterion

| # | Criterion | Verdict | Evidence / what is missing |
|---|---|---|---|
| C01 | Membership revisions immutable | PARTIAL | The module is immutable by revision hash (`portfolio-membership.js:97`). No table or route stores revisions; `snapshotAt()` freezes only the top level |
| C02 | Linked/watched/imported keep distinct types | MET | `portfolio-membership.js:89` |
| C03 | Removing one account leaves the others | MET | `portfolio-membership.js:116` |
| C04 | Chooser selection survives mobile reload | PARTIAL | One active wallet survives reload (`assets/js/dashboard.js:32`). No multi-account "add to book" selection and no mobile handoff (#845). `accountsChanged` can replace the saved choice on pages without the account bar |
| C05 | Proof of control for the selected account only | PARTIAL | The proof attaches only to the linked account; one-use nonce; exact signer; the unsupported-chain fallback is fixed here. Not bound to book, chain, purpose or membership generation; no account-kind distinction (#846 AC1–AC4) |
| C06 | Common observation cutoff | MET | `portfolio-cutoff.js:65` |
| C07 | Partial scans not shown as complete | PARTIAL | The sealed view marks partial. Downstream `portfolioLoans()` reports coverage "complete" from a partial view's positions (`loan-health.js:105`). IN PR #907 |
| C08 | Internal transfers not external inflows | MET | `flow-reconcile.js:45` |
| C09 | Multi-hop swap is one economic flow | MET | `flow-reconcile.js:64` |
| C10 | Wallet boundaries kept when aggregating | PARTIAL | Reconciled rows carry no origin or beneficiary account. Membership has no effective time. `manifest_hash` depends on input order |
| C11 | One loan breach visible after consolidation | MET | `loan-health.js:106` |
| C12 | Breach on exact amounts | MET | `loan-health.js:77`. Note: `deficit_usd` is only returned rounded (0.00 shown for an exact 0.0004) |
| C13 | Scenario inputs have valid times and quantities | PARTIAL | Bad values, duplicate legs, bounds and missing `as_of` are refused. `as_of` is only type-checked, later depth times are accepted, negative depth is accepted, and there are no ownership splits (#761 AC1–AC2) |
| C14 | Scenario results independent of order | MET | `scenarios.js:145` |
| C15 | Model comparison on a frozen revision | MET | `model-compare.js:26` |
| C16 | Comparison discloses coverage differences | PARTIAL | `incompatibilities()` does not compare coverage; a complete and a partial view compare as compatible |
| C17 | Chart links to the economic transaction | PARTIAL | Economic row → route → legs with chain:tx:event refs. No chart on `main`; the manifest hash depends on order (#852) |
| C18 | Transaction evidence keeps source and observation time | PARTIAL | The evidence store keeps them; flow-reconcile drops them from legs and rows |
| C19 | News sources keep permitted-use metadata | PARTIAL | Per-channel licence register only. No ingestion or derived-summary purpose, territory, retention, or news register (#853) |
| C20 | Syndicated reports grouped, origins kept | PARTIAL | Pairwise `independent()` only. Unknown lineage counts as independent (`evidence.js:184`), which contradicts #854 |
| C21 | Disputed claims stay disputed until evidence | MET | `evidence.js:349` |
| C22 | News corrections: affected holdings, no overstatement | PARTIAL | Correction cases pick out only the affected holdings. No join from a news claim to holdings (#855) |
| C23 | Alert acknowledgment attributable | PARTIAL | The reviewer incident API attributes acknowledgment correctly, but no route serves it; the member inbox has no acknowledgment (#811) |
| C24 | Alert correction keeps the original event | PARTIAL | Originals are not rewritten. No retraction or replacement event links them (#811) |
| C25 | Retries cannot duplicate sends | **FAIL on main** | The scheduled scanner sends twice on overlapping ticks and sends when the delivery row cannot be written (`cron.js:148`, `:227`). **Fixed in PR #906 (#757)**: 8/8 |
| C26 | Uncertain outcomes reconciled before retry | **FAIL on main** | The scanner records a lost-response send as `failed` (`cron.js:261`). PR #906 keeps it `sending`/`outcome_unknown`: 7/7. Reconcile records no actor or reason |
| C27 | Recurring AI authorization, separate monthly ceiling | GAP | No scheduled-analysis consent or recurring ceiling (#861) |
| C28 | Reservation atomic under concurrency | PARTIAL | 12 concurrent reservations give exactly 5 winners under the cap, and a racy control store over-admits. No Durable Object, and the ledger is not wired into any route (#858 AC3) |
| C29 | Failed runs: no accepted-usage settlement | PARTIAL | All failure states charge 0. No orchestrator produces real failed runs (#863) |
| C30 | Reversals idempotent | MET | `usage-ledger.js:141` |
| C31 | Receipt: payer, model, tokens, price book | PARTIAL | Payer and rate/tariff revisions are there. No model or token counts on journal entries (#857, #860) |
| C32 | Estimate ≤ disclosed hard maximum | PARTIAL | 500 seeded runs never exceed the maximum. There is no estimate or quote object (#860) |
| C33 | Pure data read uses no model tokens | MET | Seven data reads, 0 AI calls |
| C34 | MCP cannot trigger paid fallback | GAP | No MCP server on `main`. It is on S15's branch (no open PR) |
| C35 | Connectors need disclosure and consent | GAP | No connector grants on `main` (#868, #869) |
| C36 | Revocation blocks later reads | PARTIAL | A revoked API key returns 401 `api_key_revoked` on the next read, scoped to its owner. No MCP grant revocation |
| C37 | Strict mode: no unapproved host | PARTIAL | `compilePlan` denies non-Workers-AI destinations. No strict mode: a keyed `/api/wallet-score` sends the address to four upstreams with no switch (#845 AC3, #869) |
| C38 | Local export has a verifiable manifest | PARTIAL | The sealed view's hash recomputes and detects tampering. `/api/account/export` has no manifest or digest (#870) |
| C39 | Import rejects tampered hashes | GAP | No snapshot import or reader (#870) |
| C40 | Offline analysis identifies version and provenance | PARTIAL | The view carries schema, membership version, cutoff and job; the export omits them (#870) |
| C41 | Personal report without hosted AI spend | MET | `report-record.js:8` |
| C42 | Report subtotals reconcile to the frozen revision | PARTIAL | Subtotals reconcile; a report cannot name a membership revision. IN PR #907 |
| C43 | Correction = new revision, old untouched | PARTIAL | Old revision unchanged; no link from the correction back to the original. IN PR #907 |
| C44 | Recipient access separate from personal access | PARTIAL | Owner and reviewer scopes are separate; no expiring recipient grants. IN PR #907 |
| C45 | Rights not inferred from old AI allowances | MET | `tiers.js:89` |
| C46 | Plan changes do not rebill prior usage | MET | `billing.js:261` |
| C47 | Same frozen facts: app and API agree | PARTIAL | `/api/wallet-score` app and keyed API agree on 49 fields. Portfolio facts have no routes (#872) |
| C48 | MCP and offline exports: same permitted fields | PARTIAL | The assistant projection equals the browser projection. No MCP tool or offline packet |
| C49 | Mobile recovery keeps privacy and scope | PARTIAL | The recovery rule, tenant isolation and opaque logs pass. No mobile handoff code (#845) |

## Full acceptance per issue on `main`

No issue in scope has its **full** acceptance list met on `main`, so none was
updated or closed. Unmet items, briefly:

- **#844:** all four items are met by the module. Revisions are not stored or routed.
- **#845:** AC1–AC5 (UI, handoff, strict mode, removal preview, frames).
- **#846:** AC1 (bound challenge, race fixture); AC2, now fixed here for the chain fallback (deployment and implementation checks still open); AC3 (pending requests on withdrawal); AC4; AC5.
- **#847:** AC1 (no authenticated endpoints) and AC4.
- **#848:** all items.
- **#849:** origin/beneficiary and effective-time membership.
- **#850 and #851:** design frames. #851 also lacks the coverage comparison.
- **#852–#855:** see C17–C22.
- **#856:** AC1–AC5.
- **#857:** AC3 and AC4.
- **#858:** AC3.
- **#859:** partial simulations; the ledger is not wired.
- **#860, #861, #863–#870 and #872:** not implemented on `main`. S15 is working on them.
- **#862:** the module passes; there is no quote and no route.
- **#871, #781:** IN PR #907.
- **#811:** see C23–C26.
- **#757:** IN PR #906. Still open with #906: actor and reason on reconcile.
- **#761:** AC1 and AC2 (C13), and AC4 partial.

## Findings outside the 49 criteria

- **The API data quota counter is not atomic** (`worker/lib/tiers.js:165`, `consumeQuota`). It reads `used` and then writes `used = excluded.used`. In a scratch run, 150 concurrent calls against a 100/day limit were all admitted. A conditional `UPDATE … SET used = used + ? WHERE used + ? <= limit` would close it. Not changed here.
- **`/api/score-explanation` is not gated by tier or by `ai.explain.day`** (`worker/handlers/explain.js`). A free-tier session got an inference. This bears on #856 AC2.
- **`flow-reconcile` `manifest_hash` depends on input order** (C10, C17).
