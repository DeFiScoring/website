# S09 #509 / #516 — cascade research entry conditions

Pinned main `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. S22's closing handoff on #509 called for registering the four proposed cascade conditions once the single-market reference was on main. This session confirms the reference is present; `DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/liquidation-cascade.mjs` passes 54/54, NOT RUN 0, including the Python differential against the #704 reference.

The existing six additional conditions and four common gates are unchanged. Four extra conditions from the research spec are now registered as not_met: recorded liquidation impact with uncertainty, depth replenishment, complete shared collateral dependency coverage, and comparison against both simpler baselines on recorded episodes with a reviewed margin. No threshold, data source, reviewer approval or compute decision is invented.

A synthetic gate mutation set all common gates met but left additional conditions unmet. On base, checkTable accepted gate_met and rejected the correct gate_unmet label; it also accepted an additional met condition without evidence and duplicate condition IDs. The revised checker refuses these mutations. The committed suite now exercises these cases.

Executed the pure prefix of `test/validation-advanced-entry.mjs` (committed table and mutation cases, before the card/site full-checkout sections) under the network guard: 14/18 on the original checker with new row and tests; 18/18 after the fix. The full suite requires a complete git checkout including cards, registered model references and site copy and was **not run** here. To reproduce fully after checkout: `DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/validation-advanced-entry.mjs`.

This is deterministic synthetic implementation and gate evidence, not validation of real episodes or model qualification. All conditions remain unmet; research tools stay offline and unserved. The position-level lending data and outside-compute rows remain proposed and owner-decided. No release or issue closure is requested.
