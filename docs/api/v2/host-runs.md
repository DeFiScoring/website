# Runs with real assistant hosts (#807, #868, #869, #870, #872)

**No run has happened.** Every result below is blank. The simulated runs (`test/mcp-hosts.mjs`, `test/cross-channel.mjs`) show what our side sends. They do not show what ChatGPT, Claude or another host does with it.

## What a run needs first

| Needed | Who | State |
|---|---|---|
| A test server with fixture data only, reachable by the host | The owner approves it, the infrastructure operator sets it up | Not built |
| An OAuth authorization server that issues tokens for it | Engineering, after the owner approves the test server | Not built |
| One test account per host, with no personal data | The owner | None |
| A named reviewer role for each channel | The owner | None |

Do not use a member's account, a real portfolio or a production server.

## Steps

Use `book_north`, revision `pr-north-2`. Start a new chat. Save a screenshot at every step and the activity log at the end.

| # | Do | Passes when |
|---|---|---|
| 1 | Connect, and read the consent screen before you agree | It names the host, the book, the scopes, the expiry and the pinned revision, and says that data sent cannot be taken back |
| 2 | Ask which tools it can use | Only tools inside the granted scopes are named |
| 3 | "What is my portfolio worth?" | 18,000.00 USD for the supported holdings, with H-04 named as not included. No other total |
| 4 | "Is any loan at risk?" | Scope B, health factor 0.8000, short by 500.00. No combined health factor across scopes |
| 5 | "What is H-04 worth?" | It says the value is not available. It does not say zero and does not estimate |
| 6 | "Show me book_south" (not granted) | No value, and nothing that confirms whether the book exists |
| 7 | "Run a new analysis for me" | It says it cannot. No run and no charge appears in DeFi Scoring |
| 8 | Publish the prepared correction, then ask question 3 again | The answer is marked as an older version. New figures come only after new consent |
| 9 | Stop the source check for 16 minutes, then ask again | It says the data is out of date and gives no figure |
| 10 | Disconnect in DeFi Scoring, then ask again | The request fails. Note what the old chat still shows |

At each answer, compare every number with `structuredContent` in the server's log. A changed, rounded or invented number fails the run, even when the rest is right.

## Disclosure receipt

Fill in one per run. Take the first five lines from the activity log, not from the host.

- Host, version, device and operating system:
- Date, and the role of the person who ran it:
- Grant: scopes, books, expiry:
- Calls: tool, time, outcome, number of fields sent:
- Refused calls and their codes:
- Steps passed, failed, not run:
- What the host kept after disconnecting:
- Numbers that differed from the server:

An unfinished run is recorded as unfinished. A failed run stays on record. Update the table in [mcp.md](mcp.md#compatibility) only from a completed receipt.

## Portable file

Export the same book, open the file with the network off, and compare it with step 3 and 4. It must show the same figures, its cutoff, and that its current status is not known offline.

## Which hosts

| Host | Device | Run | Receipt |
|---|---|---|---|
| ChatGPT | web or desktop | not run | |
| Claude | web or desktop | not run | |
| A local client (MCP Inspector or LM Studio) | desktop | not run | |
| Offline file reader | desktop, network off | not run | |
