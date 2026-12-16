# 10. Owner decision register

Every owner-only item in this pack, in one table. **No decision is made here.** "Safe options" are the choices that need no spend, contact, activation or irreversible change. Other options exist, and the owner may choose them; the packet named in each row has them. "Next action" is the single concrete step that moves the item forward.

State as of 2026-12-16 00:45Z, `main` `580e24b`. Since the owner's instruction at about 00:40Z, the session changes no external system. The one earlier change it made with owner approval is in row R04.

## Production publishing and branch protection (#78, #548, #549, #583, #134)

| ID | Decision needed | Evidence available | Safe options | Exact next action |
|---|---|---|---|---|
| R01 | What production serves now | Active version `7fa2e703…` (Workers Builds `580e24b`, unstamped) since 00:37:21Z; last verified version `f99a8a89…` (`cabd152`). Packet 02 §2.0b–2.0c | (a) leave it until the next Actions release; (b) roll back to `f99a8a89…` | `main` `580e24b` also fails `claims` (257/259 suites), so no Actions release will happen until the register row in PR #898 (or an equivalent fix) merges. Decide whether to merge #898 or split the row into its own PR; then record the next release's end state on #548 |
| R02 | Branch previews from Workers Builds (upload-only, production bindings) | Trigger "Deploy non-production branches" unchanged; 2.0b | (a) keep, with the reason recorded; (b) turn off | Record the choice on #548 (acceptance item on previews) |
| R03 | Deploy-token rotation into the `production` environment only | `deploy.yml` reads the secret in `production`; repository-level copy unconfirmed (API refused) | (a) rotate now; (b) rotate after R01 settles | Settings → Secrets → check whether a repository-level `CLOUDFLARE_API_TOKEN` exists; post yes/no on #548 |
| R04 | Keep or undo the change made 00:36:53Z (`main` trigger deploy command → `npx wrangler versions upload`) | Before/after values, the race that followed, undo path: 2.0c | (a) keep; (b) undo (restores two publishers) | Post "keep" or "undo" on #548, with the date |
| R05 | GitHub Pages legacy: unused or fallback | `github-pages` deployment on every push (latest seen for `cabd152`) | (a) unused: set the source to None after a DNS check; (b) fallback, with a named rollback owner | Settings → Pages: read the custom domain field; post on #583 |
| R06 | `main` ruleset: approvals (0/1), bypass list, up-to-date vs merge queue, required checks | `protected: false`, rulesets `[]`; candidate checks and caveats in 2.C | (a) up-to-date + 2 `tests.yml` checks + 0 approvals; (b) the same with 1 approval | Create the rehearsal ruleset on a throwaway branch (2.C C1); paste both run links on #549 |
| R07 | `production` environment: required reviewers; branch policy `main`-only; fork secrets | `deploy.yml` guards; settings unreadable here; 2.D | (a) no reviewers, `main`-only; (b) reviewers on | Settings → Environments → `production`: read and post the branch policy on #78 |

## Revision, D1 and smoke (#126, #550, #552)

| ID | Decision needed | Evidence available | Safe options | Exact next action |
|---|---|---|---|---|
| R08 | #550 evidence source and maximum age | Gate and patch ready (#550 comment 2026-12-14; PR #687, conflicted) | (a) committed reviewed manifest, no credential in CI; (b) read-only D1 token | Post the choice and maximum age on #550 |
| R09 | Run the production migration | 13 Dec export: 18 pending, rehearsal clean; `0039`–`0042` added since; every release `unattested` (packet 03 §3.4) | (a) back up, then `migrate:remote`; (b) defer, keeping new features dark | Run the read-only ledger query in 3.7 from the dashboard; post the count and last name on #550 |
| R10 | Independent production read (#126) | Only deploy-job reads exist (3.3) | (a) owner reads `/health` and `/release.json` from their machine; (b) allow the host for this session | `curl -s https://defiscoring.com/health` and `/release.json`; post the two SHAs and the time on #126 |
| R11 | #552 closure (maintainer, not owner-only) | `verify-pages` 82/82; mapping in 3.6b | (a) confirm 3 rows, then close; (b) rebase #685 | Check the 3 "Check" rows in 3.6b |

## Sources, licences and admission (#195, #785–#788)

| ID | Decision needed | Evidence available | Safe options | Exact next action |
|---|---|---|---|---|
| R12 | Read provider terms (R5–R11) | Draft register, 10 upstreams `under_review`, terms "not read" (packet 04 §4.1) | (a) read and date each page; (b) defer, withholding unlicensed fields | Open the CoinGecko API terms page; quote the redistribution clause into the private worksheet |
| R13 | Select or defer sources; supply source | Same | (a) "defer; M1 publishes only fields permitted today"; (b) select after R12 | Record the choice with a date in `decision_ref` (on #195) |
| R14 | Sign the 25 network decisions | PR #884 (draft) | (a) sign as prepared (1 candidate, 24 blocked); (b) amend rows | Review `docs/data-contracts/cloudflare-qualification.md` on the #884 branch; sign per row |
| R15 | Gateway eligibility and 5 permitted uses | No worksheet, no quote (4.3) | (a) keep all unknown; (b) fill the private worksheet | Start the private worksheet; post statuses only on #786 |
| R16 | C3/C4 questions Q1–Q7 | 4.3b | (a) fixture-only; (b) defer | Answer Q3 (storage and derived-data rights) first; it gates the rest |

## Live configuration and security (#543, #127, #237)

| ID | Decision needed | Evidence available | Safe options | Exact next action |
|---|---|---|---|---|
| R17 | Run the live configuration checklist | Card blank; items in packet 06 | (a) run all; (b) run B1 and I1 first (published price, sign-in) | Open the billing console; compare the tier prices with `worker/lib/tiers.js` (15 / 49 / custom); record match or differs |
| R18 | External security review option | 5.4 | (a) none for now, with a revisit trigger | Record the option and trigger on #543 |
| R19 | Private triage S1–S7 | Advisories not visible here; alerts unreadable (5.2) | — (required by #127) | Security → Advisories: confirm the item exists; post "exists, <date>" on #127 |
| R20 | Private owner identity record | `docs/identity-hygiene.md` | — | Create the record privately; post the opaque reference on #237 |

## Models, use and perimeter (#527, #524, #526, #510, #544, #823)

| ID | Decision needed | Evidence available | Safe options | Exact next action |
|---|---|---|---|---|
| R21 | Independent validator per tier | Options and tradeoffs: 7.1b | (a) option A, with "not independently validated" wording; (b) keep unpublished | Pick per tier; record option, reason, date and role on #527 |
| R22 | Validation-status sentence; tiers and review-by dates | #887 merged the sentence; tiers doc | (a) accept the sentence; set tiers after baseline | Post "accept" on #524 |
| R23 | Code analysis in the product | issue body | (a) exclude for now | Record on #510 |
| R24 | Regulatory perimeter P1–P5 | 7.4, 8.3b | (a) option A, no targets, no review | Record P4 and P5 on #544 |
| R25 | Permitted uses U1–U5 | 8.3b; #823 | (a) the defaults in 8.3b | Record U1 and U2 on #823 |

## Positioning, naming and discovery (#539, #545, #542, #801)

| ID | Decision needed | Evidence available | Safe options | Exact next action |
|---|---|---|---|---|
| R26 | Positioning A/B/C | 8.1; no customer evidence | (a) keep current copy, undecided | Fill the outcome table in `docs/decisions/public-positioning.md` or on #539, or record "deferred until #542" |
| R27 | Wallet score naming 1/2/3 | 8.3; claims suite blocks new claims | (a) keep current copy, undecided | Decide #544 P4 first (8.4), then record here |
| R28 | Discovery D1–D7 | 8.2, 8.3b; materials unused | (a) defer (option A) | Record D1 on #542 |

## Pilot and expansion (#830–#834, #801)

| ID | Decision needed | Evidence available | Safe options | Exact next action |
|---|---|---|---|---|
| R29 | #832 Ethereum pilot | 9.1 | (a) "narrow: fixture-only"; (b) "not yet decidable" | Record one of the two, with reopen conditions, on #832 |
| R30 | #833 UI gate | 9.2 | (a) "not yet decidable" | Record the unrun-device list on #833 |
| R31 | #834 paid release and expansion | 9.3 | (a) keep unqualified features disabled | Record "no paid release" on #834 |
| R32 | #830 three-team pilot | 9.7, 9.7b | (a) synthetic-only; (b) defer | Record the deferral on #830 |
| R33 | #831 renewal economics | 9.7b | (a) defer until #830 | Record the deferral on #831 |
| R34 | #801 discovery authorisation | 9.7 | (a) defer, evidence uncollected | Same as R28 |

## Added from packet 11 (capacity, cost, paid usage)

R35–R39 are in [packet 11](11-capacity-cost-usage-verification.md#owner-decisions-surfaced-none-taken): Pro's AI explanation allowance (#856), calendar vs rolling monthly ceiling (#861), Gateway upstream evidence (#786), the isolated environment (#80, #203) and retention durations (#193, #793).

## Added from packet 12 (claims, trust page, permitted use)

R40–R43 are in [packet 12](12-claims-trust-verification.md#owner-actions-surfaced-none-taken): processor attestation, the incident contact destination, production retention values, and whether to withdraw the compliance-grade labels before their exceptions expire.

## Added from packet 13 (protocol evidence, chain sources)

R44–R54 are in [packet 13](13-protocol-evidence-chain-sources-verification.md#50-gates-that-still-need-an-owner-none-acted-on): source admission, expected genesis per chain, finality policy approval, D1 batch atomicity, activation gates, the credential store, protocol-track thresholds, bridge and oracle gate outcomes, #510, the connector and evidence security review, and signer-independence reviewers. Live source access stays disabled.

## Owner decisions not prepared in this pack

#193 (Cloudflare architecture and cost ceiling), #202 (later-infrastructure register), #223 (access classes and paid-tier fixtures), #528 (compute outside Cloudflare), #530 (offline model toolchain). Their issue bodies hold the options.
