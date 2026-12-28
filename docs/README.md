# Documents

`docs/` is not published on the site. Start with
[`CLAUDE.md`](../CLAUDE.md) for the rules and [`STATUS.md`](STATUS.md) for the
current state.

**Record** means: true on its date, and not updated. **Outdated** means: do not
rely on it, with the reason.

## Work here

| Document | What it is for |
|---|---|
| [CONTRIBUTING.md](CONTRIBUTING.md) | Identity rules and private security reports |
| [process/coordination.md](process/coordination.md) | Claims, branches, merges, handoffs |
| [process/shared-files.md](process/shared-files.md) | Shared files, migration slots, test registration |
| [identity-hygiene.md](identity-hygiene.md) | What must never be written in public |
| [security-quality.md](security-quality.md) | Security and quality checks in CI |
| [action-updates.md](action-updates.md) | Updating GitHub Actions |
| [workerd-runtime.md](workerd-runtime.md) | Tests in the local Cloudflare runtime |
| [ci-baseline.md](ci-baseline.md) | Comparing CI runs |

## Release and operate

| Document | What it is for |
|---|---|
| [DEPLOYMENT.md](DEPLOYMENT.md) | How production is published. **Outdated in one point:** it says that CI does not run `test/publishers.mjs`. It does |
| [release-publisher.md](release-publisher.md) | The Worker publisher, and the owner's steps |
| [release-guards.md](release-guards.md) | Preview states and required checks |
| [release-promote.md](release-promote.md) | Pages release: build once, verify, promote |
| [release-toolchain.md](release-toolchain.md) | Node and Wrangler versions |
| [release-evidence.md](release-evidence.md) | What a release must prove |
| [pages-migration.md](pages-migration.md) | Moving the site to Cloudflare Pages. Its status line is of 14 December |
| [smoke-checklist.md](smoke-checklist.md) | Checks on the live site |
| [release-evidence-record-2026-12-14.md](release-evidence-record-2026-12-14.md) | Record. Partly replaced by the next one |
| [release-evidence-record-2026-12-16.md](release-evidence-record-2026-12-16.md) | Record |
| [production-schema-inventory-2026-12-16.md](production-schema-inventory-2026-12-16.md) | Record of the production database |
| [ops/](ops/) | Runbooks |
| [rehearsals/](rehearsals/), [release-evidence/](release-evidence/), [release-gates/](release-gates/) | Rehearsals, evidence and gates |

## Accounts and administration

| Document | What it is for |
|---|---|
| [permissions.md](permissions.md) | Roles and actions |
| [step-up.md](step-up.md) | Confirming a sensitive action again |
| [admin-audit.md](admin-audit.md) | What the audit log records |
| [owner-lifecycle.md](owner-lifecycle.md) | Owner, delegates and revocation |
| [account-sign-in-methods.md](account-sign-in-methods.md) | Sign-in methods, sign-out, deletion |
| [session-contract.md](session-contract.md) | The administrator flag in the session answer |
| [access-classes.md](access-classes.md) | Which page needs which plan. Proposed, not approved |

## Scores and data

| Document | What it is for |
|---|---|
| [data-status.md](data-status.md) | What is known about a value |
| [state-vocabulary.md](state-vocabulary.md) | What a page shows when a value is missing |
| [scoring-currency.md](scoring-currency.md) | Why scores are computed in dollars |
| [legacy-row-options.md](legacy-row-options.md) | Old stored scores, with the owner's decision |
| [rwa-asset-score.md](rwa-asset-score.md) | Rule for tokenized assets. Draft |
| [rwa-report-snapshot.md](rwa-report-snapshot.md) | One snapshot for every report format |
| [coverage-inventory.md](coverage-inventory.md) | Chains and providers. Generated |
| [ai-output-inventory.md](ai-output-inventory.md) | Where a language model writes text |
| [api-migration.md](api-migration.md) | Old score endpoints and `/api/v1` |
| [models/](models/), [methodology/](methodology/) | Model cards and methods |
| [data-contracts/](data-contracts/), [schemas/](schemas/) | Contracts between modules |

## Pages and journeys

| Document | What it is for |
|---|---|
| [navigation-map.md](navigation-map.md) | How the screens connect |
| [navigation-walkthrough.md](navigation-walkthrough.md) | Script for a user test. Not run yet |
| [research-route-map.md](research-route-map.md) | Research routes and their data |
| [research-ui-handoff.md](research-ui-handoff.md) | **Outdated:** a snapshot of 10 December. `research-route-map.md` replaces its table |
| [research-journey.md](research-journey.md), [portfolio-journey.md](portfolio-journey.md), [reviewer-journey.md](reviewer-journey.md) | Build records of three journeys |
| [routing-acceptance.md](routing-acceptance.md) | Record of 16 December: routes and exports |
| [chart-catalogue.md](chart-catalogue.md), [chart-tables.md](chart-tables.md), [data-table.md](data-table.md) | Charts and tables |
| [accessibility-manual-pass.md](accessibility-manual-pass.md) | Protocol for a test with real devices |
| [design/](design/) | Design system and boards |

## Product and decisions

| Document | What it is for |
|---|---|
| [decisions/](decisions/) | Decision records and owner packets |
| [pricing-strategy.md](pricing-strategy.md) | Plans and prices |
| [claims-policy.md](claims-policy.md), [claims/](claims/) | What the site may claim. Proposed, not approved |
| [discovery/](discovery/), [trust/](trust/) | User research and trust pages |

## Other folders

| Folder | What it holds |
|---|---|
| [architecture/](architecture/), [api/](api/), [dev/](dev/) | Architecture, API and developer notes |
| [intel/](intel/) | The internal engineering tools |
| [validation/](validation/), [verification/](verification/) | Test evidence |
| [handoffs/](handoffs/) | Records, one folder per day |
| [changelog/](changelog/) | Released changes |
