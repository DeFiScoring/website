# Node track gap-fill: DFS-20261218-S26 (#204, #206–#209, #211–#215)

**Base:** `main` @ `2e6340fa`. **Branch:** `claude/gracious-keller-nrl5nc`.
**Claim:** [#200 comment 7826509112](https://github.com/DeFiScoring/website/issues/200#issuecomment-7826509112).

All evidence is synthetic: fixture chains (#206), loopback shims, and Ed25519
keys generated at run time. Nothing was deployed or enrolled. No provider was
activated, and no Cloudflare resource, secret, binding, route, migration or
workflow was changed.

## Issue-level status

| Issue | Claim | What S26 did | Executed tests | Unresolved dependencies and blockers |
|---|---|---|---|---|
| #204 | Not claimed | Verified on main | provider-registry 58/58 | Free-text column guard and versioned writers for chains and providers. Both edit `provider-registry.js`. #359 is now merged (2026-12-18 20:06), so this is unblocked, but S24's stack also edits the file: coordinate first |
| #206 | Not claimed | Verified on main. S26 wrote a check that the "Writing a scenario" guide fits on one page and runs. Main already had an equivalent check (74be71f6, from another session), so S26 took main's version when merging | sim-chain (main's suite) | Managed-provider parity needs a managed adapter and the #199 dataset format (S06) |
| #207 | **Claimed** | Independent review recorded (`docs/verification/2026-12-18-connector-security-review.md`). Option B and C limits and the hibernation rules read from Cloudflare docs on 2026-12-18 | connector 77/77, facts 98/98 | One low-severity finding is in private triage, **filed by the owner on 2026-12-18**. The review is not passed until it is resolved. Hardening H1–H3 |
| #208 | Not claimed | Verified; now also driven by #215 outcomes 1, 3 and 5 | finality-checkpoint 59/59 | Approved policy rows for real chains (owner); D1 checkpoint wiring beyond the existing store |
| #209 | **Claimed** | Value-level assertions for all seven admin fields on every fixture | endpoint-health 51/51 (was 41/41) | Public `stale` envelope and the rendered page at desktop and 390px (shared handlers and UI, S03 and S05); D1 health storage (migration slot) |
| #211 | Not claimed | Verified blocked | non-evm-readiness 21/21 | `docs/decisions/first-non-evm-adapter.md` is **proposed**; there is no owner decision. Licence review of the read source (#195); Bitcoin address rule |
| #212 | Not claimed | Verified; now drives #215 outcomes 1, 3 and 5. Scope item 7 (`ETH_RPC_URL` compatibility profile) is **already on main**, in `adapters/https-rpc.js` (`compatProfile`, `createCompatAdapter`, `compatEthCall`), from S08's #359 (merged 2026-12-18 20:06). Its tests cover the seed, binding precedence, EIP-1271 parity with the legacy path and the identity gate. S26 wrote a parallel module against an older base, then withdrew it as a duplicate (commit fe829969, reverted) | https-rpc-adapter (main's suite) | The seed is proposed SQL waiting for a migration slot (S03). Moving `lib/providers.js` onto the profile. Managed parity (S06) |
| #213 | Not claimed | Verified; connector now drives #215 outcomes 1 and 5 | connector 77/77 | `credentials.js` wiring waits for #359; the withheld review finding (above) |
| #214 | Not claimed | None. S08's #359 merged on 2026-12-18 with S24's fixes for the S12 defects | Not run here | Acceptance against the merged code is S08's and S24's to report |
| #215 | **Claimed** | The suite drives the production checkpointer (#208) for outcomes 1, 3 and 5, over the #212 HTTPS and #213 connector adapters. It also drives `health.js` (outcomes 3, 4), `routing-policy.js` (outcomes 3, 6) and, since #359 merged, `credentials.js` (outcome 6: `revokeCredential` and `withCredential`, including revocation in flight). M1, M3–M6 must also be caught on the production path. Snapshot: `docs/rehearsals/2026-12-18-node-readiness.md` | node-acceptance 102/102 (was 56/56) | Features still come from the reference follower, so every outcome is still partly decided by a double. Revoking a live connector instance (#213 sessions) is not driven. The public `stale` envelope is S03/S05's |

## Recorded explicitly

- **Simulated compatibility only.** Nothing here verifies a live network or a
  real node. The readiness report says `live_infrastructure: false` for every
  outcome.
- **Not executed:** live-network tests, penetration tests, Durable Object and
  Worker-route wiring (none exists), and browser checks of staleness (no page
  exists).
- **Unverified usage rights:** the non-EVM read source licence (#195) and any
  managed RPC provider terms. No provider is activated.
- **Infrastructure prerequisites before any activation:** the #202 register,
  the private-triage finding (filed 2026-12-18) resolved, H2 (session persistence across
  hibernation), a Durable Object binding (#193) and the route (#200) in
  non-production first, and the owner's host packaging and key storage (#115).
- **Master register.** The brief names a "Local AI Intelligence Master
  Register". No file or issue of that name exists in the repository. The
  nearest, the #821 evidence register, is keyed on research study ids, and
  none of them covers the node track. So this handoff is the record, until
  the owner names the register.
