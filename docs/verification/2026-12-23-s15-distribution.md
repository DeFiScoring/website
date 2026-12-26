# Session 15 distribution verification

Base revision `266da9dd`. All data is synthetic. Nothing here is routed or deployed, and no third-party host was contacted.

## Recovered work

PRs #1328, #1330, #1333 and #1339 show as merged, but into other branches. Their 64 files never reached `main`. This change merges the tip of that stack (`a8d4e23e`) with its original commits and no conflicts. PRs #1310, #1313, #1315, #1316, #1317 and #1320 (#860–#864, #866) are in the same position. They belong to other issues and are not included.

On `main` before this change, `mcp-portfolio` failed one check and `mcp-hosts` crashed.

## Defects found and fixed

| Defect | Rule now | Test |
|---|---|---|
| A caller without the scope could tell a foreign subject from a missing one | The tenant check comes before the scope check | `channel-policy` |
| MCP returned a licensed value that REST withheld | One withholding rule for every channel | `channel-policy`, `workerd-distribution` |
| Evidence and stress revealed withheld inputs | An input, and any result computed from it, is withheld | `channel-policy`, `workerd-distribution` |
| The evidence digest could confirm a guess at a withheld input | The digest is null whenever a field is withheld | `channel-policy`, `workerd-distribution` |
| Batch results kept fields after rights were withdrawn | Rights are checked again at retrieval | `channel-policy` |
| A sandbox caller could cancel a production batch | `wrong_environment` | `channel-policy` |
| Rating cards stayed live after a withdrawal | Blank until a correction arrives | `channel-policy` |
| Rotating a key reset its daily quota, and an expired key could be renewed | Shared `quota_id`; `expired` | `channel-policy`, sandbox walkthrough |
| Restoring a key backup could bring back a revoked key | `restoreKeys` needs the revocation journal | `workerd-distribution` |
| Owners could not see attempts made with a revoked grant | Logged against that grant | `channel-policy` |
| A grant store could serve two MCP resources | Bound to the first | `channel-policy` |
| A misspelled `asof` returned the current rating | 422 `invalid_query` | `channel-policy` |

Run against the recovered stack without these fixes, `channel-policy` fails 11 checks and then stops on a missing function. Ten deliberate one-line breaks of the fixed code were each caught by one of the new suites.

## Checks

| Check | Observed |
|---|---|
| `ratings-v2`, `dev-keys`, `distribution-batch-events` | 64, 43 and 63 passed |
| `mcp-server`, `mcp-portfolio`, `mcp-hosts`, `mcp-desktop-client` | 67, 56, 57 and 29 passed |
| `offline-packet`, `cross-channel` | 36 and 143 passed |
| `channel-policy`, `api-v2-canonical`, `workerd-distribution` (new) | 50, 21 and 21 passed |
| `e2e-usage-connectors`, `connector-boundary` | 67 and 6 passed |
| `integration-pi-s36` | 41 passed, 7 recorded gaps, 0 failed |
| Chromium: connections, desktop agent, offline export | 40, 28 and 25 passed |
| Chromium: developer sandbox | Passed at 320, 390 and 1,440 CSS pixels |

The rehearsal in local workerd compares REST, MCP, the app's loan arithmetic and the offline file on one frozen decision. They agree on revision, inputs, unit, evidence digest, the baseline and the −15% result. It also covers a source stall, a block replacement, a revoked client after restore, and withheld inputs. Result: `docs/rehearsals/2026-12-23-workerd-distribution.json`, decision `pending_signoff`. Its timings describe a local process, not production uptime.

## What remains, by issue

| Issue | Remaining | Who |
|---|---|---|
| #797 | Route, D1 store, publication-authority wiring (#754) | Session 03, owner |
| #798 | Hosted portal, durable keys and counter, production approval | Owner |
| #799 | Durable batch and event store, hosted embed route | Session 03, owner |
| #800 | OAuth authorization server, separate Wrangler config, real host sessions | Owner |
| #807, #872 | Rounding decision, Pro PDF against the same revision, one reviewer sign-off per channel | Methodology owner, reviewers |
| #867 | Durable revision and grant store (migration slot) | Session 03 |
| #868 | Real ChatGPT and Claude accounts, with consent | Owner |
| #869 | A real desktop client, including LM Studio | Owner |
| #870 | Issuer signing key and reviewer evidence | Owner |
| #1025 | The landing order and file-owner record on #200. The proposed owners are in `docs/contract-index.json` | Owner |

**Rounding decision.** `ratings-v2.js`, reports and scenarios round exact ties to even; `loan-health.js` and the offline packet round them up. Collateral 2,394.75, debt 9,000, threshold 0.8 and −25% give 0.1596 and 0.1597. Neither was changed.

**CI does not run these suites.** They are `deferred` in `test/manifest.json` until session 03 adds their lines to `test/run.mjs`.

## To run it again

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/channel-policy.mjs
```

```bash
node --no-warnings test/workerd-distribution.mjs
```
