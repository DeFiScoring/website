// Assurance X8 (#828): historical membership and rank stability. Synthetic cohort.
import { membershipAt, rankAt, stability, sensitivityMatrix } from "../scripts/validation/rank-stability.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const D1 = "2026-06-01T00:00:00Z", D2 = "2026-07-01T00:00:00Z";
const cohort = {
  policy_version: "incl_test_1",
  members: [
    { id: "AAA", listed_from: "2026-01-01T00:00:00Z" },
    { id: "BBB_v1", listed_from: "2026-01-01T00:00:00Z", migrated_to: "BBB_v2", migrated_at: "2026-06-15T00:00:00Z" },
    { id: "BBB_v2", listed_from: "2026-06-15T00:00:00Z" },
    { id: "CCC", listed_from: "2026-01-01T00:00:00Z", delisted_at: "2026-06-20T00:00:00Z" },
    { id: "DDD", listed_from: "2026-01-01T00:00:00Z" },
    { id: "EEE", listed_from: "2026-01-01T00:00:00Z" },
  ],
  prices: { AAA: { [D1]: 10, [D2]: 10 }, BBB_v1: { [D1]: 5, [D2]: 5 }, BBB_v2: { [D1]: 5, [D2]: 5 }, CCC: { [D1]: 2, [D2]: 2 }, DDD: { [D1]: 4, [D2]: 4 }, EEE: { [D1]: 1, [D2]: 1 } },
  supply: [
    { id: "AAA", date: D1, kind: "circulating", amount: 100, known_at: D1 }, { id: "AAA", date: D2, kind: "circulating", amount: 100, known_at: D2 },
    { id: "BBB_v1", date: D1, kind: "circulating", amount: 150, known_at: D1 },
    { id: "BBB_v2", date: D1, kind: "circulating", amount: 150, known_at: D1 }, { id: "BBB_v2", date: D2, kind: "circulating", amount: 150, known_at: D2 },
    { id: "BBB_v1", date: D2, kind: "circulating", amount: 150, known_at: D2 }, // stale old representation still reported
    { id: "CCC", date: D1, kind: "circulating", amount: 300, known_at: D1 }, { id: "CCC", date: D2, kind: "circulating", amount: 300, known_at: D2 },
    { id: "DDD", date: D1, kind: "circulating", amount: 180, known_at: D1 }, { id: "DDD", date: D2, kind: "circulating", amount: 180, known_at: D2 },
    { id: "DDD", date: D2, kind: "circulating", amount: 260, known_at: "2026-07-10T00:00:00Z" }, // late correction
    // EEE: unknown circulating amount
    { id: "AAA", date: D2, kind: "circ_ex_treasury", amount: 70, known_at: D2 }, { id: "BBB_v2", date: D2, kind: "circ_ex_treasury", amount: 150, known_at: D2 },
    { id: "DDD", date: D2, kind: "circ_ex_treasury", amount: 180, known_at: D2 },
  ],
};
{
  const r = rankAt(cohort, D2, { published_at: D2 });
  check("an unknown circulating amount yields no rank", r.unrankable.some((u) => u.id === "EEE" && u.reason === "supply_unknown") && !r.ranked.some((x) => x.id === "EEE"));
  const corrected = rankAt(cohort, D2, { published_at: "2026-07-20T00:00:00Z" });
  check("a late supply correction does not change the as-published reconstruction", r.ranked.find((x) => x.id === "DDD").cap === 720 && corrected.ranked.find((x) => x.id === "DDD").cap === 1040);
  check("…but does change the restated view (DDD moves to first)", corrected.ranked[0].id === "DDD" && r.ranked[0].id === "AAA");
  check("as published: AAA 1,000, BBB_v2 750, DDD 720", r.ranked.map((x) => `${x.id}:${x.rank}`).join() === "AAA:1,BBB_v2:2,DDD:3", r.ranked);
}
{
  const before = rankAt(cohort, D1, { published_at: D1 }), after = rankAt(cohort, D2, { published_at: D2 });
  check("before migration: BBB_v1 ranked; BBB_v2 not yet listed", before.ranked.some((x) => x.id === "BBB_v1") && !before.ranked.some((x) => x.id === "BBB_v2"));
  check("after migration: old representation excluded (no double count), kept in history", !after.ranked.some((x) => x.id === "BBB_v1") && after.history.some((h) => h.id === "BBB_v1" && h.state === "migrated" && h.migrated_to === "BBB_v2"));
  check("the delisted member stays historically visible", after.history.some((h) => h.id === "CCC" && h.state === "retired") && before.ranked.some((x) => x.id === "CCC" && x.rank === 4));
  const s = stability(before, after);
  check("reports rank reversals, turnover and unrankable share", typeof s.reversals === "number" && s.turnover >= 1 && s.unrankable_share[1] > 0, s);
  check("membership states are explicit", membershipAt(cohort, D2).find((m) => m.id === "CCC").state === "retired");
}
{
  const m = sensitivityMatrix(cohort, { supply_kinds: ["circulating", "circ_ex_treasury"], cutoffs: [D2], price_date: D2, published_at: D2 });
  check("matrix holds prices fixed and varies supply choice: AAA drops below BBB_v2 and DDD ex-treasury", m.cells[1].order.join() === "BBB_v2,DDD,AAA", m.cells);
  check("instability publishes an abstention with a methodology decision blocked for the owner", m.decision.state === "abstain_from_ordering" && m.decision.methodology_review === "blocked_for_owner");
  check("financial index publication remains a separate decision", m.financial_index === "separate_decision_not_taken" && rankAt(cohort, D2).label === "informational_capitalisation_ranking");
  const tie = rankAt({ members: [{ id: "X", listed_from: D1 }, { id: "Y", listed_from: D1 }, { id: "Z", listed_from: D1 }], prices: { X: { [D1]: 2 }, Y: { [D1]: 1 }, Z: { [D1]: 1 } },
    supply: [{ id: "X", date: D1, kind: "circulating", amount: 50, known_at: D1 }, { id: "Y", date: D1, kind: "circulating", amount: 100, known_at: D1 }, { id: "Z", date: D1, kind: "circulating", amount: 90, known_at: D1 }] }, D1);
  check("equal caps get distinct ranks, id ascending", tie.ranked.map((x) => `${x.id}:${x.rank}`).join() === "X:1,Y:2,Z:3", tie.ranked);
  const at = (y, z) => ({ ranked: [{ id: "Y", cap: y, rank: y >= z ? 1 : 2 }, { id: "Z", cap: z, rank: y >= z ? 2 : 1 }], unrankable: [] });
  check("leaving a tie is not a rank reversal, in either direction", stability(at(5, 5), at(4, 5)).reversals === 0 && stability(at(4, 5), at(5, 5)).reversals === 0);
  check("a real change of order still is one", stability(at(6, 5), at(4, 5)).reversals === 1);
  const stable = sensitivityMatrix(cohort, { supply_kinds: ["circulating"], cutoffs: [D2, D2], price_date: D2, published_at: D2 });
  check("identical choices are stable", stable.decision.state === "order_stable");
}
{
  const ids = ["A", "B", "C"], known_at = D1, sup = (id, kind, amount) => ({ id, date: D1, kind, amount, known_at });
  const c = (supply) => ({ members: ids.map((id) => ({ id, listed_from: D1 })), prices: Object.fromEntries(ids.map((id) => [id, { [D1]: 1 }])), supply });
  const mx = (rows, kinds) => sensitivityMatrix(c(rows), { supply_kinds: kinds, cutoffs: [D1], price_date: D1, published_at: D1 }).decision;
  const tieFirst = [sup("A", "k0", 5), sup("B", "k0", 5), sup("A", "k1", 6), sup("B", "k1", 5), sup("A", "k2", 5), sup("B", "k2", 6), ...["k0", "k1", "k2"].map((k) => sup("C", k, 1))];
  check("a reversal between two choices, neither the first, makes the order unstable", mx(tieFirst, ["k0", "k1", "k2"]).reason === "order_unstable_across_plausible_choices" && mx(tieFirst, ["k0", "k1"]).state === "order_stable", mx(tieFirst, ["k0", "k1", "k2"]));
  const lost = [sup("A", "k0", 9), sup("B", "k0", 5), sup("C", "k0", 1), sup("B", "k1", 5), sup("C", "k1", 1)];
  check("the first asset has no rank under one choice: no stable order, and it is named", mx(lost, ["k0", "k1"]).reason === "rank_missing_under_some_choices" && mx(lost, ["k0", "k1"]).not_always_ranked.join() === "A", mx(lost, ["k0", "k1"]));
  check("…an asset with no rank under any choice does not change the order", mx(lost.filter((x) => x.id !== "A"), ["k0", "k1"]).state === "order_stable");
  const two = [sup("A", "k0", 9), sup("A", "k0", 2), sup("B", "k0", 5)];
  check("two amounts known at the same time that differ give no rank, in either order", [two, [two[1], two[0], two[2]]].every((s) => { const r = rankAt(c(s), D1, { supply_kind: "k0" }); return r.unrankable.some((u) => u.id === "A" && u.reason === "supply_unknown") && r.ranked[0].id === "B"; }));
  check("…the same amount twice is one amount", rankAt(c([two[0], two[0], two[2]]), D1, { supply_kind: "k0" }).ranked[0].id === "A");
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
