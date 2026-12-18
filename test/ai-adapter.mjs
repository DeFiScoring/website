// #857 stub-first Workers AI adapter: eight receipt cases end to end. Mock binding only.
import * as A from "../worker/lib/ai-adapter.js";
import * as P from "../worker/lib/usage-pricebook.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d, (k, v) => typeof v === "bigint" ? String(v) : v)}`); };
const M20 = "@cf/openai/gpt-oss-20b", M120 = "@cf/openai/gpt-oss-120b";
const msgs = [{ role: "user", content: "Explain P-01 at −15%." }];
const ok = (p, c, finish = "stop") => ({ choices: [{ message: { content: "fixture output" }, finish_reason: finish }], usage: { prompt_tokens: p, completion_tokens: c } });
const mock = (behaviour) => ({ calls: 0, async run(model, input, { signal }) {
  this.calls++;
  return behaviour(this.calls, signal);
} });
const q = { qualified_override: true };   // arithmetic only; real routes stay unqualified

console.log("eight receipt cases");
const cases = {};
cases.complete = (await A.runAttempt(mock(() => ok(2000, 350)), { model: M20, messages: msgs, max_tokens: 800, request_id: "r-complete" })).receipt;
cases.truncated = (await A.runAttempt(mock(() => ok(2000, 800, "length")), { model: M20, messages: msgs, max_tokens: 800, request_id: "r-trunc" })).receipt;
const ac = new AbortController();
const pCancel = A.runAttempt(mock((n, signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))))), { model: M20, messages: msgs, request_id: "r-cancel", signal: ac.signal });
ac.abort();
cases.canceled = (await pCancel).receipt;
cases.timed_out = (await A.runAttempt(mock(() => new Promise(() => {})), { model: M20, messages: msgs, request_id: "r-timeout", timeout_ms: 20 })).receipt;
cases.rejected = (await A.runAttempt(mock(() => { throw Object.assign(new Error("400"), { name: "InferenceUpstreamError" }); }), { model: M20, messages: msgs, request_id: "r-rejected" })).receipt;
const cache = new Map();
const b = mock(() => ok(2000, 350));
await A.runAttempt(b, { model: M20, messages: msgs, max_tokens: 800, request_id: "r-first", cache });
cases.cached = (await A.runAttempt(b, { model: M20, messages: msgs, max_tokens: 800, request_id: "r-cached", cache })).receipt;
check("a cache hit makes no binding call", b.calls === 1 && cases.cached.cache_hit === true, b.calls);
const flaky = mock((n) => (n === 1 ? ok(2000, 350) : ok(2000, 350)));
const r1 = (await A.runAttempt(flaky, { model: M20, messages: msgs, request_id: "r-retry", attempt: 1 })).receipt;
const r2 = (await A.runAttempt(flaky, { model: M20, messages: msgs, request_id: "r-retry", attempt: 2 })).receipt;
[cases.retried] = A.supersede([r1, r2]).filter((r) => r.attempt === 1);
cases.missing_usage = (await A.runAttempt(mock(() => ({ response: "no usage object" })), { model: M20, messages: msgs, request_id: "r-missing" })).receipt;
const expect = { complete: true, truncated: true, canceled: false, timed_out: false, rejected: false, cached: false, retried: false, missing_usage: false };
for (const [k, billable] of Object.entries(expect)) {
  check(`${k}: status recorded, billable=${billable}`, cases[k].status === k && P.classifyReceipt(cases[k], P.PRICE_BOOK, q).billable === billable, cases[k]);
}
check("truncated requires acceptance before charge", P.classifyReceipt(cases.truncated, P.PRICE_BOOK, q).accept_required === true, null);
check("every receipt carries model, variant, request identity, rate revision, agreement status", Object.values(cases).every((r) => r.model && r.api_variant && r.request_id && r.rate_revision === P.PRICE_BOOK.revision && r.agreement_status === "none"), null);
check("reasoning inclusion is recorded as unknown (not documented)", Object.values(cases).every((r) => r.reasoning_included === "unknown"), null);
check("without the override, every route is nonbillable (unqualified)", Object.values(cases).every((r) => !P.classifyReceipt(r).billable), null);

console.log("no estimated or double-counted token");
const run = P.priceRun([r1, r2, r2, cases.complete], P.PRICE_BOOK, q);
check("retry superseded + duplicate final: request charged once", run.lines.filter((l) => l.request_id === "r-retry" && l.billable).length <= 1, run.lines);
const sup = P.priceRun(A.supersede([r1, r2]), P.PRICE_BOOK, q);
check("after supersede, only the final attempt is charged", sup.lines.find((l) => l.attempt === 1).billable === false && sup.lines.find((l) => l.attempt === 2).billable === true, sup.lines);
const est = { ...cases.complete, request_id: "r-est", usage: { prompt_tokens: 2000, completion_tokens: 350, source: "estimate" } };
check("an estimated count is never charged", !P.classifyReceipt(est, P.PRICE_BOOK, q).billable, null);

console.log("the #857 example and the vendor record");
const ex = [1, 2, 3].map((i) => ({ ...cases.complete, request_id: "ex" + i, usage: { prompt_tokens: 2000, completion_tokens: 350, source: "provider" } }))
  .concat([{ ...cases.complete, model: M120, request_id: "ex4", usage: { prompt_tokens: 3000, completion_tokens: 450, source: "provider" } }]);
const total = P.priceRun(ex, P.PRICE_BOOK, q);
check("three 2,000/350 on 20b + one 3,000/450 on 120b = 0.0029025 USD (integer nano)", total.nano === 2_902_500n && P.usd(total.nano) === "0.0029025", P.usd(total.nano));
check("neurons are recorded as vendor cost, separate from the tariff", cases.complete.neurons === Math.ceil((2000 * 18182 + 350 * 27273) / 1e6) && P.classifyReceipt(cases.complete).vendor_cost_record.customer_tariff === false, cases.complete.neurons);

console.log("destinations and envelope");
check("a URL destination is refused before any call", (await A.runAttempt(mock(() => ok(1, 1)), { model: "https://api.example.invalid/v1", messages: msgs, request_id: "x" })).code === "destination_not_allowed", null);
check("a model outside the price book is refused", (await A.runAttempt(mock(() => ok(1, 1)), { model: "@cf/meta/llama-3.1-8b-instruct", messages: msgs, request_id: "x" })).code === "destination_not_allowed", null);
check("no binding (default CI) → no_binding, no fallback", (await A.runAttempt(undefined, { model: M20, messages: msgs, request_id: "x" })).code === "no_binding", null);
const env = A.inputEnvelope({ system: "s".repeat(100), messages: msgs, evidence: { a: "é".repeat(10) }, tools: [] });
check("input envelope is an upper bound in tokens and is marked as an estimate", env.estimate && env.max_input_tokens >= env.bytes && env.bytes > 100, env);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
