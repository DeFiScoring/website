// Assurance X7 (#827): mandate editor and portfolio limit review. Synthetic portfolio.
import { validatePolicy, importSession, evaluatePolicy, dryRun, withExceptions, exportDecisionPair } from "../worker/lib/risk/mandate.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const resolver = {
  byId: (id) => (id === "ast_aaa" ? { asset_id: "ast_aaa", chain: "ethereum" } : null),
  byContract: (c, a) => (a === "0x" + "1".repeat(40) ? { asset_id: "ast_bbb", chain: c } : null),
  bySymbol: (s) => (s === "XUSD" ? [{ asset_id: "ast_ccc", chain: "ethereum" }, { asset_id: "ast_ddd", chain: "base" }] : []),
};
const ctx = { source_id: "src_test_1", chains: ["ethereum", "base"], resolver };
{
  const bad = importSession("asset_id,quantity\nast_aaa,100 USDC\n", ctx);
  check("bad units in a quantity are a row error; nothing imported", !bad.ok && bad.rows[0].code === "not_decimal", bad);
  const s = importSession(`asset_id,chain,contract,symbol,quantity\nast_aaa,,,,10\nast_aaa,,,,5\n,ethereum,0x${"2".repeat(40)},,7\n,,,XUSD,3\n`, ctx);
  check("duplicates are flagged for confirmation", s.ok && s.state.warnings.some((w) => w.code === "duplicate_asset"));
  s.edit((st) => { st.positions = st.positions.slice(1); return st; });
  check("an edit can be undone", s.state.positions.length === 2 && s.undo().positions.length === 3);
  const acc = s.accept();
  check("unknown identifiers and ticker-only rows are kept as unassessed, never dropped",
    acc.unassessed.some((u) => u.reason === "unknown_asset") && acc.unassessed.some((u) => u.reason === "needs_choice") && acc.positions.length === 3, acc.unassessed);
  const s2 = importSession("asset_id,quantity\nast_aaa,1\n", ctx);
  check("cancel commits nothing", s2.cancel().committed === false && s2.accept().ok === false);
}
const policy = (over = {}) => validatePolicy({ id: "pol_test_conc", version: "v1", effective_from: "2026-01-01T00:00:00Z", owner: "mgr_test_1",
  scope: { group_by: "issuer" }, denominator: "portfolio_value", threshold: { percent: "80", op: "gt" }, severity: "breach", override_expiry_days: 30, required_review: "risk_committee", ...over }).policy;
const book = (issuerA, other, extra = []) => [
  { position_id: "p1", value: issuerA, groups: { issuer: "iss_A" } },
  { position_id: "p2", value: other, groups: { issuer: "iss_B" } }, ...extra];
const at = "2026-12-10T00:00:00Z";
{
  check("policy validation rejects a bad threshold or denominator", validatePolicy({ id: "x", version: "1", effective_from: at, owner: "o", scope: { group_by: "issuer" }, denominator: "vibes", threshold: { percent: "80", op: "gt" }, severity: "breach" }).ok === false);
  check("an unreadable or reversed effective window is refused",
    !policy({ effective_to: "invalid" }) && !policy({ effective_to: "2025-12-31T00:00:00Z" }));
  const draft = { percent: "80", op: "gt" };
  const revision = policy({ threshold: draft });
  draft.percent = "95";
  check("editing the draft cannot mutate an already validated policy revision",
    evaluatePolicy(revision, book("9000", "1000"), { at }).decisions[0].state === "breach");
  const st = (a, b) => evaluatePolicy(policy(), book(a, b), { at }).decisions.find((d) => d.key === "iss_A").state;
  check("limit >80%: exactly 80% is clear", st("8000", "2000") === "clear");
  check("80.04% breaches", st("8004", "1996") === "breach");
  check("80.06% breaches", st("8006", "1994") === "breach");
  check("same result with the inputs in the other order", evaluatePolicy(policy(), book("8004", "1996").reverse(), { at }).decisions.find((d) => d.key === "iss_A").state === "breach");
  const miss = evaluatePolicy(policy(), book("7000", "2000", [{ position_id: "p3", value: null, groups: { issuer: "iss_C" } }]), { at });
  check("a missing valuation gives indeterminate, not clear", miss.decisions.every((d) => d.state === "indeterminate") && miss.unassessed.includes("p3"), miss);
  const unattributed = evaluatePolicy(policy(), book("7500", "1500", [{ position_id: "p3", value: "1000", groups: {} }]), { at });
  check("a valued but ungrouped holding makes a possible breach indeterminate while a certainly clear group stays clear",
    unattributed.decisions[0].reason === "unattributed_exposure" && unattributed.decisions[0].known_share === "3/4"
    && unattributed.decisions[0].maximum_share === "17/20" && unattributed.decisions[1].state === "clear"
    && unattributed.unassessed.includes("p3"), unattributed);
  check("an invalid cutoff cannot evaluate the policy", evaluatePolicy(policy(), book("8004", "1996"), { at: "unknown" }).reason === "invalid_cutoff");
  const assessed = evaluatePolicy(policy({ denominator: "assessed_value" }), book("8000", "1000", [{ position_id: "p3", value: "1000", groups: { issuer: "iss_C" }, assessed: false }]), { at });
  check("a changed denominator (assessed value only) changes the result: 80/90 → breach", assessed.decisions.find((d) => d.key === "iss_A").state === "breach" && assessed.denominator === "assessed_value");
  check("the policy version is preserved with the decision", miss.policy_version === "v1");
  const dr = dryRun(policy(), policy({ version: "v2", threshold: { percent: "80", op: "ge" } }), book("8000", "2000"), { at });
  check("dry run on a frozen portfolio shows the revision's effect before acceptance", dr.changes.find((c) => c.key === "iss_A").changed && dr.accepted === false);
  const regrouped = dryRun(policy(), policy({ version: "v2", scope: { group_by: "custodian" } }), [
    { position_id: "p1", value: "9000", groups: { issuer: "iss_A", custodian: "iss_A" } },
    { position_id: "p2", value: "1000", groups: { issuer: "iss_B", custodian: "iss_A" } },
  ], { at });
  const comparison = exportDecisionPair(regrouped.current, regrouped.proposed, ["ev_frozen"]);
  check("regrouping keeps both dimensions and all original decisions, even when display labels match",
    regrouped.changes.length === 3 && comparison.rows.some((r) => r.key === "iss_A" && r.group_by === "issuer" && r.original_state === "breach" && r.revised_state === null)
    && comparison.rows.some((r) => r.key === "iss_A" && r.group_by === "custodian" && r.original_state === null && r.revised_state === "breach")
    && comparison.original.at === at && comparison.revised.policy_version === "v2", comparison);
}
{
  const ev = evaluatePolicy(policy(), book("9000", "1000"), { at });
  const trace = [{ at: "2026-12-01T00:00:00Z", by: "mgr_test_1", action: "assigned" }];
  const ok = withExceptions(ev, [{ id: "ex1", key: "iss_A", policy_version: "v1", assigned_to: "rev_test_1", state: "approved", expires_at: "2026-12-31T00:00:00Z", trace }], { now: at });
  const a = ok.decisions.find((d) => d.key === "iss_A");
  check("an assigned, approved exception with expiry and trace marks the breach excepted — still a breach", a.state === "breach" && a.excepted && a.exception.trace.length === 1);
  const exp = withExceptions(ev, [{ id: "ex1", key: "iss_A", policy_version: "v1", assigned_to: "r", state: "approved", expires_at: "2026-12-05T00:00:00Z" }], { now: at }).decisions.find((d) => d.key === "iss_A");
  check("an expired exception cannot hide the breach", exp.state === "breach" && !exp.excepted && exp.exception.state === "expired");
  const rej = withExceptions(ev, [{ id: "ex1", key: "iss_A", policy_version: "v1", assigned_to: "r", state: "rejected", expires_at: "2026-12-31T00:00:00Z" }], { now: at }).decisions.find((d) => d.key === "iss_A");
  check("a rejected exception cannot hide the breach", rej.state === "breach" && !rej.excepted);
  const other = withExceptions(ev, [{ id: "ex1", key: "iss_A", policy_version: "v0", assigned_to: "r", state: "approved", expires_at: "2026-12-31T00:00:00Z" }], { now: at }).decisions.find((d) => d.key === "iss_A");
  check("an exception for another policy version does not apply", other.exception === null);
  for (const [expiry, now] of [[null, at], ["invalid", at], ["2026-12-31T00:00:00Z", "invalid"]]) {
    const d = withExceptions(ev, [{ id: "ex_bad", key: "iss_A", policy_version: "v1", state: "approved", expires_at: expiry }],
      { now }).decisions.find((row) => row.key === "iss_A");
    check(`an unverifiable expiry leaves the breach actionable (${expiry}, ${now})`,
      d.state === "breach" && d.excepted === false && d.exception.reason === "expiry_unverifiable");
  }
  const pair = exportDecisionPair(ev, ok, ["ev_test_2", "ev_test_1"]);
  check("original and revised decisions export with reasons and evidence, no trade execution", pair.rows[0].original_state === "breach" && pair.rows[0].excepted && pair.evidence_ids.join() === "ev_test_1,ev_test_2" && pair.trade_execution === "none");
  trace[0].action = "edited";
  check("export preserves the revised exception's assignment, expiry and original review trace",
    pair.rows[0].original_exception === null && pair.rows[0].revised_exception.assigned_to === "rev_test_1" &&
    pair.rows[0].revised_exception.expires_at === "2026-12-31T00:00:00Z" &&
    pair.rows[0].revised_exception.trace[0].action === "assigned");

}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
