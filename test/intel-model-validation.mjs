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
const TRUSTED = { "release-key-1": { public_key: rawPub } };
const other = generateKeyPairSync("ed25519");
function signReport(report, { key = privateKey, key_id = "release-key-1", signer_role = "release_signer" } = {}) {
  const sig = edSign(null, V.releaseSigningPayload(report), key).toString("base64");
  return V.attachReleaseSignature(report, { algorithm: "ed25519", key_id, signer_role, signed_at: NOW, signature: sig });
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
  const rec = V.promote(model, signed, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED });
  return { methodology, leakage, drift, report, signed, gate, model, rec };
}
const A = pipeline(fixture.candidates.A);
const B = pipeline(fixture.candidates.B);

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
  check("finance evidence kinds are provisional until #1114, #1115, #1111; signature until #1086", V.PROVISIONAL_UNTIL.invariant_suite.endsWith("#1114") && V.PROVISIONAL_UNTIL.stress_benchmark.endsWith("#1115") && V.PROVISIONAL_UNTIL.reference_comparison.endsWith("#1111") && V.PROVISIONAL_UNTIL.release_signature.endsWith("#1086"));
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
  check("leakage: short answers below min_answer_chars only match by exact passage hash", akShort.clean);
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
  check("report: evidence order in the input does not change the hash", V.buildValidationReport({ methodology: A.methodology, evidence: [...fixture.candidates.A.evidence].reverse(), leakage: A.leakage, drift: A.drift, admission: fixture.candidates.A.admission, claims: fixture.candidates.A.claims, now: NOW, synthetic: true }).report_hash === A.report.report_hash);
  check("report: `now` is the only time source and changes the hash", V.buildValidationReport({ methodology: A.methodology, evidence: fixture.candidates.A.evidence, leakage: A.leakage, drift: A.drift, admission: fixture.candidates.A.admission, claims: fixture.candidates.A.claims, now: "2026-12-20T00:00:00Z", synthetic: true }).report_hash !== A.report.report_hash);
  check("report: now is required (no clock read)", (() => { try { V.buildValidationReport({ methodology: A.methodology }); return false; } catch (e) { return e instanceof TypeError; } })());
  check("report: verifyReport passes intact, fails a mutated report", eq(V.verifyReport(A.report), []) && eq(V.verifyReport({ ...A.report, synthetic: false }), ["report_hash_mismatch"]) && eq(V.verifyReport({ x: 1 }), ["report_invalid"]));
  check("report: the release signature is outside report_hash", A.signed.report_hash === A.report.report_hash && eq(V.verifyReport(A.signed), []));
  check("report: finance evidence carries provisional_until; synthetic flagged in limitations", A.report.evidence.every((e) => e.provisional_until) && A.report.synthetic === true && A.report.limitations.some((l) => l.startsWith("Synthetic fixture")));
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
function variant({ methodology = C.methodology, evidence = C.evidence, leakage, drift, admission = C.admission, claims = C.claims, sign = true, signOpts, gate = {} } = {}) {
  const m = M.createMethodologyVersion(methodology);
  const lk = leakage === undefined ? L.detectLeakage({ datasets: m.datasets.map((d) => ({ ...d, records: C.records[d.name] || [] })), embargo_seconds: C.embargo_seconds, answer_keys: C.answer_keys, corpora: C.corpora }) : leakage;
  const dr = drift === undefined ? D.driftScan(C.drift) : drift;
  let r = V.buildValidationReport({ methodology: m, evidence, leakage: lk, drift: dr, admission, claims, now: NOW, synthetic: true });
  if (sign) r = signReport(r, signOpts);
  return V.qualificationGate(r, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED, revocations: {}, ...gate });
}
const only = (g, expect) => { const ok = eq(g.blockers, expect); if (!ok) console.log("      got", JSON.stringify(g.blockers)); return ok; };
const evWith = (kind, patch) => C.evidence.map((e) => (e.kind === kind ? { ...e, ...patch } : e));
{
  check("baseline variant passes", only(variant(), []));
  check("gate: policy unset → gate_policy_unset", only(variant({ gate: { policy: undefined } }), ["gate_policy_unset"]));
  check("gate: policy invalid → gate_policy_invalid", only(variant({ gate: { policy: { ...V.PROVISIONAL_GATE_POLICY, required_independence: "friend" } } }), ["gate_policy_invalid"]));
  check("gate: leakage present → leakage_detected", only(variant({ leakage: L.detectLeakage({ datasets: [TRAIN, { ...HOLD, content_hash: TRAIN.content_hash, records: [] }], embargo_seconds: 0 }) }), ["leakage_detected:dataset_duplicate"]));
  check("gate: leakage not assessed → leakage_not_assessed", only(variant({ leakage: null }), ["leakage_not_assessed"]));
  check("gate: tampered leakage scan → leakage_record_tampered", (() => { const lk = L.detectLeakage({ datasets: [TRAIN, { ...HOLD, content_hash: TRAIN.content_hash }], embargo_seconds: 0 }); return only(variant({ leakage: { ...lk, clean: true, findings: [] } }), ["leakage_record_tampered"]); })());
  check("gate: drift not assessed → drift_not_assessed", only(variant({ drift: null }), ["drift_not_assessed"]));
  check("gate: drift breached → drift_breached", only(variant({ drift: D.driftScan({ ...C.drift, thresholds: { psi: { max: 0, source: "synthetic zero limit" }, ks: D.PENDING } }) }), ["drift_breached:feature:utilisation:psi", "drift_breached:score:psi"]));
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
  check("gate: claim citing only proposed or unknown evidence → claim_without_measured_evidence", only(variant({ claims: [{ text: "Stress results are within bounds.", evidence_refs: ["nope"] }] }), ["claim_without_measured_evidence"]) && only(variant({ claims: [{ text: "No refs." }] }), ["claim_without_measured_evidence"]));
  check("gate: limitations missing (methodology invalid) → methodology_invalid + limitations_missing", (() => {
    const m = M.createMethodologyVersion(C.methodology);
    const broken = { ...m, limitations: [] };
    const r = signReport(V.buildValidationReport({ methodology: broken, evidence: C.evidence, leakage: A.leakage, drift: A.drift, admission: C.admission, claims: C.claims, now: NOW, synthetic: true }));
    return only(V.qualificationGate(r, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED }), ["limitations_missing", "methodology_invalid:limitations_missing"]);
  })());
  check("gate: methodology mutated after hashing → methodology_invalid:content_hash_mismatch", (() => {
    const m = { ...M.createMethodologyVersion(C.methodology), author_role: "someone_else" };
    const r = signReport(V.buildValidationReport({ methodology: m, evidence: C.evidence, leakage: A.leakage, drift: A.drift, admission: C.admission, claims: C.claims, now: NOW, synthetic: true }));
    return only(V.qualificationGate(r, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED }), ["methodology_invalid:content_hash_mismatch"]);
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
  check("gate: signer is the author → signer_is_author", only(variant({ signOpts: { signer_role: "model_author" } }), ["signer_is_author"]));
  check("gate: signature over a different report hash → signature_invalid", (() => {
    const r = { ...A.report, release_signature: A.signed.release_signature, generated_at: "2026-12-20T00:00:00Z" };
    const rebuilt = V.buildValidationReport({ methodology: A.methodology, evidence: C.evidence, leakage: A.leakage, drift: A.drift, admission: C.admission, claims: C.claims, now: "2026-12-20T00:00:00Z", synthetic: true });
    return r && only(V.qualificationGate(V.attachReleaseSignature(rebuilt, A.signed.release_signature), { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED }), ["signature_invalid"]);
  })());
  check("gate: malformed signature → signature_invalid", only(V.qualificationGate(V.attachReleaseSignature(A.report, { algorithm: "rsa", key_id: "k", signature: "x" }), { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED }), ["signature_invalid"]));
  check("gate: tampered report → report_hash_mismatch (nothing else trusted)", only(V.qualificationGate({ ...A.signed, evidence: [] }, { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED }), ["report_hash_mismatch"]));
  check("gate: not a report → report_invalid", only(V.qualificationGate(null, { policy: V.PROVISIONAL_GATE_POLICY }), ["report_invalid"]));
  check("gate: trusted_keys lookup ignores inherited properties", only(variant({ signOpts: { key_id: "toString" } }), ["signature_key_untrusted"]));
}

/* ================= promote ================= */
{
  const opts = { policy: V.PROVISIONAL_GATE_POLICY, trusted_keys: TRUSTED };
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

/* ================= contract, isolation, docs ================= */
{
  const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/model-validation.v1.json"), "utf8"));
  const e = contract.enums;
  check("contract: version and schema names match the modules", contract.contract_version === M.MODEL_VALIDATION_CONTRACT_VERSION && contract.schemas.report === V.REPORT_SCHEMA && contract.schemas.methodology === M.METHODOLOGY_SCHEMA && contract.schemas.leakage === L.LEAKAGE_SCHEMA && contract.schemas.drift === D.DRIFT_SCHEMA && contract.schemas.gate === V.GATE_SCHEMA && contract.schemas.recommendation === V.RECOMMENDATION_SCHEMA && contract.schemas.signing_context === V.SIGNING_CONTEXT);
  check("contract: enums equal the module constants", eq(e.dataset_roles, M.DATASET_ROLES) && eq(e.rights_status, M.RIGHTS_STATUS) && eq(e.calibration_status, M.CALIBRATION_STATUS) && eq(e.evidence_kinds, V.EVIDENCE_KINDS) && eq(e.evidence_status, V.EVIDENCE_STATUS) && eq(e.independence_levels, V.INDEPENDENCE_LEVELS) && eq(e.review_outcomes, V.REVIEW_OUTCOMES) && eq(e.admission_decisions, V.ADMISSION_DECISIONS) && eq(e.lifecycle, V.LIFECYCLE) && eq(e.allowed_edges, V.ALLOWED_EDGES) && eq(e.leakage_codes, L.LEAKAGE_CODES) && eq(e.indicator_status, D.INDICATOR_STATUS) && eq(e.gate_blockers, V.BLOCKERS) && eq(e.promotion_blockers, V.PROMOTION_BLOCKERS) && eq(e.store_reasons, M.STORE_REASONS));
  check("contract: provisional_until and the provisional policy match", eq(contract.provisional_until, V.PROVISIONAL_UNTIL) && eq(contract.provisional_gate_policy, V.PROVISIONAL_GATE_POLICY));
  check("contract: report required fields are exactly the built report's keys", eq([...contract.records.report.required].sort(), Object.keys(A.report).sort()));
  check("contract: gate and recommendation required fields match outputs", eq([...contract.records.gate_result.required].sort(), Object.keys(A.gate).sort()) && eq([...contract.records.recommendation.required].sort(), Object.keys(A.rec).sort()));
  check("contract: methodology required fields match a created record", eq([...contract.records.methodology_version.required].sort(), Object.keys(A.methodology).sort()));

  const dir = path.join(root, "tools/intel/finance");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => ({ path: `tools/intel/finance/${f}`, source: fs.readFileSync(path.join(dir, f), "utf8") }));
  check("isolation: tools/intel/finance imports nothing outside tools/intel (importViolations)", files.length === 4 && eq(importViolations(files), []), importViolations(files));
  const specs = files.flatMap((f) => [...f.source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]));
  check("isolation: only node:crypto and sibling modules are imported", specs.every((s) => s === "node:crypto" || /^\.\/[a-z-]+\.js$/.test(s)), specs);
  check("isolation: no network, no clock, no randomness, no filesystem in the modules", files.every((f) => !/\bfetch\s*\(|WebSocket|\bconnect\s*\(|Date\.now\s*\(|new Date\(\)|Math\.random|randomBytes|node:fs|process\.env/.test(f.source)));
  check("modules carry the INT-048 header and the internal-only line", files.every((f) => f.source.includes("INT-048") && f.source.includes("DeFiScoring/website#1116") && f.source.includes("Internal engineering-intelligence pipeline only; never customer-facing")));
  check("nothing in worker/ imports the finance modules", !fs.readdirSync(path.join(root, "worker/lib")).filter((f) => f.endsWith(".js")).some((f) => /tools\/intel\/finance/.test(fs.readFileSync(path.join(root, "worker/lib", f), "utf8"))));

  const doc = fs.readFileSync(path.join(root, "docs/intel/model-validation.md"), "utf8");
  check("docs: no github.com links and no 'real-time' wording", !/github\.com/i.test(doc) && !/real[- ]time/i.test(doc));
  check("docs name every gate blocker and promotion blocker", [...V.BLOCKERS, ...V.PROMOTION_BLOCKERS].every((b) => doc.includes("`" + b + "`")), [...V.BLOCKERS, ...V.PROMOTION_BLOCKERS].filter((b) => !doc.includes("`" + b + "`")));
  check("docs name every leakage code and dataset role", [...Object.keys(L.LEAKAGE_CODES), ...M.DATASET_ROLES].every((c) => doc.includes("`" + c + "`")), Object.keys(L.LEAKAGE_CODES).filter((c) => !doc.includes("`" + c + "`")));
  check("docs mark the interfaces provisional until #1111, #1114, #1115 and #1086", ["#1111", "#1114", "#1115", "#1086"].every((n) => doc.includes(n)) && /provisional/i.test(doc));
  check("docs map to the registry and change control (#185) and say nothing is promoted", doc.includes("#185") && doc.includes("model-registry") && doc.includes("model-validation") && /no side effects/i.test(doc));
  check("fixture is labelled synthetic and claims no real model is qualified", /SYNTHETIC/.test(fixture.$comment) && /nothing here is qualified/i.test(fixture.$comment) && Object.values(fixture.candidates).every((c) => /^SYNTHETIC/.test(c.label) && c.model.synthetic === true));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-model-validation checks passed`);
process.exit(nfail ? 1 : 0);
