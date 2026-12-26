## Unreleased — Any address has a public score page, and plans, alerts and phone pages say what is true (#1689)

- **Score of any address.** `/dashboard/score/?wallet=0x…` shows the public
  score of an address without signing in. The home page has a field for it.
- **Failed reads.** "No activity found" and "could not be read" are now two
  different answers. The score API names the reads that failed in a new field,
  `inputs_unread`. A pillar that was read only in part says so.
- **Uniswap on Base and BNB Chain.** Positions there are reported as "not
  checked". The scan used to say that none exist. No score moves.
- **Plans.** An account with a live subscription cannot start a second one by
  mistake (`409 already_subscribed`), and the plan buttons follow the plan it
  has. A late report about an older subscription no longer replaces the paid
  one, and a customer at an earlier price keeps the plan.
- **Deleting an account.** This is refused while a paid subscription would be
  charged again (`409 subscription_active`), and the page says how to cancel
  first.
- **Kept scores.** Wallet scores are kept for 365 days, as long as the largest
  plan shows them. Usage reports are still deleted after 180 days.
- **Usage data.** The switch on the privacy page shows and controls what is
  really sent. The second switch controlled nothing and is gone.
- **First alert.** The alert set up in the first-run guide fires at a health
  factor of 1.3, as the guide says. It used to fire at 1.5.
- **Alerts and Watched Wallets.** Each rule has a named switch, removing asks
  first, and messages stay until they can be read. The form refuses a limit
  that is not a number above 0, and the time beside a value is when it was read.
- **Tokenized assets.** OUSG is recognised by Ondo's own contract. The list had
  the contract of Curve's 3Crv token there.
- **Phones.** The score is on the first screen, and wide tables scroll in a box
  or become cards. Every page is checked at 390 and 320 px.
