// #862 plan compiler. Synthetic view; no inference.
import * as A from "../worker/lib/agent-plan.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const view = { book_id: "book_1", view_hash: "sha256:v1", membership_version: 7, cutoff: 1_780_000_000_000, policy_revision: "pol-1", status: "complete" };
const req = (o = {}) => ({ view, consent_version: 3, model: "@cf/openai/gpt-oss-20b", scenario: "collateral −15%", available: { trace: true, news_rights: false }, ...o });

console.log("deterministic");
const d = A.compilePlan(req({ mode: "deterministic", questions: ["liquidation_shock"] }));
check("liquidation at −15% runs with zero model calls", d.ok && d.plan.max_calls === 0 && d.plan.tasks.length === 0 && d.plan.deterministic[0].calls === 0, d);
check("deterministic plan has no price", d.plan.max_list_nano === "0" && d.plan.rate_revision === null, null);
check("deterministic mode refuses a smuggled specialist", A.compilePlan(req({ mode: "deterministic", questions: ["liquidation_shock"], specialists: ["portfolio"] })).code === "invalid_plan", null);

console.log("single and panel");
const s = A.compilePlan(req({ mode: "single", specialists: ["portfolio"] }));
check("portfolio-only explanation has exactly one task, no news analyst, no editor", s.ok && s.plan.tasks.map((t) => t.task).join() === "portfolio", s.plan?.tasks);
check("single mode cannot add an editor", A.compilePlan(req({ mode: "single", specialists: ["portfolio"], editor: true })).code === "invalid_plan", null);
const p = A.compilePlan(req({ mode: "panel", specialists: ["portfolio", "trade_flow", "source"], editor: true }));
check("missing news rights: the source analyst is listed unavailable before authorization", p.ok && p.plan.unavailable.some((u) => u.task === "source" && /news_rights/.test(u.reason)), p.plan?.unavailable);
check("unavailable work is not in the billable task list", !p.plan.tasks.some((t) => t.task === "source") && p.plan.max_calls === 3, p.plan.tasks.map((t) => t.task));
const noTrace = A.compilePlan(req({ mode: "panel", specialists: ["trade_flow"], available: { trace: false } }));
check("missing trace: trade-flow unavailable, nothing billable", noTrace.ok && noTrace.plan.tasks.length === 0 && noTrace.plan.max_list_nano === "0", noTrace.plan);

console.log("manifest");
const t0 = p.plan.tasks[0];
check("each task has input/output limits, allowed tools, model and prompt hash", t0.limits.input_tokens > 0 && Array.isArray(t0.tools) && t0.model && /^sha256:/.test(t0.prompt_hash), t0);
check("no task can spawn another (no free-form recursion)", p.plan.tasks.every((t) => t.can_spawn === false && !t.tools.includes("spawn")), null);
check("every task is pinned to the one book revision", p.plan.view_hash === view.view_hash && p.plan.tasks.every((t) => t.destination === "cloudflare-workers-ai"), null);
check("the plan is hashed for authorization", /^sha256:/.test(p.plan.plan_hash), null);
check("max list price = calls × limits × synthetic rates", BigInt(p.plan.max_list_nano) === 3n * (6000n * 200n + 800n * 300n), p.plan.max_list_nano);

console.log("denials");
check("an external inference destination is denied", A.compilePlan(req({ mode: "single", specialists: ["portfolio"], destination: "api.example-llm.test" })).code === "destination_denied", null);
check("an unknown specialist is denied", A.compilePlan(req({ mode: "single", specialists: ["oracle_whisperer"] })).code === "invalid_plan", null);
check("an unpermitted model is denied", A.compilePlan(req({ mode: "single", specialists: ["portfolio"], model: "gpt-x" })).code === "invalid_plan", null);
check("no sealed view, no plan", A.compilePlan(req({ mode: "deterministic", view: { ...view, status: "rejected" } })).code === "no_sealed_view", null);

console.log("plan stays fixed");
check("unchanged book: still valid", A.planStillValid(s.plan, { view_hash: "sha256:v1", membership_version: 7, consent_version: 3 }).ok, null);
check("adding a wallet requires a new plan and quote", A.planStillValid(s.plan, { view_hash: "sha256:v2", membership_version: 8, consent_version: 3 }).requires === "new plan and fresh quote", null);
check("changed consent requires a new plan", A.planStillValid(s.plan, { view_hash: "sha256:v1", membership_version: 7, consent_version: 4 }).changed.includes("consent changed"), null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
