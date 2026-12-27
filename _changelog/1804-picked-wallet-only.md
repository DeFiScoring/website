## Unreleased — With two wallet extensions, only the one you picked changes the active wallet (#1804, #845)

- An account change in a wallet you are not using no longer switches the site to that wallet, also after a reload.
- After a reload, sign-in asks the wallet you picked, not whichever extension answers first.
- A wallet that does not announce itself to pages, such as the Coinbase in-app browser, is still remembered and followed.
