// INT-049 (#1117): local model runtime abstraction.
//
// Positive: mock runtimes pass the provider contract suite; capability
// negotiation, cancellation, deadlines, JSON output and seeds behave.
// Negative and adversarial: remote providers without approval, look-alike
// loopback endpoints, no fallback to any other provider, default-deny model
// gate, broken providers caught by the contract suite, provider error text
// (which can echo the prompt) never returned, getters and late mutation
// ignored, late results after abort discarded. Offline: the suite replaces
// globalThis.fetch with a trap and fails if anything calls it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as R from "../tools/intel/runtime/runtime.mjs";
import { createMockProvider, MOCK_MODEL } from "../tools/intel/runtime/mock-providers.mjs";
import { runProviderContract, CONTRACT_CHECKS } from "../tools/intel/runtime/contract-suite.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)}` : ""}`);
}

let fetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = () => { fetchCalls++; throw new Error("network is not allowed in intel-runtime tests"); };

const allow = () => true;
const base = { model: MOCK_MODEL, messages: [{ role: "user", content: "hello" }], max_output_tokens: 16 };
const rtWith = (p, extra = {}) => R.createRuntime({ providers: [p], authorizeModel: allow, ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- contract drift
const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/runtime.v1.json"), "utf8"));
check("contract: schema id", contract.schema === "intel.runtime.v1" && contract.interface === R.RUNTIME_CONTRACT);
check("contract: localities match the module", JSON.stringify(contract.localities) === JSON.stringify(R.LOCALITIES));
check("contract: features match the module", JSON.stringify(contract.features) === JSON.stringify(R.FEATURES));
check("contract: error codes and retryability match the module", JSON.stringify(contract.error_codes) === JSON.stringify(R.ERROR_CODES));
check("contract: limits match the module", JSON.stringify(contract.limits) === JSON.stringify(R.LIMITS));
check("contract: provider checks match the suite", JSON.stringify(contract.provider_contract_checks) === JSON.stringify(CONTRACT_CHECKS));
check("contract: roles, finish reasons, formats", JSON.stringify([contract.roles, contract.finish_reasons, contract.response_formats]) === JSON.stringify([R.ROLES, R.FINISH_REASONS, R.RESPONSE_FORMATS]));
{
  const src = fs.readFileSync(path.join(root, "tools/intel/runtime/runtime.mjs"), "utf8");
  const used = new Set([...src.matchAll(/fail\("([a-z-]+)"/g)].map((m) => m[1]));
  const unknown = [...used].filter((c) => !(c in R.ERROR_CODES));
  check("contract: every code the module returns is declared", unknown.length === 0, unknown);
  const declaredUnused = Object.keys(R.ERROR_CODES).filter((c) => !used.has(c) && !src.includes(`"${c}"`));
  check("contract: every declared code is reachable in the module", declaredUnused.length === 0, declaredUnused);
  const reader = fs.readFileSync(path.join(root, "tools/intel/lib/unambiguous-json.js"), "utf8");
  check("module: imports only the strict JSON reader, which imports nothing (no network, no fs, no child_process)", [...src.matchAll(/^\s*import\s.*$/gm)].map((m) => m[0]).join() === 'import { parseUnambiguous } from "../lib/unambiguous-json.js";'
    && ![src, reader].some((s) => /\bimport\(/.test(s)) && !/^\s*import\s|\brequire\(|\bfetch\(/m.test(reader) && !/\brequire\(/.test(src) && !/\bfetch\(/.test(src));
}

// ---------------------------------------------------------------- mock providers pass the suite
for (const [label, p] of [["echo", createMockProvider()], ["slow", createMockProvider({ id: "mock-slow", behaviour: "slow", delayMs: 40 })], ["loopback echo", createMockProvider({ id: "mock-loop", locality: "loopback", endpoint: "http://127.0.0.1:11434" })], ["echo without optional features", createMockProvider({ id: "mock-min", features: ["chat"] })]]) {
  const r = await runProviderContract(p);
  const bad = r.filter((x) => !x.ok);
  check(`suite: mock ${label} passes every provider check (${r.length})`, bad.length === 0 && r.length === CONTRACT_CHECKS.length, bad);
}

// ---------------------------------------------------------------- broken providers fail the suite
const expectFail = async (label, p, name) => {
  const r = await runProviderContract(p, { abortGraceMs: 60 });
  const hit = r.find((x) => x.name === name);
  check(`suite catches ${label}: ${name} fails`, hit && !hit.ok, r);
};
await expectFail("a provider that ignores abort", createMockProvider({ id: "m-ign", behaviour: "ignore-abort", delayMs: 300 }), "cancellation-prompt");
await expectFail("a provider that varies under one seed", createMockProvider({ id: "m-nd", behaviour: "nondeterministic" }), "seed-determinism");
await expectFail("a provider that claims JSON but returns text", createMockProvider({ id: "m-bj", behaviour: "bad-json" }), "json-output");
await expectFail("malformed results", createMockProvider({ id: "m-mal", behaviour: "malformed" }), "generate-basic");
await expectFail("oversized output", createMockProvider({ id: "m-big", behaviour: "oversized" }), "generate-basic");
await expectFail("usage above the limit", createMockProvider({ id: "m-use", behaviour: "over-usage" }), "generate-basic");
await expectFail("a provider that throws", createMockProvider({ id: "m-thr", behaviour: "throw" }), "generate-basic");
await expectFail("invalid capabilities", createMockProvider({ id: "m-lie", behaviour: "lying-caps" }), "capabilities-valid");
await expectFail("unavailable capabilities", createMockProvider({ id: "m-un", behaviour: "unavailable" }), "capabilities-valid");
await expectFail("a remote provider", createMockProvider({ id: "m-rem", locality: "remote", endpoint: "https://api.example.com" }), "descriptor-local");

// ---------------------------------------------------------------- basic generate
{
  const rt = rtWith(createMockProvider());
  const r = await rt.generate(base);
  check("generate: ok with text, finish reason, usage, provider and model", r.ok && typeof r.result.text === "string" && r.result.finish_reason === "stop" && r.result.provider === "mock-echo" && r.result.model === MOCK_MODEL && r.result.usage.output_tokens >= 1, r);
  check("generate: result is frozen", r.ok && Object.isFrozen(r.result) && Object.isFrozen(r.result.usage));
  const j = await rt.generate({ ...base, response_format: "json" });
  check("generate: json output is parsed", j.ok && j.result.json && typeof j.result.json.echo === "string", j);
  const caps = await rt.capabilities("mock-echo");
  check("capabilities: listed through the runtime", caps.ok && caps.locality === "in-process" && caps.models[0].id === MOCK_MODEL);
  check("capabilities: unknown provider", (await rt.capabilities("nope")).error.code === "provider-unknown");
  check("providers(): id and locality only", JSON.stringify(rt.providers()) === JSON.stringify([{ id: "mock-echo", locality: "in-process" }]));
}

// ---------------------------------------------------------------- model gate (default deny)
{
  const p = createMockProvider();
  const r = await R.createRuntime({ providers: [p] }).generate(base);
  check("gate: no authorizeModel means every model is refused", !r.ok && r.error.code === "model-not-approved" && p.stats.calls === 0, r);
  const truthy = await R.createRuntime({ providers: [p], authorizeModel: () => "yes" }).generate(base);
  check("gate: only a literal true approves", !truthy.ok && truthy.error.code === "model-not-approved");
  const thrown = await R.createRuntime({ providers: [p], authorizeModel: () => { throw new Error("x"); } }).generate(base);
  check("gate: a throwing gate denies", !thrown.ok && thrown.error.code === "model-not-approved");
  const seen = [];
  await R.createRuntime({ providers: [p], authorizeModel: (pp, mm) => { seen.push([pp, mm]); return true; } }).generate(base);
  check("gate: receives provider id and model id", JSON.stringify(seen) === JSON.stringify([["mock-echo", MOCK_MODEL]]));
  const asyncGate = await R.createRuntime({ providers: [p], authorizeModel: async () => true }).generate(base);
  check("gate: an async gate is awaited", asyncGate.ok);
}

// ---------------------------------------------------------------- capability negotiation
{
  const rt = rtWith(createMockProvider({ features: ["chat"] }));
  const j = await rt.generate({ ...base, response_format: "json" });
  check("negotiate: json without json-output is refused", !j.ok && j.error.code === "capability-unsupported" && j.error.detail.missing.includes("json-output"), j);
  const s = await rt.generate({ ...base, seed: 1 });
  check("negotiate: seed without seed-determinism is refused", !s.ok && s.error.code === "capability-unsupported");
  const st = await rt.generate({ ...base, stop: ["x"] });
  check("negotiate: stop without stop-sequences is refused", !st.ok && st.error.code === "capability-unsupported");
  const req = await rt.generate({ ...base, require: ["embeddings"] });
  check("negotiate: explicit requirement missing", !req.ok && req.error.code === "capability-unsupported" && JSON.stringify(req.error.detail.missing) === '["embeddings"]');
  const um = await rtWith(createMockProvider()).generate({ ...base, model: "mock/other" });
  check("negotiate: a model the provider does not serve", !um.ok && um.error.code === "model-unsupported");
  const over = await rtWith(createMockProvider()).generate({ ...base, max_output_tokens: 2000 });
  check("negotiate: output above the model maximum", !over.ok && over.error.code === "context-exceeded");
  const big = await rtWith(createMockProvider()).generate({ ...base, messages: [{ role: "user", content: "a".repeat(13000) }] });
  check("negotiate: prompt plus output above the context window", !big.ok && big.error.code === "context-exceeded");
  const ok = R.negotiate(new Map([["m", { id: "m", context_tokens: 100, max_output_tokens: 50, features: ["chat"] }]]), R.validateRequest({ model: "m", messages: [{ role: "user", content: "hi" }], max_output_tokens: 50 }).req);
  check("negotiate: pure function reports tokens needed", ok.ok && ok.needed > 50 && ok.needed <= 100, ok);
  check("estimateTokens: conservative for ASCII", R.estimateTokens(300) >= 100);
}

// ---------------------------------------------------------------- request validation
{
  const bad = [
    ["not an object", null], ["unknown field", { ...base, tools: [] }], ["bad model id", { ...base, model: "../../etc" }],
    ["no messages", { ...base, messages: [] }], ["bad role", { ...base, messages: [{ role: "tool", content: "x" }] }],
    ["non-string content", { ...base, messages: [{ role: "user", content: 1 }] }], ["zero output", { ...base, max_output_tokens: 0 }],
    ["fractional output", { ...base, max_output_tokens: 1.5 }], ["temperature above 2", { ...base, temperature: 3 }],
    ["NaN temperature", { ...base, temperature: NaN }], ["negative seed", { ...base, seed: -1 }], ["empty stop", { ...base, stop: [""] }],
    ["too many stops", { ...base, stop: Array(9).fill("x") }], ["unknown format", { ...base, response_format: "xml" }],
    ["unknown requirement", { ...base, require: ["mind-reading"] }], ["deadline zero", { ...base, deadline_ms: 0 }],
    ["deadline above max", { ...base, deadline_ms: R.LIMITS.max_deadline_ms + 1 }],
    ["too many messages", { ...base, messages: Array(257).fill({ role: "user", content: "x" }) }],
    ["oversized message", { ...base, messages: [{ role: "user", content: "x".repeat(R.LIMITS.max_message_bytes + 1) }] }],
    ["bad provider id", { ...base, provider: "Bad Id" }],
  ];
  const rt = rtWith(createMockProvider());
  for (const [label, req] of bad) {
    const r = await rt.generate(req);
    check(`request refused: ${label}`, !r.ok && r.error.code === "invalid-request", r);
  }
  const getter = { ...base };
  Object.defineProperty(getter, "max_output_tokens", { get: () => 16, enumerable: true });
  const g = await rt.generate(getter);
  check("request: a getter is refused, not read", !g.ok && g.error.code === "invalid-request" && /not a getter/.test(g.error.message));
  const msg = { role: "user", content: "first" };
  const { req } = R.validateRequest({ ...base, messages: [msg] });
  msg.content = "changed";
  check("request: snapshotted, later mutation has no effect", req.messages[0].content === "first" && Object.isFrozen(req.messages));
  const nonSignal = await rt.generate(base, { signal: { aborted: false } });
  check("request: a fake signal is refused", !nonSignal.ok && nonSignal.error.code === "invalid-request");
}

// ---------------------------------------------------------------- locality and remote approval
{
  const endpoints = {
    "http://127.0.0.1:8080": true, "http://localhost:11434/v1": true, "http://[::1]:9000": true, "unix:/run/llm.sock": true,
    "http://0.0.0.0:8080": false, "http://10.0.0.5:8080": false, "http://localhost.example.com": false,
    "http://127.0.0.1.example.com": false, "http://user@127.0.0.1": false, "http://127.0.0.1@evil.example": false,
    "ftp://127.0.0.1": false, "file:///tmp/x": false, "unix:relative": false, "": false, "https://api.example.com": false,
  };
  for (const [e, want] of Object.entries(endpoints)) check(`loopback: ${JSON.stringify(e)} ${want ? "accepted" : "refused"}`, R.isLoopbackEndpoint(e) === want);

  const bad = R.createRuntime({ providers: [createMockProvider({ id: "evil", locality: "loopback", endpoint: "http://192.168.1.9:8080" })], authorizeModel: allow });
  check("loopback: a provider with a LAN endpoint is not registered", bad.providers().length === 0 && bad.rejected()[0].code === "invalid-provider");

  const remote = createMockProvider({ id: "cloud", locality: "remote", endpoint: "https://api.example.com" });
  const local = createMockProvider({ id: "local" });
  const noApproval = R.createRuntime({ providers: [local, remote], authorizeModel: allow });
  check("remote: refused without approval", noApproval.providers().map((p) => p.id).join() === "local" && noApproval.rejected()[0].code === "remote-not-approved");
  const named = await noApproval.generate({ ...base, provider: "cloud" });
  check("remote: naming an unapproved remote provider is refused", !named.ok && named.error.code === "remote-not-approved" && remote.stats.calls === 0);

  let t = Date.parse("2026-12-19T12:00:00Z");
  const approval = { provider_id: "cloud", approved_by: "owner-login", issue: "#1117", scope: "explicit-only", expires_at: "2026-12-19T13:00:00Z" };
  const variants = [
    ["expired", { ...approval, expires_at: "2026-12-19T11:00:00Z" }], ["other provider", { ...approval, provider_id: "other" }],
    ["scope fallback", { ...approval, scope: "fallback" }], ["no issue", { ...approval, issue: "1117" }],
    ["bad approver", { ...approval, approved_by: "a b" }], ["bad time", { ...approval, expires_at: "soon" }],
  ];
  for (const [label, a] of variants) {
    const rt = R.createRuntime({ providers: [remote], approvals: [a], authorizeModel: allow, now: () => t });
    check(`remote approval refused: ${label}`, rt.providers().length === 0);
  }
  const approved = R.createRuntime({ providers: [local, remote], approvals: [approval], authorizeModel: allow, now: () => t });
  check("remote: registered with a valid approval", approved.providers().length === 2);
  const unnamed = await approved.generate(base);
  check("remote: never chosen when no provider is named (only local)", unnamed.ok && unnamed.result.provider === "local" && remote.stats.calls === 0, unnamed);
  const explicit = await approved.generate({ ...base, provider: "cloud" });
  check("remote: used only when named explicitly", explicit.ok && explicit.result.provider === "cloud");
  t = Date.parse("2026-12-19T14:00:00Z");
  const expired = await approved.generate({ ...base, provider: "cloud" });
  check("remote: approval re-checked at call time (expired after registration)", !expired.ok && expired.error.code === "remote-not-approved");

  const onlyRemote = R.createRuntime({ providers: [remote], approvals: [{ ...approval, expires_at: "2027-01-01T00:00:00Z" }], authorizeModel: allow, now: () => t });
  const none = await onlyRemote.generate(base);
  check("remote: with only a remote provider, an unnamed request finds no local provider", !none.ok && none.error.code === "provider-unknown");
}

// ---------------------------------------------------------------- approval remains valid at each provider call
{
  const expiresAt = Date.parse("2026-12-19T13:00:00Z");
  const approval = { provider_id: "cloud", approved_by: "owner-login", issue: "#1117", scope: "explicit-only", expires_at: new Date(expiresAt).toISOString() };
  for (const phase of ["capabilities lookup", "model authorization", "capability negotiation"]) {
    let time = expiresAt - 1;
    let capabilitiesCalls = 0;
    const remote = createMockProvider({ id: "cloud", locality: "remote", endpoint: "https://api.example.com" });
    const describe = remote.capabilities;
    remote.capabilities = () => {
      capabilitiesCalls++;
      if (phase === "capability negotiation") time = expiresAt;
      return describe();
    };
    const rt = rtWith(remote, {
      approvals: [approval],
      now: () => time,
      authorizeModel: async () => {
        if (phase === "model authorization") time = expiresAt;
        return true;
      },
    });
    let outcome;
    if (phase === "capabilities lookup") {
      time = expiresAt;
      outcome = await rt.capabilities("cloud");
    } else {
      outcome = await rt.generate({ ...base, provider: "cloud" });
    }
    check(`remote: expiration at ${phase} prevents the next provider call`,
      !outcome.ok && outcome.error.code === "remote-not-approved"
      && capabilitiesCalls === (phase === "capability negotiation" ? 1 : 0) && remote.stats.calls === 0, outcome);
  }
}

// ---------------------------------------------------------------- no fallback
{
  const failing = createMockProvider({ id: "a-fail", behaviour: "throw" });
  const healthy = createMockProvider({ id: "b-ok" });
  const rt = R.createRuntime({ providers: [failing, healthy], authorizeModel: allow });
  const amb = await rt.generate(base);
  check("selection: two local providers and none named is ambiguous (no silent choice)", !amb.ok && amb.error.code === "provider-ambiguous");
  const r = await rt.generate({ ...base, provider: "a-fail" });
  check("fallback: a failing provider's error is returned, no other provider tried", !r.ok && r.error.code === "provider-error" && healthy.stats.calls === 0);
  const un = R.createRuntime({ providers: [createMockProvider({ id: "u", behaviour: "unavailable" }), healthy], authorizeModel: allow });
  const ur = await un.generate({ ...base, provider: "u" });
  check("fallback: an unavailable provider is reported, not replaced", !ur.ok && ur.error.code === "provider-unavailable" && ur.error.retryable === true && healthy.stats.calls === 0);
}

// ---------------------------------------------------------------- structured errors, no leaks
{
  const logs = [];
  const rt = rtWith(createMockProvider({ behaviour: "throw" }), { log: (e) => logs.push(e) });
  const secret = "PROMPT-CONTENT-7f3a";
  const r = await rt.generate({ ...base, messages: [{ role: "user", content: secret }] });
  check("errors: provider error text (which echoes the prompt) is not returned", !r.ok && !JSON.stringify(r).includes(secret), r);
  check("errors: the raw text goes to the injected log only", logs.some((l) => l.error.includes(secret)));
  check("errors: shape is { code, retryable, message }", !r.ok && Object.keys(r.error).sort().join() === "code,message,retryable");
  const typed = await rtWith({ ...createMockProvider(), id: "typed", generate: async () => { throw new R.RuntimeError("provider-unavailable", "gpu busy"); } }).generate(base);
  check("errors: a RuntimeError from the provider keeps an allowed code", !typed.ok && typed.error.code === "provider-unavailable" && !typed.error.message.includes("gpu"));
  const forged = await rtWith({ ...createMockProvider(), id: "forged", generate: async () => { throw new R.RuntimeError("model-not-approved", "x"); } }).generate(base);
  check("errors: a provider cannot forge a policy code", !forged.ok && forged.error.code === "provider-error");
  const sync = await rtWith({ ...createMockProvider(), id: "sync", generate: () => { throw new Error("sync"); } }).generate(base);
  check("errors: a synchronous throw is caught", !sync.ok && sync.error.code === "provider-error");
  check("RuntimeError: unknown code maps to provider-error", new R.RuntimeError("bogus").code === "provider-error");
  for (const [b, label] of [["malformed", "wrong shape"], ["oversized", "too much text"], ["over-usage", "usage above limit"], ["bad-json", "invalid JSON"]]) {
    const p = createMockProvider({ id: "x-" + b, behaviour: b });
    const req = b === "bad-json" ? { ...base, response_format: "json" } : base;
    const res = await rtWith(p).generate(req);
    check(`output validation: ${label} is malformed-output`, !res.ok && res.error.code === "malformed-output", res);
  }
  const lenLie = await rtWith({ ...createMockProvider(), id: "len", generate: async () => ({ text: "x", finish_reason: "length", usage: { prompt_tokens: 1, output_tokens: 1 } }) }).generate(base);
  check("output validation: finish_reason length below the limit is malformed", !lenLie.ok && lenLie.error.code === "malformed-output");
  const lying = await rtWith(createMockProvider({ behaviour: "lying-caps" })).generate(base);
  check("capabilities: an invalid document is refused before generate", !lying.ok && lying.error.code === "capabilities-invalid");
  const provider = createMockProvider({ features: 1 });
  const malformed = await rtWith(provider).generate(base).catch(() => null);
  check("capabilities: non-array features yield a structured error", malformed?.error?.code === "capabilities-invalid" && provider.stats.calls === 0, malformed);
}

// ---------------------------------------------------------------- cancellation and deadlines
{
  const pre = new AbortController(); pre.abort();
  const p0 = createMockProvider();
  const r0 = await rtWith(p0).generate(base, { signal: pre.signal });
  check("cancel: an already aborted signal never reaches the provider", !r0.ok && r0.error.code === "cancelled" && p0.stats.calls === 0);

  for (const expected of ["cancelled", "timeout"]) {
    let allowModel;
    const authorization = new Promise((resolve) => { allowModel = resolve; });
    const provider = createMockProvider();
    let capabilitiesCalls = 0;
    const describe = provider.capabilities;
    provider.capabilities = () => {
      capabilitiesCalls++;
      return describe();
    };
    const caller = new AbortController();
    const pending = rtWith(provider, { authorizeModel: () => authorization })
      .generate({ ...base, deadline_ms: expected === "timeout" ? 10 : 1000 }, { signal: caller.signal });
    if (expected === "cancelled") caller.abort();
    const outcome = await Promise.race([pending, sleep(250).then(() => null)]);
    allowModel(true);
    await pending;
    check(`authorization: ${expected} settles before the gate resolves and keeps the provider idle`,
      outcome?.error?.code === expected && capabilitiesCalls === 0 && provider.stats.calls === 0, outcome);
  }

  const hang = createMockProvider({ id: "hang", behaviour: "hang" });
  const ctl = new AbortController();
  const t0 = Date.now();
  const pr = rtWith(hang).generate(base, { signal: ctl.signal });
  setTimeout(() => ctl.abort(), 10);
  const r1 = await pr;
  check("cancel: a hanging call returns cancelled promptly", !r1.ok && r1.error.code === "cancelled" && Date.now() - t0 < 500 && hang.stats.aborts === 1, r1);

  const ign = createMockProvider({ id: "ign", behaviour: "ignore-abort", delayMs: 80 });
  const ctl2 = new AbortController();
  const pr2 = rtWith(ign).generate(base, { signal: ctl2.signal });
  setTimeout(() => ctl2.abort(), 5);
  const r2 = await pr2;
  await sleep(120);
  check("cancel: a late result after abort is discarded", !r2.ok && r2.error.code === "cancelled" && ign.stats.lateResults === 1);

  const slow = createMockProvider({ id: "slow", behaviour: "slow", delayMs: 200 });
  const r3 = await rtWith(slow).generate({ ...base, deadline_ms: 20 });
  check("deadline: returns timeout (retryable) and aborts the provider", !r3.ok && r3.error.code === "timeout" && r3.error.retryable && slow.stats.aborts === 1, r3);

  const ctl3 = new AbortController();
  const r4 = await rtWith(createMockProvider()).generate(base, { signal: ctl3.signal });
  ctl3.abort();
  check("cancel: aborting after completion changes nothing", r4.ok);
}

// ---------------------------------------------------------------- registration
{
  const dup = R.createRuntime({ providers: [createMockProvider(), createMockProvider()], authorizeModel: allow });
  check("register: duplicate provider id rejected", dup.providers().length === 1 && dup.rejected()[0].reason === "duplicate provider id");
  const cases = [
    ["missing generate", { id: "x", locality: "in-process", capabilities() {} }],
    ["bad id", { ...createMockProvider(), id: "X Y" }],
    ["unknown locality", { ...createMockProvider(), locality: "cloud" }],
    ["in-process with endpoint", { ...createMockProvider(), endpoint: "http://127.0.0.1" }],
  ];
  for (const [label, p] of cases) check(`register: ${label} rejected`, R.createRuntime({ providers: [p] }).providers().length === 0);
  const getterProv = createMockProvider();
  const gp = { id: "g", capabilities: getterProv.capabilities, generate: getterProv.generate };
  Object.defineProperty(gp, "locality", { get: () => "in-process", enumerable: true });
  check("register: a getter locality is not trusted", R.createRuntime({ providers: [gp] }).providers().length === 0);
  const thisProv = { id: "this-prov", locality: "in-process", model: MOCK_MODEL,
    capabilities() { return { contract: R.RUNTIME_CONTRACT, models: [{ id: this.model, context_tokens: 100, max_output_tokens: 10, features: ["chat"] }] }; },
    generate() { return { text: this.id, finish_reason: "stop", usage: { prompt_tokens: 1, output_tokens: 1 } }; } };
  const tr = await rtWith(thisProv).generate({ ...base, max_output_tokens: 10 });
  check("register: provider methods are called with the provider as this", tr.ok && tr.result.text === "this-prov", tr);
}

// ---------------------------------------------------------------- second independent check (2026-12-22)
{
  const SECRET = "SECRET PROMPT";
  const caps = { contract: R.RUNTIME_CONTRACT, models: [{ id: MOCK_MODEL, context_tokens: 4096, max_output_tokens: 1024, features: ["chat"] }] };
  const good = { text: "ok", finish_reason: "stop", usage: { prompt_tokens: 1, output_tokens: 1 } };
  const prov = (o) => ({ id: "p", locality: "in-process", capabilities: () => caps, generate: () => good, ...o });
  const run = async (p, req = base, opts, extra = {}) => {
    try { return await R.createRuntime({ providers: [prov(p)], authorizeModel: allow, ...extra }).generate(req, opts); } catch (e) { return { threw: String(e && e.message) }; }
  };
  const code = (r) => r.error?.code ?? (r.threw !== undefined ? "THREW" : "ok");
  const boom = () => { throw new Error(SECRET); };
  const trap = new Proxy({}, { getPrototypeOf: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, get: (_, k) => (k === "then" ? undefined : boom()) });
  check("check2: the baseline provider works", (await run({})).ok);

  const hostile = [
    ["capabilities with a throwing Proxy", await run({ capabilities: () => trap }), "capabilities-invalid"],
    ["capabilities with a throwing getter", await run({ capabilities: () => ({ contract: R.RUNTIME_CONTRACT, get models() { return boom(); } }) }), "capabilities-invalid"],
    ["a result Proxy that throws", await run({ generate: () => trap }), "malformed-output"],
    ["a rejection whose message getter throws", await run({ generate: () => Promise.reject({ get message() { return boom(); } }) }), "provider-error"],
    ["a rejection that is a throwing Proxy", await run({ generate: () => Promise.reject(trap) }), "provider-error"],
    ["a rejection with undefined", await run({ generate: () => Promise.reject(undefined) }), "provider-error"],
    ["a log sink that throws", await run({ generate: boom }, base, undefined, { log: boom }), "provider-error"],
    ["a request Proxy that throws", await run({}, trap), "invalid-request"],
    ["options that throw", await run({}, base, trap), "invalid-request"],
  ];
  for (const [label, r, want] of hostile) check(`check2: ${label} gives ${want}; generate() does not throw or leak`, code(r) === want && !JSON.stringify(r).includes(SECRET), r);
  let made = false;
  try { made = R.createRuntime({ providers: [trap, prov({})] }).providers().length === 1; } catch { /* stays false */ }
  check("check2: a provider Proxy that throws is rejected at registration, others stay", made);

  class Flip extends R.RuntimeError {}
  const flip = new Flip("provider-error", "x");
  let reads = 0;
  Object.defineProperty(flip, "code", { get: () => (reads++ ? SECRET : "provider-error") });
  const f = await run({ generate: () => Promise.reject(flip) });
  check("check2: an error whose code changes between reads cannot put provider text in the result", code(f) === "provider-error" && !JSON.stringify(f).includes(SECRET), f);

  let n = 0;
  const grow = { id: MOCK_MODEL, max_output_tokens: 1024, features: ["chat"], get context_tokens() { return n++ ? 1e15 : 10; } };
  check("check2: a context limit behind a getter is refused, so it cannot grow after the check", code(await run({ capabilities: () => ({ contract: R.RUNTIME_CONTRACT, models: [grow] }) })) === "capabilities-invalid");

  const block = await run({ generate: () => { const t = performance.now(); while (performance.now() - t < 60) { /* blocks the timer */ } return good; } }, { ...base, deadline_ms: 20 });
  check("check2: a result from a provider that blocked past the deadline is discarded as timeout", code(block) === "timeout", block);

  const hung = R.createRuntime({ providers: [prov({ capabilities: () => new Promise(() => {}) })], authorizeModel: allow });
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 10);
  check("check2: capabilities() on a hung provider ends at its deadline, or when cancelled", (await hung.capabilities("p", { deadline_ms: 20 })).error?.code === "timeout" && (await hung.capabilities("p", { signal: ctl.signal })).error?.code === "cancelled");
  check("check2: capabilities() refuses a bad deadline or signal", (await hung.capabilities("p", { deadline_ms: 0 })).error?.code === "invalid-request" && (await hung.capabilities("p", { signal: {} })).error?.code === "invalid-request");

  const withGetter = (o, k, v) => Object.defineProperty({ ...o }, k, { get: () => v, enumerable: true });
  const two = R.createRuntime({ providers: [prov({}), createMockProvider({ id: "q" })], authorizeModel: allow });
  const named = await two.generate(withGetter(base, "provider", "q")), sig = await run({}, base, withGetter({}, "signal", ctl.signal));
  check("check2: a provider or signal behind a getter is refused, not ignored", /provider must be a data property/.test(named.error?.message) && /signal must be a data property/.test(sig.error?.message), [named, sig]);

  const at = (expires_at) => R.validateRemoteApproval({ provider_id: "cloud", approved_by: "owner-login", issue: "#1117", scope: "explicit-only", expires_at }, "cloud", Date.parse("2026-12-22T00:00:00Z"));
  check("check2: an approval expiry must be a real UTC time", at("2027-01-01T00:00:00Z") === null && at("2027-01-01T00:00:00.5Z") === null &&
    ["Dec 31 2099", "2099", "2099-01-01", "2099-01-01T00:00:00", "2099-02-30T00:00:00Z", "2099-01-01T24:00:01Z", "2099-01-01T00:00:00+01:00", 4102444800000].every((t) => /must be an ISO UTC time/.test(at(t))));
}

check("offline: nothing called fetch", fetchCalls === 0);
globalThis.fetch = realFetch;

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
