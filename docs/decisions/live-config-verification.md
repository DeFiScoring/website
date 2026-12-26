# Decision card: verify live billing, identity and data-provider configuration; external security review (#543)

**State:** undecided. The checklist below has not been run, so there are no outcomes yet.
**Deciding role:** the designated owner. The owner runs the checklist in the live consoles. **This session has no access to them, and none is needed.**
**Prepared:** 2026-12-15, S10, from main `4f50091a`.
**Related:** #126 (provider inventory), #127 and #469 (internal security work), #148 (scheduled jobs), #202 (outside-spend register), #223 (tiers and quotas), #255 (sign-in combinations).

## 1. Owner verification checklist
Record **outcomes only**: matches, differs, not configured or not checked, each with a date. Never record a value, an account identifier, a hostname, a key or a finding detail. A "differs" links the owning issue. Anything with security impact goes to private triage, not to a public issue.

| # | Item | Compare against (public repository facts) | Outcome | Date | Issue if it differs |
|---|---|---|---|---|---|
| B1 | Live price amount and currency for each paid tier | `worker/lib/tiers.js` `price_usd_month` (pro 15, plus 49, enterprise custom) and `pricing/index.html` | | | #223 |
| B2 | Checkout is available for each self-serve tier | Pricing page buttons | | | #223 |
| B3 | The customer portal is reachable from the account page | Account page link | | | #223 |
| B4 | Billing webhook deliveries reach the Worker and verify | `test/billing-webhook.mjs` (fixture only) | | | #126 |
| B5 | The customer portal lets a subscriber switch between the paid tiers | "Change plan" on the pricing page opens the portal; checkout is refused for an account that already pays | | | #223 |
| I1 | Each sign-in method the site offers is configured for the production origin | Sign-in page options; #255 matrix | | | #255 |
| I2 | No sign-in method is advertised that I1 marks "not configured" | Same | | | #255 |
| D1 | Each data provider in the #126 inventory: account active | #126 inventory | | | #126 |
| D2 | Each provider's plan and quota class is adequate for the scheduled jobs | #126 inventory; #148 | | | #126 |
| D3 | Each provider's key rotation date is known (yes or no only) | #126 inventory | | | #126 |
| N1 | Each notification delivery channel (email, Telegram) is configured | Alert channels in `tiers.js` | | | #228 |
| S1 | Scheduled jobs are observed running in production | #148 | | | #148 |

Re-run the checklist at each milestone gate, and after any billing or identity change.

## 2. External security review

| Option | What | Spend |
|---|---|---|
| (a) None for now | Rely on #127 and #469 | none |
| (b) Scoped external review of the deployed service after M1 | Vendor, scope and date chosen by the owner | yes: register a #202 row |
| (c) Penetration test before any paid institutional pilot | As (b), triggered by the pilot | yes: register a #202 row |

The record must state the revisit trigger, for example the first paid institutional pilot or any change to authentication. No vendor, price or date is asserted in public.

## 3. Rules
- Published prices are confirmed against the live billing configuration (B1) before any revised pricing copy is published.
- Differences are fixed under the owning issue, not here.
- Nothing in this file, the issue or its comments contains a secret, an account-private identifier, an internal hostname or vulnerability detail.

## Outcome (owner fills in)

| Field | Value |
|---|---|
| Checklist run date | |
| Items matching / differing / not configured / not checked | |
| Review option, reason and revisit trigger | |
| #202 row (if b or c) | |
