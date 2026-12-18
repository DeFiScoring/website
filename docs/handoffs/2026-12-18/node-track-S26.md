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
| #204 | Not claimed | Verified on main | provider-registry 58/58 | Free-text column guard and versioned writers for chains and providers. Both edit `provider-registry.js`, which #359 and S24's stack also edit. Waits for #359 |
| #206 | Not claimed | Verified on main. The "Writing a scenario" guide is now checked for length (≤60 lines, ≤600 words) and its example is executed, including a read while the primary is down | sim-chain 125/125 (was 120/120) | Managed-provider parity needs a managed adapter and the #199 dataset format (S06) |
| #207 | **Claimed** | Independent review recorded (`docs/verification/2026-12-18-connector-security-review.md`). Option B and C limits and the hibernation rules read from Cloudflare docs on 2026-12-18 | connector 77/77, facts 98/98 | One low-severity finding is in private triage, **filed by the owner on 2026-12-18**. The review is not passed until it is resolved. Hardening H1–H3 |
| #208 | Not claimed | Verified; now also driven by #215 outcomes 1, 3 and 5 | finality-checkpoint 59/59 | Approved policy rows for real chains (owner); D1 checkpoint wiring beyond the existing store |
| #209 | **Claimed** | Value-level assertions for all seven admin fields on every fixture | endpoint-health 51/51 (was 41/41) | Public `stale` envelope and the rendered page at desktop and 390px (shared handlers and UI, S03 and S05); D1 health storage (migration slot) |
| #211 | Not claimed | Verified blocked | non-evm-readiness 21/21 | `docs/decisions/first-non-evm-adapter.md` is **proposed**; there is no owner decision. Licence review of the read source (#195); Bitcoin address rule |
| #212 | Not claimed | Verified; now drives #215 outcomes 1, 3 and 5. Scope item 7: `worker/lib/chain/compat-profile.js` maps `RPC_URL_<chainId>`, `ETH_RPC_URL`, `ARB_RPC_URL` and `POLY_RPC_URL` to registry rows of kind `https_rpc`. The rows hold `bind:NAME` only, are `registered` with no traffic, and are not routable. `envTransport` reads the variable at send time, refuses redirects, and returns code-only errors. EIP-1271 parity holds between the legacy sign-in path and the adapter. The existing callers are unchanged (mapped, not removed) | https-rpc-adapter 102/102 (was 91/91), flow2 22/22, provider-registry 58/58 | The sign-in path is not switched to the adapter: that needs the egress-governed fetch (#210, in #359) and an owner decision. The genesis hash for chain rows (owner). Managed parity (S06) |
| #213 | Not claimed | Verified; connector now drives #215 outcomes 1 and 5 | connector 77/77 | `credentials.js` wiring waits for #359; the withheld review finding (above) |
| #214 | Not claimed | None (S08 owns #359; S24 owns the S12 defects) | Not run here | #359 conflicts with main and is far behind it |
| #215 | **Claimed** | The suite drives the production checkpointer (#208) for outcomes 1, 3 and 5, over the #212 HTTPS and #213 connector adapters. M1, M3 and M5 must also be caught on that path. Snapshot: `docs/rehearsals/2026-12-18-node-readiness.md` | node-acceptance 96/96 (was 56/56) | Features still come from the reference follower, so every outcome is still partly decided by a double. `health.js` now decides outcomes 3 and 4, and `routing-policy.js` decides outcomes 3 and 6 (M4 and M6 must be caught there). Revocation is modelled as quarantine: `credentials.js` (#359) is still absent. The public `stale` envelope is still S03/S05's |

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
