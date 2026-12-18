# Portfolio, evidence and usage test record (#849–#861)

**Revision:** the commit after `3cfd57f0` on `claude/dreamy-sagan-udye7x` (PR #917). For #856–#861: S15 `claude/eloquent-lamport-b2r2wt` at `9b56474a`, and PR #898 `claude/gifted-keller-ye8t5b` at `9a3165dc`. Both were checked out in separate worktrees and nothing was pushed to them.
**Inputs:** simulated only. Synthetic addresses, amounts, publishers and documents. The stablecoin replay is shaped like the March 2023 USDC de-peg, which the issue names as a reference; its values are synthetic, not historical. `test/pro-news.mjs` refuses `fetch`. There is no AI binding and nothing is billed.
**Flag:** `pro_shell` stays off. Browser checks run on a separate flag-on build. With the flag off, the sidebar has no Flows item.

This record grants no production access, spending, outreach or release approval.

## Portfolio (#849–#852)

| Criterion | Expected | Observed | Check |
|---|---|---|---|
| #849 internal transfer, unknown destination | no contribution; unresolved | pass | `test/flow-reconcile.mjs` |
| #849 200 user input against 399.50 pool-leg inputs | never added; no sale | pass | same |
| #849 1,040 + 500 → 1,557.40 = 17.40; replacement branch 15.20; both manifests | pass | pass | same |
| #849 duplicate receipt, delegated repayment, fee-on-transfer, two routes, missing trace | quarantined with reasons | pass | same |
| #849 **new:** incomplete records | quarantined with reasons. Before, two records missing an event index merged as one "duplicate" | **fixed** | same (4 new checks, 31/31) |
| #849 **new:** checksummed member address | internal. Before, it was unresolved | **fixed** | same |
| #850 A 1.25, B 0.80 with a 400 deficit, no pooled 1.16; −15% on A gives 1.0625 and 500; B missing a price | pass | pass | `test/loan-health.mjs` (26/26) |
| #850 shared vs isolated, accounts, zero debt, exact threshold, wrappers once; mobile = API = export | pass | pass | same |
| #851 identical inputs or a named incompatibility; reversal explained; 0.9397%; invalid base, FX, tail refused | pass | pass | `test/model-compare.mjs` |
| #851 joint collateral, **debt** and depth shock; exclusions per result | debt was never shocked; an unvalued position threw | **fixed**: 875 owed breaches 800, driver names the debt; exclusion listed; depth not drawn | same (5 new checks, 32/32) |
| #851 zero inference; pinned comparison leaves version 1 unchanged | pass | pass | same |
| #852 one-wallet view without changing membership, with the boundary explained | pass | pass | `test/pro-flows.mjs`, `test/pro-shell.cjs` |
| #852 200-unit swap once, 399.50 detail; unknown intent visible; labelled deposit is not a sale | pass | pass | same |
| #852 date and wallet filters, return from receipt detail, superseded version, local report with currency, units, fees and omissions | pass | pass, including Back from the report and blocked storage | same |
| #852 widths 320–1440 at 200% text; phone layout readable | no overflow; cards at 390px | pass | `test/pro-shell.cjs` |

## Evidence (#853–#855)

| Criterion | Expected | Observed | Check |
|---|---|---|---|
| #853 internal display allowed; model ingestion denied; derived summary permitted; redistribution blocked | as stated | pass | `test/pro-news.mjs` |
| #853 new audience, expired right, missing permission | denied with the reason | pass, plus territory and an expired licence in the register | same |
| #853 six times independent; unknown stays unknown | pass | pass | same, and the browser table |
| #853 no admitted external source | comparison unavailable; on-chain evidence kept; no remote browsing | pass | same, and the browser |
| #853 removal | caches invalidated by key; the item never reappears in an export, recap, model context or display | pass | same |
| #854 five syndicated copies = one root; two voices with one data origin = one observation; unknown lineage uncertain | pass | pass | same |
| #854 instantaneous low vs hourly open never averaged; issuer claim, settlement and oracle kept apart | pass | pass | same |
| #854 proposed, voted, executed and finalized distinct; no look-ahead after a later correction or recovery | pass | pass | same |
| #854 holdout: quiet, conflict, shared origin, access withdrawn, uncertain time, correction, against a key | 6/6, zero erroneous combinations or missed corrections. A seeded error is detected | pass | same |
| #855 one issuer change through stablecoin, vault and lending without doubling NAV | 1,500.00, not 2,000.00 | pass | same, and the browser |
| #855 rumour or editorial never changes HF; proposed and effective kept separate | pass | pass | same, and the browser |
| #855 issuer statement beside the observation; unconfirmed, window, withheld text and absent source labelled | pass | pass | same |
| #855 correction: draft flagged, approved version unchanged and linked, restricted replay revoked, dated record | pass | pass | same, and the browser |
| #855 no-news state; no inference on an article change | pass | pass | same, and the browser |

## Usage (#856–#861): verification of S15 and PR #898

S15 suites at `9b56474a`, all passing:

| Suite | Checks |
|---|---|
| `plan-rights` | 35 |
| `ai-adapter` | 22 |
| `usage-ledger` | 45 |
| `payer-ledger-do` | 11, in Miniflare workerd, true concurrency |
| `usage-settlement` | 31 |
| `usage-statement` | 48 |
| `agent-orchestrator` | 46 |

PR #898's `usage-ledger` passes 56 checks. Each criterion's data contract maps to named checks there, apart from the gaps below.

**Gaps found:**
1. **S15 charges usage that names no price-book revision.** A settlement without `rate_revision` captured 0.0145125 USD on S15. PR #898 refuses the same call with `rate_revision_missing`. Probe output, with the same reservation and a settlement carrying no `rate_revision`:

   ```
   S15  {"reserved":true,"settle":{"ok":true,"code":null,"charged":"14512500"}}
   #898 {"reserved":true,"settle":{"ok":false,"code":"rate_revision_missing","charged":"n/a"}}
   ```
 S15's own `test/usage-ledger.mjs` settles that way, so the fix needs that test updated too. Proposed change, in `settle()`: `else if (priced.rate_revision == null) reason = 'rate revision missing';`, placed before the mismatch check.
2. **S15 and PR #898 still conflict** in `worker/lib/usage-ledger.js` (`git merge-tree`). The price-change rule also still differs: S15 releases the hold with no charge, while #898 refuses the settlement and keeps the hold. **Owner decision.**
3. **No screen** for #856 (plan rights), #860 (quote, receipt, statement) or #861 (recurring review preview, pause, resume, cancel). The contracts exist only on S15, which is unmerged, so the screens wait for it.
4. The Durable Object is not bound in `wrangler.jsonc` on either head (S03's file).
5. A check name in S15's `usage-statement` reads "labelled less than one cent? no: above a cent". The check itself is fine, but the wording should be tidied.

**Owner-only, unchanged:**
- #857 legal read of the model licence and terms (S15's dated review says so), and the pilot;
- #856 checkout dependency;
- #860 collection and top-up stay off.

## Not run (labelled)

- **Design frames:** none exist (#833).
- **Real devices:** not run. Widths were emulated in headless Chromium.
- **Screen readers:** not run. Only roles, names, focus order and live regions were checked by script.
- **Paper print:** not reviewed.
- **Live sources:** no real chain trace, price, publisher or AI call.
