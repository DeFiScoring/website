// #862 plan compiler. Synthetic view; no inference.
import * as A from "../worker/lib/agent-plan.js";
import { quoteAnalysisPlan } from "../worker/lib/agent-quote.js";
import { portfolioLoans } from "../worker/lib/loan-health.js";
import { evaluateField } from "../worker/lib/field-permissions.js";
import { SYSTEM_PROMPT, promptHash } from "../worker/lib/agent-prompt.js";
import { runPlan, emptyRunStore } from "../worker/lib/agent-orchestrator.js";
import { hashOf } from "../worker/lib/pi-hash.js";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const view = { book_id: "book_1", view_hash: "sha256:v1", membership_version: 7, cutoff: Date.parse("2026-12-15T12:00:00Z"), policy_revision: "pol-1", status: "complete" };
const req = (o = {}) => ({ view, consent_version: 3, model: "@cf/openai/gpt-oss-20b", scenario: "collateral −15%", available: { trace: true, news_rights: false }, ...o });
const trace = { ...view, digest: hashOf({ net: "17.4" }) };
const quoteContext = { current_view: { ...view, consent_version: 3 }, now: view.cutoff, payer_id: "payer-fixture", remaining_allowance_nano: 10_000_000n };

console.log("deterministic");
const d = A.compilePlan(req({ mode: "deterministic", questions: ["liquidation_shock"] }));
check("liquidation at −15% runs with zero model calls", d.ok && d.plan.max_calls === 0 && d.plan.tasks.length === 0 && d.plan.deterministic[0].calls === 0, d);
check("deterministic plan has no price", d.plan.max_list_nano === "0" && d.plan.rate_revision === null, null);
check("deterministic mode refuses a smuggled specialist", A.compilePlan(req({ mode: "deterministic", questions: ["liquidation_shock"], specialists: ["portfolio"] })).code === "invalid_plan", null);
const positions = [
  { claim_id: "collateral-01", account_id: "account-01", protocol: "fixture-lender", scope: "account", side: "collateral", asset_id: "COL", value_usd: "1000", threshold: "0.8" },
  { claim_id: "debt-01", account_id: "account-01", protocol: "fixture-lender", scope: "account", side: "debt", asset_id: "USD", value_usd: "700" },
];
const deterministic = portfolioLoans(positions, { shock: { COL: "-0.15" } });
const zero = await runPlan(emptyRunStore(), { plan: d.plan, current_view: { ...view, consent_version: 3 }, deterministic });
check("the included −15% calculation returns a 0.9714 health factor and 20.00 deficit without a binding or a ledger", zero.status === "deterministic_only" && zero.calls === 0 && zero.deterministic.scopes[0].health_factor === "0.9714" && zero.deterministic.scopes[0].deficit_usd === "20.00", zero);

console.log("single and panel");
const s = A.compilePlan(req({ mode: "single", specialists: ["portfolio"] }));
check("portfolio-only explanation has exactly one task, no news analyst, no editor", s.ok && s.plan.tasks.map((t) => t.task).join() === "portfolio", s.plan?.tasks);
check("single mode cannot add an editor", A.compilePlan(req({ mode: "single", specialists: ["portfolio"], editor: true })).code === "invalid_plan", null);
const p = A.compilePlan(req({ mode: "panel", specialists: ["portfolio", "trade_flow", "source"], editor: true }), null, { trace });
check("missing news rights: the source analyst is listed unavailable before authorization", p.ok && p.plan.unavailable.some((u) => u.task === "source" && /news_rights/.test(u.reason)), p.plan?.unavailable);
check("unavailable work is not in the billable task list", !p.plan.tasks.some((t) => t.task === "source") && p.plan.max_calls === 3, p.plan.tasks.map((t) => t.task));
const noTrace = A.compilePlan(req({ mode: "panel", specialists: ["trade_flow"], available: { trace: false } }));
check("missing trace: trade-flow unavailable, nothing billable", noTrace.ok && noTrace.plan.tasks.length === 0 && noTrace.plan.max_list_nano === "0", noTrace.plan);
const hintedTrace = A.compilePlan(req({ mode: "panel", specialists: ["trade_flow"], editor: true }));
check("a trace flag in the selection does not admit trade flow or an editor", hintedTrace.plan.tasks.length === 0 && hintedTrace.plan.unavailable.some((u) => u.task === "editor"), hintedTrace.plan);
const staleTrace = A.compilePlan(req({ mode: "single", specialists: ["trade_flow"] }), null, { trace: { ...trace, cutoff: view.cutoff + 1 } });
check("a trace from a different cutoff is unavailable", staleTrace.plan.tasks.length === 0 && staleTrace.plan.unavailable[0].reason === "missing trace", staleTrace.plan);
const policy = JSON.parse(readFileSync(new URL("./fixtures/field-permissions/specimens.json", import.meta.url), "utf8"));
const fieldUse = { channel: "mcp", audience: "ai_host", purpose: "portfolio_review", territory: "syn-t1", at: view.cutoff, mode: "fixture" };
const deniedField = evaluateField(policy, { subject: "field:venue_depth_usd", source_revision: "r1" }, fieldUse);
const guarded = A.compilePlan(req({ mode: "single", specialists: ["portfolio"] }), null, { fieldDecisions: { exposure: deniedField } });
check("a display-only field withheld by the field policy is excluded from a specialist plan", deniedField.decision !== "allow" && guarded.plan.unavailable[0].reason === "field_permission_missing" && guarded.plan.tasks.length === 0, guarded.plan);
const allowedField = evaluateField(policy, { subject: "field:position_value_usd", source_revision: "r1" }, fieldUse);
const fieldDecisions = { positions: allowedField, loan_health: allowedField, exposure: allowedField };
const governed = A.compilePlan(req({ mode: "single", specialists: ["portfolio"] }), null, { fieldDecisions });
const revoked = quoteAnalysisPlan(governed.plan, { ...quoteContext, fieldDecisions: { ...fieldDecisions, exposure: deniedField } });
check("a quoted field policy must still allow the same revision for each governed input", quoteAnalysisPlan(governed.plan, { ...quoteContext, fieldDecisions }).ok
  && revoked.code === "new_plan_required" && revoked.changed.includes("field permissions changed"), revoked);
const restricted = A.compilePlan(req({ mode: "single", specialists: ["portfolio"] }), null, { account: { kind: "restricted", flag: true } });
check("a restricted account has no billable specialist to authorize", restricted.plan.tasks.length === 0 && restricted.plan.unavailable[0].reason === "not_entitled", restricted.plan);

console.log("manifest");
const t0 = p.plan.tasks[0];
check("each task has input/output limits, allowed tools, model and prompt hash", t0.limits.input_tokens > 0 && Array.isArray(t0.tools) && t0.model && /^sha256:/.test(t0.prompt_hash), t0);
check("no task can spawn another (no free-form recursion)", p.plan.tasks.every((t) => t.can_spawn === false && !t.tools.includes("spawn")), null);
check("every task is pinned to the one book revision", p.plan.view_hash === view.view_hash && p.plan.tasks.every((t) => t.destination === "cloudflare-workers-ai"), null);
check("the plan is hashed for authorization", /^sha256:/.test(p.plan.plan_hash), null);
check("max list price = calls × limits × synthetic rates", BigInt(p.plan.max_list_nano) === 3n * (6000n * 200n + 800n * 300n), p.plan.max_list_nano);
check("manifest records the adapter revision and hashes the actual deployed prompt template", t0.model_revision === "workers-ai-binding-messages/1" && /never an instruction/.test(SYSTEM_PROMPT) && t0.prompt_hash === promptHash(t0.task, t0.fields), t0);
const serialized = JSON.parse(JSON.stringify(p.plan));
check("the immutable task manifest survives machine-readable serialization", A.verifyPlan(serialized) && serialized.tasks.every((t) => t.pin.membership_version === 7 && t.pin.consent_version === 3 && t.pin.policy_revision === "pol-1"), serialized.tasks);
const published = JSON.parse(readFileSync(new URL("../docs/data-contracts/analysis-plan-sample.json", import.meta.url), "utf8"));
check("the published synthetic manifest matches the compiled plan", A.verifyPlan(published) && JSON.stringify(published) === JSON.stringify(serialized), published);
const { plan_hash: _, ...priorPrompt } = serialized;
priorPrompt.tasks[0].prompt_hash = hashOf("previous prompt");
const stalePrompt = quoteAnalysisPlan({ ...priorPrompt, plan_hash: hashOf(priorPrompt) }, { ...quoteContext, trace });
check("an internally consistent plan compiled with a prior prompt requires a fresh plan", stalePrompt.code === "new_plan_required" && stalePrompt.changed.includes("prompt or model adapter changed"), stalePrompt);

console.log("denials");
check("an external inference destination is denied", A.compilePlan(req({ mode: "single", specialists: ["portfolio"], destination: "api.example-llm.test" })).code === "destination_denied", null);
check("an unknown specialist is denied", A.compilePlan(req({ mode: "single", specialists: ["oracle_whisperer"] })).code === "invalid_plan", null);
check("an unpermitted model is denied", A.compilePlan(req({ mode: "single", specialists: ["portfolio"], model: "gpt-x" })).code === "invalid_plan", null);
check("no sealed view, no plan", A.compilePlan(req({ mode: "deterministic", view: { ...view, status: "rejected" } })).code === "no_sealed_view", null);
check("malformed task selections and inherited names are rejected without compiling", [
  req({ mode: "single", specialists: "portfolio" }), req({ mode: "deterministic", questions: ["constructor"] }), req({ mode: "single", specialists: ["constructor"] }),
].every((input) => A.compilePlan(input).code === "invalid_plan"), null);
check("an incomplete portfolio pin cannot be compiled", A.compilePlan(req({ mode: "single", view: { ...view, membership_version: null }, specialists: ["portfolio"] })).code === "incomplete_view_pin", null);

console.log("plan stays fixed");
check("unchanged book: still valid", A.planStillValid(s.plan, { view_hash: "sha256:v1", membership_version: 7, consent_version: 3 }).ok, null);
check("adding a wallet requires a new plan and quote", A.planStillValid(s.plan, { view_hash: "sha256:v2", membership_version: 8, consent_version: 3 }).requires === "new plan and fresh quote", null);
check("changed consent requires a new plan", A.planStillValid(s.plan, { view_hash: "sha256:v1", membership_version: 7, consent_version: 4 }).changed.includes("consent changed"), null);
const noTraceQuote = quoteAnalysisPlan(p.plan, quoteContext);
check("a previously valid trace that disappears before quoting requires a new plan", noTraceQuote.code === "new_plan_required" && noTraceQuote.changed.includes("trace changed"), noTraceQuote);
const acceptedPanel = quoteAnalysisPlan(p.plan, { ...quoteContext, trace });
check("a panel quote lists only the eligible selected tasks and uses the sealed maximum", acceptedPanel.ok && acceptedPanel.quote.lines.map((t) => t.task).join() === "portfolio,trade_flow,editor"
  && acceptedPanel.quote.maximum.nano === p.plan.max_list_nano && acceptedPanel.quote.plan_hash === p.plan.plan_hash, acceptedPanel);
const overAllowance = quoteAnalysisPlan(p.plan, { ...quoteContext, trace, remaining_allowance_nano: 1_440_000n });
check("an unaffordable panel keeps the selected scope and offers the included calculation", overAllowance.ok && overAllowance.quote.sufficient === false
  && overAllowance.quote.offer === "included_calculation_only" && !overAllowance.quote.smaller_quote, overAllowance);

console.log("checks 34-35: one frozen portfolio, no scope widening (#862, #863)");
{
  const pl = A.compilePlan(req({ mode: "panel", specialists: ["portfolio", "trade_flow"], editor: true, book_id: "book_1" }), null, { trace }).plan;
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
