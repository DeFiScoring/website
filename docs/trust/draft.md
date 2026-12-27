# Security and trust page: draft and confirmation record (#541)

> **Superseded for the register (S17, 2026-12-17).** The statements, confirmation rows and processor list now live in `_data/trust_register.json`, and `scripts/trust-register.mjs` checks them (`test/trust-register.mjs`). The generated record is [`confirmation-record.md`](confirmation-record.md). `processors.json` is removed. Its 13 rows were re-derived from the Worker's call sites and the browser CSP at `a0141620`. That added Telegram, GitHub (the in-app issue form) and the static CDNs, and confirmed that The Graph is not called. This draft is kept for its history and the status-page resolution.

Status: **draft, not published.** Prepared by S15 on 2026-12-14 at `df2de95`. Publishing needs:
- the owner's attestation of each row marked "owner";
- a security review of the text;
- S11 placing the page (path, footer, sitemap) in the Node build;
- the claims lint over the published page (it runs over everything published, so it applies automatically).

No statement below may be softened into a weaker one. A statement that cannot be confirmed is dropped.

## Draft page text

> **How DeFi Scoring handles data**
>
> **What we receive.** Public wallet addresses you ask us to score or monitor. If you create an account: a sign-in identity (a signed wallet message, an e-mail address, or a Google account) and the wallets you link. If you subscribe: billing identifiers from our payment processor. We never ask for private keys or seed phrases.
>
> **Where it is processed.** The site and API run on Cloudflare Workers. Account data and cached scores are stored in a Cloudflare D1 database and a Cloudflare KV cache. Optional AI explanations run on Cloudflare Workers AI, from data we already store. Public chain and market data is read from the providers listed below.
>
> **Sign-in methods.** Sign-in with a wallet signature, an e-mail code, or a Google account.
>
> **Retention and deletion.** As stated in the [privacy policy](/privacy/) §6. You can download your profile and erase your account from the account page.
>
> **Processors.** *(rendered from one processor file shared with the privacy policy; see below)*
>
> **Reporting a vulnerability.** *(contact route stated on the page itself; see row C7)*
>
> **Incidents.** *(how incidents are communicated; see row C8)*
>
> Last reviewed: *(owner approval date)*

## Confirmation record

| # | Statement | Source | Status |
|---|---|---|---|
| C1 | Public wallet addresses are received to score or monitor | code: `/api/wallet-score`, alerts handlers | confirmed (code) |
| C2 | Account sign-in by wallet signature (SIWE), e-mail code, Google | code: `worker/handlers/auth-google.js`, `worker/lib/email.js`, SIWE flow (`test/flow.mjs`) | code confirmed; **owner** must confirm each is configured for the production origin (#543 checklist, identity rows) |
| C3 | Billing identifiers from the payment processor | code: `worker/lib/stripe.js` | code confirmed; **owner**: live configuration (#543) |
| C4 | Never asks for private keys or seed phrases | code: no route accepts them; SECURITY.md tells reporters to keep them out | confirmed (code). Re-check at review |
| C5 | Hosting and storage on Cloudflare Workers, D1, KV; AI on Workers AI | `wrangler.jsonc` bindings | confirmed (config) |
| C6 | Retention as in privacy.md §6; profile download and erasure on the account page | privacy.md; `test/dsar.mjs` | confirmed (policy + test) |
| C7 | Vulnerability reporting route | SECURITY.md uses GitHub private vulnerability reporting. A public page must not link the source repository (`test/claims.mjs` rule) | **owner decision**: a contact route that can be stated on the page (e.g. a security mailbox) |
| C8 | Incident communication | none recorded | **owner decision**; omit the section until decided |
| C9 | Processor list | `docs/trust/processors.json` (13 rows from code + privacy.md; superseded by `_data/trust_register.json`) | **owner** attests per row. See the mismatches below |

Excluded by rule: certification, "audited", uptime and compliance wording; internal hostnames, secret names, control detail. No encryption-at-rest or tenant-isolation statement is included, because neither has been confirmed (#541 research basis).

## Mismatches found (code against privacy.md §5)

- privacy.md lists **The Graph**, but no call to a Graph endpoint exists in `worker/` at `df2de95`.
- privacy.md does **not** list Stripe (billing), Google sign-in, the Gmail API (sign-in e-mails), Alchemy, Moralis, Reservoir, Snapshot or public RPC providers. All of them are called from `worker/`.
- **Superseded 2026-12-18 (merge of main into S15).** `docs/trust/processors.json`, `scripts/trust-hosts.mjs` and `test/trust-processors.mjs` were retired when main's trust register (`_data/trust_register.json`, `scripts/trust-register.mjs`, `test/trust-register.mjs`, #988) replaced the processor list. That register checks unlisted Worker hosts, CSP origins and template hosts. Three S15 checks are not carried over yet: a listed host the code no longer names (stale), a host listed twice, and a wildcard that must not cover the bare apex. The GitHub row and the issue-report statement now record the owner decision below.
- **Added 2026-12-17 (#541 host drift check).** `scripts/trust-hosts.mjs` maps every host named in `worker/` and in the CSP to a row (`hosts`) or to a listed non-processor with a reason. `test/trust-processors.mjs` fails and names any unlisted or stale host. The scan found six providers that were missing from processors.json. All are now draft rows with `owner_attested: null`, and none is in privacy.md:
  - **GitHub (issue reports).** The in-app report form (`worker/index.js`) sent the report text, page URL, connected wallet address and browser User-Agent to `api.github.com`, which turns them into an issue in the configured repository. That issue is public if the repository is public. **Owner decision 2026-12-17:** stop sending the wallet and the User-Agent. Done in `worker/lib/report-issue.js`, `assets/js/report-issue.js` and `dashboard/report.html`. The issue now carries only the report text, the page path (no query string or fragment) and the time. The server ignores those two fields if an older client still sends them. Covered by `test/report-issue.mjs`. Whether privacy.md must name GitHub is still for the owner.
  - **Telegram** (`api.telegram.org`) receives the chat id and the alert text.
  - **Google Fonts**: the browser sends it the visitor's IP address. Scripts come from this site since #1731. The CSP still allows **jsDelivr** and **unpkg**, but no page loads from them. Removing them from `script-src` is a policy change with its own approval.
  - **Browser-side public RPCs** (`eth.llamarpc.com`, `arb1.arbitrum.io`, `polygon-rpc.com`) receive the visitor's IP address and the wallet addresses being read.
  - The CoinGecko row now also lists `pro-api.coingecko.com`. Google sign-in lists `www.googleapis.com`, where its signing keys are fetched. The Snapshot call moved to `worker/lib/score.js`.
- Changing privacy.md is a legal-text change: owner review is needed (#544 legal-review list). S15 has not edited it. Once approved, privacy.md §5 and this page render from one file (#541 acceptance: "test compares them").

## Status-page promise (footer against api.md)

- `_data/footer.yml` has a "System Status" entry with an empty link, which renders as "System Status soon".
- `api.md` says "There is no separate status page yet".
- No status page exists. #254 (attainment view) has not shipped.
- **Resolution that needs no decision:** remove the footer entry until #254 ships, so the footer and `api.md` both say there is no status page. This is a copy patch handed to S11 (footer belongs to shared navigation). Test fixture to add with it: a footer entry with an empty link fails.

## Remaining #541 acceptance

The page placed and published; a confirmation row per statement enforced by a test (the build fails on the #541 fixtures); a processor file shared with privacy.md; the owner approves the attested rows; a security review of the text is recorded; the footer and api.md agree.
