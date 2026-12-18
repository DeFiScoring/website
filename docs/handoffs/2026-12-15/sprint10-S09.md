# Sprint 10, S09 handoff: blockchain nodes, authentication and Super Admin (2026-12-15)

**Issues:** #115 #117 #127 #202 #204 #206–#215 #236–#244 #255 #257–#259 #566
**Assigned PR:** #359
**Repository:** https://github.com/DeFiScoring/website only

**Ownership.** This lane already had work from S10 (#359 carrier, #688 node track) and S12 (#686 accounts). S09 claimed the lane on #200 (comment 7747733593) and built on top of that work:
- #359 was fast-forwarded with normal pushes only. Its earlier history, including S10's 9f9122ea, is unchanged.
- The account and node-track work went into PRs stacked on #686 and #688.

**Evidence words:**
- **fixture-only:** proven by tests on synthetic data or the local simulator. No route or table is live.
- **open PR:** proven at the PR head, not merged.
- **owner:** needs an owner decision, a person, a browser or production.
- **S03:** needs a shared file (routes, migrations, SUITES, workflows, contract-index).

**Boundaries kept:**
- Simulated nodes and a stub identity provider only.
- Fake credentials (`fake-`/`test-`) only, and loopback only.
- No production admin mutation. The node console is still read-only (#244 owner decision).
- No #127 finding and no owner identity were written anywhere.
- S09 commits do not edit `test/run.mjs`, `worker/index.js`, `migrations/`, `.github/`, `docs/contract-index.json` or `package*.json`. The changes to those files in #359's diff against main come from #359's earlier allocated work.

## PRs and tested heads

| PR | Head tested | Content | Result at that head |
|---|---|---|---|
| #359 (`claude/festive-shannon-bntnaa-enrollment`) | `776082d9` (this handoff commit follows it) | #359 + main `4f50091a` + S09 groups A, B, C, E, F + integration fixes | `node test/run.mjs` **258/258 suites, 14950/14950 checks** |
| https://github.com/DeFiScoring/website/pull/840 (stacked on #686) | `b616806b` | #255 unlink, sign-out-all, complete deletion; #566 shared HTTPS sign-in helper | account-matrix 315/315; google-signin-e2e 27/27 (full Chromium and headless shell, freshly built site) |
| https://github.com/DeFiScoring/website/pull/841 (stacked on #688) | `ae7da804` | #259 HA store, #257 preflight, #215 executed acceptance, #202 register | ha-store-d1 33/33, node-acceptance 84/84, prerequisites 41/41, connector 78/78 |

Suites that are not registered, run standalone at #359 `776082d9`:
- admin-universe-view 47/47
- admin-models-view 38/38
- admin-incidents-view 35/35
- identity-hygiene 38/38
- authz-identity-fields 36/36
- owner-lifecycle 104/104
- step-up 91/91
- https-rpc-adapter 95/95

## The 20 tasks

| # | Task | Status | Evidence | Remaining (who) |
|---|---|---|---|---|
| 1 | #214 reconcile #359, enrollment gaps | **Done, fixture-only.** #359 has main merged. Shadow traffic is never served, proven by response lineage. The rehearsal on the simulator is recorded. A wrong-network adapter verdict bug was fixed. | endpoint-enrollment 106/106; `docs/ops/enrollment-rehearsal.md` | Merging #359 (owner). The CI check reads a stale `CONTRACT_INDEX_BASE` (S03 workflow). |
| 2 | #255 accounts | **Library done in #686 + #840.** Unlink, sign-out-all, explicit delete list with a schema guard, existing-account behaviour. | account-matrix 315/315, account-export 21/21 | Routes and `handleAccountDelete` (S03). Recovery waiting period (owner). Account UI. Staging Google and email (browser). |
| 3 | #566 Google sign-in browser fixture | **Done.** The stub runs on the local HTTPS listener (already on main). #840 adds the shared helper and a headless-shell fix. | google-signin-e2e 27/27 | Real Google sign-in in a browser (prompt below). |
| 4 | #238, #237 identity | **#238:** option-neutral `identity-link.js`. It refuses to link until the owner records the option. **#237:** hygiene check from tests, plus `docs/CONTRIBUTING.md`. | authz-identity-fields 36/36, identity-hygiene 38/38 | The identity option and link lifetime (owner). Templates and CI step (S03 copies them from `docs/process/`). Private record and its attestation (owner). |
| 5 | #239 roles | **Done.** The 14 owner-decided changes from #214 (2026-12-10 and 2026-12-13) are applied. Retire has its own permission, `registry.endpoint.retire`. | roles 177/177, node-ops-payloads 41/41 (0 pending) | Initial role mapping and the `AUTHZ_MODE` cut-over (owner). |
| 6 | #240, #127 matrix and triage | **Library cells done:** step-up, identity, last owner, console parity, suspended account denied. Route-level step-up cells for 7 actions. **#127:** public fixture only. | admin-authz 835/835 | Routes for roles, credentials, nodes and step-up (S03). #127 private review (owner). |
| 7 | #236 audit | **Done.** `actor_wallet` is null for walletless and system actors, with a status. The recovery actions and guards are audited. | admin-audit 115/115 | Migration slot for `proposed-actor-wallet-nullable.sql`. Removing the shared-secret retention route (S03). |
| 8 | #242 step-up | **Done, fails closed.** With freshness unset it answers `step_up_unavailable`. Every owner node action is stepped up (decision quoted in 7ec24d81). | step-up 91/91 | Freshness value and turning on `STEP_UP_ENFORCE` (owner). Console flow (browser). |
| 9 | #243 owner lifecycle | **Done, fixture-only.** Recovery is refused while the wait is unset; restore keeps revocations; runbook in `docs/rehearsals/2026-12-15-owner-lifecycle.md`. | owner-lifecycle 104/104, restore-guards 32/32 | Recovery wait, break-glass and real ceremony (owner). Migration slot and routes (S03). |
| 10 | #241, #244 read-only views | **Done.** Universe and coverage, licences ("not built"), freshness, models, and incident and rollback history. GET only, unknown never shown as 0. | admin-{universe,models,incidents}-view 47/38/35 | Routes and SUITES (S03). Keyboard and 390px checks (browser). |
| 11 | #204 registry | **Done.** Free-text guard, versioned chain and provider writes with compare-and-swap. | provider-registry 85/85 | Real genesis hashes and licence ids (owner). |
| 12 | #206 simulator | **Done.** Doc-length check, the doc example runs as written, dataset export and parity. | sim-chain 129/129 | Managed-provider parity (S06 adapter). |
| 13 | #207, #213 connector | **Done on #688 + #841.** Reference connector as its own process; walk-through row 10 checked. | connector 78/78 | Independent security review; Cloudflare doc check (owner/browser). |
| 14 | #208 finality | **Fixtures and a no-real-values guard.** | finality-checkpoint 57/57 | Real per-chain policies (owner). |
| 15 | #209 health | **Done, fixture-only.** Pure stale envelope, per-field freshness, D1 store on proposed SQL. | endpoint-health 70/70 | Migration slot (S03). Public wiring (S07/S05). Thresholds and retention (owner). |
| 16 | #210, #212 credentials and adapter | **Done.** Decision 2a in production code (secret delete held when shared). ETH_RPC_URL compatibility profile. | chain-credentials 129/129, https-rpc-adapter 95/95 | Delete real secrets out of band; real genesis hash (owner). Seed migration slot (S03). |
| 17 | #211 non-EVM | **Blocked on the owner decision.** Only the unsupported capabilities are made explicit. | provider-registry 85/85 | Network choice and licence review (owner). |
| 18 | #257, #258 control plane | **#258 on main. #257 preflight script in #841.** | control-plane-observe 48/48, routing-revisions 76/76 | CI step (S03). Real bindings (owner). |
| 19 | #259 HA | **Done, fixture-only, in #841.** Durable store on proposed SQL. | ha-store-d1 33/33, ha-controller 267/267 | Migration slot and SUITES line (S03). |
| 20 | #215, #202, #115, #117 acceptance | **Outcomes come from executed checks (#841). Reference doubles listed. Register rows cite proven checks.** | node-acceptance 84/84, prerequisites 41/41 | Gate sign-offs, real shadow and canary period, activation (owner). |

**Reference doubles still standing in (#215):**
- `test/sim/replay.mjs`, for the #208 follower;
- `test/sim/adapter.mjs`;
- `test/sim/rpc-adapter.mjs`, for #212;
- `test/sim/credentials.mjs`, for #210;
- the outbound guard.

Outcomes 6 and 7 have no production check yet.

## Requests (filed on #200)

Migration slots for these proposed SQL files:
- `test/fixtures/admin-audit/proposed-actor-wallet-nullable.sql`
- `test/fixtures/owner/proposed-owner-recovery.sql`
- `test/fixtures/endpoint-health/proposed-endpoint-health.sql`
- `test/fixtures/https-rpc/proposed-compat-profile.sql`
- `test/fixtures/ha/proposed-ha-controller-state.sql` (in #841)

Routes, workflows and SUITES lines are listed in the #200 comment.

## Remaining browser checks

`docs/handoffs/2026-12-15/sprint10-S09-browser-task.md` is a ChatGPT/Codex task for:
- the real Google sign-in;
- the read-only Cloudflare configuration checks.

It uses an owner-approved test account and records no credential, cookie, code or identity.

## Owner-only activation prerequisites

These values are recorded as unknowns. While they are unset, the code fails closed:
- step-up freshness;
- recovery waiting period;
- identity option and link lifetime;
- real finality policies;
- health thresholds and retention.

These are owner actions:
- the initial role mapping and the `AUTHZ_MODE` / `STEP_UP_ENFORCE` cut-over;
- the bootstrap ceremony;
- the register gate sign-offs;
- real nodes, credentials and network path;
- the connector security review;
- the #127 private review;
- the #237 private record.

## Resume

1. Fetch #359 and run the full suite:

   ```bash
   git fetch origin claude/festive-shannon-bntnaa-enrollment
   git checkout claude/festive-shannon-bntnaa-enrollment
   npm ci
   node --no-warnings test/run.mjs
   ```

2. Run the unregistered suites listed above.
3. Then act on whichever has happened:
   - **S03 allocates slots or routes:** move the matching proposal file in unchanged, promote the contract-index row, and add the route-level authorization cells.
   - **#686 or #688 merges:** retarget #840 or #841 to `main`.
