// INT-040 probe: a stored alert rule's own `threshold` sets its trigger level.
// Input: rules as stored by worker/handlers/alerts.js (params.threshold).
export default async function probe({ load, input }) {
  const { ruleConfig } = await load("worker/lib/alert-state.js");
  return input.rules.map((rule) => {
    try { return { kind: rule.kind, trigger: ruleConfig(rule).trigger }; }
    catch (e) { return { kind: rule.kind, threw: e.name }; }
  });
}
