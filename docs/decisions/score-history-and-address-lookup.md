# Owner decisions: score history and public address lookup

Prepared 2026-12-26 for the designated owner by `DFS-20261226-S04`, from the review of #1689. **Nothing here is decided.** The draft wording is a proposal and is not on the site.

## 1. How long is score history kept?

**What the pricing page says:** Free 7 days, Pro 30 days, Plus 365 days, Enterprise "Unlimited".

**What happens**

| | Scores are deleted after | Plans whose promise is broken |
|---|---|---|
| `main` today | 180 days, unless `DATA_RETENTION_DAYS` says otherwise | Plus and Enterprise |
| With #1689 | 365 days, or later if the setting is longer | Enterprise only |

#1689 repairs Plus without any decision. Enterprise needs one. Deleted scores cannot be recovered.

| Option | Effect |
|---|---|
| A. Change the text: Enterprise gets "365 days", or longer by contract | Honest at once. No cost. A contract that promises more needs option B first |
| B. Keep the scores of Enterprise accounts' wallets with no end date | Keeps the promise. Storage grows, and the privacy page must say so. The deletion job must learn which wallets belong to such an account |
| C. Keep every score with no end date | Simplest to build, but keeps the most data about people who never signed up. Not advised |

**Recommendation:** A now. Add B only when a contract asks for it.

**Question:** should the Enterprise line change to 365 days, or should those scores be kept with no end date?

## 2. What does the privacy page say about looking up an address?

**What happens with #1689:** anyone can type a wallet address and see its score, with no account. The address is sent to our servers, and is part of the page link when the result is shared. The score is computed from public chain data and stored like any other score. The reader sees the score, how much of it rests on live data, and its five parts. Balances, positions and history are not shown.

**What the privacy page says today:** it names "Connect Wallet" and "Health Score" only, and says that a score is stored "for as long as it is relevant to the service". It does not say that someone else can look up your address, nor give the number of days.

**Draft wording, for section 1:**

> **Address lookup.** Anyone can enter a public wallet address and see its score, without an account. We receive the address, compute the score from public blockchain data and store the score. We do not show the wallet's balances, positions or score history to the person who looks it up.

**Draft wording, for section 6**, with the number from decision 1:

> **Scores.** We store each score with its wallet address for up to 365 days, and then delete it.

**Question:** may this wording be published, as it is or edited? The effective date on the page then changes too.

## 3. What does it say about alert destinations?

With #1690, an alert destination (an email address, a Telegram chat or a web address) is stored and gets a code to confirm it. The privacy page does not mention either.

**Draft wording, for section 1:**

> **Alert destinations.** If you set up alerts, we store the email address, Telegram chat or web address you give us and send a code to it, to confirm that it is yours. We use it only for the alerts you ask for, until you remove it.

**Question:** may this be published together with #1690?

## Also for the owner, in Stripe

Two checkouts opened together can both be paid. Stripe has a setting that limits a customer to one subscription. **Recommendation:** turn it on. It is an account setting, so no session changes it.
