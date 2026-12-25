## Unreleased — Migration runbook: current file list, and the evidence a deploy now needs (#1593, #82, #550)

- `docs/ops/runbook-d1-migrate-and-deploy.md` lists the 55 files pending today
  and says that no release deploys until `release/d1-evidence.json` is merged.
- The schema dump now takes all three queries. The two-query dump it described
  gives evidence that the deploy check refuses.
- A new step writes, checks and merges the evidence before the deploy.
