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
const ignoringAbort = mock(() => new Promise(() => {}));
const pCancel = A.runAttempt(ignoringAbort, { model: M20, messages: msgs, request_id: "r-cancel", signal: ac.signal, timeout_ms: 20 });
await Promise.resolve();
ac.abort();
cases.canceled = (await pCancel).receipt;
check("cancellation returns a receipt when the in-flight binding ignores the signal", ignoringAbort.calls === 1 && cases.canceled.status === "canceled", cases.canceled);
cases.timed_out = (await A.runAttempt(mock(() => new Promise(() => {})), { model: M20, messages: msgs, request_id: "r-timeout", timeout_ms: 20 })).receipt;
cases.rejected = (await A.runAttempt(mock(() => { throw Object.assign(new Error("400"), { name: "InferenceUpstreamError" }); }), { model: M20, messages: msgs, request_id: "r-rejected" })).receipt;
const cache = new Map();
const b = mock(() => ok(2000, 350));
await A.runAttempt(b, { model: M20, messages: msgs, max_tokens: 800, request_id: "r-first", cache });
cases.cached = (await A.runAttempt(b, { model: M20, messages: msgs, max_tokens: 800, request_id: "r-cached", cache })).receipt;
check("a cache hit makes no binding call", b.calls === 1 && cases.cached.cache_hit === true, b.calls);
const preCanceled = await A.runAttempt(b, { model: M20, messages: msgs, max_tokens: 800, request_id: "r-pre-cancel", cache, signal: ac.signal });
check("a pre-aborted caller cannot use the cache or dispatch", !preCanceled.ok && preCanceled.receipt.status === "canceled" && b.calls === 1, preCanceled);
const flaky = mock((n) => (n === 1 ? ok(2000, 350) : ok(2000, 350)));
const r1 = (await A.runAttempt(flaky, { model: M20, messages: msgs, request_id: "r-retry", attempt: 1 })).receipt;
const r2 = (await A.runAttempt(flaky, { model: M20, messages: msgs, request_id: "r-retry", attempt: 2 })).receipt;
[cases.retried] = A.supersede([r1, r2]).filter((r) => r.attempt === 1);
cases.missing_usage = (await A.runAttempt(mock(() => ({ response: "no usage object" })), { model: M20, messages: msgs, request_id: "r-missing" })).receipt;
const expect = { complete: true, truncated: false, canceled: false, timed_out: false, rejected: false, cached: false, retried: false, missing_usage: false };
for (const [k, billable] of Object.entries(expect)) {
  check(`${k}: status recorded, billable=${billable}`, cases[k].status === k && P.classifyReceipt(cases[k], P.PRICE_BOOK, q).billable === billable, cases[k]);
}
check("truncated requires acceptance before charge", P.classifyReceipt(cases.truncated, P.PRICE_BOOK, q).accept_required === true, null);
check("the same truncated receipt prices exactly after acceptance", P.priceRun([{ ...cases.truncated, output_accepted: true }], P.PRICE_BOOK, q).nano === 640_000n, null);
check("every receipt carries model, variant, request identity, rate revision, agreement status", Object.values(cases).every((r) => r.model && r.api_variant && r.request_id && r.rate_revision === P.PRICE_BOOK.revision && r.agreement_status === "none"), null);
check("provider reasoning and cache inclusion stay unknown; matching evidence starts empty", Object.values(cases).every((r) => r.reasoning_included === "unknown" && r.provider_cache_included === "unknown" && r.reconciliation === null), null);
check("without the override, every route is nonbillable (unqualified)", Object.values(cases).every((r) => !P.classifyReceipt(r).billable), null);
const qualifiedBook = { ...P.PRICE_BOOK, models: { [M20]: { ...P.PRICE_BOOK.models[M20], qualified: true } } };
check("qualifying the binding in a synthetic book cannot make an untested endpoint billable", ["rest", "responses", "chat", undefined].every((api_variant) => !P.classifyReceipt({ ...cases.complete, api_variant }, qualifiedBook).billable) && P.classifyReceipt(cases.complete, qualifiedBook).billable, null);

const invalid = async (request_id, response) => A.runAttempt(mock(() => response), { model: M20, messages: msgs, max_tokens: 800, request_id, cache: new Map() });
const badFinish = await invalid("r-unverified", { response: "fixture output", usage: { prompt_tokens: 2000, completion_tokens: 350 } });
check("usage with an unspecified finish is rejected and retained for vendor audit", !badFinish.ok && badFinish.receipt.rejection_reason === "unverified_finish" && badFinish.receipt.neurons === 46 && P.priceRun([badFinish.receipt], P.PRICE_BOOK, q).nano === 0n, badFinish);
const over = await invalid("r-over", ok(2000, 801));
check("an answer above the cap is rejected without losing provider counts", !over.ok && over.receipt.rejection_reason === "output_cap_exceeded" && over.receipt.usage.completion_tokens === 801 && P.priceRun([over.receipt], P.PRICE_BOOK, q).nano === 0n, over);
for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
  const badUsage = await invalid(`r-bad-${count}`, ok(count, 350));
  check(`invalid counter ${count} produces missing usage`, badUsage.receipt.status === "missing_usage" && badUsage.receipt.usage === null && P.priceRun([badUsage.receipt], P.PRICE_BOOK, q).nano === 0n, badUsage);
}

console.log("no estimated or double-counted token");
const run = P.priceRun([r1, r2, r2, cases.complete], P.PRICE_BOOK, q);
check("retry superseded + duplicate final: exactly attempt 2 is charged for the request", run.nano === 1_010_000n && run.lines.filter((l) => l.request_id === "r-retry" && l.billable).map((l) => l.attempt).join() === "2", run.lines);
check("a canceled latest attempt cannot fall back to charging an earlier output", P.priceRun([r1, { ...r2, status: "canceled" }], P.PRICE_BOOK, q).nano === 0n, null);
const ambiguous = { ...r2, usage: { ...r2.usage, completion_tokens: 351 } };
check("conflicting copies of a final attempt fail closed in either order", P.priceRun([r2, ambiguous], P.PRICE_BOOK, q).nano === 0n && P.priceRun([ambiguous, r2], P.PRICE_BOOK, q).nano === 0n, null);
const sup = P.priceRun(A.supersede([r1, r2]), P.PRICE_BOOK, q);
check("after supersede, only the final attempt is charged", sup.lines.find((l) => l.attempt === 1).billable === false && sup.lines.find((l) => l.attempt === 2).billable === true, sup.lines);
const est = { ...cases.complete, request_id: "r-est", usage: { prompt_tokens: 2000, completion_tokens: 350, source: "estimate" } };
check("an estimated count is never charged", !P.classifyReceipt(est, P.PRICE_BOOK, q).billable, null);

console.log("the #857 example and the vendor record");
const ex = [];
for (const [index, model] of [M20, M20, M20, M120].entries()) {
  const usage = model === M120 ? [3000, 450] : [2000, 350];
  const result = await A.runAttempt(mock(() => ok(...usage)), { model, messages: msgs, max_tokens: 800, request_id: `ex${index + 1}`, now: Date.parse("2026-12-22T12:00:00Z") });
  ex.push(result.receipt);
}
const total = P.priceRun(ex, P.PRICE_BOOK, q);
check("three 2,000/350 on 20b + one 3,000/450 on 120b = 0.0029025 USD (integer nano)", total.nano === 2_902_500n && P.usd(total.nano) === "0.0029025", P.usd(total.nano));
check("both model variants in the example default to zero customer debit", P.priceRun(ex).nano === 0n, null);
check("neurons are recorded as vendor cost, separate from the tariff", cases.complete.neurons === Math.ceil((2000 * 18182 + 350 * 27273) / 1e6) && P.classifyReceipt(cases.complete).vendor_cost_record.customer_tariff === false, cases.complete.neurons);
check("receipts price against the revision in force at the recorded request time", P.classifyReceiptAt(ex[0], [P.PRICE_BOOK], q).nano === 505_000n, ex[0]);

console.log("destinations and envelope");
check("a URL destination is refused before any call", (await A.runAttempt(mock(() => ok(1, 1)), { model: "https://api.example.invalid/v1", messages: msgs, request_id: "x" })).code === "destination_not_allowed", null);
check("a model outside the price book is refused", (await A.runAttempt(mock(() => ok(1, 1)), { model: "@cf/meta/llama-3.1-8b-instruct", messages: msgs, request_id: "x" })).code === "destination_not_allowed", null);
check("no binding (default CI) → no_binding, no fallback", (await A.runAttempt(undefined, { model: M20, messages: msgs, request_id: "x" })).code === "no_binding", null);
const envelopeInput = { system: "s".repeat(100), messages: [...msgs, { role: "tool", tool_call_id: "opaque-fixture", content: [{ type: "text", text: "évidence" }] }], evidence: { a: "é".repeat(10) }, tools: [{ type: "function", function: { name: "fixture" } }], max_tokens: 800 };
const env = A.inputEnvelope(envelopeInput);
check("envelope includes UTF-8, structured messages, evidence, tool metadata and template allowance", env.estimate && env.bytes === Buffer.byteLength(JSON.stringify(envelopeInput)) && env.max_input_tokens === env.bytes + 112, env);
check("receipt records the actual serialized binding input and the requested output cap", cases.complete.input_envelope.bytes === 83 && cases.complete.input_envelope.max_input_tokens === 179 && cases.complete.max_output_tokens === 800, cases.complete.input_envelope);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
