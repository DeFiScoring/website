# Portfolio: real tokens that the spam filter dropped

`main` @ `cd821fb90`, 2 January 2027, lane `portfolio`.
[Claim](https://github.com/DeFiScoring/website/issues/200#issuecomment-8301911521).

**Done.** [#1892](https://github.com/DeFiScoring/website/pull/1892), draft: 42 token
contracts are kept by chain and address, and the portfolio says how many tokens
were left out.

**Open.** Branch `claude/affectionate-brown-5o8udm` holds the work. Next: a green
`CI verdict`, then the owner's word to merge, then the runner line for
`spam-filter` (requested on #200).

**Tests.** The full runner on the branch: 655 of 658 suites. `coverage-inventory`
needed a rendered file; it is rendered and the suite passes. `pro-review` and
`pro-revocation-restore` fail on `main` too: their test approvals expired at the
end of 2026, and CI on `main` is red since 1 January.

**For the owner.** Whether to merge. Wallet scores of holders of these tokens can
change at their next scan.

**For the next session.** Whole groups of real tokens are still dropped:
tokenized stocks, company shares with 0 decimals, vault shares with long
symbols. They need a better rule. See
[the allowlist](../../data-contracts/spam-filter-allowlist.md), "Known gaps".
