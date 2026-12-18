# Verification record: Cloudflare qualification and lending pilot (2026-12-16)

**Scope:** #195, #712 and #785–#796 (20 residual tasks).
**Base:** main `580e24bb`.
**PR #884 head:** `534c3e92`, merged with main locally for the run only. No push was made to that branch.

Everything below is offline and synthetic. No live source was enabled, no service was purchased, and no setting, secret or binding was changed.

## How to reproduce

```bash
node scripts/verification/qualification-probes.mjs --root <checkout of #884 merged with main>
```

```bash
node test/lending-pilot.mjs
```

```bash
node test/source-activation.mjs
```

On main alone, the probes report `not_run` for every #884 module and exit 0.

## Suites

| Suite | Where | Result |
|---|---|---|
| network-admission (#785) | #884 + main | 48/48 |
| gateway-eligibility (#786) | #884 + main | 43/43 |
| strict-gateway (#787) | #884 + main | 57/57 |
| ingest-outbox (#788) | #884 + main | 42/42 |
| fork-recovery (#789) | #884 + main | 33/33 |
| position-math (#791) | #884 + main | 33/33 |
| cost-model (#793) | #884 + main | 31/31 |
| lending-pilot (#790, #792, #794, #795, #796) | this branch, and over #884 + main | 111/111 |
| source-activation (#195, #785–#787, #793) | this branch: 27/27 with 5 skipped; over #884 + main: 32/32 | pass |

I ran a mutation pass on the five lending modules with 15 hand mutants. All were killed except one. The survivor removes a redundant `t ≤ cutoff` guard, which the availability filter already covers, so it is an equivalent mutant.

## Probes (`scripts/verification/qualification-probes.mjs`)

These are independent inputs the suites do not use.

**Result over #884 + main:** 21 pass, 5 findings, 0 failures.

| Task | Issue | Probe | Result |
|---|---|---|---|
| 8 | #788 | A gap (windows 0–9, then 20–39) holds received, decoded, reconciled, finalized and the release pointer at 9 | pass |
| 8 | #788 | The gap is reported as a range | **finding:** seen only as a held watermark; no gap list or alert |
| 8 | #788 | Duplicate window delivery: one manifest, one R2 object, one enqueue | pass |
| 8 | #788 | Redelivery after effect-before-ack is a counted duplicate, applied once | pass |
| 8 | #788 | The same range arriving with a different block hash is flagged | **finding:** silently ignored; the second object is written to R2 with no manifest and no error |
| 9 | #788 | A window whose worker keeps failing stays below the pointer through 5 retries and the dead letter | pass |
| 9 | #788 | After a receipted dead-letter replay, the pointer advances over it | pass |
| 9 | #788 | A crash after the object write (no manifest) never lets the cursor pass; reconcile names the orphan | pass |
| 9 | #788 | A writer whose lease expired cannot move the pointer | pass |
| 10 | #789 | Rebuild leaves the active blocks and projection untouched until activation | pass |
| 10 | #789 | A fork reaching a finalized block is quarantined and cannot be rebuilt | pass |
| 10 | #789 | A backfill with a hole is never activated | pass |
| 10 | #789 | The backfill runner keeps its own checkpoint | pass |
| 11 | #789 | Revalidation names the replaced blocks with old and new hashes | pass |
| 11 | #789 | Revalidation identifies the affected projections (accounts, alerts) | **finding:** block numbers only; the caller must diff projections |
| 14 | #791 | 12,500 / 8,000 / 80%: LTV 16/25, HF 5/4 (protocol WAD 1.25e18), buffer 2,000 | pass |
| 14 | #791 | Shocks of −15/−20/−25%: HF 17/16, 1, 15/16; buffer 500 at −15% | pass |
| 14 | #791 | −15% with +10% debt: 8,500 / 8,800, HF 85/88, below | pass |
| 14 | #791 | Probe inputs 9,999.99 / 10,000 / 10,000.01 all display 1.00 and classify below / at / above | pass |
| 14 | #791 | Zero debt: no HF and no sentinel | pass |
| 16 | #793 | Storage metered separately (D1 and R2 GB) | pass |
| 16 | #793 | API and report are separate unit costs | pass |
| 16 | #793 | RPC amplification is its own meter | pass |
| 16 | #793 | Replay has its own cost line | **finding:** no replay or backfill vector; replay is mixed into the profile meters |
| 16 | #793 | Totals split into storage, replay, API and report | **finding:** no category roll-up; the packet proposes a 21-meter map, and the suite checks that it covers every meter exactly once |
| 16 | #793 | Zero volume costs zero and reconciles | pass |

## The other tasks

| Task | Result | Evidence |
|---|---|---|
| 1. Source-policy decisions (#785) | Inventory of 13 decisions (D01–D13); D01 is recorded | packet §1 |
| 2. Evidence for the 25 decisions | 9 evidence items defined; per-network lists; the slugs, decisions and reasons match the #884 record exactly | packet §2; source-activation suite |
| 3. Reachability vs permission | Separate axes in the gate; reachability never changes permission or activation | packet §3; 3 suite cases |
| 4. Gateway owner packet (#786) | 15 gates, each with a private check, a public record and a restrictive outcome; ids match #884 | packet §4 |
| 5. Uses, archival limits and costs | 5 uses × needs / allowed / archive / cost; no vendor term asserted; 4 excluded paths | packet §5 |
| 6. Pinned-read assumptions (#787) | A1–A10. **Finding A9:** `eth_getProof` is in Ethereum's method set but refused by the C3 allowlist | packet §6 |
| 7. Finalized and proof-backed evidence | 4 assurance levels with required evidence; none above `observed` is claimable today | packet §7 |
| 12. One exact Aave market and block (#790) | `aave-v3-ethereum-core`, chain 1, cutoff 21,000,000, with its hash pinned | lending-pilot |
| 13. Aave components to source observations | 9 components for acct-1, each tied to a read, oracle round, event or rule source; balances exact | lending-pilot |
| 15. Same-fixture lead-time comparison (#792) | Both rules run on frozen denominators; a mismatch is refused; results tabled in the contract | lending-pilot; contract §C8 |
| 17. Censoring and missing outcomes (#794) | Censored, unresolved and disappeared cases are separated; friction log; blocked verdict on a gap | lending-pilot |
| 18. Morpho reconciliation (#795) | Every market total and position matches the independent reference at 4 checkpoints; `morpho.js` agrees to 1e-6 | lending-pilot |
| 19. Hub, spoke and hook evidence (#796) | `EVIDENCE_REQUIRED` per kind; missing items named for each fixture deployment | lending-pilot |
| 20. Owner decisions on #195 and the qualification issues | Comments posted (links in the #200 results comment) | #200 |

## Remaining exclusions

- No live column, measurement or quote exists. All of them wait on the owner decisions in the packet.
- C6, C11 and C12 are fixtures, not adapters.
- C8 has no historical case.
- C10 writes no R2 or D1 objects.
- The five findings above belong to S13's #884. I reported them on #200 and did not change S13's files.
