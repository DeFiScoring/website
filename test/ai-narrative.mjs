/* Language-model narrative contract (#181): provenance, no default on failure, scores stripped,
 * versioned cache keys, and an inventory that fails on drift. Stubbed binding; no model call.
 * Standalone: `node test/ai-narrative.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  NARRATIVE_STATES, NARRATIVE_LABEL, generateNarrative, parseModelJson, stripScores, narrativeCacheKey, fromCache, displayFor, inputHash,
  UNAVAILABLE_REASONS, narrativeContext, checkAgainstClassification, CLASSIFICATION_VOCABULARY, attachNarrative,
} from "../worker/lib/ai-narrative.js";
import { handleProfile } from "../worker/handlers/profile.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const INV = JSON.parse(read("test/fixtures/ai-output-inventory.json"));
const M = { provider: "workers-ai", model: "@cf/meta/llama-3.1-8b-instruct-fast", prompt_version: "audit-2026-12-a", as_of: "2026-12-09T00:00:00.000Z", now: () => "2026-12-10T00:00:00.000Z" };
const stub = (out) => () => (out instanceof Error ? Promise.reject(out) : Promise.resolve(out));
const auditShape = (o) => (typeof o.summary === "string" ? [] : ["summary_missing"]);

// ── 1. stubbed binding: each failure is unavailable, no default, no success ─
const valid = JSON.stringify({ safetyScore: 82, summary: "Owner can pause transfers.", tags: ["pausable"],
  adminPrivileges: { score: 40, finding: "Single owner key." }, upgradeability: { score: "75", finding: "UUPS proxy." } });
const cases = {
  valid: await generateNarrative({ call: stub({ response: valid }), json: true, validate: auditShape, input: "src", ...M }),
  fenced: await generateNarrative({ call: stub("```json\n" + valid + "\n```"), json: true, validate: auditShape, input: "src", ...M }),
  non_json: await generateNarrative({ call: stub({ response: "Sure! The contract looks fine." }), json: true, validate: auditShape, input: "src", ...M }),
  out_of_range: await generateNarrative({ call: stub({ response: JSON.stringify({ safetyScore: 140 }) }), json: true, validate: auditShape, input: "src", ...M }),
  empty: await generateNarrative({ call: stub({ response: "   " }), json: true, input: "src", ...M }),
  thrown: await generateNarrative({ call: stub(new Error("3040: capacity")), json: true, input: "src", ...M }),
  timeout: await generateNarrative({ call: () => new Promise((r) => setTimeout(() => r({ response: valid }), 200)), timeout_ms: 20, json: true, input: "src", ...M }),
  no_binding: await generateNarrative({ call: undefined, input: "src", ...M }),
  disabled: await generateNarrative({ call: stub("x"), enabled: false, input: "src", ...M }),
  truncated: await generateNarrative({ call: stub({ response: valid }), json: true, validate: auditShape, input: "src", truncated: true, ...M }),
  text: await generateNarrative({ call: stub({ response: "Your score reflects two lending positions." }), input: "facts", ...M }),
};
const expectUnavailable = { non_json: "unparseable_output", out_of_range: "schema_mismatch", empty: "empty_output", thrown: "model_error", timeout: "timeout", no_binding: "no_binding" };
for (const [k, reason] of Object.entries(expectUnavailable)) {
  const e = cases[k];
  check(`${k}: unavailable (${reason}), success false, no narrative, no default value`,
    e.state === "unavailable" && e.reason === reason && e.success === false && e.narrative === null && !JSON.stringify(e).includes("Moderate"), e);
}
check("disabled: state disabled, success false", cases.disabled.state === "disabled" && cases.disabled.success === false && cases.disabled.narrative === null);
check("valid JSON: available with full provenance",
  cases.valid.state === "available" && cases.valid.success && cases.valid.label === NARRATIVE_LABEL && cases.valid.model === M.model
  && cases.valid.prompt_version === M.prompt_version && cases.valid.generated_at === M.now() && /^[0-9a-f]{64}$/.test(cases.valid.input_hash) && cases.valid.input_truncated === false, cases.valid);
check("fenced JSON parses the same as bare JSON", JSON.stringify(cases.fenced.narrative) === JSON.stringify(cases.valid.narrative));
check("model numbers are stripped and listed (safetyScore, sub-scores, numeric strings)",
  !("safetyScore" in cases.valid.narrative) && !("score" in cases.valid.narrative.adminPrivileges) && !("score" in cases.valid.narrative.upgradeability)
  && ["safetyScore", "adminPrivileges.score", "upgradeability.score"].every((p) => cases.valid.stripped.includes(p))
  && cases.valid.narrative.adminPrivileges.finding === "Single owner key.", cases.valid);
const hasNumber = (o) => (typeof o === "number" || (typeof o === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(o)) || (o && typeof o === "object" && Object.values(o).some(hasNumber)));
check("generated value carries no number or numeric string anywhere", !hasNumber(cases.valid.narrative) && hasNumber(JSON.parse(valid)));
check("truncated input → partial, with the statement in the output", cases.truncated.state === "partial" && cases.truncated.input_truncated && /part of the input/.test(cases.truncated.partial_statement));
check("plain-text narrative is available and unchanged", cases.text.state === "available" && cases.text.narrative === "Your score reflects two lending positions.");
check("all returned states are in the contract vocabulary", Object.values(cases).every((c) => NARRATIVE_STATES.includes(c.state)));
{
  const prof = stripScores({ riskProfile: "Moderate", summary: "s", recommendations: [{ project: "p", reason: "r", riskLevel: "Low" }], overallPortfolioScore: 712 });
  check("profile classifications and AI portfolio score are stripped",
    !("riskProfile" in prof.value) && !("overallPortfolioScore" in prof.value) && !("riskLevel" in prof.value.recommendations[0])
    && prof.stripped.includes("riskProfile") && prof.stripped.includes("recommendations[0].riskLevel"), prof);
}
check("parseModelJson refuses arrays, prose and non-strings", parseModelJson("[1]") === null && parseModelJson("ok") === null && parseModelJson(null) === null && parseModelJson('{"a":1}').a === 1);
check("input hash is deterministic and input-sensitive", (await inputHash("a")) === (await inputHash("a")) && (await inputHash("a")) !== (await inputHash("b")));

// ── 2. cache keys and staleness ─────────────────────────────────────────────
{
  const k1 = narrativeCacheKey("audit", [1, "0xabc"], M), k2 = narrativeCacheKey("audit", [1, "0xabc"], { ...M, prompt_version: "audit-2026-12-b" }),
    k3 = narrativeCacheKey("audit", [1, "0xabc"], { ...M, model: "@cf/other" });
  check("cache key includes model and prompt version; a change makes keys disjoint", k1 !== k2 && k1 !== k3 && k1.includes(M.prompt_version) && k1.includes(M.model));
  let threw = false; try { narrativeCacheKey("audit", [], { model: M.model }); } catch { threw = true; }
  check("cache key without a prompt version is refused", threw);
  const fresh = fromCache(cases.valid, { now: "2026-12-10T00:05:00.000Z", max_age_seconds: 3600 });
  const old = fromCache(cases.valid, { now: "2026-12-11T00:00:00.000Z", max_age_seconds: 3600 });
  check("cache within limit keeps its state and generated_at; past limit reads stale", fresh.state === "available" && fresh.generated_at === M.now() && old.state === "stale" && old.cached);
  check("an unavailable envelope is never cached as a value", fromCache(cases.thrown, { now: M.now(), max_age_seconds: 3600 }) === null);
}

// ── 3. display contract ─────────────────────────────────────────────────────
{
  const d = Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, displayFor(v)]));
  check("unavailable shows no text and says nothing is shown in its place", ["non_json", "thrown", "empty"].every((k) => !d[k].show_text && /Nothing is shown/.test(d[k].note)));
  check("timeout has its own copy", /timed out/.test(d.timeout.note) && !d.timeout.show_text);
  check("available/partial carry the Generated text badge; partial carries its statement", d.valid.badge === NARRATIVE_LABEL && d.truncated.note && d.truncated.show_text);
  check("disabled shows no text", !d.disabled.show_text && /turned off/.test(d.disabled.note));
  check("stale shows the not-refreshed note", /not refreshed/.test(displayFor({ state: "stale" }).note));
}

// ── 4. inventory drift ──────────────────────────────────────────────────────
{
  const files = [];
  (function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".js")) files.push(path.relative(root, p)); } })(path.join(root, "worker"));
  const sites = [];
  for (const f of files) {
    if (f === "worker/lib/ai-narrative.js") continue;
    read(f).split("\n").forEach((l, i) => { if (/\bAI\.run\s*\(/.test(l)) sites.push(`${f}:${i + 1}`); });
  }
  const listed = INV.call_sites.map((c) => c.file);
  const perFile = (f) => sites.filter((s) => s.startsWith(f + ":")).length;
  const declared = (f) => INV.call_sites.filter((c) => c.file === f).length;
  const unlisted = [...new Set(sites.map((s) => s.split(":")[0]))].filter((f) => perFile(f) !== declared(f));
  check(`every AI.run call site in worker/ is inventoried (${sites.length} found)`, sites.length === INV.call_sites.length && unlisted.length === 0, { sites, listed });
  const clientFiles = [];
  (function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".js")) clientFiles.push(path.relative(root, p)); } })(path.join(root, "assets/js"));
  const consumers = clientFiles.filter((f) => /\/api\/(audit|chatbot\/message|score-explanation)\b|["']\/api\/profile["']/.test(read(f)));
  const listedClients = INV.client_consumers.map((c) => c.file);
  check("every client module calling a model-backed endpoint is inventoried", consumers.every((f) => listedClients.includes(f)) && listedClients.every((f) => fs.existsSync(path.join(root, f))), { consumers, listedClients });
  check("every inventoried call site has fields, a rule and a cache description", INV.call_sites.every((c) => c.fields.length && ["remove_numbers", "relabel_as_narrative", "keep_as_narrative"].includes(c.rule) && c.cache));
  for (const d of INV.open_defects) {
    check(`open defect ${d.id} still present as recorded (remove it from the inventory when fixed)`, read(d.file).includes(d.content), d);
  }
  const doc = read("docs/ai-output-inventory.md");
  check("inventory page names every call site, client consumer and open defect",
    INV.call_sites.every((c) => doc.includes(c.handler)) && INV.client_consumers.every((c) => doc.includes(c.file)) && INV.open_defects.every((d) => doc.includes(d.id)));
}

// ── 5. contract wording ─────────────────────────────────────────────────────
{
  const c = read("docs/models/ai-narrative-contract.md");
  check("contract lists every state and says unavailable shows nothing in its place", NARRATIVE_STATES.every((s) => c.includes("`" + s + "`")) && /Nothing is shown in its place/.test(c));
  check("contract states wiring is pending and routed through #200", /not yet wired/.test(c) && /#200/.test(c));
}

// ── deterministic classification → typed context → narrative (#181 with #120) ──
{
  const FIX = JSON.parse(read("test/fixtures/ai-narrative-classification.json"));
  const ctx = narrativeContext(FIX.results);
  const throwsCode = (fn) => { try { fn(); return null; } catch (e) { return e.code || e.message; } };
  check("context: scraped page text is refused; only typed results are accepted",
    throwsCode(() => narrativeContext(FIX.scraped_page_text)) === "typed_input_required" && throwsCode(() => narrativeContext([FIX.scraped_page_text])) === "typed_input_required");
  check("context: rated results pass their deterministic label, nothing else is classified",
    JSON.stringify(ctx.modules.filter((m) => m.state === "rated").map((m) => [m.module, m.label])) === JSON.stringify([["lending_positions", "Moderate risk"], ["stablecoin_exposure", "Low risk"]]));
  check("context: withheld results pass as withheld with their reasons, with no label",
    JSON.stringify(ctx.withheld) === JSON.stringify(["rwa_holdings", "nft_collections"]) &&
    ctx.modules.filter((m) => m.state !== "rated").every((m) => !("label" in m) && m.reasons.length === 1), ctx.modules);
  check("context: no number reaches the model and nothing is averaged", !/\d{2,}/.test(JSON.stringify(ctx.modules.map(({ as_of, model_version, ...m }) => m))) &&
    !Object.keys(ctx).some((k) => /avg|average|mean|total|overall|score/i.test(k)) && ctx.modules.every((m) => !("overall_severity" in m)));
  check("context: an unknown state, a label outside the vocabulary or a duplicate module is refused",
    throwsCode(() => narrativeContext([{ module: "x", state: "insufficient" }])) === "unknown_state" &&
    throwsCode(() => narrativeContext([{ module: "x", state: "rated", label: "Moderate" }])) === "label_not_in_vocabulary" &&
    throwsCode(() => narrativeContext([{ module: "x", state: "withheld" }, { module: "x", state: "withheld" }])) === "duplicate_module");
  check("context: building it twice gives the same input hash (deterministic)", (await inputHash(narrativeContext(FIX.results))) === (await inputHash(ctx)));

  const gen = (raw) => generateNarrative({ call: stub({ response: raw }), json: true, validate: (o) => (typeof o.summary === "string" ? [] : ["summary_missing"]), input: ctx, ...M })
    .then((e) => checkAgainstClassification(e, ctx));
  const ok = await gen(JSON.stringify({ summary: "Lending positions read as Moderate risk and stablecoin exposure as Low risk. RWA holdings and NFT collections are not scored in this view." }));
  check("narrative that repeats only the deterministic labels is available, bound to the context hash",
    ok.state === "available" && ok.success && ok.input_hash === (await inputHash(ctx)), ok);
  const contra = await gen(JSON.stringify({ summary: "Overall this portfolio is High risk." }));
  check("narrative naming a classification no rated module has is unavailable, listing it",
    contra.state === "unavailable" && contra.success === false && contra.reason === "contradicts_classification" && JSON.stringify(contra.conflicting) === JSON.stringify(["High risk"]) && contra.narrative === null, contra);
  check("contradiction is a contract reason and displays nothing in its place",
    UNAVAILABLE_REASONS.includes("contradicts_classification") && displayFor(contra).show_text === false);
  const own = await gen(JSON.stringify({ summary: "Positions summarised.", riskProfile: "Aggressive", overallPortfolioScore: 640, modules: [{ module: "rwa_holdings", riskLevel: "Low" }] }));
  check("model-originated profile, level and portfolio score are stripped even when the text is consistent",
    own.state === "available" && ["riskProfile", "overallPortfolioScore", "modules[0].riskLevel"].every((p) => own.stripped.includes(p)) && !/Aggressive|640/.test(JSON.stringify(own.narrative)), own);
  const allRated = narrativeContext(FIX.results.filter((r) => r.state === "rated"));
  const notScored = checkAgainstClassification(await generateNarrative({ call: stub({ response: JSON.stringify({ summary: "Lending is Not scored." }) }), json: true, input: allRated, ...M }), allRated);
  check("the absent label is refused when every module is rated", notScored.reason === "contradicts_classification" && JSON.stringify(notScored.conflicting) === JSON.stringify(["Not scored"]), notScored);
  const none = narrativeContext(FIX.results.filter((r) => r.state !== "rated"));
  const allWithheld = checkAgainstClassification(await generateNarrative({ call: stub({ response: JSON.stringify({ summary: "Everything looks Low risk." }) }), json: true, input: none, ...M }), none);
  check("with nothing rated, any classification label in the text is refused", allWithheld.reason === "contradicts_classification");
  const fail = checkAgainstClassification(await generateNarrative({ call: stub(new Error("3040")), json: true, input: ctx, ...M }), ctx);
  check("a failed generation stays unavailable with its own reason (no default narrative)", fail.state === "unavailable" && fail.reason === "model_error" && fail.narrative === null);
  check("the vocabulary is the risk-severity labels plus the absent label", CLASSIFICATION_VOCABULARY.length === 6 && CLASSIFICATION_VOCABULARY.includes("Not scored"));
}

// ── S05-072..075, S05-080: structure first, narrative second ───────────────
{
  const rated = Object.freeze({ subject: { type: "asset", id: "tok_x" }, state: "rated", model_version: "protocol-token-risk@0.1.0-draft", class_label: "protocol_token",
    overall: { value: 34, label: "Moderate risk" }, dimensions: [{ key: "treasury", state: "assessed", severity: 20 }], reasons: [], label: "Moderate risk" });
  const structured = JSON.stringify(rated);
  // A model that answers with the structured fields themselves.
  const hostile = JSON.stringify({ summary: "Treasury is diversified.", overall: { value: 5, label: "Low risk" }, severity: 1, dimensions: [{ key: "treasury", severity: 0 }],
    confidence_level: "High confidence", model_version: "llm@1", label: "Low risk", state: "rated" });
  const env = await generateNarrative({ call: stub({ response: hostile }), json: true, validate: auditShape, input: rated, ...M });
  check("S05-072: overall, severity, dimensions, confidence and model version from the model are stripped",
    ["overall", "severity", "dimensions", "confidence_level", "model_version"].every((k) => env.stripped.includes(k)) && !("overall" in env.narrative) && !("dimensions" in env.narrative), env.stripped);
  const out = attachNarrative(rated, env);
  const { narrative, ...rest } = out;
  check("S05-072: attaching a narrative leaves every structured field exactly as the deterministic result had it",
    JSON.stringify(rest) === structured && out.overall.value === 34 && out.label === "Moderate risk" && out.dimensions[0].severity === 20, rest);
  check("S05-072: the narrative lives only under `narrative`, and a second attach is refused",
    Object.keys(out).filter((k) => !(k in rated)).join() === "narrative" && (() => { try { attachNarrative(out, env); return false; } catch { return true; } })());

  // S05-073: a timeout attaches as unavailable with no text, never a generic scored sentence.
  const slow = await generateNarrative({ call: () => new Promise((r) => setTimeout(() => r({ response: "All good, Low risk." }), 200)), timeout_ms: 20, input: rated, ...M });
  const ts = attachNarrative(rated, slow);
  check("S05-073: a timed-out narrative attaches as unavailable (timeout), with no text and the structured result intact",
    ts.narrative.state === "unavailable" && ts.narrative.reason === "timeout" && ts.narrative.text === null && /timed out/.test(ts.narrative.note) && !/Low risk/.test(JSON.stringify(ts.narrative)) && ts.overall.value === 34, ts.narrative);

  // S05-074: provider, model, prompt version and data as-of are on every available narrative.
  const p = out.narrative.provenance;
  check("S05-074: an available narrative carries provider, model, prompt version, data as-of and generation time",
    out.narrative.state === "available" && p.provider === M.provider && p.model === M.model && p.prompt_version === M.prompt_version && p.as_of === M.as_of && p.generated_at === M.now() && /^[0-9a-f]{64}$/.test(p.input_hash), p);
  const refuses = async (over) => { try { await generateNarrative({ call: stub("x"), input: rated, ...M, ...over }); return false; } catch { return true; } };
  check("S05-074: generation without a provider or a dated as-of is refused, not left blank",
    (await refuses({ provider: undefined })) && (await refuses({ as_of: undefined })) && (await refuses({ as_of: "yesterday" })));

  // S05-075: numbers in prose are prose.
  const prose = await generateNarrative({ call: stub({ response: "This token scores 91/100 and its credit score is 812; overall 12." }), input: rated, ...M });
  const withProse = attachNarrative(rated, prose);
  check("S05-075: a plain-text narrative with numbers stays text; no score field is created and none is changed",
    typeof withProse.narrative.text === "string" && withProse.overall.value === 34 && JSON.stringify(Object.keys(withProse).sort()) === JSON.stringify([...Object.keys(rated), "narrative"].sort())
    && !Object.keys(withProse.narrative).some((k) => /score|overall|rating/i.test(k)), withProse);
  const withheld = { subject: { type: "asset", id: "tok_w" }, state: "withheld", overall: null, reasons: ["input_stale"], dimensions: [], label: "Not scored" };
  const wp = attachNarrative(withheld, prose);
  check("S05-075: numeric prose on a withheld result does not give it a value", wp.overall === null && wp.state === "withheld" && wp.label === "Not scored");

  // S05-080: deterministic fixtures, no real inference.
  const code = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const lib = code("worker/lib/ai-narrative.js");
  check("S05-080: the narrative library makes no model or network call of its own (callers pass `call`)", !/\benv\.AI\b|\bAI\.run\b|\bfetch\(/.test(lib));
  check("S05-080: every generateNarrative call in this suite passes a stub or no binding", [...read("test/ai-narrative.mjs").matchAll(/generateNarrative\(\{ call: ([^,]+),/g)].every((m) => /^(stub\(|undefined|\(\) => new Promise)/.test(m[1])));
  const again = await generateNarrative({ call: stub({ response: hostile }), json: true, validate: auditShape, input: rated, ...M });
  check("S05-080: the same stub and input give the same envelope", JSON.stringify(again) === JSON.stringify(env));
}

// ── the wallet-profile prompt says what its number is ──────────────────────
{
  const kv = () => { const m = new Map(); return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; };
  const reply = { response: JSON.stringify({ riskProfile: "Moderate", summary: "s", recommendations: [{ project: "p", reason: "r", riskLevel: "Low" }] }) };
  const cache = kv();
  const ask = async (body) => {
    const prompts = [];
    const res = await handleProfile(new Request("https://example.test/api/profile", { method: "POST", body: JSON.stringify(body) }), { AI: { run: async (_m, input) => { prompts.push(input.messages.map((m) => m.content).join("\n")); return reply; } }, PROFILE_CACHE: cache });
    return { status: res.status, body: await res.json(), prompts };
  };
  const wallet = "0x" + "11".repeat(20);
  const now = await ask({ wallet, alignmentScore: 40, recentActivity: "a" });
  check("profile prompt: the alignment score is named and given out of 100",
    now.status === 200 && now.prompts.length === 1 && now.prompts[0].includes("Alignment with the chosen target profile: 40 out of 100"), now.prompts);
  check("profile prompt: nothing in it calls the number a credit score or sets it on a scale to 850", !/credit|850/i.test(now.prompts[0]), now.prompts);
  const old = await ask({ wallet, deFiScore: 40, recentActivity: "a" });
  check("profile prompt: a page that still sends the old field is answered, with no scale claimed for its number",
    old.status === 200 && old.prompts.length === 1 && old.prompts[0].includes("Score sent by the page: 40 (its scale is not known") && !/credit|850|out of 100/i.test(old.prompts[0]), old);
  check("profile cache: the two wordings do not share an answer, and the same request is answered from the cache",
    cache.m.size === 2 && (await ask({ wallet, alignmentScore: 40, recentActivity: "a" })).body.cached === true, [...cache.m.keys()]);
  const bad = [];
  for (const v of [101, -1, "40", {}, true]) { const r = await ask({ wallet, alignmentScore: v }); bad.push([r.status, r.prompts.length]); }
  check("profile: an alignment score that is not a number from 0 to 100 is refused before the model is called", bad.every(([s, n]) => s === 400 && n === 0), bad);
  check("profile: 0 is a score, not a missing one", (await ask({ wallet, alignmentScore: 0 })).prompts[0].includes(": 0 out of 100"));
  const unread = [];
  for (const response of ["hello", "", "null", "[]", "7", '"Moderate"', '{"riskProfile":"Aggr']) {
    const store = kv();
    const res = await handleProfile(new Request("https://example.test/api/profile", { method: "POST", body: JSON.stringify({ wallet, alignmentScore: 40 }) }), { AI: { run: async () => ({ response }) }, PROFILE_CACHE: store });
    unread.push([response, res.status, await res.text(), store.m.size]);
  }
  check("profile: an answer of the model that cannot be read is a failure, names no profile and is not cached",
    unread.every(([, status, text, stored]) => status === 502 && text === '{"success":false,"error":"The AI answer could not be read. Try again."}' && stored === 0), unread);
  const missing = await ask({ wallet });
  check("profile: a request without a score names the field that is missing", missing.status === 400 && missing.body.error === "wallet and alignmentScore are required", missing);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
