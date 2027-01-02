// What a customer sees of one network before paying (#1883), from the coverage
// answer of the contract. Nothing is filled in: what is not measured, not
// decided or not known says so.

/** max_age_ms null: nobody decided how old a measurement may be, so its age is shown and not judged. */
export function coverageView(answer, { now, max_age_ms = null }) {
  const { data, meta } = answer;
  return {
    checkpoint: meta.checkpoint.number, generation: meta.generation, finality: meta.finality.method, rollup: meta.finality.rollup_notion, policy_version: meta.finality.policy_version,
    methods: data.methods.map((m) => {
      const age_ms = m.measured ? now - Date.parse(m.measured.observed_at) : null;
      return { method: m.method, status: m.status, ranges: m.ranges, gaps: m.gaps, measured_at: m.measured?.observed_at ?? null, independent: m.measured?.independent_source ?? null,
        age: age_ms === null || !(age_ms >= 0) ? "not_measured" : max_age_ms === null ? "not_judged" : age_ms > max_age_ms ? "stale" : "current" };
    }),
    not_included: data.not_included,
  };
}
