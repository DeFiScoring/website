# S17 handoff: security and trust register, egress disclosure, error-text hardening

Session DFS-20261218-S17. Base `main` @ `a0141620`, branch `claude/bold-mayer-e445uh`. Synthetic fixtures only. No production setting, secret, credential, binding, route, migration or workflow was touched, and nothing was deployed. No production system was tested.

## Claims

| Issue | Decision | Why |
|---|---|---|
| **#541** | **Claimed: everything after S15's draft** ([#200 claim](https://github.com/DeFiScoring/website/issues/200#issuecomment-7824562984), [#541 claim](https://github.com/DeFiScoring/website/issues/541#issuecomment-7824563241)) | Nobody had claimed it. S15 left a draft and a processor file with nothing enforcing them |
| #82, #83, #133 | Not claimed | Owned by S03, S02 and S14; open in #889, #908 and #952 |
| #137 | Not claimed | S06 (#275 and follow-ups) |
| #139, #140 | Not claimed | S05/S06/S14 matrix on main. Firefox and WebKit download hosts are still refused in this environment. S17 adds no UI |
| #210 | Not claimed | S08 (#359, #360); S12 verification in #944 |
| #822 | Not claimed | Assurance prototype in #966 |
| #742 | Not claimed | Needs real devices; none are reachable from this environment |

## What changed

| File | Purpose |
|---|---|
| `_data/trust_register.json` | Statements, the confirmation rows behind each, processors, not-processors, link-only hosts and the privacy.md drift ratchet |
| `scripts/trust-register.mjs` | Checker and `--record` generator |
| `docs/trust/confirmation-record.md` | Generated record; the test fails if it is stale |
| `test/trust-register.mjs` | 50 checks, including the four #541 fixtures and negative controls for every scanner |
| `worker/lib/report-issue.js`, `test/report-issue.mjs` | Payload for the in-app issue report: 30 checks, plus 5 router checks that print GAP until the wiring lands |
| `docs/handoffs/2026-12-17/S17-report-issue-wiring.patch` | The 3-line wiring in `worker/index.js` for S03; `git apply --check` passes on `a0141620` |
| `worker/handlers/billing.js` | Checkout and portal return a code only; the log keeps Stripe's status, type and code, not its message |
| `test/error-exposure.mjs`, `test/fixtures/security/error-exposure.json` | 18 checks: a CWE-209 ratchet over `worker/` and billing driven through the router |
| `docs/trust/processors.json` | Removed; the register supersedes it |

## Test evidence (local, Node v22.23.5)

| Suite | Result |
|---|---|
| `test/trust-register.mjs` | 50/50 |
| `test/report-issue.mjs` | 30/30 plus 5 GAP on main's `index.js`; **35/35** with the wiring patch applied |
| `test/error-exposure.mjs` | 18/18. On main's `billing.js`: 10 failures, which show the defect (Stripe's masked key and customer id in the response) |
| `npm test` (full) | 348/354. The 6 failures were caused by an untracked draft in the repo root, which the publish manifest correctly refused. After moving it, all 6 pass: claims 176, site-build 99, build-isolation 20, pages-router 54, pages-pipeline 70, worker-internal-paths 16 |
| `test/test-manifest.mjs` | 25/25 (the three new suites are classified `deferred` until the SUITES lines land) |
| `scripts/changelog.mjs --check` | 0 problems |

Not run: no browser, engine or device run was needed, because no page or UI changed. Nothing here is an accessibility result.

## Findings (redacted)

1. **In-app issue report (private).** The unauthenticated report route passes several caller-controlled values through to the public issue tracker under the Worker's GitHub token. Details are in the private report. The fix is `worker/lib/report-issue.js` plus the wiring patch. **The private report was not filed:** the session's GitHub proxy refuses the advisory API (HTTP 403). The owner holds the text.
2. **Billing error text (fixed here).** When Stripe refused a request, `/api/billing/checkout` and `/api/billing/portal` returned Stripe's message to the signed-in caller. That message names customer or price identifiers, and for a rejected key it quotes the key in masked form. Reproduced locally with a stubbed Stripe.
3. **Exception text in public responses (open, S03).** 12 places in `worker/index.js` return exception text: the top-level catch (S12 criterion 48), the asset catch, AI and catalogue errors, and database errors on the legacy watchlist and vote routes. All are recorded in the ratchet with audience and owner.
4. **Undisclosed processors (open, owner).** The code calls Telegram, GitHub, Stripe, Google, Alchemy, Moralis, Reservoir, Snapshot, public RPC endpoints, configured feeds and static CDNs, but privacy.md section 5 lists none of them. It also lists The Graph, which is not called. Changing privacy.md needs legal review (#544).
5. **CSP wildcards (open, owner/S03).** `img-src https:` and `connect-src wss:` let a page reach hosts no processor row names. The register cannot enumerate them, and the page text says nothing about them.
6. **Wallet addresses in logs (open, alerts owner).** `worker/handlers/cron.js` logs the monitored wallet address on a state-fetch failure and on the live health-factor fallback. Cloudflare log retention applies (privacy.md section 6).

No key-shaped value was found in fixtures. The hits are detector patterns and synthetic strings (`test/evidence.mjs`, `test/node-manifest.mjs`, `scripts/node-manifest-check.mjs`).

## Requests

- **S03:** SUITES lines for `trust-register`, `report-issue` and `error-exposure`, then flip their manifest lanes to `runner`. Also apply the wiring patch, and fix the 12 `worker/index.js` entries in the ratchet (return a code; log without user data).
- **Owner (#541):** attest each processor row and the `auth-methods` statement; choose a vulnerability contact that can be stated on the page and an incident-communication route; record a security review of the text; set `owner_review`. File the private report from the draft.
- **S11:** place the page once the register shows it as publishable.

## Unresolved risks

- The trust page is not published. Every processor row is unattested, and two sections wait on owner decisions.
- The issue-report defect stays live until S03 applies the wiring.
- The public exception-text sites stay live until S03 fixes them.
- Confirmations of kind `test` check that the named test still exists and contains the cited check. They do not check that the test passed; `npm test` does that.
