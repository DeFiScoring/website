# Owner runbooks: production D1, `main` protection, schema gate, staging

Prepared 2026-12-19 from read-only evidence (session S06). **Nothing in these
runbooks has been run.** No migration was applied, no setting, variable or
secret was changed, and no Cloudflare resource was created. The designated
owner runs every step marked "owner".

These runbooks turn open owner items into exact steps. A to D come from session
S03's hand-offs; E was added on 2026-12-24:

| # | Runbook | Issues | Source of the item |
|---|---|---|---|
| A | [Apply migration 0053 (and the other pending files) to production D1, then deploy](runbook-d1-migrate-and-deploy.md) | DeFiScoring/website#235, DeFiScoring/website#82, DeFiScoring/website#126 | `docs/handoffs/2026-12-16/operational-verification-S03.md`, owner step 2; `docs/handoffs/2026-12-16/backlog-reconciliation-S03.md` |
| B | [Protect `main` with `CI verdict` as the one required check](runbook-branch-protection.md) | DeFiScoring/website#549, DeFiScoring/website#78, DeFiScoring/website#572 | `docs/branch-policy.json`; S29 hand-off on DeFiScoring/website#549 |
| C | [Set `D1_SCHEMA_READY_THROUGH`, then turn on `--require`](runbook-schema-gate.md) | DeFiScoring/website#550, DeFiScoring/website#82 | `docs/handoffs/2026-12-15/integration-sweep-S03.md` §5; `docs/release-publisher.md` §7 |
| D | [Create the staging resources](runbook-staging-resources.md) | DeFiScoring/website#80 | `test/preview-isolation.mjs` `KNOWN_GAPS`; `docs/handoffs/2026-12-16/backlog-reconciliation-S03.md` |
| E | [Start the hourly production check from outside GitHub](runbook-hourly-attestation.md) | DeFiScoring/website#573, DeFiScoring/website#133, DeFiScoring/website#548 | Owner decision of 2026-12-24 on DeFiScoring/website#573 |

## Order

1. **A** first. C depends on it: the variable may only name migrations that are
   applied, and setting it before A blocks every deploy (36 files would be
   pending).
2. **C** straight after A, in the same sitting, before anything that adds a
   migration file is merged to `main`.
3. **B** at any time. It does not touch D1. Rehearse it on a throwaway branch
   first.
4. **D** at any time. It creates new resources only and touches nothing in
   production. The `env.staging` block is a later repository PR that needs
   the ids D produces.
5. **E** at any time after its pull request is on `main`.

## Rules for every runbook

- Run commands from a clean checkout of the exact `main` commit you are
  about to deploy (`git rev-parse HEAD` goes into the evidence).
- Use `npx wrangler` from that checkout, so the version is the one
  `package-lock.json` pins (4.173.1 on 2026-12-19).
- **Evidence** means command output pasted into a comment on the named issue.
  Leave out account ids, database ids, namespace ids, tokens and any row
  data. Version ids, run ids and migration names are fine.
- A step that fails is not retried blindly. Stop, capture the output, and use
  that runbook's rollback section.
- Nothing here is run by a workflow. `test/toolchain.mjs` refuses any
  workflow, package script or repository script that writes remote D1.
