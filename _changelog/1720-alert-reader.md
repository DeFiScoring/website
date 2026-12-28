## Unreleased — Alert scans through the chain reader (#1720)

- Health factors and approval logs of the alert scan can be read through the chain
  reader (`alerts`, off by default). With the flag absent nothing changes.
- In mode `on`, approvals on Ethereum are read up to the final block. An approval in
  a block that is replaced gives no alert, and one that returns in another block is
  not sent again. The alert comes about 13 to 20 minutes later.
- The other chains keep the present scan until a finality rule is approved for them.
