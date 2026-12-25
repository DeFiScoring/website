## Unreleased — Restore rehearsal makes no npm request (#1422)

- The local restore rehearsal no longer lets Wrangler ask npm for updates, which made its test fail now and then. The test now starts from an empty temporary folder. (#531)
