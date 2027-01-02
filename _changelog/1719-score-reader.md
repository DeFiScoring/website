## Unreleased — Wallet score inputs through the chain reader (#1719)

- Native balances, tokens, lending and the wallet's age can be read through the
  chain reader (`wallet_score`, off by default). With the flag absent the answer
  is byte-identical.
- In mode `on` the answer gains `input_sources`: per input and chain the source,
  the block, the read status and a trace digest.
- A scheduled rescore keeps the present path until its request budget is raised.
- A node that answers a balance request with an empty or unreadable value no longer counts as a balance of 0. The next source is asked and named. Without another source the input is failed, and the score is not stored.
