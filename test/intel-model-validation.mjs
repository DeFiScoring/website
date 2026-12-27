/* Financial model validation and methodology versioning (INT-048, #1116):
 * content-addressed methodology versions, leakage and drift scans, the
 * reproducible validation report, the qualification gate and the
 * side-effect-free promotion recommendation. Synthetic fixtures only; offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-model-validation.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import * as M from "../tools/intel/finance/methodology.js";
import * as L from "../tools/intel/finance/leakage.js";
import * as D from "../tools/intel/finance/drift.js";
import * as V from "../tools/intel/finance/validation-report.js";
import * as INV from "../tools/intel/finance/invariants.js";
import * as STRESS from "../tools/intel/finance/stress-scenarios.js";
import * as VEC from "../tools/intel/finance/finmath-vectors.mjs";
import * as FIN from "../tools/intel/lib/finmath.js";
import { positionMeasures } from "../worker/lib/position-math.js";
import { scopeHealth } from "../worker/lib/loan-health.js";
import * as decimal from "../worker/lib/decimal.js";
import { digestOf } from "../tools/intel/lib/context.js";
import { INPUT_VERSION as RISK_INPUT, runFinancialRisk } from "../tools/intel/lib/financial-risk-specialist.js";
import { importViolations } from "../tools/intel/isolation.mjs";
import * as REG from "../worker/lib/model-registry.js";
import * as MV from "../worker/lib/model-validation.js";
import * as MON from "../worker/lib/model-monitoring.js";
import * as WF from "../scripts/validation/walk-forward.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 800)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throwsCode = (fn, code) => { try { fn(); return false; } catch (e) { return e.code === code; } };
const near = (a, b, tol = D.TOLERANCE) => typeof a === "number" && Math.abs(a - b) <= tol;
const clone = (x) => JSON.parse(JSON.stringify(x));
const FIX = path.join(root, "test/fixtures/intel-model-validation");
const fixture = JSON.parse(fs.readFileSync(path.join(FIX, "synthetic-candidates.json"), "utf8"));
const expected = JSON.parse(fs.readFileSync(path.join(FIX, "expected.json"), "utf8"));
const NOW = fixture.now;
const H = (s) => M.digest(`t:${s}`);

/* ---------- key material (generated per run; never stored) ---------- */
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
const TRUSTED = { "release-key-1": { public_key: rawPub, role: "release_signer" } };
const other = generateKeyPairSync("ed25519");
function signReport(report, { key = privateKey, key_id = "release-key-1", signer_role = "release_signer", signed_at = NOW } = {}) {
  const sig = edSign(null, V.releaseSigningPayload(report), key).toString("base64");
  return V.attachReleaseSignature(report, { algorithm: "ed25519", key_id, signer_role, signed_at, signature: sig });
}

/* ---------- pipeline used by the end-to-end fixtures ---------- */
function pipeline(c) {
  const methodology = M.createMethodologyVersion(c.methodology);
  const leakage = L.detectLeakage({
    datasets: methodology.datasets.map((d) => ({ ...d, records: c.records[d.name] || [] })),
    embargo_seconds: c.embargo_seconds, answer_keys: c.answer_keys, corpora: c.corpora,
  });
  const drift = c.drift ? D.driftScan(c.drift) : null;
  const report = V.buildValidationReport({ methodology, evidence: c.evidence, leakage, drift, admission: c.admission, claims: c.claims, now: NOW, synthetic: true });
  const signed = c.sign ? signReport(report) : report;
  const gate = V.qualificationGate(signed, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} });
  const model = { ...c.model, parameters_hash: methodology.parameters_hash };
  const rec = V.promote(model, signed, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} });
  return { methodology, leakage, drift, report, signed, gate, model, rec };
}
const A = pipeline(fixture.candidates.A);
const B = pipeline(fixture.candidates.B);

/* ================= the financial risk specialist reads the real gate (#1124) ================= */
{
  const stored = [A.signed, B.signed], options = { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} };
  const adapter = (over = {}) => ({ report_hash }) => V.qualificationGate(stored.find((r) => r.report_hash === report_hash), { ...options, ...over });
  const policy_hash = A.gate.policy_hash;
  const review = (inputs, validationGate = adapter()) => {
    const text = JSON.stringify({ schema: RISK_INPUT, operation: "review_validation", inputs });
    const record = { record_id: "review", digest: digestOf(text), text, state: "admitted", class: "admitted-knowledge", provenance: { commit: "7".repeat(40), path: "fixtures/review.jsonl", line_start: 1, line_end: 1 } };
    return runFinancialRisk({ operation: "review_validation", evidence_id: "review", budget_tokens: 1024, rights: (_r, use) => use === "rag", validationGate, generation: { generation_id: "synthetic", manifest_sha256: digestOf("release"), verified: true, records: [record] } });
  };
  check("specialist: a synthetic report that the real gate accepts is reviewable, with the same pins", (() => { const r = review({ report_hash: A.report.report_hash, policy_hash }); return r.status === "reviewable" && r.report_hash === A.report.report_hash && r.policy_hash === policy_hash; })());
  const no = (r) => r.status === "refused" && r.code === "validation_not_confirmed";
  check("specialist: a blocked report, an unknown report, another policy and a revoked key are refused by the real gate", no(review({ report_hash: B.report.report_hash, policy_hash })) && no(review({ report_hash: H("absent"), policy_hash })) && no(review({ report_hash: A.report.report_hash, policy_hash: H("other") }))
    && no(review({ report_hash: A.report.report_hash, policy_hash }, adapter({ revocations: { key_ids: ["release-key-1"] } }))));
}

/* ================= evidence made from real runs of the finance modules ================= */
{
  const bench = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/finance/stress-benchmarks.v1.json"), "utf8")), cases = [...bench.hand_cases, ...bench.generated_cases];
  const ids = INV.INVARIANTS.map((x) => x.id), sut = { positionMeasures, scopeHealth, decimal };
  const runs = {
    invariant_suite: { run: INV.runInvariants({ sut, seed: 1116, runs: 40 }), expected_ids: ids },
    stress_benchmark: { run: { schema: bench.schema, results: cases.map((c) => ({ id: c.id, ...STRESS.checkScenario(c) })) }, expected_ids: cases.map((c) => c.id) },
    reference_comparison: { run: VEC.compareFinmath(FIN), expected_ids: VEC.buildVectors().cases.map((c) => c.id) },
  };
  const make = (kind, over = {}) => V.evidenceFromRun({ kind, ref: `run-${kind}`, statement: `Run of ${V.EVIDENCE_SOURCES[kind]}.`, subject: A.methodology.id, executed_at: NOW, executor_role: "test_runner", ...runs[kind], ...over });
  const evidence = V.FINANCE_EVIDENCE_KINDS.map((k) => make(k));
  check("evidence from runs: the real modules give complete, well-formed records", evidence.every((e) => V.evidenceProblems(e).length === 0 && e.measured.total === runs[e.kind].expected_ids.length && e.measured.passed === e.measured.total && e.measured.skipped === 0) && evidence[1].measured.total === 36, evidence.map((e) => e.measured));
  check("evidence from runs: the hash covers the whole output", evidence.every((e) => e.artifact_hash === M.digest(runs[e.kind].run)) && make("reference_comparison", { run: { ...runs.reference_comparison.run, reference: "other" } }).artifact_hash !== evidence[2].artifact_hash);
  const c = fixture.candidates.A, keep = c.evidence.filter((e) => !V.FINANCE_EVIDENCE_KINDS.includes(e.kind));
  const gateOf = (ev) => V.qualificationGate(signReport(V.buildValidationReport({ methodology: A.methodology, evidence: [...keep, ...ev], leakage: A.leakage, drift: A.drift, admission: c.admission, claims: [], now: NOW, synthetic: true })), { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} });
  const need = V.PROVISIONAL_GATE_POLICY.required_kinds.filter((k) => V.FINANCE_EVIDENCE_KINDS.includes(k));
  const plainRuns = gateOf(evidence);
  check("evidence from runs: the gate refuses all of it until somebody has reviewed it", need.length === 3 && !plainRuns.qualified && eq([...plainRuns.blockers].sort(), need.map((k) => `evidence_unreviewed:${k}`).sort()), plainRuns.blockers);
  const part = make("invariant_suite", { run: INV.runInvariants({ sut, seed: 1116, runs: 40, only: ids.slice(0, 3) }) });
  const broken = make("reference_comparison", { run: VEC.compareFinmath({ ...FIN, normCdf: (x) => 1 - FIN.normCdf(x) }) });
  const blockers = gateOf([part, evidence[1], broken]).blockers;
  check("evidence from runs: a partial run counts as skipped and a wrong library as failed", part.measured.skipped === ids.length - 3 && broken.measured.failed > 0 && blockers.includes("evidence_incomplete:invariant_suite") && blockers.includes("evidence_failed:reference_comparison"), blockers);
  const refuses = (over, kind = "stress_benchmark") => { try { make(kind, over); return false; } catch (e) { return e instanceof TypeError; } };
  const one = runs.stress_benchmark.run.results[0];
  check("evidence from runs: output that cannot be counted is refused", refuses({ run: null }) && refuses({ run: { results: [] } }) === false && refuses({ expected_ids: [] }) && refuses({ run: { results: [one, one] } }) && refuses({ run: { results: [{ ...one, ok: "true" }] } })
    && refuses({ run: { results: [{ ...one, id: "unknown" }] } }) && refuses({ kind: "review_notes" }) && refuses({ subject: "x" }) && refuses({ executor_role: "" }));
}

/* ================= mirrored vocabularies (drift fails here) ================= */
{
  check("LIFECYCLE mirrors worker/lib/model-registry.js", eq(V.LIFECYCLE, REG.LIFECYCLE), [V.LIFECYCLE, REG.LIFECYCLE]);
  check("ALLOWED_EDGES mirrors worker/lib/model-registry.js", eq(V.ALLOWED_EDGES, REG.ALLOWED_EDGES));
  check("INDEPENDENCE_LEVELS mirrors worker/lib/model-validation.js", eq(V.INDEPENDENCE_LEVELS, MV.INDEPENDENCE_LEVELS));
  check("REVIEW_OUTCOMES mirrors model-validation OUTCOMES", eq(V.REVIEW_OUTCOMES, MV.OUTCOMES));
  check("REGISTRY_EVIDENCE_KINDS mirrors model-validation EVIDENCE_KINDS", eq(V.REGISTRY_EVIDENCE_KINDS, MV.EVIDENCE_KINDS));
  check("every registry evidence kind is an accepted intel evidence kind", MV.EVIDENCE_KINDS.every((k) => V.EVIDENCE_KINDS.includes(k)));
  check("VALIDATION_REFUSED_PHRASES mirrors model-validation", eq(V.VALIDATION_REFUSED_PHRASES, MV.VALIDATION_REFUSED_PHRASES));
  check("REFUSED_WORDS mirrors worker/lib/model-monitoring.js", eq(V.REFUSED_WORDS, MON.REFUSED_WORDS));
  check("BANNED_PATTERNS mirrors walk-forward BANNED_PHRASES (source and flags)", eq(V.BANNED_PATTERNS.map(String), WF.BANNED_PHRASES.map(String)));
  check("drift PENDING mirrors model-monitoring PENDING", eq(D.PENDING, MON.PENDING));
  check("drift INDICATOR_STATUS mirrors model-monitoring INDICATOR_STATUS", eq(D.INDICATOR_STATUS, MON.INDICATOR_STATUS));
  check("methodology SEMVER and ROLE mirror model-registry", M.SEMVER.source === REG.SEMVER.source && M.ROLE.source === REG.ROLE_PATTERN.source);
  const docs = [{ a: 1, b: [1, 2, { z: null, y: "x" }] }, { weights: { a: 0.5, b: 0.25 }, s: "é" }, [true, false, -0, 1e21]];
  check("canonicalJson matches model-registry canonicalJson byte for byte", docs.every((d) => M.canonicalJson(d) === REG.canonicalJson(d)));
  check("parameters_hash convention: 'sha256:' + model-registry paramsHash", docs.every((d) => M.digest(d) === "sha256:" + REG.paramsHash(d)));
  check("canonicalJson refuses NaN, Infinity and undefined like the registry", throwsCode(() => M.canonicalJson({ a: NaN }), "non_finite_number") && throwsCode(() => M.canonicalJson({ a: Infinity }), "non_finite_number") && throwsCode(() => M.canonicalJson({ a: undefined }), "undefined_value"));
  check("refused-word matching agrees with model-monitoring refusedWordHits", ["This is certified", "guaranteed returns", "a compliant model", "uncertified"].every((t) => {
    const mine = V.lintClaims([t]).filter((h) => h.rule.startsWith("refused_word:") && MON.REFUSED_WORDS.includes(h.rule.slice(13))).map((h) => h.rule.slice(13)).sort();
    return eq(mine, MON.refusedWordHits(t).sort());
  }));
  check("all exported enums are frozen", [M.DATASET_ROLES, M.SOURCE_ROLES, M.EVAL_ROLES, M.RIGHTS_STATUS, M.CALIBRATION_STATUS, M.LIMITS, M.FORBIDDEN_KEYS, M.STORE_REASONS, L.SEVERITIES, L.LEAKAGE_CODES, D.PENDING, D.INDICATOR_STATUS, D.DEFAULT_THRESHOLDS, V.LIFECYCLE, V.ALLOWED_EDGES, V.INDEPENDENCE_LEVELS, V.EVIDENCE_KINDS, V.FINANCE_EVIDENCE_KINDS, V.EVIDENCE_STATUS, V.PROVISIONAL_UNTIL, V.BLOCKERS, V.PROMOTION_BLOCKERS, V.PROVISIONAL_GATE_POLICY, V.REPORT_LIMITATIONS, V.INTEL_REFUSED_WORDS].every(Object.isFrozen));
  check("every finance evidence kind names the module and function that measures it", eq(Object.keys(V.EVIDENCE_SOURCES), [...V.FINANCE_EVIDENCE_KINDS]) && eq(Object.values(V.EVIDENCE_SOURCES), ["tools/intel/finance/invariants.js runInvariants", "tools/intel/finance/stress-scenarios.js checkScenario", "tools/intel/finance/finmath-vectors.mjs compareFinmath"]) && typeof INV.runInvariants === "function" && typeof STRESS.checkScenario === "function" && typeof VEC.compareFinmath === "function");
}

/* ================= methodology ================= */
const baseInput = clone(fixture.candidates.A.methodology);
{
  const m = M.createMethodologyVersion(baseInput);
  check("createMethodologyVersion: frozen, schema set, id is the content hash", Object.isFrozen(m) && m.schema === M.METHODOLOGY_SCHEMA && m.id === M.methodologyId(m) && M.HASH.test(m.id));
  check("verifyMethodology: an intact record has no problems", eq(M.verifyMethodology(m), []), M.verifyMethodology(m));
  check("datasets are sorted by name (input order does not change the id)", eq(m.datasets.map((d) => d.name), [...m.datasets.map((d) => d.name)].sort()) &&
    M.createMethodologyVersion({ ...baseInput, datasets: [...baseInput.datasets].reverse() }).id === m.id);
  check("key order does not change the id", M.createMethodologyVersion(Object.fromEntries(Object.entries(baseInput).reverse())).id === m.id);
  check("any content change changes the id", M.createMethodologyVersion({ ...baseInput, limitations: [...baseInput.limitations, "Another synthetic limitation."] }).id !== m.id);
  check("versionLabel is <methodology_id>@<semver> (model-validation VERSION_ID shape)", M.versionLabel(m) === "synthetic-lending-risk@1.0.0" && /^[a-z0-9][a-z0-9-]*@[0-9A-Za-z][0-9A-Za-z.-]*$/.test(M.versionLabel(m)));
  const probs = (patch) => M.methodologyProblems({ ...baseInput, schema: M.METHODOLOGY_SCHEMA, ...patch });
  check("limitations required and non-empty", probs({ limitations: [] }).includes("limitations_missing") && probs({ limitations: undefined }).includes("limitations_missing") && probs({ limitations: ["  "] }).includes("limitations[0]_missing"));
  check("an evaluation (validation/holdout) dataset is required", probs({ datasets: baseInput.datasets.filter((d) => d.role !== "holdout") }).includes("evaluation_dataset_missing"));
  check("dataset role, hash, window, provenance and rights are validated", (() => {
    const d = { ...baseInput.datasets[0] };
    return probs({ datasets: [{ ...d, role: "test" }, baseInput.datasets[3]] }).includes("datasets[0]_role_unknown") &&
      probs({ datasets: [{ ...d, content_hash: "abc" }, baseInput.datasets[3]] }).includes("datasets[0]_content_hash_invalid") &&
      probs({ datasets: [{ ...d, as_of: { start: d.as_of.end, end: d.as_of.start } }, baseInput.datasets[3]] }).includes("datasets[0]_as_of_reversed") &&
      probs({ datasets: [{ ...d, provenance: undefined }, baseInput.datasets[3]] }).includes("datasets[0]_provenance_missing") &&
      probs({ datasets: [{ ...d, rights: { status: "maybe" } }, baseInput.datasets[3]] }).includes("datasets[0]_rights_status_unknown") &&
      probs({ datasets: [{ ...d, rights: { status: "cleared" } }, baseInput.datasets[3]] }).includes("datasets[0]_rights_ref_missing");
  })());
  check("duplicate dataset names refused", probs({ datasets: [baseInput.datasets[0], baseInput.datasets[0], baseInput.datasets[3]] }).includes("dataset_name_duplicated"));
  check("provenance text may not carry contact details", probs({ datasets: [{ ...baseInput.datasets[0], provenance: { ...baseInput.datasets[0].provenance, source: "ask x@example.com" } }, baseInput.datasets[3]] }).includes("datasets[0]_provenance_source_contains_contact"));
  check("calibration: executed needs measurement and a declared calibration dataset", (() => {
    const c = baseInput.calibration;
    return probs({ calibration: { ...c, measured: null } }).includes("calibration_executed_without_measurement") &&
      probs({ calibration: { ...c, dataset_hash: H("x") } }).includes("calibration_dataset_not_declared") &&
      probs({ calibration: { status: "proposed", method: "m", dataset_hash: c.dataset_hash, measured: { a: 1 } } }).includes("calibration_proposed_with_results") &&
      probs({ calibration: { status: "not_applicable" } }).includes("calibration_reason_missing") &&
      probs({ calibration: undefined }).includes("calibration_missing");
  })());
  check("semver, author_role, created_at, hashes validated", eq(["semver_invalid", "author_role_invalid", "created_at_invalid", "document_hash_invalid", "parameters_hash_invalid"].filter((x) => probs({ semver: "1.0", author_role: "Alice Smith", created_at: "yesterday", document_hash: "x", parameters_hash: "y" }).includes(x)).length, 5));
  check("createMethodologyVersion throws methodology_invalid on problems", throwsCode(() => M.createMethodologyVersion({ ...baseInput, limitations: [] }), "methodology_invalid"));
  check("semver compare: 1.0.0 < 1.0.1 < 1.1.0 < 2.0.0; pre-release before release", M.compareSemver("1.0.0", "1.0.1") < 0 && M.compareSemver("1.1.0", "1.0.1") > 0 && M.compareSemver("2.0.0", "1.9.9") > 0 && M.compareSemver("1.0.0-rc.1", "1.0.0") < 0 && M.compareSemver("1.0.0", "1.0.0") === 0);

  // diff and lineage
  const child = M.createMethodologyVersion({ ...baseInput, semver: "1.1.0", parent: m.id, parameters_hash: H("params-2"),
    datasets: [...baseInput.datasets.filter((d) => d.name !== "syn-retrieval"), { ...baseInput.datasets[0], name: "syn-train-2", content_hash: H("train2") }].map((d) => (d.name === "syn-holdout" ? { ...d, content_hash: H("hold2") } : d)),
    limitations: [baseInput.limitations[0], "New synthetic limitation."] });
  const df = M.diffMethodology(m, child);
  check("diff: minor bump, parameters changed, datasets added/removed/changed, limitations added/removed", df.bump === "minor" && df.parameters_changed && eq(df.datasets.added, ["syn-train-2"]) && eq(df.datasets.removed, ["syn-retrieval"]) &&
    eq(df.datasets.changed, [{ name: "syn-holdout", fields: ["content_hash"] }]) && eq(df.limitations.added, ["New synthetic limitation."]) && eq(df.limitations.removed, [baseInput.limitations[1]]) && eq(df.problems, []), df);
  const patch = M.createMethodologyVersion({ ...baseInput, semver: "1.0.1", parent: m.id, parameters_hash: H("params-3") });
  {
    const D2 = ["syn-z", "syn-a", "syn-m"].map((name) => ({ ...baseInput.datasets[0], name, content_hash: H(name) }));
    const with3 = (xs) => M.createMethodologyVersion({ ...baseInput, semver: "1.1.0", parent: m.id, datasets: [...baseInput.datasets, ...xs] });
    check("diff: dataset names are listed in name order, not the input's", [D2, [...D2].reverse()].every((xs) => eq(M.diffMethodology(m, with3(xs)).datasets.added, ["syn-a", "syn-m", "syn-z"])));
    check("snapshot: an unreadable input is not ok", M.trySnapshot(new Proxy({}, { ownKeys() { throw new Error("trap"); } })).ok === false);
  }
  check("diff: parameters changed in a patch release is a problem", M.diffMethodology(m, patch).problems.includes("parameters_changed_in_patch"));
  const down = M.createMethodologyVersion({ ...baseInput, semver: "0.9.0", parent: m.id });
  check("diff: a child with a lower semver is semver_not_increased", M.diffMethodology(m, down).problems.includes("semver_not_increased"));
  check("diff of a record with itself: no changes", (() => { const d = M.diffMethodology(m, m); return d.bump === "none" && !d.changes.length && !d.parameters_changed; })());

  const store = M.memoryMethodologyStore();
  check("store.put: create, then identical re-put is a no-op", eq(store.put(m), { ok: true, id: m.id, created: true }) && eq(store.put(m), { ok: true, id: m.id, created: false }));
  check("store.put: parent must exist first", store.put(M.createMethodologyVersion({ ...baseInput, semver: "3.0.0", parent: H("nope") })).reason === "parent_missing");
  check("store.put: child accepted; lineage walks back to the root", store.put(child).ok && eq(M.lineage(store, child.id), { chain: [child.id, m.id], problems: [] }));
  const relabel = M.createMethodologyVersion({ ...baseInput, limitations: ["Different content, same label."] });
  check("immutability: same methodology_id@semver with different content is immutable_conflict", store.put(relabel).reason === "immutable_conflict");
  const forged = { ...relabel, id: m.id };
  check("immutability: same id with different content is content_hash_mismatch", store.put(forged).reason === "content_hash_mismatch" && store.get(m.id).limitations[0] === baseInput.limitations[0]);
  check("semver: pre-release identifiers compare as numbers, then text, then length (SemVer 2.0 §11 order)", (() => { const v = ["1.0.0-1", "1.0.0-2", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-rc.9", "1.0.0-rc.10", "1.0.0"]; return v.every((a, i) => v.every((b, k) => M.compareSemver(a, b) === Math.sign(i - k))); })());
  check("store.put never throws on garbage", store.put(null).reason === "invalid" && store.put({ __proto__: null, x: () => 1 }).reason === "invalid");
  check("lineage: not_found for an unknown id", eq(M.lineage(store, H("zzz")).problems, ["not_found"]));
  const fakeStore = { get: (id) => ({ a: { id: "a", parent: "b", semver: "2.0.0", methodology_id: "f" }, b: { id: "b", parent: "a", semver: "1.0.0", methodology_id: "f" } })[id] };
  check("lineage: a parent cycle is detected", M.lineage(fakeStore, "a").problems.includes("lineage_cycle"));
  check("lineage: a parent with a newer semver or other family is flagged", (() => {
    const s = { get: (id) => ({ c: { id: "c", parent: "d", semver: "1.0.0", methodology_id: "f" }, d: { id: "d", parent: null, semver: "2.0.0", methodology_id: "g" } })[id] };
    const r = M.lineage(s, "c");
    return r.problems.includes("lineage_semver:c") && r.problems.includes("lineage_family:c");
  })());
}

/* ================= adversarial input ================= */
{
  const m = M.createMethodologyVersion(baseInput);
  const mutated = clone(m);
  mutated.parameters_hash = H("tampered");
  check("adversarial: a record mutated after hashing fails verification", eq(M.verifyMethodology(mutated), ["content_hash_mismatch"]));
  const src = clone(baseInput);
  const rec = M.createMethodologyVersion(src);
  src.limitations.push("mutated after creation");
  src.datasets[0].role = "holdout";
  check("adversarial: mutating the caller's input after creation changes nothing", rec.limitations.length === baseInput.limitations.length && rec.datasets.find((d) => d.name === "syn-train").role === "train" && eq(M.verifyMethodology(rec), []));
  check("adversarial: deep-frozen record cannot be mutated", (() => { const before = rec.datasets[0].role; let threw = false; try { rec.datasets[0].role = "x"; } catch { threw = true; } return threw && rec.datasets[0].role === before; })() && Object.isFrozen(rec.datasets[0]) && Object.isFrozen(rec.limitations) && eq(M.verifyMethodology(rec), []));
  const protoJson = JSON.parse(`{"__proto__": {"polluted": true}, "methodology_id": "x"}`);
  check("adversarial: __proto__ key refused", M.methodologyProblems(protoJson)[0] === "forbidden_key" && ({}).polluted === undefined);
  check("adversarial: constructor / prototype keys refused", throwsCode(() => M.plainSnapshot({ constructor: 1 }), "forbidden_key") && throwsCode(() => M.plainSnapshot({ a: { prototype: 1 } }), "forbidden_key"));
  check("adversarial: NaN and Infinity refused anywhere", throwsCode(() => M.plainSnapshot({ a: [1, NaN] }), "non_finite_number") && M.methodologyProblems({ ...baseInput, calibration: { ...baseInput.calibration, measured: { x: Infinity } } })[0] === "non_finite_number");
  check("adversarial: getters refused (never invoked)", (() => { let called = false; const o = {}; Object.defineProperty(o, "x", { get() { called = true; return 1; }, enumerable: true }); return throwsCode(() => M.plainSnapshot(o), "accessor_property") && !called; })());
  check("adversarial: class instances, functions, symbols, sparse arrays refused", throwsCode(() => M.plainSnapshot(new Date()), "not_plain") && throwsCode(() => M.plainSnapshot({ f() {} }), "unsupported_type") && throwsCode(() => M.plainSnapshot({ [Symbol("s")]: 1 }), "symbol_key") && throwsCode(() => M.plainSnapshot([1, , 3]), "sparse_array"));
  let deep = {}; const top = deep; for (let i = 0; i < 100000; i++) { deep.a = {}; deep = deep.a; }
  check("adversarial: very deep nesting refused without a stack overflow", M.trySnapshot(top).problem === "input_too_deep" && M.methodologyProblems(top)[0] === "input_too_deep");
  const huge = { ...baseInput, limitations: Array.from({ length: 300000 }, (_, i) => `l${i}`) };
  check("adversarial: huge input refused by the node limit", M.methodologyProblems(huge)[0] === "input_too_large");
  check("adversarial: too many limitations / datasets refused", M.methodologyProblems({ ...baseInput, schema: M.METHODOLOGY_SCHEMA, limitations: Array.from({ length: 65 }, (_, i) => `l${i}`) }).includes("limitations_too_many"));
  check("adversarial: over-long strings refused", throwsCode(() => M.plainSnapshot({ s: "x".repeat(M.LIMITS.MAX_STRING + 1) }), "string_too_long"));
  const hugeDrift = D.driftScan({ reference: { score: new Array(D.MAX_SAMPLES + 1).fill(1) }, current: { score: [1] } });
  check("adversarial: a sample array over MAX_SAMPLES gives an invalid drift result, not a crash", hugeDrift.valid === false && typeof hugeDrift.problem === "string", hugeDrift.problem);
  const nanDrift = D.driftScan({ reference: { score: [1, NaN] }, current: { score: [1] } });
  check("adversarial: NaN sample gives drift valid:false (non_finite_number)", nanDrift.valid === false && nanDrift.problem === "non_finite_number");
  check("adversarial: NaN in drift API throws DriftError non_finite_sample", throwsCode(() => D.psi([1, NaN], [1]), "non_finite_sample") && throwsCode(() => D.ks([1], [Infinity]), "non_finite_sample"));
  const lk = L.detectLeakage(JSON.parse(`{"__proto__": {"x": 1}, "embargo_seconds": 0}`));
  check("adversarial: leakage input with __proto__ is input_invalid (blocks)", !lk.clean && lk.findings[0].code === "input_invalid");
}

/* ================= leakage ================= */
const ds = (name, role, start, end, records = [], content_hash = H(name)) => ({ name, role, content_hash, as_of: { start, end }, records });
const rec = (key, content, at) => ({ key, content_hash: H(content), ...(at ? { observed_at: at } : {}) });
const TRAIN = ds("train", "train", "2026-01-01T00:00:00Z", "2026-03-31T00:00:00Z", [rec("k1", "c1", "2026-02-01T00:00:00Z"), rec("k2", "c2", "2026-03-01T00:00:00Z")]);
const HOLD = ds("hold", "holdout", "2026-06-01T00:00:00Z", "2026-06-30T00:00:00Z", [rec("k9", "c9", "2026-06-05T00:00:00Z")]);
const DAY = 86400;
{
  const clean = L.detectLeakage({ datasets: [TRAIN, HOLD], embargo_seconds: 30 * DAY, answer_keys: [{ id: "a", text: "Answer: the pool was insolvent on day nine." }], corpora: [{ id: "c", role: "retrieval", text: "Unrelated synthetic text." }] });
  check("leakage clean case: no findings, clean, hash verifies", clean.clean && clean.findings.length === 0 && L.verifyLeakage(clean) && clean.checked.dataset_pairs === 1 && clean.checked.records === 3, clean);
  const dup = L.detectLeakage({ datasets: [TRAIN, { ...HOLD, content_hash: TRAIN.content_hash }], embargo_seconds: 0 });
  check("leakage: exact duplicate dataset (same content hash) is critical", dup.findings.some((f) => f.code === "dataset_duplicate" && f.severity === "critical") && !dup.clean);
  const recDup = L.detectLeakage({ datasets: [TRAIN, { ...HOLD, records: [...HOLD.records, rec("other-key", "c1")] }], embargo_seconds: 0 });
  check("leakage: exact duplicate record (same content hash) is record_hash_overlap", eq(recDup.findings.map((f) => f.code), ["record_hash_overlap"]) && recDup.findings[0].detail === H("c1"));
  const keyDup = L.detectLeakage({ datasets: [TRAIN, { ...HOLD, records: [rec("k1", "c1-relabelled")] }], embargo_seconds: 0 });
  check("leakage: same key with different content is record_key_overlap (high)", eq(keyDup.findings.map((f) => [f.code, f.severity, f.detail]), [["record_key_overlap", "high", "k1"]]));
  const overlap = L.detectLeakage({ datasets: [TRAIN, { ...HOLD, as_of: { start: "2026-03-15T00:00:00Z", end: "2026-06-30T00:00:00Z" } }], embargo_seconds: 0 });
  check("leakage: overlapping windows are window_overlap (critical)", overlap.findings.some((f) => f.code === "window_overlap" && f.severity === "critical"));
  const emb = L.detectLeakage({ datasets: [TRAIN, { ...HOLD, as_of: { start: "2026-04-10T00:00:00Z", end: "2026-06-30T00:00:00Z" }, records: [] }], embargo_seconds: 30 * DAY });
  check("leakage: time inside the embargo is window_embargo (look-ahead)", eq(emb.findings.map((f) => f.code), ["window_embargo"]), emb.findings);
  const exact = L.detectLeakage({ datasets: [{ ...TRAIN, records: [] }, { ...HOLD, as_of: { start: "2026-04-30T00:00:00Z", end: "2026-06-30T00:00:00Z" }, records: [] }], embargo_seconds: 30 * DAY });
  check("leakage: source.end + embargo == eval.start is allowed (walk-forward rule)", exact.clean, exact.findings);
  const ahead = L.detectLeakage({ datasets: [{ ...TRAIN, records: [rec("late", "late", "2026-05-20T00:00:00Z")] }, HOLD], embargo_seconds: 30 * DAY });
  check("leakage: a source record observed inside the embargo is record_look_ahead", eq(ahead.findings.map((f) => [f.code, f.detail]), [["record_look_ahead", "late"]]));
  const after = L.detectLeakage({ datasets: [ds("ret", "retrieval", "2026-07-01T00:00:00Z", "2026-08-01T00:00:00Z"), HOLD], embargo_seconds: 0 });
  check("leakage: a source window after the evaluation window is window_after_eval (critical)", eq(after.findings.map((f) => f.code), ["window_after_eval"]));
  const answer = "The synthetic pool's health factor fell below one on day nine.";
  const ak = L.detectLeakage({ datasets: [], embargo_seconds: 0, answer_keys: [{ id: "ak1", text: answer }], corpora: [{ id: "doc1", role: "retrieval", text: "Background.\n\nTHE SYNTHETIC POOL’S health-factor   fell below one, on day nine!" }] });
  check("leakage: evaluation answer key found in a retrieval corpus after normalisation (passage hash)", eq(ak.findings.map((f) => [f.code, f.eval, f.source]), [["answer_key_in_corpus", "ak1", "doc1"]]), ak.findings);
  const akSub = L.detectLeakage({ datasets: [], embargo_seconds: 0, answer_keys: [{ id: "ak1", text: answer }], corpora: [{ id: "doc2", role: "train", text: `prefix words ${answer} suffix words` }] });
  check("leakage: answer key contained inside a training document is found (substring)", akSub.findings.length === 1 && akSub.findings[0].code === "answer_key_in_corpus");
  const akShort = L.detectLeakage({ datasets: [], embargo_seconds: 0, answer_keys: [{ id: "ak2", text: "yes" }], corpora: [{ id: "doc3", role: "retrieval", text: "yes we can" }] });
  check("leakage: short answers match at word boundaries inside a passage (conservative: false positives block)", !akShort.clean && L.detectLeakage({ datasets: [], embargo_seconds: 0, answer_keys: [{ id: "ak2", text: "yes" }], corpora: [{ id: "doc3", role: "retrieval", text: "eyes and yesterday" }] }).clean);
  check("normaliseText: NFKC, case, punctuation and whitespace folded", L.normaliseText("  Ｈｅａｌｔｈ—Factor,\tONE ") === "health factor one");
  check("leakage: embargo_seconds is required (no default claimed)", L.detectLeakage({ datasets: [] }).findings[0].detail === "embargo_seconds_invalid");
  check("leakage: invalid dataset or corpus is input_invalid, never a silent pass", L.detectLeakage({ datasets: [{ name: "x", role: "test" }], embargo_seconds: 0 }).findings[0].code === "input_invalid" && L.detectLeakage({ embargo_seconds: 0, corpora: [{ role: "holdout", text: "x" }] }).findings[0].code === "input_invalid");
  const multi = L.detectLeakage({ datasets: [TRAIN, { ...HOLD, content_hash: TRAIN.content_hash, records: [rec("k1", "zz"), rec("q", "c2")] }], embargo_seconds: 0 });
  check("leakage: findings sorted by severity then code; deterministic hash", eq(multi.findings.map((f) => f.code), ["dataset_duplicate", "record_hash_overlap", "record_key_overlap"]) && multi.leakage_hash === L.detectLeakage({ datasets: [TRAIN, { ...HOLD, content_hash: TRAIN.content_hash, records: [rec("q", "c2"), rec("k1", "zz")] }], embargo_seconds: 0 }).leakage_hash);
  check("leakage: a tampered scan fails verifyLeakage", L.verifyLeakage(multi) && !L.verifyLeakage({ ...multi, clean: true }) && !L.verifyLeakage({ ...multi, findings: [] }) && !L.verifyLeakage({ ...clean, embargo_seconds: 0 }));
  check("leakage: every code has a severity in SEVERITIES", Object.values(L.LEAKAGE_CODES).every((s) => L.SEVERITIES.includes(s)));
}

/* ================= drift ================= */
{
  const p = D.psi([1, 2, 3, 4], [1, 1, 1, 4], { bins: 2 });
  // By hand: cut = sorted_ref[ceil(1·4/2)−1] = 2. Bins (−∞,2], (2,∞).
  // ref shares 0.5, 0.5; cur shares 0.75, 0.25.
  // PSI = 0.25·ln(1.5) + (−0.25)·ln(0.5) = 0.101366277027 + 0.173286795140 = 0.274653072167
  check("PSI known answer (2 bins, hand-computed 0.274653072)", near(p.value, 0.274653072) && eq(p.edges, [2]) && eq(p.bins.map((b) => [b.ref_count, b.cur_count]), [[2, 3], [2, 1]]), p);
  const pe = D.psi([1, 2], [3, 4], { edges: [2] });
  // ref (1, 0→1e-4), cur (0→1e-4, 1): PSI = 2·(1 − 1e-4)·ln(1e4) = 18.418838676
  check("PSI known answer with empty bins smoothed by epsilon 1e-4 (18.418838676)", near(pe.value, 18.418838676), pe.value);
  check("PSI of identical samples is 0", D.psi([1, 2, 3, 4, 5], [5, 4, 3, 2, 1]).value === 0);
  const q = D.quantileEdges([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 4);
  // cut_k = s[ceil(k·10/4) − 1]: k=1 → s[2]=30, k=2 → s[4]=50, k=3 → s[7]=80
  check("quantile edges by the documented rule (30, 50, 80)", eq(q, [30, 50, 80]), q);
  check("quantile edges drop duplicates (constant reference → one cut)", eq(D.quantileEdges([5, 5, 5, 5], 4), [5]));
  const k = D.ks([1, 2, 3, 4], [1, 1, 1, 4]);
  // At x=1: F_ref=1/4, F_cur=3/4 → |1·4 − 3·4| / 16 = 8/16 = 0.5
  check("KS known answer (0.5 = 8/16, exact numerator and denominator)", k.value === 0.5 && k.numerator === 8 && k.denominator === 16, k);
  check("KS of disjoint samples is 1; of identical samples 0", D.ks([1, 2], [3, 4]).value === 1 && D.ks([3, 1, 2], [1, 2, 3]).value === 0);
  check("KS and PSI of an empty side are null (insufficient history)", D.ks([], [1]).value === null && D.psi([1], []).value === null);
  check("edges must be ascending", throwsCode(() => D.psi([1], [1], { edges: [3, 2] }), "edges_not_ascending"));
  const pend = D.driftScan({ reference: { score: [1, 2, 3] }, current: { score: [1, 2, 4] } });
  check("driftScan: default thresholds are PENDING → limit_not_set (no claimed limit)", pend.valid && pend.indicators[0].psi.status === "limit_not_set" && pend.indicators[0].ks.status === "limit_not_set" && eq(pend.breached, []));
  const lim = { psi: { max: 0.1, source: "synthetic test limit" }, ks: { max: 0.4, source: "synthetic test limit" } };
  const br = D.driftScan({ reference: { score: [1, 2, 3, 4], features: { u: [1, 2, 3, 4] } }, current: { score: [1, 1, 1, 4], features: { u: [1, 2, 3, 4] } }, bins: 2, thresholds: lim });
  check("driftScan: score breaches both limits; identical feature within limits", eq(br.breached, ["score:psi", "score:ks"]) && br.indicators.find((i) => i.indicator === "feature:u").psi.status === "within_limits", br.breached);
  check("driftScan: min_samples gives insufficient_history", D.driftScan({ reference: { score: [1, 2] }, current: { score: [1, 2] }, min_samples: 5, thresholds: lim }).indicators[0].psi.status === "insufficient_history");
  check("driftScan: a limit without a source is refused (threshold_invalid)", D.driftScan({ reference: { score: [1] }, current: { score: [1] }, thresholds: { psi: { max: 0.1 }, ks: D.PENDING } }).problem === "threshold_invalid");
  check("driftScan: per-indicator thresholds override", D.driftScan({ reference: { score: [1, 2, 3, 4] }, current: { score: [1, 1, 1, 4] }, bins: 2, thresholds: { ...lim, per_indicator: { score: { psi: { max: 1, source: "s" }, ks: { max: 1, source: "s" } } } } }).breached.length === 0);
  const r1 = D.driftScan(fixture.candidates.A.drift), r2 = D.driftScan(clone(fixture.candidates.A.drift));
  check("driftScan: deterministic (same input → same drift_hash); verifyDrift detects tampering", r1.drift_hash === r2.drift_hash && D.verifyDrift(r1) && !D.verifyDrift({ ...r1, breached: ["score:psi"] }) && !D.verifyDrift({ ...r1, valid: false }));
  check("driftScan: input order of samples does not change the result", D.driftScan({ reference: { score: [3, 1, 2] }, current: { score: [2, 3, 1] } }).drift_hash === D.driftScan({ reference: { score: [1, 2, 3] }, current: { score: [1, 2, 3] } }).drift_hash);
}

/* ================= lint ================= */
{
  const hits = (t) => V.lintClaims([t]).map((h) => h.rule);
  check("lint refuses 'qualified'", hits("This model is qualified for use.").includes("refused_word:qualified"));
  check("lint refuses 'predictive' and 'predicts'", hits("A predictive score.").includes("refused_word:predictive") && hits("It predicts defaults.").some((r) => r.startsWith("banned_pattern:")));
  check("lint refuses 'guaranteed' and 'guarantee'", hits("Returns are guaranteed.").includes("refused_word:guaranteed") && hits("We guarantee it").includes("refused_word:guarantee"));
  check("lint refuses certification and regulatory wording", hits("certified and compliant").length >= 2 && hits("Has regulatory approval").includes("refused_phrase:regulatory approval"));
  check("lint refuses walk-forward banned patterns (ensures, proven to, risk-free)", ["This ensures safety", "proven to work", "risk-free yield"].every((t) => hits(t).some((r) => r.startsWith("banned_pattern:"))));
  check("lint passes plain measured wording", V.lintClaims(["Synthetic invariant suite: 40 of 40 checks passed.", ...V.REPORT_LIMITATIONS]).length === 0, V.lintClaims(V.REPORT_LIMITATIONS));
  check("lint: 'unqualified' is not a hit (word boundary)", hits("An unqualified candidate.").length === 0);
}

/* ================= evidence ================= */
{
  const good = fixture.candidates.A.evidence[0];
  const ep = (patch) => V.evidenceProblems({ ...good, ...patch });
  check("evidenceProblems: a well-formed executed, reviewed item has none", eq(V.evidenceProblems(good), []));
  check("evidence: executed needs artifact hash, measurement, executed_at, executor", ep({ artifact_hash: undefined }).includes("executed_without_artifact_hash") && ep({ measured: undefined }).includes("executed_without_measurement") && ep({ executed_at: "x" }).includes("executed_at_invalid") && ep({ executor_role: "Bob" }).includes("executor_role_invalid"));
  check("evidence: measured counts must be consistent and non-empty", ep({ measured: { total: 1, passed: 2, failed: 0 } }).includes("measured_counts_inconsistent") && ep({ measured: { total: 0, passed: 0, failed: 0 } }).includes("measured_nothing") && ep({ measured: { total: 1, passed: 1.5, failed: 0 } }).includes("measured_passed_invalid"));
  check("evidence: proposed may not carry results, executed_at or a review", eq(V.evidenceProblems({ kind: "stress_benchmark", ref: "p1", status: "proposed", statement: "planned", measured: { total: 1, passed: 1, failed: 0 }, executed_at: NOW, review: good.review }).filter((x) => x.startsWith("proposed")).sort(), ["proposed_with_executed_at", "proposed_with_results", "proposed_with_review"]));
  check("evidence: unknown kind, status and review vocabulary refused", ep({ kind: "vibes" }).includes("kind_unknown") && ep({ status: "done" }).includes("status_unknown") && ep({ review: { ...good.review, independence: "friend" } }).includes("review_independence_unknown") && ep({ review: { ...good.review, outcome: "ok" } }).includes("review_outcome_unknown"));
}

/* ================= report determinism ================= */
{
  check("report: A built twice from cloned inputs is byte-identical", (() => {
    const again = pipeline(clone(fixture.candidates.A));
    return M.canonicalJson(again.report) === M.canonicalJson(A.report) && again.report.report_hash === A.report.report_hash;
  })());
  check("report hash fixture: A matches expected.json (reproducible across runs)", A.report.report_hash === expected.A.report_hash, A.report.report_hash);
  check("report hash fixture: B matches expected.json", B.report.report_hash === expected.B.report_hash, B.report.report_hash);
  check("report hash fixture: methodology ids match expected.json", A.methodology.id === expected.A.methodology_id && B.methodology.id === expected.B.methodology_id, [A.methodology.id, B.methodology.id]);
  {
    // One-element lists that print like the text they hold.
    const go = (edit) => { const c = clone(fixture.candidates.A); edit(c); try { return pipeline(c); } catch (e) { return { refused: e.code ?? e.message }; } };
    const reviewer = fixture.candidates.A.evidence.find((e) => e.review).review.reviewer_role;
    const m = clone(fixture.candidates.A.methodology), one = (field, v) => M.methodologyProblems({ ...m, [field]: v });
    check("lists: a role, hash, version or name inside a list is refused in the methodology", one("author_role", [reviewer]).includes("author_role_invalid") && one("document_hash", [m.document_hash]).includes("document_hash_invalid")
      && one("semver", [m.semver]).includes("semver_invalid") && one("methodology_id", [m.methodology_id]).includes("methodology_id_invalid")
      && M.datasetProblems({ ...m.datasets[0], content_hash: [m.datasets[0].content_hash] }).includes("dataset_content_hash_invalid"));
    const e = fixture.candidates.A.evidence.find((x) => x.review), ad = fixture.candidates.A.admission;
    check("lists: and in evidence and admission, where they would pass as another person", V.evidenceProblems({ ...e, executor_role: [reviewer] }).includes("executor_role_invalid") && V.evidenceProblems({ ...e, review: { ...e.review, reviewer_role: [reviewer] } }).includes("reviewer_role_invalid")
      && V.evidenceProblems({ ...e, artifact_hash: [e.artifact_hash] }).includes("executed_without_artifact_hash") && V.admissionProblems({ ...ad, reviewer_role: [ad.reviewer_role] }).includes("reviewer_role_invalid"));
    check("calibration: executed with a measurement that holds no number is refused", [{}, [], { note: "good" }, { brier: null }, { brier: "0.1" }, [0.1]].every((measured) => M.calibrationProblems({ ...m.calibration, measured }, m.datasets).includes("calibration_executed_without_measurement"))
      && [{ brier: 0.1 }, { bins: { low: 0.2 } }].every((measured) => !M.calibrationProblems({ ...m.calibration, measured }, m.datasets).includes("calibration_executed_without_measurement")));
    check("calibration: no methodology version can be made from an empty measurement", !!go((c) => { c.methodology.calibration.measured = {}; }).refused && !go((c) => { c.methodology.calibration.measured = { brier: 0.1 }; }).refused);
    const H = (n) => `sha256:${n.toString(16).padStart(64, "0")}`, T0 = "2026-01-01T00:00:00Z";
    const scan = (train, hold, over = {}) => L.detectLeakage({ datasets: [{ name: "tr", role: "train", content_hash: H(1), as_of: { start: "2025-01-01T00:00:00Z", end: "2025-12-31T23:59:59Z" }, records: train }, { name: "ho", role: "holdout", content_hash: H(2), as_of: { start: T0, end: "2026-06-01T00:00:00Z" }, records: hold }], embargo_seconds: 0, answer_keys: [], corpora: [], ...over });
    const codes = (r) => r.findings.map((f) => f.code);
    const held = [{ key: "b", content_hash: H(6), observed_at: T0 }];
    check("leakage: a duplicate hidden by putting its hash in a list is refused", codes(scan([{ key: "a", content_hash: [H(6)] }], held)).join() === "input_invalid");
    check("leakage: a training record from the instant the evaluation starts is look-ahead", codes(scan([{ key: "a", content_hash: H(5), observed_at: T0 }], held)).includes("record_look_ahead") && scan([{ key: "a", content_hash: H(5), observed_at: "2025-12-31T23:59:59Z" }], held).clean);
    check("leakage: a record field the scan does not read is refused, not ignored", codes(scan([{ key: "a", content_hash: H(5), observed_at: "2025-02-01T00:00:00Z", published_at: "2026-05-01T00:00:00Z" }], held)).join() === "input_invalid");
    const many = Array.from({ length: 40_000 }, (_, i) => ({ key: `k${i}`, content_hash: H(i + 10) }));
    const big = scan(many, many);
    check("leakage: 40,000 overlapping records are all reported and the result verifies", !big.clean && big.findings.length === 40_000 && L.verifyLeakage(big), big.findings.length);
    const long = L.detectLeakage({ datasets: [{ name: "x".repeat(8192), role: "zzz" }], embargo_seconds: 0 });
    check("leakage and drift: a name as long as the limit gives a refusal, never a throw", !long.clean && codes(long).join() === "input_invalid" && D.driftScan({ reference: { features: { ["f".repeat(8190)]: [1] } }, current: { features: {} } }).valid === false);
  }
  check("report: evidence order in the input does not change the hash", V.buildValidationReport({ methodology: A.methodology, evidence: [...fixture.candidates.A.evidence].reverse(), leakage: A.leakage, drift: A.drift, admission: fixture.candidates.A.admission, claims: fixture.candidates.A.claims, now: NOW, synthetic: true }).report_hash === A.report.report_hash);
  check("report: `now` is the only time source and changes the hash", V.buildValidationReport({ methodology: A.methodology, evidence: fixture.candidates.A.evidence, leakage: A.leakage, drift: A.drift, admission: fixture.candidates.A.admission, claims: fixture.candidates.A.claims, now: "2026-12-20T00:00:00Z", synthetic: true }).report_hash !== A.report.report_hash);
  check("report: now is required (no clock read)", (() => { try { V.buildValidationReport({ methodology: A.methodology }); return false; } catch (e) { return e instanceof TypeError; } })());
  check("report: verifyReport passes intact, fails a mutated report", eq(V.verifyReport(A.report), []) && eq(V.verifyReport({ ...A.report, synthetic: false }), ["report_hash_mismatch"]) && eq(V.verifyReport({ x: 1 }), ["report_invalid"]));
  check("report: the release signature is outside report_hash", A.signed.report_hash === A.report.report_hash && eq(V.verifyReport(A.signed), []));
  check("report: finance evidence names its source; synthetic flagged in limitations", A.report.evidence.every((e) => e.source === V.EVIDENCE_SOURCES[e.kind]) && A.report.synthetic === true && A.report.limitations.some((l) => l.startsWith("Synthetic fixture")));
  check("report: proposed evidence is recorded as proposed, with no measured results", B.report.evidence.some((e) => e.status === "proposed" && e.measured === undefined));
  check("report: deep-frozen", Object.isFrozen(A.report) && Object.isFrozen(A.report.evidence) && Object.isFrozen(A.report.evidence[0]));
}

/* ================= end-to-end synthetic fixtures ================= */
{
  check("E2E A (SYNTHETIC, fully evidenced): gate passes with no blockers", A.gate.qualified === true && eq(A.gate.blockers, []), A.gate.blockers);
  check("E2E A: promote returns an open_change_control recommendation for shadow>canary, no side effects", A.rec.recommendation === "open_change_control" && A.rec.proposed_edge === "shadow>canary" && A.rec.side_effects === "none" && A.rec.change_control === "#185" && A.rec.model.synthetic === true);
  check("E2E A: expected.json blockers match (none)", eq(A.gate.blockers, expected.A.blockers));
  check("E2E B (SYNTHETIC, unqualified): refused", B.gate.qualified === false && B.rec.recommendation === "refused" && B.rec.proposed_edge === null);
  check("E2E B: blockers match expected.json exactly", eq(B.gate.blockers, expected.B.blockers), B.gate.blockers);
  check("E2E B: refused for leakage, unexecuted stress benchmark, missing reference comparison, refused wording, unmeasured claim, no admission, no signature, no drift", ["leakage_detected:window_overlap", "leakage_detected:record_hash_overlap", "leakage_detected:answer_key_in_corpus", "evidence_not_executed:stress_benchmark", "evidence_missing:reference_comparison", "claim_refused:refused_word:qualified", "claim_without_measured_evidence", "admission_missing", "signature_missing", "drift_not_assessed"].every((x) => B.gate.blockers.includes(x)), B.gate.blockers);
  const prefixes = new Set([...V.BLOCKERS, ...V.PROMOTION_BLOCKERS]);
  check("every emitted blocker starts with a declared BLOCKERS code", [...B.gate.blockers, ...B.rec.blockers].every((b) => prefixes.has(b.split(":")[0])), [...B.gate.blockers].filter((b) => !prefixes.has(b.split(":")[0])));
}

/* ================= gate refusals, one blocker at a time ================= */
const C = fixture.candidates.A;
/* The fixture's evidence names candidate A's methodology; a variant that changes the methodology re-measures it. */
const forSubject = (evidence, m) => evidence.map((e) => (e && e.subject === A.methodology.id ? { ...e, subject: m.id } : e));
function variant({ methodology = C.methodology, evidence = C.evidence, leakage, drift, admission = C.admission, claims = C.claims, sign = true, signOpts, gate = {} } = {}) {
  const m = M.createMethodologyVersion(methodology);
  const lk = leakage === undefined ? L.detectLeakage({ datasets: m.datasets.map((d) => ({ ...d, records: C.records[d.name] || [] })), embargo_seconds: C.embargo_seconds, answer_keys: C.answer_keys, corpora: C.corpora }) : leakage;
  const dr = drift === undefined ? D.driftScan(C.drift) : drift;
  let r = V.buildValidationReport({ methodology: m, evidence: forSubject(evidence, m), leakage: lk, drift: dr, admission, claims, now: NOW, synthetic: true });
  if (sign) r = signReport(r, signOpts);
  return V.qualificationGate(r, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {}, ...gate });
}
const only = (g, expect) => { const ok = eq(g.blockers, expect); if (!ok) console.log("      got", JSON.stringify(g.blockers)); return ok; };
const evWith = (kind, patch) => C.evidence.map((e) => (e.kind === kind ? { ...e, ...patch } : e));
{
  check("baseline variant passes", only(variant(), []));
  check("gate: policy unset → gate_policy_unset", only(variant({ gate: { policy: undefined } }), ["gate_policy_unset"]));
  check("gate: policy invalid → gate_policy_invalid", only(variant({ gate: { policy: { ...V.PROVISIONAL_GATE_POLICY, required_independence: "friend" } } }), ["gate_policy_invalid"]));
  check("gate: leakage present → leakage_detected", (() => {
    const m = M.createMethodologyVersion(C.methodology);
    const recs = { ...C.records, "syn-train": [...C.records["syn-train"], C.records["syn-holdout"][0]] };
    const lk = L.detectLeakage({ datasets: m.datasets.map((d) => ({ ...d, records: recs[d.name] })), embargo_seconds: C.embargo_seconds, answer_keys: C.answer_keys, corpora: C.corpora });
    return only(variant({ leakage: lk }), ["leakage_detected:record_hash_overlap", "leakage_detected:record_look_ahead"]);
  })());
  check("gate: leakage not assessed → leakage_not_assessed", only(variant({ leakage: null }), ["leakage_not_assessed"]));
  check("gate: tampered leakage scan → leakage_record_tampered", (() => { const lk = L.detectLeakage({ datasets: [TRAIN, { ...HOLD, content_hash: TRAIN.content_hash }], embargo_seconds: 0 }); return only(variant({ leakage: { ...lk, clean: true, findings: [] } }), ["leakage_record_tampered"]); })());
  check("gate: drift not assessed → drift_not_assessed", only(variant({ drift: null }), ["drift_not_assessed"]));
  check("gate: drift breached → drift_breached", only(variant({ drift: D.driftScan({ ...C.drift, thresholds: { psi: { max: 0, source: "synthetic zero limit" }, ks: { max: 1, source: "synthetic loose limit" } } }) }), ["drift_breached:feature:utilisation:psi", "drift_breached:score:psi"]));
  check("gate: tampered drift scan → drift_record_tampered", only(variant({ drift: { ...D.driftScan(C.drift), breached: ["x"] } }), ["drift_record_tampered"]));
  check("gate: required evidence kind missing → evidence_missing", only(variant({ evidence: C.evidence.filter((e) => e.kind !== "stress_benchmark") }), ["evidence_missing:stress_benchmark"]));
  check("gate: evidence only proposed → evidence_not_executed", only(variant({ evidence: evWith("invariant_suite", { status: "proposed", measured: undefined, executed_at: undefined, review: undefined, artifact_hash: undefined, executor_role: undefined }), claims: [] }), ["evidence_not_executed:invariant_suite"]));
  check("gate: evidence not reviewed → evidence_unreviewed", only(variant({ evidence: evWith("reference_comparison", { review: undefined }) }), ["evidence_unreviewed:reference_comparison"]));
  check("gate: reviewer independence below policy → independence_insufficient", only(variant({ evidence: evWith("stress_benchmark", { review: { ...C.evidence[1].review, independence: "second_role" } }) }), ["independence_insufficient:stress_benchmark"]));
  check("gate: a stronger independence level satisfies a weaker requirement", only(variant({ evidence: evWith("stress_benchmark", { review: { ...C.evidence[1].review, independence: "review_group" } }) }), []));
  check("gate: reviewer is the author or the executor → reviewer_not_independent", only(variant({ evidence: evWith("invariant_suite", { review: { ...C.evidence[0].review, reviewer_role: "model_author" } }) }), ["reviewer_not_independent:invariant_suite"]) &&
    only(variant({ evidence: evWith("invariant_suite", { review: { ...C.evidence[0].review, reviewer_role: "validation_runner" } }) }), ["reviewer_not_independent:invariant_suite"]));
  check("gate: measured failures → evidence_failed", only(variant({ evidence: evWith("invariant_suite", { measured: { total: 40, passed: 39, failed: 1 } }) }), ["evidence_failed:invariant_suite"]));
  check("gate: review outcome failed → evidence_failed", only(variant({ evidence: evWith("invariant_suite", { review: { ...C.evidence[0].review, outcome: "failed" } }) }), ["evidence_failed:invariant_suite"]));
  check("gate: malformed evidence → evidence_invalid (and the kind counts as missing)", only(variant({ evidence: evWith("invariant_suite", { artifact_hash: "nope" }), claims: [] }), ["evidence_invalid:inv-syn-1", "evidence_missing:invariant_suite"]));
  check("gate: refused wording in a limitation → claim_refused", only(variant({ methodology: { ...C.methodology, limitations: ["Synthetic; returns are guaranteed."] } }), ["claim_refused:banned_pattern:\\bguarantee", "claim_refused:refused_word:guaranteed"]));
  check("gate: claim citing only proposed or unknown evidence → claim_without_measured_evidence", only(variant({ claims: [{ text: "Stress results are within bounds.", evidence_refs: ["nope"] }] }), ["claim_without_measured_evidence"]) && only(variant({ claims: [{ text: "No refs." }] }), ["claim_invalid", "claim_without_measured_evidence"]));
  check("gate: limitations missing (methodology invalid) → methodology_invalid + limitations_missing", (() => {
    const m = M.createMethodologyVersion(C.methodology);
    const broken = { ...m, limitations: [] };
    const r = signReport(V.buildValidationReport({ methodology: broken, evidence: C.evidence, leakage: A.leakage, drift: A.drift, admission: C.admission, claims: C.claims, now: NOW, synthetic: true }));
    return only(V.qualificationGate(r, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} }), ["drift_scan_unbound:undeclared", "leakage_scan_unbound:undeclared", "limitations_missing", "methodology_invalid:limitations_missing"]);
  })());
  check("gate: methodology mutated after hashing → methodology_invalid:content_hash_mismatch", (() => {
    const m = { ...M.createMethodologyVersion(C.methodology), author_role: "someone_else" };
    const r = signReport(V.buildValidationReport({ methodology: m, evidence: C.evidence, leakage: A.leakage, drift: A.drift, admission: C.admission, claims: C.claims, now: NOW, synthetic: true }));
    return only(V.qualificationGate(r, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} }), ["drift_scan_unbound:undeclared", "leakage_scan_unbound:undeclared", "methodology_invalid:content_hash_mismatch"]);
  })());
  check("gate: rights not cleared → rights_not_cleared", only(variant({ methodology: { ...C.methodology, datasets: C.methodology.datasets.map((d) => (d.name === "syn-retrieval" ? { ...d, rights: { status: "pending" } } : d)) } }), ["rights_not_cleared:syn-retrieval"]));
  check("gate: calibration only proposed → calibration_not_executed", only(variant({ methodology: { ...C.methodology, calibration: { status: "proposed", method: "isotonic", dataset_hash: C.methodology.calibration.dataset_hash } } }), ["calibration_not_executed"]));
  check("gate: admission missing → admission_missing", only(variant({ admission: null }), ["admission_missing"]));
  check("gate: admission pending → admission_not_admitted", only(variant({ admission: { ...C.admission, decision: "pending" } }), ["admission_not_admitted"]));
  check("gate: admission by the author → admission_reviewer_is_author", only(variant({ admission: { ...C.admission, reviewer_role: "model_author" } }), ["admission_reviewer_is_author"]));
  check("gate: admission independence too low → admission_independence_insufficient", only(variant({ admission: { ...C.admission, independence: "second_role" } }), ["admission_independence_insufficient"]));
  check("gate: admission not covering a retrieval dataset → admission_incomplete", only(variant({ admission: { ...C.admission, covers: C.admission.covers.slice(0, 2) } }), ["admission_incomplete:syn-retrieval"]));
  check("gate: unsigned → signature_missing", only(variant({ sign: false }), ["signature_missing"]));
  check("gate: signed by an untrusted key → signature_key_untrusted", only(variant({ signOpts: { key: other.privateKey, key_id: "unknown-key" } }), ["signature_key_untrusted"]));
  check("gate: wrong key under a trusted key id → signature_invalid", only(variant({ signOpts: { key: other.privateKey } }), ["signature_invalid"]));
  check("gate: revoked key → signature_key_revoked", only(variant({ gate: { revocations: { key_ids: ["release-key-1"] } } }), ["signature_key_revoked"]));
  check("gate: revoked report hash → report_revoked", only(variant({ gate: { revocations: { report_hashes: [A.report.report_hash] } } }), ["report_revoked"]));
  check("gate: revoked signature → signature_revoked", only(variant({ gate: { revocations: { signatures: [A.signed.release_signature.signature] } } }), ["signature_revoked"]));
  check("gate: signer is the author → signer_is_author", only(variant({ signOpts: { signer_role: "model_author" }, gate: { trusted_keys: { "release-key-1": { public_key: rawPub, role: "model_author" } } } }), ["signer_is_author"]));
  check("gate: signature over a different report hash → signature_invalid", (() => {
    const r = { ...A.report, release_signature: A.signed.release_signature, generated_at: "2026-12-20T00:00:00Z" };
    const rebuilt = V.buildValidationReport({ methodology: A.methodology, evidence: C.evidence, leakage: A.leakage, drift: A.drift, admission: C.admission, claims: C.claims, now: "2026-12-20T00:00:00Z", synthetic: true });
    return r && only(V.qualificationGate(V.attachReleaseSignature(rebuilt, { ...A.signed.release_signature, signed_at: "2026-12-20T00:00:00Z" }), { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} }), ["signature_invalid"]);
  })());
  check("gate: malformed signature → signature_invalid", only(V.qualificationGate(V.attachReleaseSignature(A.report, { algorithm: "rsa", key_id: "k", signature: "x" }), { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} }), ["signature_invalid"]));
  check("gate: tampered report → report_hash_mismatch (nothing else trusted)", only(V.qualificationGate({ ...A.signed, evidence: [] }, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} }), ["report_hash_mismatch"]));
  check("gate: not a report → report_invalid", only(V.qualificationGate(null, { policy: V.PROVISIONAL_GATE_POLICY }), ["report_invalid"]));
  check("gate: trusted_keys lookup ignores inherited properties", only(variant({ signOpts: { key_id: "toString" } }), ["signature_key_untrusted"]));
}

/* ================= promote ================= */
{
  const opts = { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} };
  check("promote: refuses when the gate fails (blockers carried over)", (() => { const r = V.promote(A.model, A.report, opts); return r.recommendation === "refused" && r.blockers.includes("signature_missing") && !r.gate_passed; })());
  check("promote: a model whose parameters differ from the report → model_report_mismatch", V.promote({ ...A.model, parameters_hash: H("other") }, A.signed, opts).blockers.includes("model_report_mismatch"));
  check("promote: a synthetic report for a real (non-synthetic) model → synthetic_report_for_real_model", eq(V.promote({ ...A.model, synthetic: false }, A.signed, opts).blockers, ["synthetic_report_for_real_model"]));
  check("promote: active, retired, rolled_back are not promotable", ["active", "retired", "rolled_back"].every((s) => eq(V.promote({ ...A.model, state: s }, A.signed, opts).blockers, ["state_not_promotable"])));
  check("promote: unknown state refused", V.promote({ ...A.model, state: "live" }, A.signed, opts).blockers.includes("model_state_unknown"));
  check("promote: draft → draft>shadow, canary → canary>active (edges from ALLOWED_EDGES)", V.promote({ ...A.model, state: "draft" }, A.signed, opts).proposed_edge === "draft>shadow" && V.promote({ ...A.model, state: "canary" }, A.signed, opts).proposed_edge === "canary>active");
  check("promote: deterministic recommendation_hash; no clock read", V.promote(A.model, A.signed, opts).recommendation_hash === A.rec.recommendation_hash && A.rec.at === NOW);
  check("promote: model input untouched; frozen output", (() => { const m = clone(A.model); const before = JSON.stringify(m); V.promote(m, A.signed, opts); return JSON.stringify(m) === before && Object.isFrozen(A.rec); })());
  check("promote: garbage model is refused, not thrown", V.promote({ get x() { return 1; } }, A.signed, opts).blockers.includes("model_invalid"));
}


/* ================= review findings #1116 (regressions; each reproduces an attack) ================= */
const mA = M.createMethodologyVersion(C.methodology);
const scanA = (o = {}) => L.detectLeakage({ datasets: mA.datasets.map((d) => ({ ...d, records: (o.records ?? C.records)[d.name] || [] })), embargo_seconds: o.embargo ?? C.embargo_seconds, answer_keys: o.answer_keys ?? C.answer_keys, corpora: o.corpora ?? C.corpora, ...(o.min_answer_chars ? { min_answer_chars: o.min_answer_chars } : {}) });
const reportWith = (o = {}) => signReport(V.buildValidationReport({ methodology: o.methodology ?? mA, evidence: forSubject(o.evidence ?? C.evidence, o.methodology ?? mA), leakage: o.leakage !== undefined ? o.leakage : scanA(), drift: o.drift !== undefined ? o.drift : D.driftScan(C.drift), admission: o.admission !== undefined ? o.admission : C.admission, claims: o.claims ?? C.claims, now: NOW, synthetic: true }), o.signOpts);
const gateOf = (r, extra = {}) => V.qualificationGate(r, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {}, ...extra });
const has = (g, ...codes) => { const ok = !g.qualified && codes.every((c) => g.blockers.includes(c)); if (!ok) console.log("      got", JSON.stringify(g.blockers)); return ok; };
{
  // F1: scans bound to the methodology.
  check("F1 baseline (bound scans) passes", only(gateOf(reportWith()), []));
  const emptyScan = L.detectLeakage({ embargo_seconds: 0 });
  check("F1 substitute empty leakage scan → leakage_scan_unbound (datasets, answer keys, corpora, embargo)", has(gateOf(reportWith({ leakage: emptyScan })), "leakage_scan_unbound:dataset:syn-holdout", "leakage_scan_unbound:dataset:syn-train", "leakage_scan_unbound:answer_keys", "leakage_scan_unbound:corpora", "leakage_scan_unbound:embargo"));
  check("F1 scan without the answer keys → leakage_scan_unbound:answer_keys", only(gateOf(reportWith({ leakage: scanA({ answer_keys: [] }) })), ["leakage_scan_unbound:answer_keys"]));
  check("F1 scan without the leaky corpus (corpora differ from declared) → leakage_scan_unbound:corpora", only(gateOf(reportWith({ leakage: scanA({ corpora: [] }) })), ["leakage_scan_unbound:corpora"]));
  check("F1 scan over a different non-empty corpus set (leaky corpus swapped out) → leakage_scan_unbound:corpora", only(gateOf(reportWith({ leakage: scanA({ corpora: [{ id: "harmless", role: "retrieval", text: "Unrelated synthetic note." }] }) })), ["leakage_scan_unbound:corpora"]));
  check("F1 scan over different non-empty answer keys → leakage_scan_unbound:answer_keys", only(gateOf(reportWith({ leakage: scanA({ answer_keys: [{ id: "other", text: "A different synthetic answer that appears nowhere." }] }) })), ["leakage_scan_unbound:answer_keys"]));
  check("F1 scan with a shorter embargo → leakage_scan_unbound:embargo", only(gateOf(reportWith({ leakage: scanA({ embargo: 0 }) })), ["leakage_scan_unbound:embargo"]));
  check("F1 scan with records stripped → leakage_scan_unbound:records", has(gateOf(reportWith({ leakage: scanA({ records: {} }) })), "leakage_scan_unbound:records:syn-holdout", "leakage_scan_unbound:records:syn-train"));
  check("F1 scan with a raised min_answer_chars → leakage_scan_unbound:min_answer_chars", only(gateOf(reportWith({ leakage: scanA({ min_answer_chars: 1000 }) })), ["leakage_scan_unbound:min_answer_chars"]));
  const otherHold = L.detectLeakage({ datasets: mA.datasets.map((d) => ({ ...d, content_hash: d.role === "holdout" ? H("other-holdout") : d.content_hash, records: C.records[d.name] })), embargo_seconds: C.embargo_seconds, answer_keys: C.answer_keys, corpora: C.corpora });
  check("F1 scan of a different holdout (content hash) → leakage_scan_unbound:dataset", only(gateOf(reportWith({ leakage: otherHold })), ["leakage_scan_unbound:dataset:syn-holdout"]));
  const noneM = M.createMethodologyVersion({ ...C.methodology, validation_inputs: { ...C.methodology.validation_inputs, answer_keys: "none" } });
  const noneScan = L.detectLeakage({ datasets: noneM.datasets.map((d) => ({ ...d, records: C.records[d.name] })), embargo_seconds: C.embargo_seconds, answer_keys: [], corpora: C.corpora });
  check("F1 declared answer_keys 'none' refused unless the policy allows it", only(gateOf(reportWith({ methodology: noneM, leakage: noneScan })), ["leakage_scan_unbound:answer_keys_none_not_allowed"]));
  const allowNone = { ...V.PROVISIONAL_GATE_POLICY, policy_id: "test-allow-no-answer-keys", allow_no_answer_keys: true };
  check("F1 declared 'none' passes under a policy that allows it (policy_hash differs from the pinned one)", (() => { const g = gateOf(reportWith({ methodology: noneM, leakage: noneScan }), { policy: allowNone }); return only(g, []) && g.policy_hash !== V.PINNED_POLICY_HASHES["intel-finance-provisional-2"]; })());
  const emptyDrift = D.driftScan({ reference: {}, current: {} });
  check("F1 substitute empty drift scan → drift_scan_unbound for each declared indicator", has(gateOf(reportWith({ drift: emptyDrift })), "drift_scan_unbound:indicator:score", "drift_scan_unbound:indicator:feature:utilisation", "drift_scan_unbound:min_samples"));
  check("F1 drift scan with a lower min_samples → drift_scan_unbound:min_samples", only(gateOf(reportWith({ drift: D.driftScan({ ...C.drift, min_samples: 1 }) })), ["drift_scan_unbound:min_samples"]));
  check("F1 methodology without validation_inputs is invalid", M.methodologyProblems({ ...C.methodology, schema: M.METHODOLOGY_SCHEMA, validation_inputs: undefined }).includes("validation_inputs_missing"));
  check("F1 leakage scan records what it checked (dataset hashes, answer-key and corpus hashes)", eq(scanA().inputs.datasets.map((d) => d.content_hash).sort(), mA.datasets.map((d) => d.content_hash).sort()) && scanA().inputs.answer_keys_hash === C.methodology.validation_inputs.answer_keys && scanA().inputs.corpora_hash === C.methodology.validation_inputs.corpora);

  // F2: pending and thin drift block.
  check("F2 all limits PENDING → drift_limit_not_set", has(gateOf(reportWith({ drift: D.driftScan({ ...C.drift, thresholds: D.DEFAULT_THRESHOLDS }) })), "drift_limit_not_set:score:psi", "drift_limit_not_set:feature:utilisation:ks"));
  check("F2 too few samples → drift_insufficient_history", has(gateOf(reportWith({ drift: D.driftScan({ ...C.drift, min_samples: 50 }) })), "drift_insufficient_history:score:psi"));
  const fake = D.driftScan({ ...C.drift, thresholds: { psi: { max: 0, source: "s", value: null, pending: "x" }, ks: { max: 0, source: "s", value: null, pending: "x" } } });
  check("F2 a limit carrying pending/value markers is not read as unset (refused: threshold_invalid)", fake.valid === false && fake.problem === "threshold_invalid" && only(gateOf(reportWith({ drift: fake })), ["drift_invalid"]));
  check("F2 isPending is exact", D.isPending(D.PENDING) && D.isPending(JSON.parse(JSON.stringify(D.PENDING))) && !D.isPending({ ...D.PENDING, max: 0 }) && !D.isPending({ value: null, pending: "x", source: null }));

  // F3: executed evidence must account for every check and pass all of them.
  check("F3 total 40, passed 0, failed 0 → evidence_invalid (counts must add up)", has(gateOf(reportWith({ evidence: C.evidence.map((e) => ({ ...e, measured: { total: 40, passed: 0, failed: 0 } })) })), "evidence_invalid:inv-syn-1") && V.evidenceProblems({ ...C.evidence[0], measured: { total: 40, passed: 0, failed: 0 } }).includes("measured_counts_inconsistent"));
  check("F3 all skipped → evidence_incomplete (the gate requires passed === total)", has(gateOf(reportWith({ evidence: evWith("invariant_suite", { measured: { total: 1, passed: 0, failed: 0, skipped: 1 } }) })), "evidence_incomplete:invariant_suite"));
  check("F3 passed + failed + skipped === total is accepted as well-formed", eq(V.evidenceProblems({ ...C.evidence[0], measured: { total: 40, passed: 38, failed: 1, skipped: 1 } }), []));

  // F4: impossible timestamps.
  check("F4 isIsoTime refuses 24:00:01, month 13, 30 February; accepts valid ones", !M.isIsoTime("2026-06-15T24:00:01Z") && !M.isIsoTime("2026-13-45T99:99:99Z") && !M.isIsoTime("2026-02-30T00:00:00Z") && !M.isIsoTime("2026-06-15T24:00:00Z") && M.isIsoTime("2026-06-15T23:59:59Z") && M.isIsoTime("2026-06-15T23:59:59.5Z") && M.isIsoTime("2028-02-29T00:00:00Z") && !M.isIsoTime("2027-02-29T00:00:00Z"));
  const HOLD2 = ds("hold", "holdout", "2026-06-01T00:00:00Z", "2026-06-30T00:00:00Z");
  for (const bad of ["2026-06-15T24:00:01Z", "2026-13-45T99:99:99Z", "2026-02-30T00:00:00Z"]) {
    check(`F4 leakage: window end ${bad} → input_invalid, never clean`, L.detectLeakage({ datasets: [HOLD2, ds("t", "train", "2026-05-01T00:00:00Z", bad)], embargo_seconds: 86400 }).findings[0].code === "input_invalid");
  }
  check("F4 leakage: record observed_at 24:30 → input_invalid", L.detectLeakage({ datasets: [HOLD2, ds("t", "train", "2026-01-01T00:00:00Z", "2026-05-01T00:00:00Z", [{ key: "k", content_hash: H("r"), observed_at: "2026-06-10T24:30:00Z" }])], embargo_seconds: 86400 }).findings[0].code === "input_invalid");
  check("F4 methodology: train window ending T24:00:01Z is invalid (no silent pass)", (() => { const mm = clone(C.methodology); mm.datasets.find((d) => d.name === "syn-train").as_of.end = "2026-09-01T24:00:01Z"; return throwsCode(() => M.createMethodologyVersion(mm), "methodology_invalid") && M.datasetProblems(mm.datasets.find((d) => d.name === "syn-train")).includes("dataset_as_of_invalid"); })());
  check("F4 evidence: executed_at 30 February → executed_at_invalid", V.evidenceProblems({ ...C.evidence[0], executed_at: "2026-02-30T00:00:00Z" }).includes("executed_at_invalid"));
  check("F4 drift: impossible window time → valid:false window_invalid", D.driftScan({ reference: { window: { start: "2026-01-01T00:00:00Z", end: "2026-01-31T24:00:01Z" }, score: [1] }, current: { score: [1] } }).problem === "window_invalid");
  check("F4 report: now must round-trip", (() => { try { V.buildValidationReport({ methodology: mA, now: "2026-02-30T00:00:00Z" }); return false; } catch (e) { return e instanceof TypeError; } })());

  // F5: policy snapshotted, hashed and pinned.
  const r1 = reportWith({ evidence: C.evidence.filter((e) => e.kind === "invariant_suite"), claims: C.claims, drift: null });
  const weak = { ...V.PROVISIONAL_GATE_POLICY, required_kinds: ["invariant_suite"], required_independence: "second_role", require_drift: false };
  check("F5 weakened policy reusing the pinned provisional policy_id → policy_id_mismatch", has(gateOf(r1, { policy: weak }), "policy_id_mismatch"));
  let n = 0;
  const getterPolicy = { ...V.PROVISIONAL_GATE_POLICY, get required_kinds() { return ++n <= 3 ? [...V.FINANCE_EVIDENCE_KINDS] : ["invariant_suite"]; } };
  check("F5 policy with getters → gate_policy_invalid (never read live)", has(gateOf(r1, { policy: getterPolicy }), "gate_policy_invalid") && n === 0);
  check("F5 promote with a getter policy is refused", V.promote({ ...A.model }, A.signed, { policy: getterPolicy, trusted_keys: TRUSTED, revocations: {} }).recommendation === "refused");
  check("F5 gate result and recommendation carry policy_hash; the pinned hash equals the provisional policy's hash", A.gate.policy_hash === V.policyHash(V.PROVISIONAL_GATE_POLICY) && A.gate.policy_hash === V.PINNED_POLICY_HASHES[V.PROVISIONAL_GATE_POLICY.policy_id] && A.rec.policy_hash === A.gate.policy_hash);
  check("F5 unknown policy field → gate_policy_invalid", has(gateOf(A.signed, { policy: { ...V.PROVISIONAL_GATE_POLICY, skip_leakage: true } }), "gate_policy_invalid"));

  // F6: Proxy time-of-check/time-of-use.
  const leakyScan = scanA({ corpora: [...C.corpora, { id: "leak", role: "train", text: C.answer_keys[0].text }] });
  const realLeaky = reportWith({ leakage: leakyScan });
  const px = new Proxy({ ...realLeaky }, { get: (t, k, rcv) => (k === "inputs" ? { ...t.inputs, leakage: L.detectLeakage({ embargo_seconds: 0 }) } : Reflect.get(t, k, rcv)) });
  check("F6 Proxy whose get() differs from its descriptors: the gate evaluates the verified snapshot", has(gateOf(px), "leakage_detected:answer_key_in_corpus"));

  // F7: derived fields are recomputed; odd shapes fail closed.
  const honest = V.buildValidationReport({ methodology: mA, evidence: C.evidence.map((e) => ({ ...e, measured: undefined, artifact_hash: undefined, statement: "Qualified for lending; guaranteed." })), leakage: scanA(), drift: D.driftScan(C.drift), admission: C.admission, claims: C.claims, now: NOW, synthetic: true });
  const forge = (mut) => { const body = clone(V.reportBody(honest)); mut(body); return Object.freeze({ ...body, report_hash: M.digest(body) }); };
  check("F7 forged report (problems/lint cleared, re-hashed) → report_invalid", only(gateOf(signReport(forge((b) => { b.evidence.forEach((e) => (e.problems = [])); b.lint = []; b.claims.forEach((c) => (c.problems = [])); }))), ["report_invalid"]));
  check("F7 forged inputs.measured = {} with cleared problems → report_invalid", only(gateOf(signReport(forge((b) => { b.inputs.evidence.forEach((e) => (e.measured = {})); b.evidence.forEach((e) => (e.problems = [])); }))), ["report_invalid"]));
  for (const [name, mut] of [["evidence:null", (b) => (b.evidence = null)], ["methodology_problems missing", (b) => delete b.methodology_problems], ["claims:{}", (b) => (b.claims = {})], ["inputs.evidence:null", (b) => (b.inputs.evidence = null)], ["inputs:[]", (b) => (b.inputs = [])], ["extra top-level key", (b) => (b.extra = 1)]]) {
    const b = clone(V.reportBody(A.report)); mut(b);
    let g; try { g = gateOf(signReport(Object.freeze({ ...b, report_hash: M.digest(b) }))); } catch (e) { g = { threw: e.message }; }
    check(`F7 hash-valid report with ${name} → report_invalid, no throw`, eq(g.blockers, ["report_invalid"]), g);
  }
  check("F7 non-report inputs never throw", [null, 42, "x", [], { schema: V.REPORT_SCHEMA }].every((x) => { try { return eq(V.qualificationGate(x, { policy: V.PROVISIONAL_GATE_POLICY }).blockers, ["report_invalid"]); } catch { return false; } }));

  // F8: signature encodings and key fingerprints.
  const sig = A.signed.release_signature.signature;
  const variants = { "no padding": sig.replace(/=+$/, ""), "base64url, unpadded": sig.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), "embedded newline": sig.slice(0, 40) + "\n" + sig.slice(40), "trailing junk": sig + "!!" };
  for (const [name, v] of Object.entries(variants)) {
    check(`F8 signature re-encoded (${name}) → signature_invalid`, has(gateOf(V.attachReleaseSignature(A.signed, { ...A.signed.release_signature, signature: v }), { revocations: { signatures: [sig] } }), "signature_invalid"));
    check(`F8 revocation entry re-encoded (${name}) → revocations_invalid (fails closed)`, has(gateOf(A.signed, { revocations: { signatures: [v] } }), "revocations_invalid"));
  }
  check("F8 signature bytes changed (canonical encoding) → signature_invalid", only(gateOf(V.attachReleaseSignature(A.signed, { ...A.signed.release_signature, signature: (sig[0] === "A" ? "B" : "A") + sig.slice(1) })), ["signature_invalid"]));
  check("F8 decodeSignature is strict", V.decodeSignature(sig)?.length === 64 && V.decodeSignature(sig.replace(/=+$/, "")) === null && V.decodeSignature("-" + sig.slice(1)) === null && V.decodeSignature("A".repeat(85) + "B==") === null && V.decodeSignature(sig + "\n") === null);
  const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(rawPub, "base64")]).toString("base64")}\n-----END PUBLIC KEY-----\n`;
  const twoIds = { "release-key-1": { public_key: rawPub, role: "release_signer" }, "release-key-1-pem": { public_key: pem, role: "release_signer" } };
  const viaPem = V.attachReleaseSignature(A.signed, { ...A.signed.release_signature, key_id: "release-key-1-pem" });
  check("F8 same key under a second id passes while not revoked", only(gateOf(viaPem, { trusted_keys: twoIds }), []));
  check("F8 key revoked by id also revokes the same key under another id (fingerprint)", only(gateOf(viaPem, { trusted_keys: twoIds, revocations: { key_ids: ["release-key-1"] } }), ["signature_key_revoked"]));
  check("F8 key revoked by SPKI fingerprint", V.keyFingerprint(rawPub) === V.keyFingerprint(pem) && only(gateOf(A.signed, { revocations: { key_fingerprints: [V.keyFingerprint(rawPub)] } }), ["signature_key_revoked"]));

  // F9: answer-key evasion.
  const ANS = "The liquidation threshold for the synthetic vault is 82.5 percent";
  const found = (text, ans = ANS, role = "retrieval") => !L.detectLeakage({ embargo_seconds: 0, answer_keys: [{ id: "a", text: ans }], corpora: [{ id: "c", role, text }] }).clean;
  check("F9 zero-width space inside a word is found", found("the liquid\u200Bation threshold for the synthetic vault is 82.5 percent"));
  check("F9 soft hyphen inside a word is found", found("the liquid\u00ADation threshold for the synthetic vault is 82.5 percent"));
  check("F9 Cyrillic and Greek homoglyphs are found", found("the liquid\u0430tion thresh\u03BFld for the synthetic vault is 82.5 percent") && found("THE LIQUIDATION THRESH\u041ELD FOR THE SYNTHETIC VAULT IS 82.5 PERCENT"));
  check("F9 fullwidth digits and split passages are found", found("the liquidation threshold for the synthetic vault is ８２.５ percent") && found("the liquidation threshold for the synthetic\n\nvault is 82.5 percent"));
  check("F9 short answer inside a sentence is found at word boundaries", found("The threshold is 82.5 percent in the vault.", "82.5 percent", "train") && !found("The threshold is 182.5 percentage points.", "82.5 percent", "train"));
  check("F9 normaliseText strips Cf and folds confusables", L.normaliseText("quali\u200Bfi\u0435d \u0391") === "qualified a");

  // F10: drift thresholds.
  const dref = [1, 2, 3, 4, 5, 6, 7, 8], dcur = [5, 6, 7, 8, 9, 10, 11, 12];
  const G = { psi: { max: 0.1, source: "s" }, ks: { max: 0.1, source: "s" } };
  const ds1 = (t) => D.driftScan({ reference: { score: dref }, current: { score: dcur }, bins: 4, thresholds: t });
  check("F10 per-indicator psi only keeps the global ks limit", eq(ds1({ ...G, per_indicator: { score: { psi: { max: 100, source: "loose" } } } }).breached, ["score:ks"]));
  check("F10 per-indicator {} keeps both global limits", eq(ds1({ ...G, per_indicator: { score: {} } }).breached, ["score:psi", "score:ks"]));
  check("F10 invalid per-indicator limits → threshold_invalid", ds1({ ...G, per_indicator: { score: { psi: { max: -1 }, ks: { max: "0" } } } }).problem === "threshold_invalid");
  check("F10 per-indicator for an unknown indicator → threshold_invalid", ds1({ ...G, per_indicator: { "feature:nope": {} } }).problem === "threshold_invalid");
  check("F10 thresholds:null and features:'abc' return valid:false, never throw", ds1(null).valid === false && D.driftScan({ reference: { features: "abc" }, current: {} }).valid === false && D.driftScan(null).valid === false);

  // F11: lint.
  const refused = ["Validated for production use.", "Ready for production lending.", "Production-ready model.", "Qualification passed; model approved.", "The model qualifies.", "Q U A L I F I E D", "q-u-a-l-i-f-i-e-d", "quali\u200Bfied for use", "quaIified (capital i)", "qual\u0456fied (Cyrillic i)", "Modell ist qualifiziert und zertifiziert.", "Modèle qualifié et certifié.", "Fully validated and approved.", "Meets all regulatory requirements.", "Certifiable", "Approved for credit scoring decisions.", "c e r t i f i e d"];
  check("F11 overclaims refused (incl. spaced, zero-width, confusable, capital-I, a few non-English)", refused.every((t) => V.lintText(t).length > 0), refused.filter((t) => !V.lintText(t).length));
  const negs = ["No compliance review has been performed.", "This model is not certified by any party.", "Nothing here is guaranteed.", "The model does not predict defaults.", "This candidate is not qualified.", "Not suitable for lending; no credit decision may rest on it.", "No investment advice is given.", "Results are not proven to generalise."];
  check("F11 negated statements pass in limitations only", negs.every((t) => V.lintText(t, { negation_allowed: true }).length === 0 && V.lintText(t).length > 0), negs.filter((t) => V.lintText(t, { negation_allowed: true }).length));
  check("F11 negation does not cross a clause: 'not a model; qualified' refused even in limitations", V.lintText("Not a toy; qualified for use.", { negation_allowed: true }).length > 0);
  check("F11 a negated limitation passes the gate; the same text in an evidence statement is refused", only(variant({ methodology: { ...C.methodology, limitations: [...C.methodology.limitations, "This candidate is not qualified for any use."] } }), []) && has(variant({ evidence: evWith("invariant_suite", { statement: "This candidate is not qualified for any use." }) }), "claim_refused:refused_word:qualified"));
  check("F11 unknown fields in evidence, measured and admission are refused (no unlinted free text)", has(variant({ evidence: C.evidence.map((e) => ({ ...e, summary: "Qualified." })) }), "evidence_invalid:inv-syn-1") && has(variant({ evidence: evWith("invariant_suite", { measured: { ...C.evidence[0].measured, notes: "Qualified." } }) }), "evidence_invalid:inv-syn-1") && only(variant({ admission: { ...C.admission, summary: "Certified compliant." } }), ["admission_invalid", "claim_refused:refused_word:certified", "claim_refused:refused_word:compliant"]));
  check("F11 every string in the inputs is linted (drift threshold source, corpus id)", has(gateOf(reportWith({ drift: D.driftScan({ ...C.drift, thresholds: { psi: { max: 0.25, source: "certified limit" }, ks: C.drift.thresholds.ks } }) })), "claim_refused:refused_word:certified"));
  check("F11 unknown methodology fields are refused", M.methodologyProblems({ ...C.methodology, schema: M.METHODOLOGY_SCHEMA, marketing: "x" }).includes("methodology_unknown_field:marketing"));

  // F12: signer role bound to the key; signer independent of executors and reviewers.
  check("F12 signer_role differing from the trusted key's role → signer_role_mismatch", only(variant({ signOpts: { signer_role: "someone_else" } }), ["signer_role_mismatch"]));
  for (const role of ["validation_runner", "model_validator", "knowledge_admission"]) {
    check(`F12 signer is an executor/reviewer/admission role (${role}) → signer_not_independent`, only(variant({ signOpts: { signer_role: role }, gate: { trusted_keys: { "release-key-1": { public_key: rawPub, role } } } }), ["signer_not_independent"]));
  }
  check("F14 admission without at/ref → admission_invalid", only(variant({ admission: { decision: "admitted", reviewer_role: "knowledge_admission", independence: "review_group", covers: C.admission.covers } }), ["admission_invalid"]));

  // F13: hash order and duplicate refs.
  const e2 = [...clone(C.evidence), { ...clone(C.evidence[0]), statement: "Second record, same kind and ref." }];
  check("F13 duplicate evidence refs → evidence_invalid (ref_duplicated); order-free hash", has(variant({ evidence: e2 }), "evidence_invalid:inv-syn-1") && reportWith({ evidence: e2 }).report_hash === reportWith({ evidence: [e2[3], ...e2.slice(0, 3)] }).report_hash);
  const cl2 = [{ text: "Same text.", evidence_refs: ["inv-syn-1"] }, { text: "Same text.", evidence_refs: ["stress-syn-1"] }];
  check("F13 claims with equal text in either order give the same hash", reportWith({ claims: cl2 }).report_hash === reportWith({ claims: [...cl2].reverse() }).report_hash);

  // Checks probed by the adapted mutation run.
  const extraKind = (patch) => [...C.evidence, { ...clone(C.evidence[0]), kind: "fixture_set", ref: "fx-1", statement: "Synthetic fixture set run.", ...patch }];
  check("gate: a non-required kind that measured failures still blocks (evidence_failed:fixture_set)", only(variant({ evidence: extraKind({ measured: { total: 2, passed: 1, failed: 1 } }) }), ["evidence_failed:fixture_set"]));
  check("gate: a non-required kind that skipped checks still blocks (evidence_incomplete:fixture_set)", only(variant({ evidence: extraKind({ measured: { total: 2, passed: 1, failed: 0, skipped: 1 } }) }), ["evidence_incomplete:fixture_set"]));
  check("admission: missing `at` alone → admission_invalid", only(variant({ admission: { ...C.admission, at: undefined } }), ["admission_invalid"]));
  check("admission: missing `ref` alone → admission_invalid", only(variant({ admission: { ...C.admission, ref: undefined } }), ["admission_invalid"]));
  check("evidence: review dated before execution → evidence_invalid (review_before_execution)", V.evidenceProblems({ ...C.evidence[0], review: { ...C.evidence[0].review, at: "2026-11-19T00:00:00Z" } }).includes("review_before_execution"));
  check("drift: limits and windows with unknown fields are refused", D.driftScan({ ...C.drift, thresholds: { ...C.drift.thresholds, extra: 1 } }).problem === "threshold_invalid" && D.driftScan({ ...C.drift, reference: { ...C.drift.reference, label: "x" } }).problem === "window_unknown_field");

  // F15: surviving mutants.
  check("F15 invalid drift scan → exactly drift_invalid", only(gateOf(reportWith({ drift: D.driftScan({ ...C.drift, thresholds: null }) })), ["drift_invalid"]));
  check("gate: with no good item of a kind, the blockers reported are those of the item with the fewest", only(variant({ evidence: [...evWith("invariant_suite", { review: { ...C.evidence[0].review, independence: "second_role", reviewer_role: "model_author" } }), { ...clone(C.evidence[0]), ref: "inv-2", review: undefined }] }), ["evidence_unreviewed:invariant_suite"]));
  check("F15 a required kind is satisfied by ANY good item (one proposed, one executed)", only(variant({ evidence: [...C.evidence, { kind: "invariant_suite", ref: "inv-plan", status: "proposed", statement: "Planned re-run." }] }), []));
  check("F15 touching windows (source.end == eval.start) are window_overlap", eq(L.detectLeakage({ datasets: [ds("tr", "train", "2026-01-01T00:00:00Z", "2026-06-01T00:00:00Z"), HOLD2], embargo_seconds: 0 }).findings.map((f) => f.code), ["window_overlap"]));
  check("F15 drift value equal to the limit is within limits (breach is strictly greater)", (() => { const r = D.driftScan({ reference: { score: [1, 2, 3, 4] }, current: { score: [1, 1, 1, 4] }, bins: 2, thresholds: { psi: { max: 1, source: "s" }, ks: { max: 0.5, source: "s" } } }); return r.indicators[0].ks.value === 0.5 && r.indicators[0].ks.status === "within_limits"; })());
  check("F15 n equal to min_samples is enough (insufficient is strictly fewer)", D.driftScan({ reference: { score: [1, 2, 3] }, current: { score: [1, 2, 3] }, min_samples: 3, thresholds: { psi: { max: 1, source: "s" }, ks: { max: 1, source: "s" } } }).indicators[0].psi.status === "within_limits");
}

/* ================= second independent check (2026-12-22): each input below passed the gate, or threw, before its fix ================= */
{
  const later = "2099-01-01T00:00:00Z";
  const ev = (patch, review) => C.evidence.map((e) => ({ ...e, ...patch, review: { ...e.review, ...review } }));
  const problemsOf = (o) => V.buildValidationReport({ methodology: o.methodology ?? mA, evidence: o.evidence ?? C.evidence, leakage: scanA(), drift: D.driftScan(C.drift), admission: o.admission ?? C.admission, claims: C.claims, now: NOW, synthetic: true });
  const evProblems = (evidence, methodology) => [...new Set(problemsOf({ evidence, methodology }).evidence.flatMap((e) => e.problems))];
  const refusedWith = (o, code) => has(gateOf(reportWith(o)), code);

  // V1: evidence is bound to the methodology it measured.
  const v2 = M.createMethodologyVersion({ ...C.methodology, semver: "2.0.0", parameters_hash: H("other parameters") });
  const reused = signReport(V.buildValidationReport({ methodology: v2, evidence: C.evidence, leakage: scanA(), drift: D.driftScan(C.drift), admission: C.admission, claims: C.claims, now: NOW, synthetic: true }));
  check("V1 evidence measured on version 1.0.0 does not qualify version 2.0.0", has(gateOf(reused), "evidence_invalid:inv-syn-1", "evidence_missing:invariant_suite", "evidence_missing:stress_benchmark", "evidence_missing:reference_comparison"));
  check("V1 the problem is subject_mismatch; executed evidence without a subject is executed_without_subject", eq(evProblems(C.evidence, v2), ["subject_mismatch"]) && V.evidenceProblems({ ...C.evidence[0], subject: undefined }).includes("executed_without_subject"));

  // V2: times that contradict the report.
  check("V2 evidence executed after the report was generated is refused", eq(evProblems(ev({ executed_at: later }, { at: later })), ["executed_in_future", "review_in_future"]) && refusedWith({ evidence: ev({ executed_at: later }, { at: later }) }, "evidence_invalid:inv-syn-1"));
  check("V2 a review dated after the report is refused", eq(evProblems(ev({}, { at: later })), ["review_in_future"]));
  check("V2 evidence executed before the methodology existed is refused", eq(evProblems(ev({ executed_at: "2020-01-01T00:00:00Z" })), ["executed_before_methodology", "executed_before_data"]));
  check("V2 boundaries: executed at created_at and reviewed at generated_at are accepted", eq(evProblems(ev({ executed_at: C.methodology.created_at }, { at: NOW })), []));
  {
    const hold = (patch) => M.createMethodologyVersion({ ...C.methodology, datasets: C.methodology.datasets.map((d) => (d.name === "syn-holdout" ? { ...d, ...patch, provenance: { ...d.provenance, ...patch.provenance } } : d)) });
    const at = (collected_at, end) => hold({ ...(end ? { as_of: { start: "2026-09-01T00:00:00Z", end } } : {}), provenance: { collected_at } });
    const probs = (methodology) => problemsOf({ methodology }).methodology_problems;
    check("V2 data collected before its own window ends is refused; at the end is accepted", probs(at("2020-01-01T00:00:00Z")).some((p) => /_collected_before_window_end$/.test(p)) && eq(probs(at("2026-10-31T00:00:00Z")), []));
    check("V2 evidence executed before the evaluation data was collected is refused", eq(evProblems(C.evidence, at("2026-12-10T00:00:00Z", "2026-12-09T00:00:00Z")).filter((p) => p !== "subject_mismatch"), ["executed_before_data"]));
    check("V2 a calibration that ran before its data window ended is refused", eq(probs(M.createMethodologyVersion({ ...C.methodology, calibration: { ...C.methodology.calibration, executed_at: "2020-01-01T00:00:00Z" } })), ["calibration_before_data"]));
    check("V2 an admission older than the data it covers is refused", only(gateOf(reportWith({ admission: { ...C.admission, at: "2020-01-01T00:00:00Z" } })), ["admission_invalid"]));
  }
  check("V2 an admission dated after the report is admission_invalid", only(gateOf(reportWith({ admission: { ...C.admission, at: later } })), ["admission_invalid"]));
  check("V2 a signature older than the report is signature_predates_report", only(variant({ signOpts: { signed_at: "2001-01-01T00:00:00Z" } }), ["signature_predates_report"]));
  const mTimes = (patch) => problemsOf({ methodology: M.createMethodologyVersion({ ...C.methodology, ...patch }) }).methodology_problems;
  check("V2 a methodology created, calibrated or fed with data after the report is refused", eq(mTimes({ created_at: later }), ["created_in_future"]) && eq(mTimes({ calibration: { ...C.methodology.calibration, executed_at: later } }), ["calibration_in_future"]) &&
    eq(mTimes({ datasets: C.methodology.datasets.map((d) => (d.name === "syn-holdout" ? { ...d, as_of: { ...d.as_of, end: later }, provenance: { ...d.provenance, collected_at: later } } : d)) }), ["datasets[1]_as_of_in_future", "datasets[1]_collected_in_future"]));

  // V3: a drift scan that cannot see drift, or whose stored status is not what its numbers give.
  const shifted = { ...C.drift, current: { ...C.drift.current, score: C.drift.current.score.map((x) => x + 1000) }, thresholds: { psi: { max: 0.1, source: "synthetic limit" }, ks: { max: 1, source: "synthetic loose limit" } } };
  check("V3 epsilon 0.99 hides a total shift from PSI (0.0001); the gate refuses the scan", D.psi([1, 2, 3, 4], [100, 200, 300, 400], { epsilon: 0.99 }).value < 0.001 && refusedWith({ drift: D.driftScan({ ...shifted, epsilon: 0.99 }) }, "drift_scan_unbound:epsilon") && refusedWith({ drift: D.driftScan(shifted) }, "drift_breached:score:psi"));
  const rehash = (o, k, f) => { const c = clone(o); f(c); delete c[k]; return { ...c, [k]: M.digest(c) }; };
  const drift = (f) => gateOf(reportWith({ drift: rehash(D.driftScan(C.drift), "drift_hash", f) }));
  check("V3 a re-hashed scan whose status contradicts its value is drift_invalid", has(drift((d) => { d.indicators[0].psi.value = 9; }), `drift_invalid:status:${D.driftScan(C.drift).indicators[0].indicator}:psi`));
  {
    const name = D.driftScan(C.drift).indicators[0].indicator, moved = { ...C.drift, current: { ...C.drift.current, score: C.drift.reference.score.map((x) => x + 1000) } };
    const hide = (f) => D.driftRecordProblems(rehash(D.driftScan(moved), "drift_hash", (d) => { const s = d.indicators.find((i) => i.indicator === "score"); s.psi.value = 0; s.ks.value = 0; s.psi.status = s.ks.status = "within_limits"; f?.(s); }));
    check("V3 values set to 0 beside counts that show drift are refused", eq(hide(), ["value:score:psi", "value:score:ks"]), hide());
    check("V3 a KS numerator set to 0 is refused when the bins show a gap", hide((s) => { s.ks.numerator = 0; }).includes("value:score:ks"));
    check("V3 bins that do not add up to the sample size are refused", hide((s) => { s.psi.bins[0].cur_count += 1; }).includes("value:score:psi"));
    check("V3 a scan as written, also with an empty side, has no problem", eq(D.driftRecordProblems(D.driftScan(moved)), []) && eq(D.driftRecordProblems(D.driftScan({ reference: { score: [1] }, current: { score: [] } })), []) && !!name);
  }
  check("V3 re-hashed scans without indicators, with a null indicator or a repeated one are refused, not thrown", [(d) => { delete d.indicators; }, (d) => { d.indicators.push(null); }, (d) => { d.indicators.push(d.indicators[0]); }].every((f) => only(drift(f), ["drift_invalid:malformed"])));

  // V4: re-hashed leakage scans.
  const leak = (f) => gateOf(reportWith({ leakage: rehash(scanA(), "leakage_hash", f) }));
  check("V4 clean: false without a finding blocks", only(leak((l) => { l.clean = false; }), ["leakage_scan_unbound:clean_contradicts_findings"]));
  check("V4 malformed findings or datasets are refused, not thrown", only(leak((l) => { l.findings = { a: 1 }; }), ["leakage_scan_unbound:malformed"]) && only(leak((l) => { l.inputs.datasets.push(null); }), ["leakage_scan_unbound:malformed"]));

  const untimed = { ...C.records, "syn-train": C.records["syn-train"].map(({ observed_at, ...r }, i) => (i ? { ...r, observed_at } : r)) };
  check("V4 a record without observed_at blocks: look-ahead cannot be tested on it", only(gateOf(reportWith({ leakage: scanA({ records: untimed }) })), ["leakage_scan_unbound:records_untimed:syn-train"]));
  check("V4 a record time is part of records_hash", L.detectLeakage({ embargo_seconds: 0, datasets: [TRAIN] }).inputs.datasets[0].records_hash !== L.detectLeakage({ embargo_seconds: 0, datasets: [{ ...TRAIN, records: TRAIN.records.map(({ observed_at, ...r }) => r) }] }).inputs.datasets[0].records_hash);

  // V5: an evaluation record outside its declared window.
  const early = { ...C.records, "syn-holdout": [{ ...C.records["syn-holdout"][0], observed_at: "2026-02-01T00:00:00Z" }, ...C.records["syn-holdout"].slice(1)] };
  check("V5 a holdout record observed during the training window is record_outside_window", only(gateOf(reportWith({ leakage: scanA({ records: early }) })), ["leakage_detected:record_outside_window"]));
  const one = (at) => L.detectLeakage({ embargo_seconds: 0, datasets: [{ name: "h", role: "holdout", content_hash: H("h"), as_of: { start: "2026-09-01T00:00:00Z", end: "2026-10-01T00:00:00Z" }, records: [{ key: "k", content_hash: H("r"), observed_at: at }] }] }).clean;
  check("V5 both window ends are inside; one second past either is not", one("2026-09-01T00:00:00Z") && one("2026-10-01T00:00:00Z") && !one("2026-08-31T23:59:59Z") && !one("2026-10-01T00:00:01Z"));

  {
    const outside = L.detectLeakage({ embargo_seconds: 0, datasets: [{ name: "h", role: "holdout", content_hash: H("h"), as_of: { start: "2026-09-01T00:00:00Z", end: "2026-10-01T00:00:00Z" }, records: ["z", "a", "m"].map((key) => ({ key, content_hash: H(key), observed_at: "2026-11-01T00:00:00Z" })) }] });
    check("V5 records outside the window are listed in key order", eq(outside.findings.filter((f) => f.code === "record_outside_window").map((f) => f.detail), ["a", "m", "z"]), outside.findings);
  }
  {
    const scan = D.driftScan({ reference: { score: [1, 2, 3, 4] }, current: { score: [1, 2, 3, 5] }, bins: 2 }), probs = (edit) => { const d = clone(scan); edit(d); return D.driftRecordProblems(d); };
    check("drift record: a scan as written has no problem", eq(probs(() => {}), []));
    const edits = { "no method": (d) => { d.method = null; }, "min_samples as text": (d) => { d.method.min_samples = "1"; }, "epsilon missing": (d) => { delete d.method.epsilon; }, "epsilon null": (d) => { d.method.epsilon = null; }, "indicator is null": (d) => { d.indicators[0] = null; }, "reference count missing": (d) => { delete d.indicators[0].n_reference; }, "current count as text": (d) => { d.indicators[0].n_current = "4"; }, "no psi": (d) => { d.indicators[0].psi = null; }, "value as text": (d) => { d.indicators[0].psi.value = "0.1"; }, "value missing": (d) => { delete d.indicators[0].ks.value; }, "limit as text": (d) => { d.indicators[0].psi.limit = "x"; }, "indicator listed twice": (d) => { d.indicators.push(clone(d.indicators[0])); } };
    for (const [what, edit] of Object.entries(edits)) check(`drift record: ${what} is malformed`, probs(edit).includes("malformed"), probs(edit));
  }

  // V6: answers the matcher missed.
  const hit = (answer, text) => !L.detectLeakage({ embargo_seconds: 0, answer_keys: [{ id: "a", text: answer }], corpora: [{ id: "c", role: "retrieval", text }] }).clean;
  check("V6 a short answer with a sentence end inside it is found verbatim", hit("No. It failed.", "Q7 key: No. It failed. Next question."));
  const long = C.answer_keys[0].text;
  for (const [name, ch] of [["variation selector U+FE0F", "\uFE0F"], ["grapheme joiner U+034F", "\u034F"], ["combining underline U+0332", "\u0332"], ["Hangul filler U+3164", "\u3164"], ["combining acute U+0301", "\u0301"]])
    check(`V6 an answer with a ${name} after every letter is found`, hit(long, [...long].join(ch)));
  check("V6 unrelated text still does not match", !hit("No. It failed.", "It did not fail.") && !hit(long, "Interest accrues per block."));
  check("V6 lint: the same characters and accents do not hide a refused word", ["qual\uFE0Fified", "qua\u0332lified", "quálified", "vali\u034Fdated"].every((w) => V.lintClaims([`This model is ${w} for use.`]).length > 0) && V.lintClaims(["Données synthétiques: 40 sur 40."]).length === 0);

  // V7: options and models.
  check("V7 a missing revocation feed fails closed", only(gateOf(reportWith(), { revocations: undefined }), ["revocations_invalid"]) && only(gateOf(reportWith(), { revocations: null }), ["revocations_invalid"]));
  const trap = new Proxy({}, { ownKeys() { throw new Error("trap"); }, getOwnPropertyDescriptor() { throw new Error("trap"); } });
  const opts = { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {} };
  const quiet = (f) => { try { return f(); } catch (e) { return { blockers: [`THREW ${e.message}`] }; } };
  check("V7 throwing getters and Proxies in the options or the report are refused, never thrown",
    eq(quiet(() => V.qualificationGate(A.signed, { get policy() { throw new Error("x"); } })).blockers, ["gate_policy_invalid"]) && eq(quiet(() => gateOf(A.signed, { policy: trap })).blockers, ["gate_policy_invalid"]) &&
    eq(quiet(() => gateOf(A.signed, { trusted_keys: trap })).blockers, ["signature_key_untrusted"]) && eq(quiet(() => gateOf(A.signed, { revocations: trap })).blockers, ["revocations_invalid"]) &&
    eq(quiet(() => V.qualificationGate(trap, opts)).blockers, ["report_invalid"]) && eq(quiet(() => V.qualificationGate(A.signed, null)).blockers, ["gate_policy_unset"]));
  check("V7 promote refuses a model without a version id", ["", undefined, 7, "no version"].every((version_id) => eq(V.promote({ ...A.model, version_id }, A.signed, opts).blockers, ["model_invalid"])));
  check("V7 the version id pattern mirrors worker/lib/model-validation.js", fs.readFileSync(path.join(root, "worker/lib/model-validation.js"), "utf8").includes(V.VERSION_ID.source));
}

/* ================= contract, isolation, docs ================= */
{
  const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/model-validation.v1.json"), "utf8"));
  const e = contract.enums;
  check("contract: version and schema names match the modules", contract.contract_version === M.MODEL_VALIDATION_CONTRACT_VERSION && contract.schemas.report === V.REPORT_SCHEMA && contract.schemas.methodology === M.METHODOLOGY_SCHEMA && contract.schemas.leakage === L.LEAKAGE_SCHEMA && contract.schemas.drift === D.DRIFT_SCHEMA && contract.schemas.gate === V.GATE_SCHEMA && contract.schemas.recommendation === V.RECOMMENDATION_SCHEMA && contract.schemas.signing_context === V.SIGNING_CONTEXT);
  check("contract: enums equal the module constants", eq(e.dataset_roles, M.DATASET_ROLES) && eq(e.rights_status, M.RIGHTS_STATUS) && eq(e.calibration_status, M.CALIBRATION_STATUS) && eq(e.evidence_kinds, V.EVIDENCE_KINDS) && eq(e.evidence_status, V.EVIDENCE_STATUS) && eq(e.independence_levels, V.INDEPENDENCE_LEVELS) && eq(e.review_outcomes, V.REVIEW_OUTCOMES) && eq(e.admission_decisions, V.ADMISSION_DECISIONS) && eq(e.lifecycle, V.LIFECYCLE) && eq(e.allowed_edges, V.ALLOWED_EDGES) && eq(e.leakage_codes, L.LEAKAGE_CODES) && eq(e.indicator_status, D.INDICATOR_STATUS) && eq(e.gate_blockers, V.BLOCKERS) && eq(e.promotion_blockers, V.PROMOTION_BLOCKERS) && eq(e.store_reasons, M.STORE_REASONS));
  check("contract: evidence_sources and the provisional policy match", eq(contract.evidence_sources, V.EVIDENCE_SOURCES) && eq(contract.provisional_gate_policy, V.PROVISIONAL_GATE_POLICY));
  check("contract: report required fields are exactly the built report's keys", eq([...contract.records.report.required].sort(), Object.keys(A.report).sort()));
  check("contract: gate and recommendation required fields match outputs", eq([...contract.records.gate_result.required].sort(), Object.keys(A.gate).sort()) && eq([...contract.records.recommendation.required].sort(), Object.keys(A.rec).sort()));
  check("contract: methodology required fields match a created record", eq([...contract.records.methodology_version.required].sort(), Object.keys(A.methodology).sort()));

  const dir = path.join(root, "tools/intel/finance");
  const all = fs.readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => ({ path: `tools/intel/finance/${f}`, source: fs.readFileSync(path.join(dir, f), "utf8") }));
  // The folder also holds the INT-046 and INT-047 modules, which have their own suites and may read files.
  // A module that names no issue, or INT-048, is judged here, so a new one cannot slip past.
  const files = all.filter((f) => !/\((?:INT-046|INT-047), DeFiScoring\/website#111[45]\)/.test(f.source.split("\n", 1)[0]));
  check("isolation: tools/intel/finance imports nothing outside tools/intel (importViolations)", all.length > 4 && eq(importViolations(all), []), importViolations(all));
  check("isolation: the INT-048 modules are the four this suite tests", eq(files.map((f) => path.basename(f.path)).sort(), ["drift.js", "leakage.js", "methodology.js", "validation-report.js"]), files.map((f) => f.path));
  const specs = files.flatMap((f) => [...f.source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]));
  check("isolation: only node:crypto and sibling modules are imported", specs.every((s) => s === "node:crypto" || /^\.\/[a-z-]+\.js$/.test(s)), specs);
  check("isolation: no network, no clock, no randomness, no filesystem in the modules", files.every((f) => !/\bfetch\s*\(|WebSocket|\bconnect\s*\(|Date\.now\s*\(|new Date\(\)|Math\.random|randomBytes|node:fs|process\.env/.test(f.source)));
  check("modules carry the INT-048 header and the internal-only line", files.every((f) => f.source.includes("INT-048") && f.source.includes("DeFiScoring/website#1116") && f.source.includes("Internal engineering-intelligence pipeline only; never customer-facing")));
  check("nothing in worker/ imports the finance modules", !fs.readdirSync(path.join(root, "worker/lib")).filter((f) => f.endsWith(".js")).some((f) => /tools\/intel\/finance/.test(fs.readFileSync(path.join(root, "worker/lib", f), "utf8"))));

  const doc = fs.readFileSync(path.join(root, "docs/intel/model-validation.md"), "utf8");
  check("docs: no github.com links and no 'real-time' wording", !/github\.com/i.test(doc) && !/real[- ]time/i.test(doc));
  check("docs name every gate blocker and promotion blocker", [...V.BLOCKERS, ...V.PROMOTION_BLOCKERS].every((b) => doc.includes("`" + b + "`")), [...V.BLOCKERS, ...V.PROMOTION_BLOCKERS].filter((b) => !doc.includes("`" + b + "`")));
  check("docs name every leakage code and dataset role", [...Object.keys(L.LEAKAGE_CODES), ...M.DATASET_ROLES].every((c) => doc.includes("`" + c + "`")), Object.keys(L.LEAKAGE_CODES).filter((c) => !doc.includes("`" + c + "`")));
  check("docs name the module behind each finance evidence kind and say that no payload type exists for the signature", Object.values(V.EVIDENCE_SOURCES).every((x) => doc.includes(x.split("/").pop().split(" ")[1])) && /no payload type/.test(doc) && !/provisional until/i.test(doc));
  check("docs map to the registry and change control (#185) and say nothing is promoted", doc.includes("#185") && doc.includes("model-registry") && doc.includes("model-validation") && /no side effects/i.test(doc));
  check("docs describe the gate trust model (caller-supplied, hash-pinned policy; rebuild from inputs)", /## Trust model/.test(doc) && doc.includes("policy_hash") && doc.includes("PINNED_POLICY_HASHES") && /rebuilds the report/.test(doc));
  check("drift docs and code agree on bin fields (ref_count, cur_count)", doc.includes("`ref_count`") && !/ref_share|cur_share/.test(fs.readFileSync(path.join(root, "tools/intel/finance/drift.js"), "utf8")) && eq(Object.keys(D.psi([1, 2], [1, 2]).bins[0]).sort(), ["cur_count", "ref_count", "term", "upper"]));
  check("fixture is labelled synthetic and claims no real model is qualified", /SYNTHETIC/.test(fixture.$comment) && /nothing here is qualified/i.test(fixture.$comment) && Object.values(fixture.candidates).every((c) => /^SYNTHETIC/.test(c.label) && c.model.synthetic === true));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-model-validation checks passed`);
process.exit(nfail ? 1 : 0);
