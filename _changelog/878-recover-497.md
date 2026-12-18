## Unreleased — recover #497 onto main (#878, #164, #167, #171)

#497 merged into the stack branch `claude/nice-lamport-y3bjdl-cap-recovery` after #401 had already carried that branch to main, so its changes never reached main. They are merged here unchanged:
- **#164 netting rules 1.1.0:** unreconciled supply is withheld (owner decision), and #164 and #165 now agree.
- **#167:** `worker/lib/deployment-chains.js` joins deployments to chains for per-chain coverage, with `test/deployment-chains.mjs`.
- **#171 RWA cohort rules 2.0.0:** distributed and represented cohorts ranked by NAV value, following RWA.xyz (owner decision), with `docs/methodology/rwa-cohorts.md`.
