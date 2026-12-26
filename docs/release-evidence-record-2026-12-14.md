# Release evidence record, 2026-12-14 (#126, #133, #548, #583)

One dated record for the production identity of `defiscoring.com`, its
publishers, its prerequisites and the owner steps still open. It replaces
nothing: it links the earlier records on #126 (2026-12-10 19:26Z and 20:52Z,
2026-12-13 22:19Z, 23:06Z, 23:11Z and 23:20Z) and adds what happened since.

- **Read at:** 2026-12-14, 21:30–21:50 UTC, `main` = `df2de95d`.
- **Read by:** a repository session, read-only: GitHub REST API (GET only:
  workflow runs, job logs, check runs, deployments, issues) and offline
  commands on a checkout. No production host was contacted (the session's
  network blocks it), no credential was used, nothing was changed.
- **Owner reads quoted here** are the ones already posted on #126 on
  2026-12-13; they are marked as such and not re-read.
- **Withheld on purpose:** account identifiers, the account's `workers.dev`
  subdomain and every secret value. Credentials are named, never shown.

Every statement below is either dated evidence with its source, or marked
**UNKNOWN** with the reason, or **OUTSTANDING** with the condition that starts
it. No outcome is assumed.

## 1. Publishers (summary of `docs/publishers.json`)

The inventory is [`docs/publishers.json`](publishers.json); `test/publishers.mjs`
validates it and fails when a workflow job that deploys or uploads (a
`--dry-run` excepted), an npm script or a repository script that publishes is
not listed. The suite is not yet in `test/run.mjs` or any workflow, so CI does not run it; its runner line is pending on #200.

| id | Role | State on 2026-12-14 | Identity it reports | Retirement gate |
|---|---|---|---|---|
| `actions-deploy` (`deploy.yml` → `upload`) | primary | active: `2bef7707` and `df2de95d` published and verified | `/health` `release` and `/release.json` = full commit; message `deploy.yml <sha> run …` | not retired; its static half goes at pages-migration step R2 |
| `workers-builds` (app `cloudflare-workers-and-pages`) | second publisher | active: a production build on every `main` commit, including `df2de95d` at 21:41:30Z | none (`release: null`, HTML fallback at `/release.json`) | #548: card A1 below, then the windows in §8 |
| `pages-workflow` (`pages.yml` → `preview`, `production`) | candidate | active on `defiscoring-web.pages.dev` only | `release.json` = build revision | none; it takes over static at the cutover |
| `github-pages-legacy` (`pages-build-deployment`) | legacy, role **undecided** (#583) | building every `main` push; not seen answering the apex | none (`x-github-request-id` if it ever answered) | card A5, then the windows in §8 |
| `npm-deploy-script` | disabled | `npm run deploy` now exits 1 and names `deploy.yml` (#548) | n/a | retired; the test keeps it so |
| `owner-wrangler-rollback` | fallback | available; no rollback recorded | that of the restored version | never |
| `owner-worker-secrets` (`scripts/setup-worker-secrets.sh`) | config | available; no run recorded | UNKNOWN whether a secret change keeps `RELEASE_SHA` | never; verify after use |

## 2. Production identity (#126)

### 2.1 What production served, by record

| When (UTC) | Source | `/health` `release` (Worker stamp) | `/release.json` (static stamp) | Verdict |
|---|---|---|---|---|
| 2026-12-12 22:30:22 | attest 49034659891 | null | HTML fallback | `unknown-release` |
| 2026-12-13 10:04:50 | attest 49096188408 | null | HTML fallback | `unknown-release` |
| 2026-12-14 02:02:15 | attest 49195647749 (main `99b052b1`) | null | HTML fallback | `unknown-release`; also `worker-stamp-missing`, `static-stamp-missing`, `schedule-overdue`, `schedule-gap` |
| 2026-12-14 11:46:59 | deploy 49277670545 `verify` | `2bef770` | `2bef770` | `published-verified` (re-checked twice before it settled) |
| **2026-12-14 17:43:57** | **attest 49351321624** | **`2bef7707c8de`** | **`2bef7707c8de`**, served by Cloudflare | **`match`**, ledger publisher `github-actions`, serving version `0ede4a2d` (by commit) |
| 2026-12-14 21:40:55 | deploy 49398245653 `verify` | `df2de95` | `df2de95` | passed; version `e965f02b` |
| after 2026-12-14 21:41:30 | — | **UNKNOWN** | **UNKNOWN** | not observed: the Workers Builds production build of `df2de95d` (version `ecce8e6e`) finished 49 s after the Actions deploy, and no attestation has run since |

The Worker stamp and the static stamp come from the same publisher today
(`deploy.yml` writes both; the static site ships inside the Worker version).
They agree in every record above: both stamped, or both missing.

**Served revision on record: `2bef7707` at 2026-12-14 17:43:57Z.** That record
holds only until the next merge to `main` while Workers Builds is live, and
`main` moved to `df2de95d` at 21:33Z. Between them only tests, CI, the
changelog and `docs/contract-index.json` changed; `worker/`, `migrations/` and
`wrangler.jsonc` are identical, so the Worker code is the same either way.

### 2.2 Are the merged M0 corrections in the served revision?

Checked with `git merge-base --is-ancestor <merge commit> 2bef7707` on
2026-12-14. Every one is an ancestor (so also of `df2de95d`):

| PR | Merged (UTC) | Merge commit | Correction | Ancestor of `2bef7707` |
|---|---|---|---|---|
| #261 | 12-09 22:41 | `ce76a071` | #125 admin page accepts boolean `is_admin` | yes |
| #272 | 12-09 22:43 | `2b453380` | #120 RWA export from a typed snapshot | yes |
| #277 | 12-09 22:44 | `74eed3c1` | #122 portfolio RWA: no invented values | yes |
| #288 | 12-09 22:57 | `f2f6053d` | #73 missing FX rate stated, not 1:1 | yes |
| #326 | 12-10 00:03 | `224d209d` | #128 RWA modules: no default issuer | yes |
| #313 | 12-10 00:04 | `996b8d95` | #121 RWA asset score: no assumed issuer | yes |
| #412 | 12-10 16:57 | `171918fa` | #83/#106 causal fixture through the release gate | yes |
| #390 | 12-10 17:37 | `8e0e96d7` | #120/#124 partial or stale scan kept | yes |
| #363 | 12-10 18:36 | `57ad47ca` | #124 NFT status matrix | yes |
| #281 | 12-10 18:38 | `56b96606` | #123 NFT exhaustion is `unavailable` | yes |
| #392 | 12-10 18:39 | `9a78480a` | #124 outage fires no score alert | yes |
| #338 | 12-10 21:51 | `3d85a6db` | #129 RWA provenance copy | yes |
| #393 | 12-10 21:51 | `58b9b134` | #124 causal outage fixture | yes |
| #362 | 12-10 21:53 | `78647923` | #124 status through cache, badge, alerts | yes |
| #603 | 12-13 20:27 | `0a91d3ef` | unavailable inputs never produce a score | yes |
| #300 | 12-13 21:48 | `6fb7b5ec` | #173 legacy health score abstains | yes |
| #265 | 12-14 10:16 | `2d0c3ac7` | #119/#121/#122/#128 data-status contract | yes |

The canary passed on that revision (deploy 49277670545 `verify`: `worker-release`,
`site-release`, `www-redirect`) and the attestation read `match` at 17:43:57Z.
This is #126 criterion 7's second record. It does **not** close #106's
"confirmed live" gate on its own: the identity is not durable while Workers
Builds can replace it (§8, window W1).

### 2.3 Merged changes not in production

Production code = `2bef7707`'s Worker; nothing merged to `main` up to
`df2de95d` changes the Worker. What is not in production is the **D1 schema**
the code expects (§4): 20 migration files are not recorded as applied.

## 3. Prerequisites inventory (names only)

Status: **present**, **missing**, or **UNKNOWN** (with why). "Owner 12-13" =
the owner's read posted on #126 on 2026-12-13T23:06Z.

### 3.1 Production

| Name | Kind | Used by | Status | Evidence / why unknown |
|---|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Actions secret | `deploy.yml` `upload` | present (repository-level) | Owner 12-13; upload succeeded 12-14 21:40Z |
| `CLOUDFLARE_API_TOKEN` in environment `production` only | environment secret | same | **missing** as of 12-13; UNKNOWN since | Owner 12-13: "no environment secrets"; the environments API refuses this session (403) |
| `CLOUDFLARE_ACCOUNT_ID` | repository secret | none of the workflows | present (owner 12-13), unused | the account id is public configuration in `wrangler.jsonc` |
| Environment `production` | GitHub environment | `deploy.yml` `upload` | present; branch rule **missing** as of 12-13 | Owner 12-13: no reviewers, no wait timer, "No restriction"; 21 of the last 100 repository deployments used it at the first read; 22 counting the 21:39:51Z deployment of df2de95d |
| Protection of `main` | branch rule / ruleset | merge gate | **missing** | API 2026-12-14: `protected: false`, no rulesets |
| `D1_SCHEMA_READY_THROUGH` | repository variable | `deploy.yml` `candidate` | **missing** | candidate job 12-14 21:39:46Z: "repository variable D1_SCHEMA_READY_THROUGH is empty", 34 files unchecked |
| `D1_EVIDENCE_MAX_AGE_HOURS` | repository variable | `deploy.yml` `candidate`, `upload` | optional | #550, added 2026-12-24: maximum age of `release/d1-evidence.json` in hours; 168 (7 days) when unset (owner, 2026-12-24) |
| `ATTEST_HEARTBEAT_URL` | repository secret (owner-provisioned) | `attest.yml` scheduled `attest` job, heartbeat step after the evidence upload | **missing** (not yet set; added after this record's reads) | external completion heartbeat for the scheduled attestation (#573). The step reference arrived with #681; the owner chose the service on 2026-12-15 and provisioning is pending (`docs/release-evidence.md`, "External completion heartbeat"). With the secret unset, `scripts/attest-heartbeat.mjs` prints a setup-pending warning. The URL is a credential: secret only, never in comments or logs |
| Token scope ("Edit Cloudflare Workers", one account) | token property | upload | UNKNOWN | not readable from a repository; owner confirms in Cloudflare |
| `HEALTH_DB` → D1 `defi_health` | Worker binding | Worker | present | upload log 12-14 21:40:40Z lists it |
| `PROFILE_CACHE`, `DEFI_CACHE` | KV bindings | Worker | present | same log (namespace ids withheld) |
| `AI` | Workers AI binding | Worker | present | same log |
| `ASSETS` → `_site` | static assets | Worker | present | same log |
| `CF_VERSION_METADATA` | version metadata binding | Worker `/health` | added to `wrangler.jsonc` 2026-12-23 (#585), after this record's reads; present from the next deploy | the Worker's own version id; nothing to provision |
| Routes `defiscoring.com/*`, `www.defiscoring.com/*` | Worker routes | Worker | present | same log, "Deployed defiscoring triggers" |
| 4 crons (`17 3 * * *`, `*/5`, `*/15`, `*/30`) | triggers | Worker | present | same log |
| `workers.dev` alias (`defiscoring.<account>.workers.dev`) | `workers_dev: true` | — | present; it is the **production** Worker, not staging | `wrangler.jsonc`; same log |
| Worker secrets listed in `SECRETS.md` §1 (23 names) | Worker secrets | Worker | UNKNOWN | `wrangler secret list` needs a token; not run |
| D1 schema at the level `main` expects | database state | Worker | **missing**: 20 files pending (§4) | owner export 12-13 (14 recorded); no export since |
| DNS for apex and `www` | zone records | routing | UNKNOWN | DNS is not readable from here; production is answered by Cloudflare (17:43:57Z `served_by: cloudflare`) |
| TLS, zone and cache settings | Cloudflare zone | routing | UNKNOWN | dashboard only |
| Workers Builds settings | Cloudflare | second publisher | present as of 12-13 (owner read); UNKNOWN since | check runs show it still building `main` at 21:41:30Z |
| Node 22 | `.node-version` | build, upload | present | `scripts/toolchain-check.mjs` in every job |
| Ruby for the Jekyll build | `.ruby-version` vs workflow `ruby-version` | Jekyll build | **disagree**: `.ruby-version` says `3.3.5`; every CI Jekyll build (`deploy.yml` `build`, `pages.yml`, `tests.yml`) installs `3.3.14` through `ruby/setup-ruby` with an inline `ruby-version: '3.3.14'` (ubuntu-latest 26.04 has no 3.3.5 build), so CI uses 3.3.14 and does not read `.ruby-version` | build job 12-14 success was on 3.3.14. `.ruby-version` (3.3.5) is read by local version managers and any builder that honours the file (whether Workers Builds does is not shown from here); the declared and the CI version differ, and `Gemfile.lock` pins no Ruby |
| Wrangler 4.172.1 | `package-lock.json` | upload | present | upload log: "wrangler 4.172.1" |
| `checks: read` for the attestation token | workflow permission | #548 second-publisher detection | **missing** | `attest.yml` grants `contents: read`, `actions: read` only (workflow change: S03) |

### 3.2 Preview (kept separate on purpose: #126 criterion 6)

| Name | Kind | Used by | Status | Evidence / why unknown |
|---|---|---|---|---|
| `CLOUDFLARE_PAGES_API_TOKEN` for `pages-preview` | secret (environment or repository) | `pages.yml` `preview` | available to the job; **scope UNKNOWN** | the `pages-preview` deployment succeeded 2026-12-12 18:27Z (run 49009745658). A job with `environment:` also resolves repository secrets, so success does not show the token is environment-scoped (#134) |
| `CLOUDFLARE_PAGES_API_TOKEN` for `pages-production` | secret (environment or repository) | `pages.yml` `production` | available to the job; **scope UNKNOWN** | production uploads succeeded 12-14 (runs 49277670514, 49398245492); scope not shown, as above |
| Same token at repository level | repository secret | — | UNKNOWN | secrets API refuses this session; owner 12-13 listed only the Worker token and account id |
| Pages token scope (Pages Edit only) | token property | — | UNKNOWN | #134 rehearsal R134-a not done |
| `pages-preview` required reviewers | environment rule | preview | present (inferred) | the 12-12 deployment sat in `waiting` from 18:26:11Z to 18:27:23Z; a wait timer would also explain that, so the rule is not proven |
| `pages-production` branch rule `main` | environment rule | production | UNKNOWN | environments API refuses this session |
| `PAGES_PREVIEWS` | repository variable | `pages.yml` `intent` | present (`true`) | owner 12-13 |
| `PAGES_API_BOUND` | repository variable | production verify | missing (intended until the binding exists) | owner 12-13: only `PAGES_PREVIEWS` exists |
| `RELEASE_STATIC_PUBLISHER` | repository variable | `attest.yml` `attest` and `settle`: Release ledger and the evidence report | missing (intended: unset reads as `worker`, which is true until the Pages cutover) | added 2026-12-18 (S20, after this record's reads). Who serves `/release.json`: set it to `pages` at cutover steps 2–4 (`docs/pages-migration.md`), never before. With `pages`, the report judges the static release on its own `pages.yml` record (`docs/release-evidence.md`, "Static release per component"). Any other value fails the step (exit 2) |
| Pages production binding `API` → `defiscoring` | Pages project | router | UNKNOWN | dashboard only |
| Pages preview bindings: none | Pages project | isolation | UNKNOWN | dashboard only (#134 OWNER-134-2) |
| Workers Builds preview versions | Cloudflare | branch heads | present, and **wrong**: versions of the production Worker with production D1, KV, AI and secrets | owner 12-13; preview check runs on PR heads 12-14 |
| A staging Worker with its own D1/KV | Cloudflare | #80, #570 rehearsals | **missing** | `wrangler.jsonc` has no `env.staging` |

Hand-offs already recorded (#126 criterion 5): the Node/Wrangler mismatch to
#130 (fixed by #264), the preview-token gap to #134.

## 4. D1 `defi_health` (corrected numbers)

The 12-13 numbers on #126 (18 pending; gate `0001-0021,0023-0028,0032,0034,0036-0038`)
were computed at `78727bc`. Since then `main` added
`0022_routing_revisions.sql` and `0039_chain_checkpoints.sql`. At `df2de95d`
(34 migration files), against the owner's 12-13 record (14 rows: `0001`–`0013`,
`0015`; `stripe_events` made by hand):

- `node scripts/release-schema-gate.mjs --suggest` on that record:
  `0001-0013,0015`, **20 pending**: `0014`, `0016`–`0028`, `0032`, `0034`,
  `0036`–`0039`.
- On the record after a full `migrate:remote`: **`0001-0028,0032,0034,0036-0039`**,
  nothing pending. This is the value for `D1_SCHEMA_READY_THROUGH` after card A3.
- Offline replay (node:sqlite, 2026-12-14): the 14 recorded files plus a
  hand-made `0014`, then the 20 pending files in order, one transaction each:
  all 20 apply, `foreign_key_check` empty, `integrity_check` ok. This is a
  replay of the files, not of the production schema; the 12-13 full
  `sqlite_master` comparison covered files up to `0038`, not `0022` and `0039`.
- Whether anything changed in production D1 since 12-13 is UNKNOWN: no export
  since.

## 5. Attestation evidence (#133)

`attest.yml` is scheduled hourly (`23 * * * *`), but only **6 scheduled runs
exist in total** (first on 2026-12-11), and none has been dispatched by hand.

| Run | Created (UTC) | main | Result |
|---|---|---|---|
| 48779673761 | 12-11 12:09 | `0172ce4c` | failure |
| 48939054378 | 12-12 05:58 | `3e6ba0de` | failure |
| 49034659891 | 12-12 22:30 | `39e1c616` | `unknown-release`; publisher unidentified; `legacy-pages-building` |
| 49096188408 | 12-13 10:04 | `39e1c616` | `unknown-release` |
| 49195647749 | 12-14 02:02 | `99b052b1` | `unknown-release`; stamps missing; `schedule-overdue`, `schedule-gap` 2/24, longest gap 16 h |
| 49351321624 | 12-14 17:43 | `2bef7707` | **`match`**, publisher `github-actions`, deploy run 49277670545; attention: `schedule-overdue` (15.7 h), `schedule-gap` 2/24, `legacy-pages-building` (100 runs in 30 d, last 11:39:14Z) |

No scheduled run between 17:43:50Z and this record (21:47Z). At this cadence
an out-of-band publish is not caught "within one interval" (#133 criterion 4
holds in fixtures only), and the 24-hour and 7-day windows below cannot be
evidenced hourly. Cause and remedy: card A6 (#573).

## 6. Cutover and failback

Not duplicated here; the procedure is in [`docs/pages-migration.md`](pages-migration.md):

- preconditions and order: *Cutover — owner, in this order* (steps 1–7). It
  must not start while a second publisher can redeploy the Worker with its
  routes, i.e. before card A1;
- failback: *Rollback* (whole frontend back to the Worker, valid until R2; a
  bad Pages deploy; the API Worker alone), and *Rollback rehearsal* (not done);
- retirement order: *Retirement plan* R1–R4. R1 (GitHub Pages) follows the
  gate in `docs/publishers.json`, which does not wait for the cutover if the
  owner records GitHub Pages as unused.

Worker rollback outside a cutover: `docs/release-publisher.md` §6. Rollback
target on record (ledger, 17:43Z): `2bef7707`, version `0ede4a2d`.

## 7. Retirement evidence (#583)

| Path | Evidence so far | Met? |
|---|---|---|
| GitHub Pages | Owner 12-13: source branch `main` `/`, live at the `github.io` project address. 12-14: `github-pages` deployments for `2bef7707` (11:40:02Z) and `df2de95d` (21:33:46Z); 100 builds in 30 days; at 17:43:57Z the apex was served by Cloudflare. DNS records and custom-domain setting: UNKNOWN (not readable here) | no: role undecided, source not set to None |
| Workers Builds | production builds on every `main` commit through `df2de95d` | no: card A1 not done |
| `npm run deploy` | neutralised 2026-12-14 in this change | yes (repository) |
| Worker static assets | not to be retired before the Pages cutover and a rehearsed failback (R2) | not started |

## 8. Observation windows — all OUTSTANDING

None of these has started. Each starts only on the condition named; no
outcome is recorded until it has run its full length.

| # | Issue | Window | Starts when | Evidence to paste |
|---|---|---|---|---|
| W1 | #548 | settle checks at 0, 5 and 30 minutes after a release | the first Actions release after card A1 | three `verify_only` run links with times, on #548 |
| W2 | #548 | the same after the following push to `main` | the next merge after W1 | same, on #548 |
| W3 | #548 | 5 consecutive `main` commits with no "Workers Builds: defiscoring" check that lacks a preview URL | the first merge after card A1 | the 5 commit SHAs and their check-run lists, on #548 |
| W4 | #548, #133 | 24 h of scheduled attestation `match` with publisher `github-actions` (also #133 criterion 2, repeated) | the first Actions release after card A1 | attestation run links covering 24 h; needs card A6 or hourly dispatches, otherwise it cannot be shown |
| W5 | #583 | 14 days with no GitHub Pages build while `main` moves (`legacy_pages.retirement_evidence: met`) | GitHub Pages source set to None (card A5) | the release-evidence summary on day 14 |
| W6 | #583 | 7 days in which no evidence has `served_by: github-pages` | card A5 | the evidence artifacts of those 7 days; needs about hourly evidence (card A6) |

## 9. Owner action cards

Each card: who, which credential or role (by name only), exact steps, and what
evidence to paste where. No session performs these.

### A1. Workers Builds: record, then remove the production deployment; decide previews (#548)
- **Who / access:** repository owner, Cloudflare dashboard access to the
  `defiscoring` Worker's Builds settings. No token change.
- **Steps:**
  1. Workers & Pages → `defiscoring` → Settings → Builds (read-only): note the
     repository, production branch, build command, deploy command,
     non-production branch builds setting and command, build variable names.
     Deployments: the active version id and percentage.
  2. Paste that on #548 **before** changing anything.
  3. Either **Disconnect**, or set the production deploy command to
     `npx wrangler versions upload`.
  4. Previews: turn off non-production branch builds, or record on #548 why
     they stay (they run with production bindings, #80).
  5. Then card A2.
- **Evidence:** on #548: the recorded settings, which option was taken, the
  preview decision, with the date.
- **Undo:** reconnect, or restore the recorded deploy command.

### A2. The first Actions-only release: 0/5/30-minute marker checks (#548)
- **Who / access:** repository owner or maintainer with Actions "Run workflow"
  on `main`; Cloudflare dashboard read for Deployments.
- **Steps:**
  1. Merge the next change to `main`, or run "Deploy to Cloudflare" on `main`.
     The end state must be `published-verified`.
  2. Run "Deploy to Cloudflare" with `verify_only` = true and `commit` = that
     commit three times: right after it ends, at +5 min and at +30 min.
  3. Deployments: one version at 100 %, message starting `deploy.yml <sha>`.
  4. Repeat 2–3 after the following push to `main` (W2).
- **Evidence:** on #548 the three run links with UTC times and the Deployments
  line; then a third record on #126 (draft in this session's comments).

### A3. D1 migration and the schema gate (#126, #82)
- **Who / access:** repository owner; a Cloudflare token that can edit D1 for
  the `defiscoring` account (used locally, never pasted); GitHub admin for the
  repository variable.
- **Steps:**
  1. Back up: a D1 Time Travel bookmark, or `npx wrangler d1 export defi_health --remote --output <file>`.
  2. `npm run migrate:remote` (20 files, `0014` … `0039`; `0014` is
     `CREATE TABLE IF NOT EXISTS` over the hand-made table).
  3. Read-only dump and readiness check (#391): expect `ready`.
  4. Settings → Secrets and variables → Actions → Variables:
     `D1_SCHEMA_READY_THROUGH` = `0001-0028,0032,0034,0036-0039` (re-run
     `node scripts/release-schema-gate.mjs --suggest <dump>` if `main` has new
     migrations by then).
- **Evidence:** on #126: date, the readiness output (no data rows), the
  variable value, and the next deploy run's `candidate` line saying `ready`.

### A4. Deploy token to the `production` environment, branch rule, protect `main` (#78)
- **Who / access:** repository admin; Cloudflare API-token management for the
  `defiscoring` account.
- **Steps:**
  1. Cloudflare → API Tokens: a new token from "Edit Cloudflare Workers",
     scoped to the `defiscoring` account only.
  2. GitHub → Settings → Environments → `production`: deployment branches
     "Selected branches" = `main`; add environment secret
     `CLOUDFLARE_API_TOKEN`. Required reviewers: owner's choice.
  3. Delete the repository-level `CLOUDFLARE_API_TOKEN` (and the unused
     `CLOUDFLARE_ACCOUNT_ID` secret if nothing else needs it); revoke the old
     token in Cloudflare.
  4. Settings → Rules: a ruleset on `main` requiring the test checks named in
     `docs/release-publisher.md` §3 step 2 (or the aggregate checks once #78's
     workflow change lands); block force pushes and deletion.
- **Evidence:** on #78: environment settings (reviewers, branch policy, secret
  names only), the ruleset's required checks, date. Then the next deploy run
  must still reach `published-verified`.

### A5. GitHub Pages role, then source None (#583)
- **Who / access:** repository admin (Settings → Pages); read access to the
  DNS provider for `defiscoring.com`.
- **Steps:**
  1. Decide and write on #583: unused, or a fallback (with the reason and
     rollback owner).
  2. Read-only: DNS has no apex or `www` record pointing at `*.github.io`;
     Settings → Pages shows no custom domain; note what the `github.io` project
     address returns.
  3. If unused: Settings → Pages → source **None**.
  4. Update the `github-pages-legacy` row of `docs/publishers.json`
     (`role_decision`, `state`) in a PR.
- **Evidence:** on #583: the decision, the DNS and settings reads, and the
  date of step 3, which starts W5 and W6.
- **Undo:** set the source back to branch `main`.

### A6. Why the attestation schedule fires about twice a day (#573)
- **Who / access:** repository owner (Actions settings); a decision, not a
  credential.
- **Steps:**
  1. Actions → "Attest production release": compare the scheduled runs with
     the hourly cron (6 runs since 12-11; gaps up to 18 h).
  2. Decide the remedy recorded as open on #573/#599: rely on GitHub's
     schedule, add the `workflow_run` settle checks (#548; a workflow change),
     an external heartbeat, or a Worker cron that dispatches the workflow
     (would need a token with Actions write, environment-scoped).
  3. Until then, dispatch the attestation by hand during W4 and W6.
- **Evidence:** on #573: the decision and date; then the run list showing the
  new cadence.

## 10. Decisions still open (not made here)

- GitHub Pages: unused or fallback (#583, card A5).
- Workers Builds: disconnect or `versions upload`; branch previews off or kept (#548, card A1).
- Attestation cadence remedy and `--fail-on` (#573, card A6).
- Whether `workers_dev` stays on: it exposes the production Worker on a second hostname (#80).
- Promotion model for #81.
