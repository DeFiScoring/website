## Unreleased — Owner runbooks for production D1, the schema gate, `main` protection and staging (#550)

Documentation only. No workflow, setting, variable, secret, migration or
Cloudflare resource changed.

- `docs/ops/owner-runbooks.md` indexes four owner runbooks, each with
  preconditions, exact commands, before and after checks, evidence to
  capture and rollback:
  - applying migration 0053, with the other pending files, to production D1
    and then deploying (#235, #82);
  - protecting `main` with `CI verdict` as the one required check, as a
    ruleset and as a classic protection body (#549);
  - setting `D1_SCHEMA_READY_THROUGH` and then adding `--require` to the
    `candidate` job (#550);
  - creating the staging D1 database and KV namespaces (#80).
- The proposed variable value is `0001-0042,0045,0053-0056,0058-0060`, valid
  only after every pending migration is applied. The last production read
  (2026-12-16) recorded `0001`–`0013` and `0015`, so the owner confirms with a
  read-only `wrangler d1 migrations list --remote` first.
