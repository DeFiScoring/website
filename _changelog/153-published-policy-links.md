## Unreleased — Inclusion and corrections policies are published pages; registry links resolve (#153, #158, #151, #163, #166)

- The inclusion and corrections policies the API links to were under `docs/`,
  which the site does not publish, so every link was dead. They are now pages at
  `/methodology/inclusion-policy/` and `/methodology/corrections/`, and the API
  links there. Tests check each page against the code's version, decisions,
  reason codes, fields and states.
- The methodology page gains sections on classification (the anchor the API
  already linked to), inclusion, corrections and capitalization arithmetic.
- `test/published-links.mjs` checks that every page URL the Worker or a page
  script hands out is published and that its anchor exists. Four links still
  point under `docs/` and are listed for their owner to fix.
- An issuer correction is tested end to end through the
  `repoint-relationship` operation. The stale note saying it was missing is gone.
- Capitalization arithmetic boundary cases are pinned: missing inputs, a cap
  below one micro-dollar, half-even at the last digit, over-long price
  precision and BigInt inputs. The rank in history, in the ranking list and in
  the capitalization read agrees for every snapshot.
