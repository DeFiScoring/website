# Q2 cross-channel rehearsal · #872

The same synthetic two-wallet fixture supplies the first-party report, the hosted claim verifier, the REST stress records, both remote MCP host profiles, the desktop reference client, and the authorized offline packet. A sealed evidence manifest records the exact revision, cutoff, allowed receipts and exclusions. Each channel digest binds its projected output and audience to that manifest. [Redacted fixture](../../test/fixtures/pro-acceptance/two-wallet.json) · [Case-level results and billing journal](2026-12-22-shared-cross-channel.json)

The rehearsal builds on #994 and #997 and runs on the #870 draft stack at `5c63c0a7`, including #867, #868 and #869. The checked-in results use that stack. A joint checkout with the #871 report draft at `5fc70fae` and the #864 typed-claims and Workflow draft at `de824505` passed all 143 checks. Its full report digest matched the #871 Chromium evidence. The combined agent suite passed 87 checks. The joint checkout reconciled one tablet CSS rule whose declarations had different ordering in the two drafts. [#864 draft](https://github.com/DeFiScoring/website/pull/1317) · [#871 browser evidence](https://github.com/DeFiScoring/website/blob/5fc70faeff55621b1b01547dc070e50e301455a0/docs/design/issue-713/multi-wallet-reports/evidence/results.json)

| Channel | Expected and observed | Scope and limitations |
|---|---|---|
| First-party Reports | USD 45,885 in assessed assets, 14 of 15 holdings assessed. The report also labels its broader coverage as 16 of 17 positions, including the two debt rows. Cold storage has USD 2,000 debt, HF 0.8000 and a USD −400 buffer. Main wallet falls to HF 1.0625 under −15% collateral shock. | Runs the actual report builder and local JSON serializer. The browser and PDF path is covered separately in [#1337](https://github.com/DeFiScoring/website/pull/1337). |
| Hosted explanation | The verifier accepts the Cold storage 0.8000 claim with its market receipt on the pinned view. It inserts coverage and the exclusion. Retrying or reopening the accepted result leaves the journal unchanged. | Mock Workers AI response and synthetic quote. The claim projects the baseline HF and its citation. Portfolio totals and scenario figures remain in the deterministic output. |
| REST v2 | Per-position stress carries the same scope-specific inputs, evidence time and exclusion. Main wallet reaches 1.0625 and Cold storage 0.6800 when each is shocked on its own. The corrected and historical reads retain their own evidence. | The existing stress route runs against authorised fixture records. A portfolio REST endpoint and live publication store were outside the rehearsal. |
| ChatGPT web and Claude desktop | Both mocked profiles negotiate OAuth and read the same pinned revision and Main wallet scenario. The proposed remote scopes exclude individual trade reads. | The desktop Claude profile represents a remote service. The simulated sessions establish protocol behavior. Real installations, account plans and workspace settings await verification. |
| Desktop reference client | The bounded read reproduces scoped HF, the Main wallet scenario and a 200 USDC wallet trade. The 399.50 pool-leg total stays in the report’s venue detail. The host reads and offline calculation generate no inference usage. | Uses the local reference client with in-memory HTTPS handler and mock OAuth. Real desktop apps and local model execution await verification. |
| Offline JSON | The authorized packet independently replays the baseline, breach, exclusions, −115.00 USD flow-adjusted P&L and −0.3117% linked return. Source withdrawal blocks another export. | The supplemental synthetic valuation periods are in the test fixture adapter. Packet v2 omits scenario and individual trade rows. The original file remains historical and says current status is unknown offline. |

The mixed branch was refused. The coherent replacement keeps the membership and cutoff, changes Cold storage’s collateral to USD 2,600, and links a new revision to the old one. The new baseline is HF 1.0400 with a USD +80 buffer. Claude’s revoked grant stops reading immediately. ChatGPT and the local client keep their separate grants on the superseded revision. Fresh ChatGPT consent and current REST read the replacement. Old requests with stale publication authority or snapshot age return no financial values. The old hosted plan stops before dispatch or a journal write.

The content-free billing trace records one positive synthetic debit of 2,525,000 nano-USD after confirmation. An unconfirmed request writes nothing. The rejected pooled-HF draft releases its entire hold. Opening, copying, retries, host reads, REST reads and offline replay post no debit.

Every channel’s reviewer slot remains pending in the results. The rehearsal grants no live authorization or production activation. Live host compatibility, payment, inference and release sign-off remain open.

## Reproduce

Run with Node 22 and the repository dependencies installed.

```sh
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/cross-channel.mjs --write-shared
```

The command runs the historical #994/#997 rehearsal and the shared-book checks. The results file records policy omissions separately from matched facts. The existing runner entry is deferred in [the test manifest](../../test/manifest.json) under #200.
