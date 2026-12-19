// INT-040 probe: a peg-loss scenario over a sole zero-valued holding returns a
// structured result (share not defined) instead of throwing (#567).
export default async function probe({ load, input }) {
  const { runScenario } = await load("worker/lib/scenarios.js");
  let r, threw = null;
  try { r = runScenario(input.request, input.inputs); } catch (e) { threw = e.name; }
  const m = (name) => r?.run?.results?.find((x) => x.metric === name) || null;
  const before = m("concentration_share_before");
  return {
    threw,
    ok: r ? !!r.ok : null,
    affected_exposure: m("affected_exposure")?.value ?? null,
    // #567 asks for a null share that carries a reason; the status string the
    // fix chose is not part of the requirement, so it is not asserted.
    share_before_value: before ? before.value : null,
    share_before_reason_given: before ? typeof before.reason === "string" && before.reason.length > 0 : null,
  };
}
