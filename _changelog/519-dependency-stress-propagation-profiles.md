## Unreleased — Dependency and price-shock templates, stress propagation prototype, oracle and bridge profiles (#519, #520, #521)

All three are fixture-only. There is no route, table or migration, and nothing is shown to users.

- **#519.** `worker/lib/scenario-shocks.js` adds four versioned templates to the stress-lab engine: `bridge_failure@1`, `issuer_unavailability@1`, `network_halt@1` and `price_shock@1`.
  - Affected holdings are read from recorded #517 edges. A subject with no edge of the required kind gets a typed `template_not_available` naming the missing kind, and no numbers.
  - Every template carries `mechanics` and `behaviour` assumptions and a stated recovery or "none assumed". No shock size is set: sizes are request-only until #113.
  - `runComposite()` applies an ordered list of shocks, including `peg_loss@1` as the depeg leg. A shared leg is affected once, and conservation is reported.
  - `breachSearch()` finds the smallest parameter value that breaches a threshold, by deterministic bisection with a tested evaluation bound.
  - The generated assumptions page is `docs/data-contracts/scenario-assumptions.md`. The contract is 2.1.0 in `docs/data-contracts/scenarios.md`.
  - The three #231 templates and their tests are unchanged. `scenarios.js` only exports `checkLegs`.
  - `test/scenarios.mjs` grows from 73 to 122 checks.
- **#520.** `docs/models/research/stress-propagation.md` is the spec, with a rule and an availability tag per edge kind, the replay design, the compute measurement and the entry conditions.
  - The prototype is `scripts/validation/stress-propagation.mjs`: attenuation, threshold, delay, feedback, a cycle-termination rule and depth and step bounds. It returns a vector result, compares against the single-step and look-through baselines, and evaluates entry conditions from artefacts.
  - Replay is blocked on #507 and #245.
  - New suite `test/stress-propagation.mjs`, 28 checks.
- **#521.** Research cards `docs/models/cards/research/bridge-profile.md` and `oracle-profile.md`. The reference functions are in `worker/lib/dependency-profiles.js`:
  - dated fact states;
  - bridge exposure from `depends_on:bridge` edges, each representation once, with the unpriced share shown;
  - escrow against minted (`unreconciled`);
  - feed age against the feed's own rule;
  - divergence against a corroborated price;
  - CUSUM change detection, for review only;
  - critical findings that qualify dependents' status.

  No score and no probability of compromise is given. New suite `test/dependency-profiles.mjs`, 44 checks.
