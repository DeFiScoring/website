## Unreleased — Internal intelligence: environment isolation and binding allowlists (#1071)

- `tools/intel/isolation.mjs` validates the intelligence Wrangler config, denying by default:
  - the bindings must be exactly those in the inventory, and the account must be the intelligence account;
  - no production identifier may appear (look-alikes included), checked against a deny-list read from the production `wrangler.jsonc` at check time;
  - no route, workers.dev URL, cron or secret-looking var, and no environment outside the allowlist;
  - no import may cross between `tools/intel` and `worker/`.
- `scripts/intel-isolation-check.mjs --preflight` also refuses unprovisioned placeholders. It is the check INT-005's deploy gate runs.
- `test/intel-isolation.mjs` drives 40 fixture cases (37 negative). The negative cases cover production ids, unexpected bindings and the wrong account; the test also runs the CLI.
- No workflow or required check changes.
