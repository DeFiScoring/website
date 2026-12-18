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

console.log("checks 34-35: one frozen portfolio, no scope widening (#862, #863)");
{
  const pl = A.compilePlan(req({ mode: "panel", specialists: ["portfolio", "trade_flow"], editor: true, book_id: "book_1" })).plan;
  check("34: the plan names one view, book, membership and cutoff, and is frozen", pl.view_hash === view.view_hash && pl.book_id === "book_1" && pl.membership_version === 7 && Object.isFrozen(pl) && Object.isFrozen(pl.tasks[0].fields), null);
  check("34: a plan for a book other than the selected one is refused", A.compilePlan(req({ mode: "single", specialists: ["portfolio"], book_id: "book_2" })).code === "book_mismatch", null);
  check("34: a view without a seal hash is refused", A.compilePlan(req({ mode: "deterministic", questions: ["flow_pnl"], view: { ...view, view_hash: "" } })).code === "view_not_sealed", null);
  check("34: a specialist listed twice is refused (no doubled scope or calls)", A.compilePlan(req({ mode: "panel", specialists: ["portfolio", "portfolio"] })).code === "invalid_plan", null);
  const t = pl.tasks.find((x) => x.task === "portfolio");
  const call = (o = {}) => ({ task: "portfolio", tool: "read_loan_health", fields: ["positions"], view_hash: view.view_hash, model: t.model, destination: t.destination, input_tokens: 5000, output_tokens: 600, ...o });
  check("35: a call inside its task's tools, fields and limits is allowed", A.authorizeCall(pl, call()).ok, A.authorizeCall(pl, call()));
  const w = (o) => A.authorizeCall(pl, call(o)).widened || [];
  check("35: reading another specialist's fields is refused", w({ fields: ["positions", "flows"] }).includes("field:flows"), null);
  check("35: using another specialist's tool is refused", w({ tool: "read_sources" }).includes("tool:read_sources"), null);
  check("35: another view, model or destination is refused", ["view", "model", "destination"].every((k) => w({ view_hash: "sha256:v2", model: "@cf/openai/gpt-oss-120b", destination: "api.example-llm.test" }).includes(k)), null);
  check("35: exceeding the token limits is refused", w({ input_tokens: 6001, output_tokens: 801 }).join() === "input_tokens,output_tokens", null);
  check("35: spawning work or calling an unplanned task is refused", w({ spawn: true }).includes("spawn") && A.authorizeCall(pl, call({ task: "source" })).code === "task_not_in_plan", null);
  check("35: the editor reads only specialist outputs", A.authorizeCall(pl, call({ task: "editor", tool: undefined, fields: ["positions"], model: t.model })).widened?.includes("field:positions"), null);
  const edited = JSON.parse(JSON.stringify(pl)); edited.tasks[0].fields.push("news_claims");
  check("35: a plan edited after authorization is refused outright", A.authorizeCall(edited, call({ fields: ["news_claims"] })).code === "plan_modified" && A.verifyPlan(pl) && !A.verifyPlan(edited), null);
}

console.log("check 41: the agent surface is read-only (#869)");
{
  const tools = [...Object.values(A.SPECIALISTS).flatMap((x) => x.tools), ...A.EDITOR.tools];
  check("41: every tool any task can hold is a read_ tool", tools.length > 0 && tools.every((t) => /^read_/.test(t)), tools);
  check("41: task permissions grant reads only", A.compilePlan(req({ mode: "panel", specialists: ["portfolio", "trade_flow"], editor: true })).plan.tasks.every((t) => t.permissions.every((p) => p.startsWith("read:"))), null);
  const pl = A.compilePlan(req({ mode: "single", specialists: ["portfolio"] })).plan;
  const t = pl.tasks[0];
  const w = A.authorizeCall(pl, { task: "portfolio", tool: "write_membership", fields: ["positions"], view_hash: view.view_hash, model: t.model, destination: t.destination, input_tokens: 10, output_tokens: 10 });
  check("41: a write tool requested mid-run is refused as a scope widening", w.code === "scope_widened" && w.widened.includes("tool:write_membership"), w);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
