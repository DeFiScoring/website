# Commercial decisions: one page to answer

Prepared 2026-12-27. Five decisions that hold up the product, its wording and its launch. **Nothing here is approved.** Reply with the letters, for example "1 C, 2 A, 3 yes". Anything you skip stays as it is, and what depends on it stays off.

The row numbers are those of the owner list on #547, which has every other open decision.

| # | Decision | Recommended | Row |
|---|---|---|---|
| 1 | [What the site leads with](#1-what-the-site-leads-with-539) | C, later | 44 |
| 2 | [Wording that promises too much](#2-wording-that-promises-too-much-540) | A, all six | 47 |
| 3 | [Who gets personal reports first](#3-who-gets-what-223-743) | A, a few named accounts | 31, 35 |
| 4 | [Who signs assistants in](#4-who-signs-assistants-in-800) | A, our own Worker | 52 |
| 5 | [What may be switched on](#5-what-may-be-switched-on-834-873) | Nothing today | 82 |

## Already settled

| Question | Answer of 26 December 2026 |
|---|---|
| Name of the wallet score (#545) | "Credit score" stays. The FICO comparison and the lending claims go |
| Regulatory regimes (#544) | None is named. Control facts only |
| Personal report export | Pro and above |
| Daily API limit | Per customer, across all their keys |
| Switch for personal reports (#1019) | `pro_reports` is the only one |
| Saved reports, links, review telemetry | 365 days, at most 90 days, 180 days |
| Research assistant (#806) | Fixed wording, no model |
| Test server for ChatGPT and Claude | Yes, invented data only. You create the accounts and approve any cost |
| Recruiting participants | Not yet |

One answer is still missing for #545: was legal review obtained, or is the risk accepted without it?

## 1. What the site leads with (#539)

- **A.** The wallet credit score, as today.
- **B.** DeFi risk intelligence, with the wallet score as one product beside it.
- **C.** A now, and B once the first risk snapshot is published.

**Recommended: C.** No asset rating is published yet, so B would lead with something visitors cannot see.

Also needed: may the site say "Instant" (title and first screen)? No speed was measured. Recommended: remove the word.

Details: [positioning card](public-positioning.md).

## 2. Wording that promises too much (#540)

| Page | Today | Proposed |
|---|---|---|
| Audits | Every protocol score is linked to its audits | Protocol scores linked to their published security audits, where one exists |
| Dashboard | "AI-powered" risk profiler | "New · Risk profiler" |
| Dashboard | "Real-time TVL" | TVL and spot prices, each with its as-of time |
| Scanner | Detects every protocol you have used | Finds positions in the protocols we read |
| Pricing | A free score "instantly" | A free score without an account |
| Pricing | "SLA by contract" | Remove it until a service level is measured and offered |

- **A.** Approve all six.
- **B.** Approve some. Name them.

Then two short answers: is the claims policy approved, and may the two claims registers become one? Recommended: yes to both, and keep `docs/claims-register.json`, because it counts every match.

## 3. Who gets what (#223, #743)

What exists behind switches today:

| Feature | Plans in the code | State |
|---|---|---|
| Personal report and offline packet | Pro and above | Built, off |
| Client books, issued copies, links | Named accounts only | Built, off. Needs a signing key, a queue and a bucket |
| Hosted analysis | None | No price, no approved model, not offered |
| API keys and assistants | None live | Storage proposed. Needs a migration |

- **First personal reports: A.** a few named accounts, then all paid plans. **B.** All paid plans at once. **C.** Not yet.
- **Access map for the plans:** approve it, yes or no? Recommended: yes.
- **Not proposed, because they are pricing:** the number of portfolio imports and saved reports for each plan, a price for hosted analysis, and any spending limit. We have no buyer evidence for a number.

## 4. Who signs assistants in (#800)

ChatGPT, Claude and other assistants need a sign-in service that gives each one a limited, revocable token. The reading side is built and refuses everything until such a service exists.

| Option | What it is | For | Against |
|---|---|---|---|
| **A. Own Worker with Cloudflare's OAuth library** | A separate small Worker. Our present sign-in stays the only account | No new company sees customer identities. Grants end where our consent records are | We run and patch it. It keeps its grants in KV, so our own database check on every read has to stay |
| **B. Cloudflare Access** | Cloudflare's product for controlling who may open an internal tool | Little code | Made for a company's own staff and invited people. It would be a second login beside our accounts |
| **C. An outside identity company** | A hosted service | Support and certificates from the vendor | A contract, a price and a new processor of personal data. None was compared, because that needs quotes |

**Recommended: A.** Version 1 of the library (October 2026) runs the sign-in and the reading side in separate Workers and supports the 2026-07-28 protocol. Sources: [release note](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/), [guide](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/), [Access for MCP servers](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/). Read on 2026-12-27; we have not run the library.

Your "A" allows us to build it against the sample-data test server. It does not allow a live service, an account or a purchase.

**Follow-up for engineering:** our server offers protocol versions up to 2025-11-25. The 2026-07-28 version has to be added and tested with real assistants.

## 5. What may be switched on (#834, #873)

Each product has its own row in the [launch matrix](launch-matrix.md). All 15 are waiting.

| Product | What is still missing |
|---|---|
| Developer sandbox page (invented data) | Merge, then your yes. The lowest risk of the list |
| Analysis page with the included calculation | Merge, a phone test, then your yes |
| Personal reports | Decision 3, a phone, a screen reader and a paper print |
| Production API and assistants | The migration hold, decision 4, licensed sources for real ratings |
| Client reports | Signing key, queue, bucket, and a second person to review |
| Paid analysis | An approved model, measured quality, a price you set, and confirmed charging |

**Recommended: nothing today.** The migrations and the deploy come first.

## Smaller questions from the same work

| Question | Recommended |
|---|---|
| May the third-party script files in `assets/vendor/` skip the name-and-address check? They contain 394 matches from their own authors (#1731) | Yes, that folder only, because each file is pinned by checksum |
| Where may browsers send reports of blocked scripts? (#1731, row 93) | Our own Worker, counts only, no page address |
| How long are daily API counts and event receipts kept? (#867) | None. A number of days from you |
| How long is a copy kept when a challenged answer is never decided? (#1809) | 180 days, as for a decided one |

## Record

A session copies your answers here and on the card of each decision, with the date and the role. It fills in nothing by itself.

| # | Answer | Date | Record |
|---|---|---|---|
| 1 | | | |
| 2 | | | |
| 3 | | | |
| 4 | | | |
| 5 | | | |
