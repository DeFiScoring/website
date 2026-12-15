# Pro reports and product shell: evidence record (#743, #774–#782, #809–#820)

- **Branch:** `claude/inspiring-carson-zplqv9`
- **Base:** `main` @ `cabd152`
- **Claim:** #200, comment 7753108165

All data is synthetic. No production setting, secret, binding, billing record, DNS entry or deployment was changed. Every new route and screen is behind a flag that is off by default.

## What landed

| Area | Files |
|---|---|
| Shared core | `assets/js/pro/canon.js`: canonical JSON, SHA-256 (checked against @noble), exact decimals |
| #774 | `assets/js/pro/capabilities.js`, plus `worker/handlers/reports-v2.js` (`GET /api/v2/reports/capabilities`) |
| #775 | `assets/js/pro/revision.js`, `docs/data-contracts/report-revision.md`, `test/fixtures/pro-reports/ex-104.json` |
| #776 | `assets/js/pro/library.js`, `dashboard/reports.html`, `assets/js/pro/reports-app.js` |
| #777 | `assets/js/pro/composer.js` |
| #778 | `assets/js/pro/export.js` |
| #779 | `worker/lib/pro/books.js` |
| #780 | `worker/lib/pro/issuance.js` |
| #781 | `worker/lib/pro/distribution.js` |
| #782 | `worker/lib/pro/schedules.js`, `assets/js/pro/compare.js` |
| #779–#782 storage | `test/fixtures/pro-reports/proposed-pro-reports.sql` (slot requested on #200) |
| #809 | `assets/js/pro/shell.js`, `_includes/dashboard/pro-shell.html`, `_layouts/dashboard.html` (one include line), `_data/nav.yml` (one flagged item), `_config.yml` (`pro_reports`, `pro_shell`: false) |
| #810–#816, #818, #819 | `inbox.js`, `alert-cases.js`, `coverage-ledger.js`, `dossier.js`, `asset-sections.js`, `exposure.js`, `scope.js`, `admin-console.js` (all under `assets/js/pro/`), plus `test/fixtures/pro-admin/admission.json` (**fixture**, not #785's decision) |
| #817 | `assets/js/pro/plans.js`, `pricing/index.html` (flagged section and row), `assets/css/pricing.css` (fixes 29px overflow at 320px, present before this change) |
| #820 | `assets/js/pro/trust.js`, `trust/index.html`, `scripts/publish-manifest.json` (`trust` added to top-level; reviewed allowlist change) |

## Test record

| Suite | Kind | Result |
|---|---|---|
| `test/pro-reports.mjs` | node, no network | 97/97 |
| `test/pro-review.mjs` | node, D1 shim with every migration plus the proposed SQL | 56/56 |
| `test/pro-product.mjs` | node | 107/107 |
| `test/pro-ui.cjs` | Chromium, `_site/` | 30/30 |
| `test/pro-shell.cjs` | Chromium, flag-on build plus `_site/` | 24/24 |
| `npm test` (whole suite) | node | 251/251 suites, 14141/14141 checks |

`test/site-build.mjs` and `test/pages-router.mjs` list every built page. They now include `/dashboard/reports/` and `/trust/`, and the dashboard count is 25 instead of 24. Both pages are built while their flags are off: Reports is noindex and not linked from navigation, and Trust is not linked.

Expected and observed values (EX-104):

| Check | Expected | Observed |
|---|---|---|
| Baseline LTV and HF | 0.64 and 1.25 | 0.64 and 1.25 |
| −15% HF and buffer | 1.0625 and 500 | 1.0625 and 500.00 USD |
| −20% | at threshold | HF 1, `at_threshold`. −21% is a `scenario_breach`. |
| Wallet subtotal | "1 of 3 assessed" | "1 of 3 assessed", with no share of value |
| Reordered rows | same digest | same digest |
| Changed input, sections, audience or model | new digest | new digest |
| Section order only | same digest | same digest |
| Specimens re-imported by Python `csv`/`json` | complete, partial, empty and redacted all match | all match |

Failure cases exercised:

- **#774:** plan lapse between preview and download; unknown plan; quota counter unavailable or exhausted; revoked membership; foreign book; source-restricted.
- **#776:** storage full or denied, with no false saved badge; account change; 50 mixed statuses.
- **#777–#778:** stale evidence; missing FX; zero debt; formula injection; Unicode and long notes.
- **#778:** download cancelled, blocked or unsupported; no print support.
- **#779:** self-approval; expired mandate; reviewer race; invalidation.
- **#780:** idempotency key reuse; duplicate delivery; render failure; bounded retries; missing object; checksum mismatch; interrupted signing; withdrawal during render; no archive consent; no signer.
- **#781:** expiry; revocation; conditional request after expiry; correction; withdrawal; restore from backup.
- **#782:** duplicate ticks; DST in London and New York; downgrade pause; resume, skip and cancel.

**Not run:**

- `test/pro-ui.cjs` and `test/pro-shell.cjs` are not in CI yet; the workflow step is requested from S03.
- The storage-denied page check logs three `pageerror: denied` lines from older site scripts (onboarding and others) that read `localStorage` outside a try. The Reports page itself handles the denial; those scripts were not changed.

## Remaining exclusions, blocked items and owner-only items

### Needs S03 (shared files; requested on #200)

1. Route `/api/v2/reports*` in `worker/index.js` to `handleReportsV2(request, env, { session: requireSession, now, r2: env.PRO_REPORTS_R2, queue: env.PRO_REPORTS_QUEUE })`.
2. Register SUITES lines for `pro-reports`, `pro-review` and `pro-product`, with manifest entries.
3. Add the browser steps `node test/pro-ui.cjs` and the flag-on rehearsal build with `node test/pro-shell.cjs`.
4. Allocate a migration slot for `proposed-pro-reports.sql`.

### Blocked on upstream issues

| Item | Blocker |
|---|---|
| Real wallet and portfolio data into a report | Pages that write the `defiscoring.pro.handoff` session key: portfolio, watchlist, research and loan detail (#810 screen). The Reports page accepts the hand-off; no existing page writes it yet. |
| #810–#816, #818 and #819 screens | Contracts and tests are done. Screens inside the existing inbox, alerts, protocol, research, settings and admin pages depend on #719/#720/#791, #721/#757/#792, #729/#760, #730/#763, #728/#731/#732, #768–#771, #735 and #739/#740. |
| #818 admission | The real admission file comes from #785. The fixture marks every production candidate pending or denied, and `CONTROLS_LIVE = false`. |
| #744 field permissions | `restricted_fields` and source `permits` are inputs here. The policy that fills them is #744's. |

### Owner-only (prepared, not done)

| Item | What to do |
|---|---|
| Release decision | Set `pro_reports: true`, and optionally `pro_shell: true`, in `_config.yml`. With `pro_reports` on, the pricing row "PDF report export, Pro —" is replaced by "Personal reports … ✓" for Pro. This is a public plan claim and needs the owner's sign-off under #834. |
| Restricted features | Set `PRO_REPORT_FLAGS` (`client_books`, `report_issuance`, `report_sharing`, `report_sync`) and approve allowances. Provision the R2 bucket, Queue and Browser Run bindings, and the issuance signing key as a secret plus a published public key. None of this is in the repository. |
| Human evidence | Phone and desktop frame links, a phone recording, the paired task study (#805), a manual screen-reader pass and a print visual review on paper. Automated keyboard, reflow and recovery checks are recorded above; these human steps are not. |
