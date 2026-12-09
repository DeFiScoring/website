/* Register of later infrastructure prerequisites (#202).
 *
 * The committed register satisfies the rule:
 *   - no M0 or M1 issue is blocked by a register item;
 *   - an M2 issue is blocked only by an approved row, or is listed as
 *     pending before the M2 gate;
 *   - no M0-M2 issue is blocked by an owner-operated node.
 * Every row has an owner and a "without it" statement, and asserts no
 * figure. The activation path runs simulator > shadow > canary > primary,
 * with the owner deciding last. The issue's four fixtures each fail with
 * their own problem code.
 */
import fs from "node:fs";
import { validate, render, loadRegister, MD_PATH } from "../scripts/prerequisites.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const reg = loadRegister();
const clone = () => JSON.parse(JSON.stringify(reg));

check("the committed register satisfies the dependency rule", validate(reg).length === 0, validate(reg));
check("prerequisites.md is rendered from the JSON (run node scripts/prerequisites.mjs)", fs.readFileSync(MD_PATH, "utf8") === render(reg));
check("each item appears once", new Set(reg.rows.map((r) => r.id)).size === reg.rows.length);
check("every row states what works without it", reg.rows.every((r) => String(r.without_it).length > 20));
const CANDIDATES = ["paid-platform-features", "isolated-environment", "market-data-licence", "owner-operated-nodes", "connector-network-path",
  "production-credentials", "indexer-capacity", "non-evm-node", "staff-step-up-authenticator", "licensed-historical-data",
  "peer-comparison-access", "device-testing-service", "operations-cover", "hosted-rpc-contract"];
check("every candidate item named in #202 and #115 has a row", CANDIDATES.every((c) => reg.rows.some((r) => r.id === c)), CANDIDATES.filter((c) => !reg.rows.some((r) => r.id === c)));
check("owner-operated items are flagged", ["owner-operated-nodes", "connector-network-path", "non-evm-node"].every((id) => reg.rows.find((r) => r.id === id).owner_operated_node === true));
check("the activation path names evidence and an approver at every gate, and the owner decides last",
  reg.activation_path.map((g) => g.gate).join(">") === "simulator>shadow>canary>primary" && /designated owner/.test(reg.activation_path.at(-1).approver));
check("a review is planned at the M1, M2 and M3 gates", ["M1", "M2", "M3"].every((m) => reg.reviews.some((v) => v.gate === m)));

// The issue's fixtures.
{
  const r = clone(); delete r.rows[0].owner;
  check("fixture: a row without an owner fails", validate(r).includes("paid-platform-features:missing_owner"), validate(r));
}
{
  const r = clone(); r.rows.find((x) => x.id === "market-data-licence").consumers.push({ issue: "#182", milestone: "M1", relation: "blocked_by" });
  check("fixture: an M1 issue blocked by a register item fails", validate(r).includes("market-data-licence:blocks_M1:#182"), validate(r));
}
{
  const r = clone(); r.rows.find((x) => x.id === "device-testing-service").consumers[0].relation = "blocked_by";
  check("fixture: an M2 issue blocked by an undecided row fails", validate(r).includes("device-testing-service:undecided_blocks_M2:#140"), validate(r));
}
{
  const r = clone(); r.rows[2].status = "approved";
  check("fixture: a row marked approved without a recorded decision fails", validate(r).includes("market-data-licence:approved_without_decision"), validate(r));
  r.rows[2].decision = { date: "2026-12-09", scope: "synthetic test scope", by: "designated owner" };
  check("…and passes once the decision is recorded", !validate(r).some((p) => p.startsWith("market-data-licence:")), validate(r));
}
{
  const r = clone(); r.rows.find((x) => x.id === "owner-operated-nodes").consumers.push({ issue: "#170", milestone: "M2", relation: "blocked_by" });
  r.rows.find((x) => x.id === "owner-operated-nodes").status = "approved";
  r.rows.find((x) => x.id === "owner-operated-nodes").decision = { date: "2026-12-09", scope: "x", by: "designated owner" };
  check("an owner-operated node blocking M2 fails even when approved", validate(r).includes("owner-operated-nodes:owner_node_blocks_M2:#170"), validate(r));
}
{
  const r = clone(); r.rows[0].without_it += " at a cost of $500 per month";
  check("a row that asserts a price fails", validate(r).includes("paid-platform-features:asserts_a_figure"), validate(r));
}
{
  const r = clone(); r.pending_before_gate.push({ issue: "#999", milestone: "M2", row: "isolated-environment", note: "x" });
  check("a pending entry that no longer matches a blocker is reported stale", validate(r).includes("pending:#999:isolated-environment:stale"));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} prerequisites checks passed`);
process.exit(failed.length ? 1 : 0);
