# 3. Production-readiness evidence: revision, schema, deployment, smoke

**Issues:** #126 (exact production revision, prerequisites), #550 (CI03 D1 evidence), #82 (schema gate), #133 (continuous attestation), #573 (CI26 attestation gaps), #77 (smoke), #554 / #584–#586 (release-evidence verdicts).

**Method:** read-only GitHub REST (check runs, job logs, deployments, workflow runs). This session's network policy blocks the production host, so every production observation below comes from GitHub Actions job logs, not from an independent observer. That is itself an open item (3.6).

## 3.1 Revision

| Field | Value | Source |
|---|---|---|
| Last verified Actions release | `cabd152a5724f07d72ef003f0f380b232057f717` (merge of #689) | deploy run 49660245281 |
| Worker version | `f99a8a89-0fd1-486f-bdfd-2ca215a45480` | `release-record` job summary |
| End state | `published-verified` | `release-record` job |
| Prior verified release | `4f50091a1e9e`, run 49561999353 | same summary (`--last-verified`) |
| `main` at snapshot | `722ed63` (23:44:46Z), **not yet released**; its deploy had not started at 23:46Z | `GET /commits/722ed63/check-runs` |
| Served after 22:25:54Z | **unobserved**. Workers Builds finished at 22:17:02Z, before the Actions upload, so the verified version should still be active, but no read after `verify` exists | packet 02, 2.0 |

**Update 2026-12-16 00:20Z (Cloudflare API, read-only):** the verified version `f99a8a89…` was displaced at 23:47:01Z. Since 00:14:25Z, production has served `1ac8afdb…`, a Workers Builds deployment of `9efbc17`, the commit whose Actions `test` job **failed**. Full timeline: packet 02 §2.0b. The rows below describe the state at 22:25Z.

## 3.2 Deployment

| Lane | Commit | Result | Evidence |
|---|---|---|---|
| Worker (Actions, `production` environment) | `cabd152` | upload 22:25:07–22:25:36Z; verify 22:25:39–22:25:54Z | run 49660245281 |
| Worker (Workers Builds, second publisher) | `cabd152` | production build 22:12:36–22:17:02Z | check run "Workers Builds: defiscoring" |
| Pages (`pages-production`) | `cabd152` | "Production upload (credentialed)" 22:20:23–22:20:48Z; "Verify production" success | run 49660245275 |
| GitHub Pages legacy (`github-pages`) | `cabd152` | deployment created 22:12:29Z | deployments API |

## 3.3 Smoke

`scripts/smoke.mjs --base https://defiscoring.com --sha cabd152…` in the `verify` job (run 49660245281):

```
PASS  worker-health: ok:true
PASS  worker-release: cabd152 (settled after 1 re-check(s))
PASS  site-release: cabd152
PASS  home-page: html + HSTS
PASS  badge-svg: scored: "DeFi Score 581 Fair · 50% data"
PASS  www-redirect: 301 → https://defiscoring.com/?canary=www and https://defiscoring.com/pricing/?canary=www&x=1, each answered 200 text/html without a second redirect
```

Pages "Verify production" (run 49660245275), against the Pages deployment:

```
PASS  release: cabd152a5724
PASS  home: 200 html
PASS  headers: HSTS, CSP, XFO, nosniff
PASS  dashboard-noindex: noindex
PASS  badge-page: 200 html
PASS  not-found: 404 html
PASS  internal-files: 17 paths 404; worker source not served
PASS  api: 6 routes 503 api_not_bound
```

## 3.4 Schema (D1 `defi_health`)

| Fact | Evidence |
|---|---|
| Every release so far is **unattested** | `candidate` job on `cabd152`: "no D1_SCHEMA_READY_THROUGH attestation: schema readiness is not enforced for this release (37 migration file(s) in this candidate are unchecked)"; release record `schema: unattested` |
| Last read of production schema | Owner's read-only `sqlite_master` export, reported on #126 2026-12-13T23:20Z against `78727bc` |
| Result of that read | Matches its 14 recorded migrations plus a hand-made `stripe_events` table; 18 files pending (`0014`, `0016`–`0021`, `0023`–`0028`, `0032`, `0034`, `0036`–`0038`); offline rehearsal of all 18 applied cleanly |
| Migrations added to `main` since then | `0040_alert_store`, `0041_portfolios` (2026-12-14), `0042_derived_row_guards` (2026-12-14); `0039_chain_checkpoints` is also not in the 13 Dec pending list |
| Whether `npm run migrate:remote` has run since | **unknown** (no record on #126 or #550) |
| Repository gate ready, enforcement not applied | #550 comment 2026-12-14T22:31Z: `release-schema-gate.mjs --manifest` with named refusals, 95/95 tests; deploy patch `docs/handoffs/2026-12-14/S03-550-deploy.patch`, carried by conflicted PR #687 |

**Owner steps (from #126 and #550; none performed):**

- [ ] Back up the database (Time Travel bookmark or `wrangler d1 export … --remote`).
- [ ] Run `npm run migrate:remote` from the released commit.
- [ ] Run the read-only dump and `node scripts/schema-readiness.mjs` against it; expect `ready`.
- [ ] Decide the evidence source for #550: a reviewed committed manifest (no credential in CI) **or** a read-only D1 token. Decide the maximum evidence age and who may approve older evidence.
- [ ] Produce the first manifest with `scripts/schema-readiness.mjs --emit-manifest` and confirm `release-schema-gate.mjs --manifest … --max-age-hours <n>` prints `ready`.
- [ ] Set `D1_SCHEMA_READY_THROUGH` to the value `release-schema-gate.mjs --suggest` prints after the migration (the 13 Dec value no longer covers `0039`–`0042`).
- [ ] Then let #687 (or a fresh PR with the #550 patch) land; applying it before a manifest exists stops every deploy.

## 3.5 Continuous attestation

| Fact | Evidence |
|---|---|
| Scheduled attestation ran 4 times since 2026-12-12 (hourly intended) | `GET /actions/workflows/447613001/runs?created=>2026-12-12`: 4 `schedule`, 33 `pull_request` |
| Last scheduled run | 2026-12-15 14:12Z, run 49559975428, **failure**: "production release is behind: both report `25581386cfaf`, an ancestor of main's head `0a7623000879`; 3 commit(s) not deployed"; publisher `github-actions` |
| Second publisher check | "not read" in that ledger |

This is the gap #573 (CI26) describes. GitHub throttles scheduled workflows; the owner may want an external heartbeat.

## 3.6 Prerequisites inventory (names only, #126)

| Item | Present in repo | Production state |
|---|---|---|
| Worker `defiscoring`, compatibility date `2025-04-01` | yes | serving (3.3) |
| Bindings: `ASSETS`, `AI`, `PROFILE_CACHE` (KV), `DEFI_CACHE` (KV), `HEALTH_DB` (D1 `defi_health`) | `wrangler.jsonc` | `/health` ok; individual bindings not attested |
| Crons: `17 3 * * *`, `*/5`, `*/15`, `*/30` | `wrangler.jsonc` | **unknown** (#148, #543 S1) |
| Node 22 (`.node-version`), Wrangler `^4.172.1` (lockfile pin) | yes | used by run 49660245281 |
| Deploy token in environment `production` | workflow reads `secrets.CLOUDFLARE_API_TOKEN` in that environment | presence not readable from here (secrets API refused); repository-level copy removal unconfirmed |
| Pages token `CLOUDFLARE_PAGES_API_TOKEN` in `pages-production` / `pages-preview` | `pages.yml` | production upload succeeded, so present |
| Worker secrets (provider keys, OAuth, billing) | `scripts/setup-worker-secrets.sh` | unknown; owner verifies under packet 06 |
| Pending D1 migrations | 3.4 | unknown since 13 Dec |

## 3.6b #552 (CI05): Pages verifier and smoke matrix, acceptance against `main`

Run locally on the PR branch (`main` `580e24b` merged in): `node test/verify-pages.mjs` **82/82**; `node test/pages-pipeline.mjs` includes the `pages_bound` negatives.

| #552 acceptance line | Evidence on `main` (test name, abridged) | State |
|---|---|---|
| `/pricing/` 404 with headers fails | "unbound/bound: /pricing/ answering 404 with the security headers fails the headers check" | covered |
| bound `/api/auth/methods` as 404 HTML / 200 HTML / JSON without keys / without `no-store` | "…as 404 JSON … fails on the status alone"; "…without no-store fails"; 200-page rows in the smoke matrix | mostly covered; the 404 **HTML** and missing-keys cases were not seen by name. **Check** |
| bound `/health` with a non-expected release | "a deployment reporting another revision fails (exit 1)"; "/health reporting no release fails" | covered |
| unbound HEAD 503 without matching GET `api_not_bound` | "a HEAD 503 whose GET of the same path is not api_not_bound fails" | covered |
| both positive controls exit 0 | "a healthy unbound / bound deployment verifies (exit 0)" | covered |
| `pages_bound` fails on HTML, 3xx, 4xx, 5xx not listed | 404 page, 200 page and 301 redirect rows fail | 5xx row not seen by name. **Check** |
| no probe targets a path the Worker does not route | not checked here | **Check** |
| immutable URL and alias verified as two steps | `pages.yml` "Verify preview" and "Verify production" jobs | not re-read |
| `npm test` includes the fixtures and passes | 252/252 suites on the PR branch | covered |

**Decision needed (maintainer, not owner-only):** close #552 once the three "Check" rows are confirmed, or rebase PR #685 (fixes #551 and #552; conflicted) for the remainder. No owner setting is involved.

## 3.7 Still outstanding for #126 and #550

- An **independent** read of `/health` and `/release.json` (not from the deploy job), dated, with reader role. This session could not reach the host; allowing it or running it from the owner's machine closes the gap.
- The list of merged changes not in production at the time of that read.
- The second dated record #126 asks for once M0 corrections are live.
- The D1 steps in 3.4. A read-only query of the production D1 migration ledger through the owner's Cloudflare connection was **attempted on 2026-12-16 and blocked by the session's auto-mode permission check**, so it was never sent. The owner can run the same read from the dashboard (D1 → `defi_health` → Console): `SELECT count(*), max(name), max(applied_at) FROM d1_migrations;` Post only the count and the last migration name on #550.
