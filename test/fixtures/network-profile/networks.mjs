/* SYNTHETIC network-profile fixtures (#514). Every network, operator, source and value
 * here is invented; none describes a real network. Values are opaque test tokens, not
 * observations of any real chain, and no threshold is implied by them.
 */
export const AS_OF = "2026-12-01T00:00:00.000Z";
const T = Date.parse(AS_OF), DAY = 86400e3;
export const daysFrom = (d) => new Date(T + d * DAY).toISOString();
const ob = (value, source = "synthetic_source_a", d = -1) => ({ value, source, as_of: daysFrom(d) });

const baseFacts = {
  stake_at_risk: [ob({ synthetic: "stake_fact_1" })],
  block_producer_concentration: [ob({ synthetic: "concentration_fact_1" })],
  client_concentration: [ob({ synthetic: "client_fact_1" })],
  upgrade_control: [ob({ holder_type: "governance", delay_seconds: 1000 })],
  finality: [ob({ type: "deterministic", seconds: 100 })],
  recorded_halts: [ob({ halt_hours: 0 })],
  security_budget: [ob({ synthetic: "budget_fact_1" })],
};
const rollupFacts = (extra = {}) => ({
  inherited_consensus: [ob("synthetic:pos-base")],
  sequencer_operators: [ob({ operators: ["synthetic_op_1", "synthetic_op_2"] })],
  upgrade_control: [ob({ holder_type: "timelock", delay_seconds: 5000 })],
  proof_system: [ob({ type: "validity", stage: "synthetic_stage_1" })],
  challenge_window: [ob({ seconds: 2000 })],
  data_availability: [ob({ location: "parent" })],
  forced_exit: [ob({ available: true, delay_seconds: 3000 })],
  recorded_halts: [ob({ halt_hours: 0 })],
  operator_economics: [ob({ synthetic: "economics_fact_1" })],
  ...extra,
});

export const NETWORKS = {
  // a proof-of-stake base network
  pos_base: { id: "synthetic:pos-base", mechanism: "pos", facts: baseFacts },
  // settles to pos_base with a single ordering operator and an immediate upgrade key
  rollup_single: { id: "synthetic:rollup-single", mechanism: "settles_to_parent", parent: "synthetic:pos-base",
    facts: rollupFacts({ sequencer_operators: [ob({ operators: ["synthetic_op_1"] })], upgrade_control: [ob({ holder_type: "eoa", delay_seconds: 0 })] }) },
  // proof-system facts missing
  rollup_no_proof: { id: "synthetic:rollup-no-proof", mechanism: "settles_to_parent", parent: "synthetic:pos-base", facts: rollupFacts({ proof_system: undefined }) },
  // two sources disagree on the challenge window and on the upgrade delay
  rollup_conflict: { id: "synthetic:rollup-conflict", mechanism: "settles_to_parent", parent: "synthetic:pos-base",
    facts: rollupFacts({
      challenge_window: [ob({ seconds: 2000 }, "synthetic_source_a"), ob({ seconds: 4000 }, "synthetic_source_b")],
      upgrade_control: [ob({ holder_type: "timelock", delay_seconds: 5000 }, "synthetic_source_a"), ob({ holder_type: "timelock", delay_seconds: 0 }, "synthetic_source_b")],
    }) },
  // a parent whose profile is withheld, and a child that settles to it
  pos_withheld: { id: "synthetic:pos-withheld", mechanism: "pos", withheld: true, withheld_reason: "synthetic_withheld", facts: baseFacts },
  rollup_on_withheld: { id: "synthetic:rollup-on-withheld", mechanism: "settles_to_parent", parent: "synthetic:pos-withheld", facts: rollupFacts() },
  // two networks that name each other as parent (cycle)
  cycle_a: { id: "synthetic:cycle-a", mechanism: "settles_to_parent", parent: "synthetic:cycle-b", facts: rollupFacts() },
  cycle_b: { id: "synthetic:cycle-b", mechanism: "settles_to_parent", parent: "synthetic:cycle-a", facts: rollupFacts() },
};

// A deployment whose network's parent profile is withheld.
export const DEPLOYMENT_ON_WITHHELD = { deployment_id: "synthetic:dep-1", network: "synthetic:rollup-on-withheld" };
export const DEPLOYMENT_ON_ROLLUP = { deployment_id: "synthetic:dep-2", network: "synthetic:rollup-single" };
