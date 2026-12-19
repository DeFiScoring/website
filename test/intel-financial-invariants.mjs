/* Financial invariants and property-based testing (INT-046, DeFiScoring/website#1114).
 *
 * Internal engineering-intelligence pipeline only. Wires the generic harness in
 * tools/intel/finance/ to the REAL worker/lib/position-math.js,
 * worker/lib/loan-health.js and worker/lib/decimal.js (injected as the system
 * under test), then tests the harness itself and runs a mutation check.
 *
 *   node --import ./test/lib/net-guard.mjs test/intel-financial-invariants.mjs
 *   ... --properties-only   only the properties and the register (what each mutant run executes)
 *   ... --no-mutants        skip the mutation check
 *   TEST_SEED=<uint32>      another seed (default 1114)
 *
 * Offline, synthetic inputs only. Worker code is never edited: mutants are
 * applied to a temporary copy.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { positionMeasures } from "../worker/lib/position-math.js";
import { scopeHealth } from "../worker/lib/loan-health.js";
import * as decimal from "../worker/lib/decimal.js";
import { seeded } from "../tools/intel/finance/prng.js";
import { checkProperty, replayRegister, validateRegister } from "../tools/intel/finance/property.js";
import { INVARIANTS, DIVERGENCES, defaultReference, propertyFor, examplesFor, validateCatalogue, validateSut } from "../tools/intel/finance/invariants.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROPS_ONLY = process.argv.includes("--properties-only");
const NO_MUTANTS = process.argv.includes("--no-mutants");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)));
}
const info = (s) => console.log(`INFO  ${s}`);
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));

const { seed, reproduce } = seeded("intel-financial-invariants", 1114);
const RUNS = 200;
const sut = Object.freeze({ positionMeasures, scopeHealth, decimal });
const REGISTER = "tools/intel/finance/counterexamples.v1.json";
const register = readJson(REGISTER);

/* Synthetic fixture source (FIXTURE_INTERFACE), provisional until DeFiScoring/website#1113. */
const leg = (id, side, amount, price = "1", extra = {}) => ({ id, side, amount, price, price_status: "observed", ...(side === "collateral" ? { lt_bps: 8000 } : {}), ...extra });
const lhPos = (claim_id, account_id, side, value_usd, extra = {}) => ({ claim_id, account_id, protocol: "lend-x", scope: "account", side, asset_id: side === "debt" ? "ast_usdc" : "ast_eth", value_usd, ...(side === "debt" ? {} : { threshold: "0.80" }), ...extra });
const syntheticFixtures = Object.freeze({
  id: "synthetic-lending-fixtures/1", synthetic: true, provisional_until: ["DeFiScoring/website#1113"],
  legs: () => [
    { legs: [leg("weth", "collateral", "12500"), leg("usdc", "debt", "8000")] },                // HF 1.25 (#791 table)
    { legs: [leg("c", "collateral", "10000"), leg("d", "debt", "8000")] },                        // exactly at
    { legs: [leg("c", "collateral", "10000"), leg("d", "debt", "8000.0001")] },                   // just below, displays 1.00
    { legs: [leg("c", "collateral", "10000.0002"), leg("d", "debt", "8000")] },                   // just above, displays 1.00
    { legs: [leg("c", "collateral", "1243.749999995"), leg("d", "debt", "1000")] },               // DIV-001
    { legs: [leg("c", "collateral", "1" + "0".repeat(30), "100000000"), leg("d", "debt", "1")] }, // huge
    { legs: [leg("c", "collateral", "0.000000000000000001", "0.00000001"), leg("d", "debt", "0.00000001")] }, // dust, scale 18
    { legs: [leg("c", "collateral", "5"), leg("x", "collateral", "5", "1", { collateral_enabled: false })] },  // zero debt
  ],
  positions: () => [
    { positions: [lhPos("a-c", "acct_A", "collateral", "12500"), lhPos("a-d", "acct_A", "debt", "8000"), lhPos("b-c", "acct_B", "collateral", "2000"), lhPos("b-d", "acct_B", "debt", "2000")] },
    { positions: [lhPos("e-c", "acct_E", "collateral", "1000"), lhPos("e-d", "acct_E", "debt", "800")] },
    { positions: [lhPos("f-c", "acct_F", "collateral", "2.000000000000000001", { threshold: "1" }), lhPos("f-d", "acct_F", "debt", "2")] }, // DIV-002
  ],
});

/* Realistic mutants of the real modules (applied only to a temporary copy). */
const PM_FILE = "worker/lib/position-math.js", LH_FILE = "worker/lib/loan-health.js", DEC_FILE = "worker/lib/decimal.js";
const MUTANTS = [
  { id: "FM01", area: "Liquidation boundary", file: LH_FILE, before: "state = h < S ? 'breached'", after: "state = h <= S ? 'breached'" },
  { id: "FM02", area: "Liquidation boundary", file: PM_FILE, before: 'out.relation = c < 0 ? "below"', after: 'out.relation = c <= 0 ? "below"' },
  { id: "FM03", area: "Conservation", file: PM_FILE, before: 'const debt = sum(per_leg.filter((l) => l.side === "debt").map((l) => l.value));', after: 'const debt = sum(per_leg.filter((l) => l.side === "debt").map((l) => l.value).slice(1));' },
  { id: "FM04", area: "Conservation", file: PM_FILE, before: 'const eligible = l.side === "collateral" && l.collateral_enabled !== false;', after: 'const eligible = l.side === "collateral";' },
  { id: "FM05", area: "Shock", file: PM_FILE, before: 'const shock = l.side === "collateral" ? cShock : dShock;', after: 'const shock = l.side === "collateral" ? dShock : cShock;' },
  { id: "FM06", area: "Shock", file: LH_FILE, before: "const shocked = mul(v, S + sh);", after: "const shocked = mul(v, S - sh);" },
  { id: "FM07", area: "Scope netting", file: LH_FILE, before: "p.scope === 'market' ? `market:${p.market}` : 'account'", after: "'account'" },
  { id: "FM08", area: "Scope netting", file: LH_FILE, before: "[p.protocol, p.account_id, p.scope", after: "[p.protocol, p.scope" },
  { id: "FM09", area: "Bounds", file: PM_FILE, before: 'div(String(lt), "10000", 4)', after: 'div(String(lt), "1000", 4)' },
  { id: "FM10", area: "Rounding direction", file: LH_FILE, before: "const mul = (a, b) => (a * b) / S;", after: "const mul = (a, b) => (a * b + S - 1n) / S;" },
  { id: "FM11", area: "Display rounding", file: LH_FILE, before: "a = (a + unit / 2n) / unit;", after: "a = a / unit;" },
  { id: "FM12", area: "Protocol rounding", file: PM_FILE, before: "return (a * WAD + b / 2n) / b;", after: "return (a * WAD) / b;" },
  { id: "FM13", area: "Permutation", file: PM_FILE, before: "const avgLt = cBase === 0n ? 0n : wBase / cBase;", after: "const avgLt = cBase === 0n ? 0n : BigInt(per_leg.find((l) => l.eligible).lt_bps);" },
  { id: "FM14", area: "Scaling", file: PM_FILE, before: "const value = mul(mul(l.amount, l.price), shock);", after: "const value = mul(mul(l.amount, round(l.price, 6)), shock);" },
  { id: "FM15", area: "Applicability", file: PM_FILE, before: 'if (l.price_status === "stale") return', after: 'if (l.price_status === "stale-x") return' },
  { id: "FM16", area: "Applicability", file: LH_FILE, before: "if (missingCol || missingDebt) state = 'unknown';", after: "if (missingCol) state = 'unknown';" },
  { id: "FM17", area: "Decimal rounding", file: DEC_FILE, before: "if (twice > den || (twice === den && (q % 2n !== 0n)))", after: "if (twice >= den)" },
];

// ================================================================ properties
const reports = [];
for (const spec of INVARIANTS) {
  const args = propertyFor(spec, { sut, reference: defaultReference, seed, runs: RUNS, examples: examplesFor(spec, syntheticFixtures) });
  const r = checkProperty(args);
  reports.push({ spec, r });
  check(`${spec.area}: ${spec.id} ${spec.statement}`, r.ok, r.failure === "counterexample" ? { reproduce: reproduce(), counterexample: r.counterexample } : { failure: r.failure, discard_ratio: r.discard_ratio, passed: r.passed, cases: r.cases, reasons: r.discard_reasons });
  const divs = Object.entries(r.known_divergences).map(([k, n]) => `${k}×${n}`).join(", ");
  info(`${spec.id}: ${r.passed} passed (${r.examples_checked} fixture examples), ${r.discarded} discarded (${(r.discard_ratio * 100).toFixed(1)}%), seed ${seed}${divs ? `, known divergences ${divs}` : ""}`);
  const undeclared = Object.keys(r.known_divergences).filter((d) => !spec.known_divergences.includes(d));
  check(`${spec.area}: ${spec.id} reports only its declared divergences`, undeclared.length === 0, undeclared.map((d) => r.divergence_samples[d]));
}

// ================================================================ counterexample register
{
  check("Applicability: register is well formed", validateRegister(register).length === 0, validateRegister(register));
  const props = Object.fromEntries(INVARIANTS.map((s) => [s.id, propertyFor(s, { sut, seed, runs: 1 })]).map(([id, a]) => [id, { prop: a.prop }]));
  for (const row of replayRegister(register, props)) {
    const spec = INVARIANTS.find((s) => s.id === row.property);
    check(`${spec?.area ?? "Applicability"}: register ${row.id} (${row.property}, ${row.status}) replays as recorded`, row.ok, row);
  }
}

if (!PROPS_ONLY) await fullSuite();

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-financial-invariants checks passed`);
process.exit(nfail ? 1 : 0);

// ================================================================ harness, contract, adversarial, mutation
async function fullSuite() {
  const prng = await import("../tools/intel/finance/prng.js");
  const P = await import("../tools/intel/finance/property.js");
  const I = await import("../tools/intel/finance/invariants.js");
  const M = await import("../tools/intel/finance/mutants.js");
  const original = await import("./lib/seed.mjs");
  const { importViolations } = await import("../tools/intel/isolation.mjs");
  const { G } = prng;

  // ---- seeded PRNG: vendored copy matches test/lib/seed.mjs ----
  {
    const a = prng.mulberry32(42), b = original.mulberry32(42);
    check("harness: vendored mulberry32 matches test/lib/seed.mjs stream for stream (1000 draws)", Array.from({ length: 1000 }).every(() => a() === b()));
    check("harness: parseSeed matches the original on valid and invalid input", ["", null, "7", "0x10", "4294967295"].every((v) => prng.parseSeed(v) === original.parseSeed(v))
      && ["-1", "1.5", "abc", "4294967296"].every((v) => { let x, y; try { prng.parseSeed(v); } catch { x = 1; } try { original.parseSeed(v); } catch { y = 1; } return x && y; }));
    const s = prng.seeded("intel-financial-invariants", 5, { TEST_SEED: "9" });
    check("harness: seeded() honours TEST_SEED and names the replay command", s.seed === 9 && s.overridden && s.reproduce() === "TEST_SEED=9 node test/intel-financial-invariants.mjs");
    check("harness: case seeds differ by index and are stable", prng.caseSeed(1, 0) !== prng.caseSeed(1, 1) && prng.caseSeed(1114, 7) === prng.caseSeed(1114, 7));
  }
  // ---- generators: determinism and boundary over-sampling ----
  {
    const g = G.record({ a: G.int(0, 100), b: G.decimal({ maxScale: 18 }), c: G.bigint(0n, 10n ** 30n), d: G.array(G.pick(["x", "y"]), { min: 0, max: 3 }) });
    const draw = (s) => Array.from({ length: 50 }, ((r) => () => g(r))(prng.mulberry32(s)));
    check("harness: generators are deterministic for a seed", JSON.stringify(draw(3), (_, v) => (typeof v === "bigint" ? v.toString() : v)) === JSON.stringify(draw(3), (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    const rnd = prng.mulberry32(11), ints = Array.from({ length: 2000 }, () => G.int(0, 10_000, { edges: [8000] })(rnd));
    check("harness: int() emits 0, 1, max and a given threshold", [0, 1, 10_000, 9999, 8000].every((v) => ints.includes(v)));
    const decs = Array.from({ length: 2000 }, () => G.decimal({ maxInt: 3, maxScale: 18 })(rnd));
    check("harness: decimal() emits 0, 1, the max, one step at scale 0 and 18, and scales 0..18", decs.includes("0") && decs.includes("1") && decs.includes("999.999999999999999999") && decs.includes("0.000000000000000001")
      && new Set(decs.map((d) => (d.split(".")[1] ?? "").length)).size === 19 && decs.every((d) => decimal.isDecimal(d)));
    const pos = Array.from({ length: 500 }, () => G.decimal({ positive: true })(rnd));
    check("harness: decimal({ positive }) never emits zero", pos.every((d) => !/^0(\.0*)?$/.test(d)));
    const big = Array.from({ length: 500 }, () => G.bigint(0n, 10n ** 30n)(rnd));
    check("harness: bigint() stays in range and emits both ends", big.every((v) => v >= 0n && v <= 10n ** 30n) && big.includes(0n) && big.includes(10n ** 30n));
    const arr = Array.from({ length: 300 }, () => G.array(G.constant(1), { min: 1, max: 4 })(rnd).length);
    check("harness: array() lengths stay in [min, max] and hit both", arr.every((n) => n >= 1 && n <= 4) && arr.includes(1) && arr.includes(4));
    let threw = 0; for (const f of [() => G.int(2, 1), () => G.decimal({ minScale: 3, maxScale: 2 }), () => G.pick([])]) { try { f(); } catch { threw++; } }
    check("harness: generators refuse bad ranges", threw === 3);
  }
  // ---- checkProperty: pass, replay, shrink, discards ----
  {
    const gen = G.record({ n: G.int(0, 1000), s: G.decimal({ maxInt: 4, maxScale: 6 }) });
    const ok = P.checkProperty({ name: "always", gen, prop: () => true, seed: 1, runs: 300 });
    check("harness: a true property passes exactly `runs` cases", ok.ok && ok.passed === 300 && ok.cases === 300 && ok.discarded === 0);
    const bad = P.checkProperty({ name: "n<500", gen, prop: (x) => x.n < 500, seed: 1, runs: 300 });
    const cx = bad.counterexample;
    check("harness: a false property yields a counterexample record with seed and case index", !bad.ok && bad.failure === "counterexample" && cx.seed === 1 && Number.isInteger(cx.case_index) && cx.source === "random" && cx.property === "n<500");
    check("harness: the counterexample replays from (seed, case_index) alone", JSON.stringify(P.replay({ gen, seed: 1, case_index: cx.case_index })) === JSON.stringify(cx.input));
    check("harness: shrinking reaches the boundary minimum (n = 500, s = 0)", cx.shrunk.n === 500 && cx.shrunk.s === "0" && cx.shrink_steps > 0, cx);
    const again = P.checkProperty({ name: "n<500", gen, prop: (x) => x.n < 500, seed: 1, runs: 300 });
    check("harness: the same seed reproduces the same counterexample", JSON.stringify(again.counterexample) === JSON.stringify(cx));
    const decShrink = P.shrinkInput("123.456", { prop: (s) => decimal.cmp(s, "100") < 0 });
    check("harness: decimal strings shrink toward a small boundary value", decShrink.value === "100", decShrink);
    const big = P.shrinkInput(10n ** 20n, { prop: (v) => v < 1000n });
    check("harness: BigInts shrink to the boundary", big.value === 1000n, big);
    const cond = P.checkProperty({ name: "even", gen, assume: (x) => x.n % 2 === 0, prop: (x) => x.n % 2 === 0, seed: 2, runs: 200 });
    check("harness: discarded cases are counted and replaced (conditional invariant)", cond.ok && cond.passed === 200 && cond.discarded > 0 && cond.cases === cond.passed + cond.discarded && cond.discard_reasons.assume === cond.discarded);
    const rare = P.checkProperty({ name: "rare", gen, assume: (x) => x.n === 7, prop: () => true, seed: 2, runs: 50 });
    check("harness: a property that is almost never applicable FAILS (too many discards), not passes", !rare.ok && rare.failure === "too_many_discards" && rare.discard_ratio > 0.5);
    const inner = P.checkProperty({ name: "inner", gen, prop: (x) => (x.n > 900 ? { discard: true, reason: "n>900" } : true), seed: 3, runs: 100 });
    check("harness: a property can discard after running the SUT, with its own reason", inner.ok && inner.discard_reasons["n>900"] === inner.discarded && inner.discarded > 0);
    const capped = P.checkProperty({ name: "cap", gen, assume: (x) => x.n % 3 === 0, prop: () => true, seed: 4, runs: 100, maxDiscardRatio: 0.9, maxCases: 120 });
    check("harness: too few applicable cases within maxCases fails", !capped.ok && capped.failure === "too_few_cases");
    const thrown = P.checkProperty({ name: "throws", gen, prop: (x) => { if (x.n > 10) throw new Error("boom"); return true; }, seed: 5, runs: 50 });
    check("harness: a throwing property is a failure with the error text", !thrown.ok && /boom/.test(thrown.counterexample.error) && thrown.counterexample.shrunk.n === 11);
    const div = P.checkProperty({ name: "div", gen, prop: (x) => (x.n === 0 ? { ok: true, known_divergence: "DIV-X" } : true), seed: 6, runs: 300 });
    check("harness: known divergences are counted and sampled, never silent", div.ok && div.known_divergences["DIV-X"] > 0 && div.divergence_samples["DIV-X"].input.n === 0);
    const ex = P.checkProperty({ name: "ex", gen, prop: (x) => x.n !== -1, examples: [{ n: -1, s: "0" }], seed: 7, runs: 10 });
    check("harness: explicit examples run first and are labelled", !ex.ok && ex.counterexample.source === "example" && ex.counterexample.case_index === 0);
    const enc = P.encode({ a: 10n ** 40n, b: [1n, "x"] });
    const back = P.decode(JSON.parse(JSON.stringify(enc)));
    check("harness: BigInt inputs survive JSON round trip", back.a === 10n ** 40n && back.b[0] === 1n && back.b[1] === "x");
    let bad2 = 0; for (const a of [{}, { name: "x", gen, prop: () => true, seed: -1 }, { name: "x", gen: 1, prop: () => true, seed: 1 }]) { try { P.checkProperty(a); } catch { bad2++; } }
    check("harness: checkProperty refuses a missing name, bad seed or non-function gen", bad2 === 3);
  }
  // ---- register format and replay semantics ----
  {
    const ex = (status, extra = {}) => ({ schema: P.REGISTER_SCHEMA, entries: [{ id: "R1", property: "p", status, reason: "r", input: 5, ...extra }] });
    const props = { p: { prop: (n) => (n === 5 ? { ok: true, known_divergence: "DIV-9" } : n < 3) } };
    check("harness: register: known_divergence replays ok while the divergence persists", P.replayRegister(ex("known_divergence", { divergence_id: "DIV-9" }), props)[0].ok);
    check("harness: register: a resolved divergence is reported (register must be updated)", !P.replayRegister(ex("known_divergence", { divergence_id: "DIV-9" }), { p: { prop: () => true } })[0].ok);
    check("harness: register: fixed entries must pass (regression)", P.replayRegister(ex("fixed", { input: 1 }), props)[0].ok && !P.replayRegister(ex("fixed", { input: 4 }), props)[0].ok);
    check("harness: register: open entries must still fail", P.replayRegister(ex("open", { input: 4 }), props)[0].ok);
    check("harness: register: an unknown property is not ok", !P.replayRegister(ex("fixed", { property: "zz" }), props)[0].ok);
    check("harness: register validation catches bad entries", P.validateRegister({ schema: "x", entries: [{ id: "a", property: "p", status: "known_divergence", reason: "" }] }).length >= 4);
    const cx = P.checkProperty({ name: "p", gen: G.int(0, 9), prop: (n) => n < 3, seed: 1, runs: 50 }).counterexample;
    const entry = P.toRegisterEntry(cx, { id: "R2", status: "open", reason: "found" });
    check("harness: toRegisterEntry records the shrunk input and replays", entry.input === 3 && P.replayRegister({ schema: P.REGISTER_SCHEMA, entries: [entry] }, props)[0].ok, entry);
    const regDivs = register.entries.filter((e) => e.status === "known_divergence").map((e) => e.divergence_id);
    check("register: every documented divergence has at least one replayed counterexample", Object.keys(DIVERGENCES).every((d) => regDivs.includes(d)), regDivs);
  }
  // ---- catalogue, interfaces and contract ----
  {
    check("contract: invariant catalogue is well formed", validateCatalogue().length === 0, validateCatalogue());
    check("contract: the injected SUT matches SUT_INTERFACE", validateSut(sut).length === 0, validateSut(sut));
    check("contract: the reference is marked provisional until #1112", I.validateReference(defaultReference).length === 0 && defaultReference.provisional_until.includes("DeFiScoring/website#1112"));
    check("contract: the synthetic fixture source satisfies FIXTURE_INTERFACE (provisional until #1113)", I.validateFixtureSource(syntheticFixtures).length === 0, I.validateFixtureSource(syntheticFixtures));
    check("contract: a non-synthetic or unmarked fixture source is refused", I.validateFixtureSource({ ...syntheticFixtures, synthetic: false }).length > 0 && I.validateFixtureSource({ ...syntheticFixtures, provisional_until: [] }).length > 0);
    check("contract: an incomplete SUT or reference is refused", validateSut({ positionMeasures }).length > 0 && I.validateReference({ id: "x" }).length > 0);
    let refused = false; try { I.runInvariants({ sut: {}, seed: 1 }); } catch { refused = true; }
    check("contract: runInvariants refuses an invalid SUT before running anything", refused);
    const c = readJson("tools/intel/contracts/financial-invariants.v1.json");
    const pick = (s) => ({ id: s.id, area: s.area, sut: s.sut, statement: s.statement, applicability: s.applicability, units: s.units, rounding: s.rounding, fixture: s.fixture, known_divergences: s.known_divergences });
    check("contract: catalogue in financial-invariants.v1.json equals the module's", JSON.stringify(c.invariants) === JSON.stringify(INVARIANTS.map(pick)), { contract: c.invariants?.length });
    check("contract: areas, divergences and interfaces match", JSON.stringify(c.areas) === JSON.stringify(I.AREAS) && JSON.stringify(c.divergences) === JSON.stringify(DIVERGENCES)
      && JSON.stringify(c.interfaces.sut) === JSON.stringify(I.SUT_INTERFACE) && JSON.stringify(c.interfaces.reference.shape) === JSON.stringify(I.REFERENCE_INTERFACE) && JSON.stringify(c.interfaces.fixtures.shape) === JSON.stringify(I.FIXTURE_INTERFACE));
    check("contract: schemas and provisional markers match", c.report.schema === I.REPORT_SCHEMA && c.counterexample_register.schema === P.REGISTER_SCHEMA
      && c.interfaces.reference.provisional_until === "DeFiScoring/website#1112" && c.interfaces.fixtures.provisional_until === "DeFiScoring/website#1113"
      && JSON.stringify(c.counterexample_register.statuses) === JSON.stringify(P.REGISTER_STATUSES) && JSON.stringify(c.mutants.exit_codes) === JSON.stringify(M.EXIT));
    const sample = reports[0].r;
    check("contract: a property report carries every field the contract names", c.report.property_fields.every((f) => f in sample), c.report.property_fields.filter((f) => !(f in sample)));
    const cxRec = P.checkProperty({ name: "p", gen: G.int(0, 9), prop: (n) => n < 3, seed: 1, runs: 50 }).counterexample;
    check("contract: a counterexample record carries every field the contract names", c.counterexample.required.every((f) => f in cxRec), c.counterexample.required.filter((f) => !(f in cxRec)));
    const full = I.runInvariants({ sut, seed, runs: 20, only: ["PM-03", "LH-03"], fixtures: syntheticFixtures, provenance: { commit: "test" } });
    check("contract: runInvariants builds the report shape", full.schema === I.REPORT_SCHEMA && full.results.length === 2 && full.ok && c.report.fields.every((f) => f in full) && full.fixtures.synthetic === true, Object.keys(full));
    check("contract: every SUT module named in the contract exists", c.system_under_test.modules.every((m) => fs.existsSync(path.join(root, m.path))));
  }
  // ---- adversarial explicit cases on the real modules ----
  {
    const pm = (legs, extra = {}) => positionMeasures({ legs, ...extra });
    const huge = pm([leg("c", "collateral", "1" + "0".repeat(30), "100000000"), leg("d", "debt", "1" + "0".repeat(30), "100000000")]);
    check("adversarial: 1e38 values stay exact (HF 0.8, LTV 1)", huge.health_factor.exact === "4/5" && huge.ltv.exact === "1/1" && huge.relation === "below", huge.health_factor);
    const s0 = pm([leg("c", "collateral", "5"), leg("d", "debt", "4")]), s18 = pm([leg("c", "collateral", "5.000000000000000000"), leg("d", "debt", "4.000000000000000000")]);
    check("adversarial: scale 0 and scale 18 spellings agree", s0.health_factor.exact === s18.health_factor.exact && s0.relation === "at" && s18.relation === "at");
    const s24 = pm([leg("c", "collateral", "1.000000000000000000000001"), leg("d", "debt", "0.8")]);
    check("adversarial: scale 24 (beyond 18) stays exact and above", s24.relation === "above" && s24.health_factor.display === "1.00", s24.health_factor);
    const zero = pm([leg("c", "collateral", "5"), leg("d", "debt", "0")]);
    check("adversarial: zero debt has no HF and no relation to a threshold", zero.health_factor.defined === false && zero.relation === "no_debt");
    const noCol = pm([leg("c", "collateral", "0"), leg("d", "debt", "1")]);
    check("adversarial: zero collateral → LTV undefined, HF 0, below", noCol.ltv.defined === false && noCol.health_factor.exact === "0/1" && noCol.relation === "below");
    let dust; try { dust = pm([leg("c", "collateral", "100"), leg("d", "debt", "0.000000001")]); } catch (e) { dust = e; }
    check("adversarial: KNOWN DIVERGENCE DIV-004 — dust debt (< 1e-8 base) makes positionMeasures throw RangeError (recorded, not fixed here)", dust instanceof RangeError, String(dust));
    const lhDust = scopeHealth([lhPos("c", "a", "collateral", "1", { threshold: "1" }), lhPos("d", "a", "debt", "0.000000000000000001")]).scopes[0];
    check("adversarial: loan-health dust debt (1e-18) is exact: HF 1e18, healthy", lhDust.state === "healthy", lhDust);
    const lh19 = scopeHealth([lhPos("c", "a", "collateral", "1.0000000000000000001"), lhPos("d", "a", "debt", "1")]).scopes[0];
    check("adversarial: loan-health value with 19 decimals is treated as missing (unknown), not rounded", lh19.state === "unknown" && lh19.missing_prices === 1, lh19);
    const lhHuge = scopeHealth([lhPos("c", "a", "collateral", "9".repeat(30), { threshold: "1" }), lhPos("d", "a", "debt", "9".repeat(30))]).scopes[0];
    check("adversarial: loan-health 1e30 values reach at_threshold exactly", lhHuge.state === "at_threshold" && lhHuge.health_factor === "1.0000", lhHuge);
    let rejected = 0; for (const v of [1, 1e21, "1e3", "0x10"]) { try { decimal.add(v, "1"); } catch { rejected++; } }
    check("adversarial: decimal.js refuses numbers and exponent/hex strings", rejected === 4);
    const pm8 = reports.find((x) => x.spec.id === "PM-08").r;
    check("adversarial: PM-08 run surfaced DIV-001 from the synthetic fixture (display 1.00 for exact 0.994999999996)", pm8.known_divergences["DIV-001"] >= 1, pm8.known_divergences);
  }
  // ---- isolation: tools/intel/finance imports nothing outside tools/intel ----
  {
    const dir = "tools/intel/finance";
    const files = fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith(".js")).map((f) => ({ path: `${dir}/${f}`, source: fs.readFileSync(path.join(root, dir, f), "utf8") }));
    check("isolation: tools/intel/finance has no import outside tools/intel", files.length >= 4 && importViolations(files).length === 0, importViolations(files));
    check("isolation: the scan would catch a worker import", importViolations([{ path: `${dir}/x.js`, source: 'import { x } from "../../../worker/lib/decimal.js";' }]).length === 1);
  }
  // ---- docs and changelog ----
  {
    const doc = fs.readFileSync(path.join(root, "docs/intel/financial-invariants.md"), "utf8");
    check("docs: every invariant and divergence is documented", INVARIANTS.every((s) => doc.includes(s.id)) && Object.keys(DIVERGENCES).every((d) => doc.includes(d)));
    check("docs: provisional interfaces name #1112 and #1113", /provisional until DeFiScoring\/website#1112/i.test(doc) && /provisional until DeFiScoring\/website#1113/i.test(doc));
    check("docs: no github.com/DeFiScoring links and no real-time wording", !/github\.com\/DeFiScoring/i.test(doc) && !/real[- ]time/i.test(doc));
    check("docs: every mutant is listed", MUTANTS.every((m) => doc.includes(m.id)));
  }
  // ---- mutation check ----
  if (NO_MUTANTS) { console.log("SKIP  mutation check (--no-mutants)"); return; }
  {
    const t0 = Date.now();
    let report;
    try {
      report = M.runMutants({
        root, mutants: MUTANTS,
        copy: ["package.json", "worker/lib", "test/lib/net-guard.mjs", "test/intel-financial-invariants.mjs", "tools/intel/finance", "tools/intel/contracts/financial-invariants.v1.json"],
        command: { args: ["--no-warnings", "--import", "./test/lib/net-guard.mjs", "test/intel-financial-invariants.mjs", "--properties-only"], env: { DEFI_NET_GUARD: "enforce" }, timeoutMs: 60_000 },
      });
    } catch (e) { report = { setup_error: e.message, results: [] }; }
    for (const line of M.formatResults(report).split("\n")) info(`mutants: ${line}`);
    check("mutation: the unchanged copy passes", !report.setup_error, report.setup_error);
    for (const r of report.results) check(`mutation: ${r.id} (${r.area}) ${r.before.slice(0, 50)} → ${r.after.slice(0, 50)} is killed in its own area`, r.outcome === "detected", r.reason);
    check("mutation: at least 8 mutants and exit code 0 (all detected)", report.results.length >= 8 && M.exitCodeFor(report) === 0, M.exitCodeFor(report));
    const ms = Date.now() - t0;
    info(`mutation check took ${(ms / 1000).toFixed(1)} s for ${report.results.length} mutants`);
    check("mutation: runtime under 60 s", ms < 60_000, ms);
    check("mutation: the runner refuses a mutant list without copy/command", (() => { try { M.runMutants({ root, mutants: MUTANTS, copy: [], command: {} }); return false; } catch { return true; } })());
    check("mutation: exit codes follow the score-mutants convention", M.exitCodeFor({ setup_error: null, results: [{ outcome: "detected" }] }) === 0 && M.exitCodeFor({ setup_error: null, results: [{ outcome: "survived" }] }) === 1 && M.exitCodeFor({ setup_error: "x", results: [] }) === 2);
  }
}
