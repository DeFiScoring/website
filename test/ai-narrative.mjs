/* Language-model narrative contract (#181): provenance, no default on failure, scores stripped,
 * versioned cache keys, and an inventory that fails on drift. Stubbed binding; no model call.
 * Standalone: `node test/ai-narrative.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  NARRATIVE_STATES, NARRATIVE_LABEL, generateNarrative, parseModelJson, stripScores, narrativeCacheKey, fromCache, displayFor, inputHash,
} from "../worker/lib/ai-narrative.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const INV = JSON.parse(read("test/fixtures/ai-output-inventory.json"));
const M = { model: "@cf/meta/llama-3.1-8b-instruct-fast", prompt_version: "audit-2026-12-a", now: () => "2026-12-10T00:00:00.000Z" };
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

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
