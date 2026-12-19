# 6. Account, identity, billing and provider configuration: owner verification

**Owner only, in the live consoles.** Record **outcomes only** (matches / differs / not configured / not checked, with a date). Never record a value, an account identifier, a key, a hostname or a finding. Anything with security impact goes to private triage (packet 05).

Primary card: `docs/decisions/live-config-verification.md` (#543). Its outcome table is blank on `main` `722ed63`. This packet adds the items other packets surfaced.

## 6.1 Billing (#543 B1–B4, #223)

| # | Verify | Compare against (public repository fact) | Issue if different |
|---|---|---|---|
| B1 | Live price and currency per paid tier | `worker/lib/tiers.js` `price_usd_month` (pro 15, plus 49, enterprise custom); `pricing/index.html` | #223 |
| B2 | Checkout works for each self-serve tier | pricing page buttons | #223 |
| B3 | Customer portal reachable from the account page | account page link | #223 |
| B4 | Billing webhook deliveries reach the Worker and verify | `test/billing-webhook.mjs` (fixture only) | #126 |
| B5 | The production `stripe_events` table was created by hand and is unrecorded (owner export, #126 2026-12-13) | packet 03 §3.4 | #126 |

## 6.2 Identity (#543 I1–I2, #255, #566, #237, #238)

| # | Verify | Compare against | Issue |
|---|---|---|---|
| I1 | Each sign-in method offered (wallet, Google, e-mail) is configured for the production origin | sign-in page; #255 matrix | #255 |
| I2 | No method is advertised that I1 found unconfigured | same | #255 |
| I3 | Google OAuth callback is registered for the production origin only (plus any intended preview) | #566 browser test covers the flow, not the console | #566 |
| I4 | The private owner identity record exists; post the attestation as an opaque reference only | `docs/identity-hygiene.md` | #237 |
| I5 | Who holds GitHub admin and Cloudflare account admin; whether each uses 2FA (yes/no only) | — | #117, #243 |

## 6.3 Deployment accounts (from packets 02 and 03)

| # | Verify | Issue |
|---|---|---|
| A1 | Workers Builds settings recorded, then production deployment removed | #548 |
| A2 | Deploy token: exists only as a `production` environment secret, scoped to Edit Workers on the one account; repository-level copy deleted; old token revoked | #548, #134 |
| A3 | Pages token (`CLOUDFLARE_PAGES_API_TOKEN`) scope and environments (`pages-production`, `pages-preview`) | #134 |
| A4 | GitHub Pages: custom domain none / fallback; source set to None if unused | #583 |
| A5 | `production` environment deployment-branch policy is `main` only; required reviewers yes/no | #78 |

## 6.4 Data providers (#543 D1–D3, #126)

For each provider in packet 04 §4.1 (CoinGecko, DefiLlama, Alchemy, Moralis, Reservoir, Etherscan family, RPC endpoints, Snapshot, sanctions list):

| # | Verify |
|---|---|
| D1 | Account active (or keyless and intended) |
| D2 | Plan and quota class adequate for the cron schedule (`17 3 * * *`, `*/5`, `*/15`, `*/30`) |
| D3 | Key rotation date known (yes/no) |
| D4 | Plan's licence terms read (feeds packet 04 L1) |
| D5 | Reservoir: service still offered (yes/no) |

## 6.5 Operations

| # | Verify | Issue |
|---|---|---|
| N1 | Notification channels (e-mail, Telegram) configured | #228 |
| S1 | Scheduled jobs observed running in production (Cloudflare cron triggers log) | #148 |
| S2 | Workers AI binding: plan, usage ceiling, who receives billing alerts | #857, #861 |
| S3 | D1 backup / Time Travel retention known | #531 |

## 6.6 Recording

- [ ] Fill the outcome table in `docs/decisions/live-config-verification.md` (or post the same table on #543) with date and counts matching / differing / not configured / not checked.
- [ ] Open or link the owning issue for each "differs".
- [ ] Re-run at each milestone gate and after any billing or identity change.
