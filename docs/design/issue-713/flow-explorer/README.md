# F4 Flow explorer evidence

[Issue #852](https://github.com/DeFiScoring/website/issues/852) · [Review matrix #833](https://github.com/DeFiScoring/website/issues/833) · Base revision `016a4a47`

This record covers Chromium on two local Cloudflare Worker-target builds. The enabled build used a stubbed solo Pro account with `pro_shell` and `pro_reports` enabled. The default build exercised the disabled path with the same stub. All amounts, dates and receipt references come from the generated Book North fixture. The runner aborts external requests.

The route builds on [#917](https://github.com/DeFiScoring/website/pull/917) and the receipt contracts from [#849](https://github.com/DeFiScoring/website/issues/849) that landed in [#1249](https://github.com/DeFiScoring/website/pull/1249). The fixture keeps wallet ownership and coverage gaps distinct as in [#729](https://github.com/DeFiScoring/website/issues/729), and shows token amounts without a return calculation as in [#767](https://github.com/DeFiScoring/website/issues/767). Production performance attribution and coverage-ledger integration remain tracked in [#784](https://github.com/DeFiScoring/website/issues/784) and [#812](https://github.com/DeFiScoring/website/issues/812).

## Frames and editable source

Edit the [route markup and styles](../../../../dashboard/flows.html), [browser interactions](../../../../assets/js/pro/flows-app.js), [view model](../../../../assets/js/pro/flow-view.js) or [fixture generator](../../../../scripts/flow-sample.mjs). Regenerate frames by running the [browser test](test-flows.cjs) with `--capture`.

| Frame | View and recovery |
| --- | --- |
| [F4 Phone · 390×844](evidence/F4-Phone-390.png) | Home sidebar → Flows → Book North. The collapsed timeline and table link sit alongside the filters. |
| [F4 Reflow · 320×568](evidence/F4-Reflow-320.png) | The same screen at the narrowest viewport. The runner expands the timeline and checks overflow at normal and 200% text size. |
| [F4 Desktop · 1440×900](evidence/F4-Desktop-1440.png) | Daily counts and economic flow controls. The table is an equivalent way to reach evidence. |
| [F4 Swap · 1440×900](evidence/F4-Swap-1440.png) | The swap row with the 399.50 pool-leg detail expanded. |
| [F4 Receipt · 390×844](evidence/F4-Receipt-390.png) | Evidence drawer with the original receipts, protocol and revision. Escape restores focus to the Evidence button and preserves the filters. |
| [F4 Missing evidence · 390×844](evidence/F4-Missing-Evidence-390.png) | Quarantined 15 USDC movement with the trace gap named in the drawer. |
| [F4 Revision · 390×844](evidence/F4-Revision-390.png) | Scoped comparison between current and superseded receipts. |
| [F4 Empty · 390×844](evidence/F4-Empty-390.png) | Empty date window. Filter controls allow recovery and the report action is disabled. |
| [F4 Report · 390×844](evidence/F4-Report-390.png) and [F4 Report scope · 390×844](evidence/F4-Report-Scope-390.png) | Local draft preview with the fees, chosen wallet, protocol, date and source coverage. Browser Back restores the exact Flows URL. |
| [F4 Interrupted · 390×844](evidence/F4-Interrupted-390.png) | Blocked session storage. The URL and filters stay in place, and the message explains that nothing was saved. |
| [F4 Flag off · 390×844](evidence/F4-Flag-Off-390.png) | Direct URL shows “Flow preview unavailable” and offers a return to Portfolio. The sidebar entry and explorer script are absent. |

## Fixture and observations

| Redacted input | Expected | Observed |
| --- | --- | --- |
| Book North (`bk_sample`), membership v4, Wallet A and B, 500 USDC contribution, 300 USDC A→B | The book counts the contribution as external and the 300 USDC as internal. Wallet A treats the 300 USDC as a boundary crossing with unknown purpose. | Both views kept the two-wallet membership at v4. The wallet row explained the boundary and retained the combined classification. |
| Nov 8, `0xswap`, 200 USDC input, 199.50 DAI intermediate input, 0.0655 ETH output and 0.40 USDC fee | One economic swap, 399.50 mixed-token pool inputs in expandable detail and a separate fee. | Chromium rendered one swap. An ETH filter kept the swap through its output. Wallet A, Sample DEX and Nov 8 selected the swap and fee. |
| Labeled exchange destination, 60 USDC bridge without a destination receipt, 15 USDC with missing trace | Exchange purpose unresolved, bridge pending and missing trace excluded from totals. | The table named the unknown intent, the summary listed 60 USDC pending, and the quarantine drawer named the missing trace. |
| Book source window Nov 1–30, 2026, with Base missing Nov 12–13 | Show the missing coverage in Flows and carry source limits and units to Reports. | The explorer and report showed the range with the Base gap. The report preserved USD book currency, token units, the 0.40 USDC fee and nine rows outside the selected filters. |
| Wallet B, Nov 15, `rev_2` (`0xunk`, 75 USDC) and `rev_1` (`0xunk_old`, 70 USDC) | Use the same filters for both manifests and review the earlier revision separately. | The comparison showed 75 USDC under current and 70 USDC under superseded. The revision selector marked `rev_1` as superseded. |
| Stale chart manifest, unknown book or blocked storage | Prevent incorrect selection or handoff and offer a safe return or retry. | The stale selection kept keyboard focus and announced the revision mismatch. An unknown `book` opened a recovery link to the fixture. Blocked storage kept the current scope and created no draft. |

## Verification

- Keyboard checks in Chromium covered the table shortcut, visible timeline focus, Enter to move to the exact table Evidence button, keyboard expansion of pool legs, Enter to open the drawer, and Escape to close it and restore focus.
- Reflow passed at widths 320, 360, 375, 390, 430, 768 and 1440 with the timeline expanded at 200% CSS text size. The signed-in action cluster initially overflowed at 768px. The tablet wallet bar now wraps within its available width. The runner used reduced-motion emulation.
- Pro shell browser 156/156, flow view 42/42, receipt reconciliation 40/40, portfolio usage 82/82, Pro acceptance 117/117, Pro reports 140/140, and report oracle 79/79 passed. The portfolio usage suite reported 14 external or production checks as unrun.
- In the existing report preview at 390px, narrow columns wrap dates and receipt IDs onto several lines, and the full manifest digest extends past the visible edge of the report frame. The scope and coverage appear below the rows.
- Unrun for F4: real Pro authentication and entitlement changes mid-session, customer books and persisted data, device Safari and Android Chrome, a screen reader, native browser zoom, network loading and offline recovery, and printing or downloading a report. The fixture initializes synchronously.

From the repo root with the project dependencies, local build tools and Chromium available:

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs docs/design/issue-713/flow-explorer/test-flows.cjs --capture
```
