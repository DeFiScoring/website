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
import * as chain from "../tools/intel/lib/chainacct.js";
import { CONTRACT_VERSION as NUMREF_VERSION } from "../tools/intel/lib/numref.js";
import { seeded } from "../tools/intel/finance/prng.js";
import { checkProperty, replayRegister, validateRegister } from "../tools/intel/finance/property.js";
import { INVARIANTS, DIVERGENCES, defaultReference, propertyFor, examplesFor, validateCatalogue, validateSut, validateRegisterEntries } from "../tools/intel/finance/invariants.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROPS_ONLY = process.argv.includes("--properties-only");
const NO_MUTANTS = process.argv.includes("--no-mutants");
/** Set by the mutant runner: only this area counts for the mutant, so only it runs. */
const ONLY_AREA = PROPS_ONLY ? process.env.INTEL_ONLY_AREA || null : null;
const results = [];
function check(name, cond, detail) {
  if (ONLY_AREA && !name.startsWith(`${ONLY_AREA}: `)) return;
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

/* Synthetic fixture source (FIXTURE_INTERFACE). Amounts of the last cases come from INT-045; its fixtures have no prices or thresholds. */
const leg = (id, side, amount, price = "1", extra = {}) => ({ id, side, amount, price, price_status: "observed", ...(side === "collateral" ? { lt_bps: 8000 } : {}), ...extra });
const lhPos = (claim_id, account_id, side, value_usd, extra = {}) => ({ claim_id, account_id, protocol: "lend-x", scope: "account", side, asset_id: side === "debt" ? "ast_usdc" : "ast_eth", value_usd, ...(side === "debt" ? {} : { threshold: "0.80" }), ...extra });
const poolCase = readJson("test/fixtures/intel/chain/pool.json").lifecycle, claims = readJson("test/fixtures/intel/chain/exposure.json");
const pool = chain.replayPool(poolCase.events), usd6 = (raw) => chain.formatUnits(raw, 6);
/** What the last depositor's shares are worth, and what the pool has lent out. */
const poolAmounts = { claim: usd6((pool.owners.alice * pool.rate) / chain.RAY), borrows: usd6(pool.borrows) };
/** A wrapped token looked through to its base, and a receipt at 1.02 of its base: 18 and 6 decimals. */
const claimAmounts = ["erin", "bob"].map((who) => {
  const h = claims.holdings.find((x) => x.holder === who), base = chain.lookThrough(claims.tokens, h.token);
  return chain.formatUnits((BigInt(h.raw) * base.num) / base.den, claims.tokens[base.base].decimals);
});
const syntheticFixtures = Object.freeze({
  id: "synthetic-lending-fixtures/2", synthetic: true,
  legs: () => [
    { legs: [leg("weth", "collateral", "12500"), leg("usdc", "debt", "8000")] },                // HF 1.25 (#791 table)
    { legs: [leg("c", "collateral", "10000"), leg("d", "debt", "8000")] },                        // exactly at
    { legs: [leg("c", "collateral", "10000"), leg("d", "debt", "8000.0001")] },                   // just below, displays 0.99
    { legs: [leg("c", "collateral", "10000.0002"), leg("d", "debt", "8000")] },                   // just above, displays 1.00
    { legs: [leg("c", "collateral", "1243.749999995"), leg("d", "debt", "1000")] },               // CX-001: was DIV-001
    { legs: [leg("c", "collateral", "1" + "0".repeat(30), "100000000"), leg("d", "debt", "1")] }, // huge
    { legs: [leg("c", "collateral", "0.000000000000000001", "0.00000001"), leg("d", "debt", "0.00000001")] }, // dust, scale 18
    { legs: [leg("c", "collateral", "5"), leg("x", "collateral", "5", "1", { collateral_enabled: false })] },  // zero debt
    { legs: [leg("pool", "collateral", poolAmounts.claim), leg("d", "debt", poolAmounts.borrows)] },
    { legs: [leg("w", "collateral", claimAmounts[0], "2500.5"), leg("r", "collateral", claimAmounts[1]), leg("d", "debt", "6246")] },
  ],
  positions: () => [
    { positions: [lhPos("g-c", "acct_G", "collateral", poolAmounts.claim), lhPos("g-d", "acct_G", "debt", poolAmounts.borrows)] },
    { positions: [lhPos("a-c", "acct_A", "collateral", "12500"), lhPos("a-d", "acct_A", "debt", "8000"), lhPos("b-c", "acct_B", "collateral", "2000"), lhPos("b-d", "acct_B", "debt", "2000")] },
    { positions: [lhPos("e-c", "acct_E", "collateral", "1000"), lhPos("e-d", "acct_E", "debt", "800")] },
    { positions: [lhPos("f-c", "acct_F", "collateral", "2.000000000000000001", { threshold: "1" }), lhPos("f-d", "acct_F", "debt", "2")] }, // was DIV-002 until #850 (CX-006, now fixed)
  ],
});

/* Realistic mutants of the real modules (applied only to a temporary copy). */
const PM_FILE = "worker/lib/position-math.js", LH_FILE = "worker/lib/loan-health.js", DEC_FILE = "worker/lib/decimal.js";
const MUTANTS = [
  { id: "FM01", area: "Liquidation boundary", file: LH_FILE, before: "state = weighted < debt ? 'breached'", after: "state = weighted <= debt ? 'breached'" },
  { id: "FM02", area: "Liquidation boundary", file: PM_FILE, before: 'out.relation = c < 0 ? "below"', after: 'out.relation = c <= 0 ? "below"' },
  { id: "FM03", area: "Conservation", file: PM_FILE, before: 'const debt = sum(per_leg.filter((l) => l.side === "debt").map((l) => l.value));', after: 'const debt = sum(per_leg.filter((l) => l.side === "debt").map((l) => l.value).slice(1));' },
  { id: "FM04", area: "Conservation", file: PM_FILE, before: 'const eligible = l.side === "collateral" && l.collateral_enabled !== false && lt !== 0;', after: 'const eligible = l.side === "collateral" && lt !== 0;' },
  { id: "FM05", area: "Shock", file: PM_FILE, before: 'const shock = l.side === "collateral" ? cShock : dShock;', after: 'const shock = l.side === "collateral" ? dShock : cShock;' },
  { id: "FM06", area: "Shock", file: LH_FILE, before: "const shocked = mul(v, S + sh);", after: "const shocked = mul(v, S - sh);" },
  { id: "FM07", area: "Scope netting", file: LH_FILE, before: "p.scope === 'market' ? `market:${sameAddress(p.market)}` : 'account'", after: "'account'" },
  { id: "FM08", area: "Scope netting", file: LH_FILE, before: "[p.protocol, sameAddress(p.account_id), p.scope", after: "[p.protocol, p.scope" },
  { id: "FM09", area: "Bounds", file: PM_FILE, before: 'div(String(lt), "10000", 4)', after: 'div(String(lt), "1000", 4)' },
  { id: "FM10", area: "Rounding direction", file: LH_FILE, before: "const mul = (a, b) => (a * b) / S;", after: "const mul = (a, b) => (a * b + S - 1n) / S;" },
  { id: "FM11", area: "Display rounding", file: LH_FILE, before: "a = (a + unit / 2n) / unit;", after: "a = a / unit;" },
  { id: "FM12", area: "Protocol rounding", file: PM_FILE, before: "return (a * WAD + b / 2n) / b;", after: "return (a * WAD) / b;" },
  { id: "FM13", area: "Permutation", file: PM_FILE, before: "const avgLt = cBase === 0n ? 0n : wBase / cBase;", after: "const avgLt = cBase === 0n ? 0n : BigInt(per_leg.find((l) => l.eligible).lt_bps);" },
  { id: "FM14", area: "Scaling", file: PM_FILE, before: "const value = mul(mul(l.amount, l.price), shock);", after: "const value = mul(mul(l.amount, round(l.price, 6)), shock);" },
  { id: "FM15", area: "Applicability", file: PM_FILE, before: 'if (l.price_status === "stale") return', after: 'if (l.price_status === "stale-x") return' },
  { id: "FM16", area: "Applicability", file: LH_FILE, before: "if (missingCol || missingDebt) state = 'unknown';", after: "if (missingCol) state = 'unknown';" },
  { id: "FM17", area: "Decimal rounding", file: DEC_FILE, before: "if (twice > den || (twice === den && (q % 2n !== 0n)))", after: "if (twice >= den)" },
  { id: "FM18", area: "Display rounding", file: PM_FILE, before: "display: fixed(divBelowOne(weighted_collateral, debt, 2), 2)", after: "display: fixed(div(weighted_collateral, debt, 2), 2)" },
  // R01–R31: the independent review of e554e5f4 (scratchpad review1114/my-mutants*.mjs), kept verbatim as suite mutants.
  { id: "R01", area: "Shock", file: PM_FILE, before: 'add("1", div(shocks.collateral_pct, "100", 18))', after: 'add("1", div(shocks.collateral_pct, "1000", 18))' },
  { id: "R02", area: "Shock", file: PM_FILE, before: 'add("1", div(shocks.collateral_pct, "100", 18))', after: 'add("1", div(shocks.collateral_pct, "100", 2))' },
  { id: "R03", area: "Applicability", file: PM_FILE, before: '&& basis === "observed") return', after: '&& basis === "historical") return' },
  { id: "R04", area: "Shock", file: PM_FILE, before: "(shocks.lt_bps ?? l.lt_bps)", after: "(l.lt_bps ?? shocks.lt_bps)" },
  { id: "R05", area: "Shock", file: PM_FILE, before: 'if (cmp(cShock, "0") < 0 ||', after: 'if (cmp(cShock, "0") <= 0 ||' },
  { id: "R06", area: "Bounds", file: PM_FILE, before: "v >= 0 && v <= 10_000", after: "v >= 0 && v < 10_000" },
  { id: "R07", area: "Bounds", file: PM_FILE, before: 'cmp(l.amount, "0") < 0)', after: 'cmp(l.amount, "0") <= 0)' },
  { id: "R08", area: "Protocol rounding", file: PM_FILE, before: "return (value * bps + PERCENT / 2n) / PERCENT;", after: "return (value * bps) / PERCENT;" },
  { id: "R09", area: "Protocol rounding", file: PM_FILE, before: "wBase / cBase;", after: "(wBase + cBase - 1n) / cBase;" },
  { id: "R10", area: "Display rounding", file: PM_FILE, before: "display: fixed(divBelowOne(weighted_collateral, debt, 2), 2)", after: "display: fixed(div(weighted_collateral, debt, 8), 2)" },
  { id: "R11", area: "Display rounding", file: PM_FILE, before: 'fixed(div(mul(a, "100"), b, 2), 2)', after: 'fixed(div(mul(a, "100"), b, 3), 2)' },
  { id: "R12", area: "Liquidation boundary", file: PM_FILE, before: "const c = cmp(weighted_collateral, debt);", after: "const c = cmp(round(weighted_collateral, 8), round(debt, 8));" },
  { id: "R13", area: "Scaling", file: PM_FILE, before: "return { n: n / g, d: d / g };", after: "return { n, d };" },
  { id: "R14", area: "Scope netting", file: LH_FILE, before: "      g.repeats++;", after: "      g.repeats++; kept.push({ ...p });" },
  { id: "R14b", area: "Scope netting", file: LH_FILE, before: "for (const r of g.rows) r.value_usd = null;", after: "" },
  { id: "R14c", area: "Scope netting", file: LH_FILE, before: "digest !== null && digest === g.digest", after: "digest !== null" },
  // R15 retargeted after #850: the state no longer reads the truncated HF, so the mutant now restores that comparison.
  { id: "R15", area: "Liquidation boundary", file: LH_FILE, before: "state = weighted < debt ? 'breached' : weighted === debt ? 'at_threshold' : 'healthy';", after: "state = h < S ? 'breached' : h === S ? 'at_threshold' : 'healthy';" },
  { id: "R16", area: "Rounding direction", file: LH_FILE, before: "debt += mul(v, S + sh);", after: "debt += mul(v, S + sh) / 10n * 10n;" },
  { id: "R17", area: "Shock", file: LH_FILE, before: "gross += shocked; weighted += mul(shocked, t);", after: "gross += shocked; weighted += mul(v, t);" },
  { id: "R18", area: "Display rounding", file: LH_FILE, before: "if (weighted < debt) deficit = str(debt - weighted, 2); else buffer = str(weighted - debt, 2);", after: "if (weighted <= debt) deficit = str(debt - weighted, 2); else buffer = str(weighted - debt, 2);" },
  { id: "R19", area: "Applicability", file: LH_FILE, before: "if (f.length > 18) return null;", after: "if (f.length > 19) return null;" },
  { id: "R20", area: "Decimal rounding", file: DEC_FILE, before: "q += neg ? -1n : 1n;", after: "q += 1n;" },
  { id: "R21", area: "Decimal rounding", file: DEC_FILE, before: "(q % 2n !== 0n)", after: "(q % 2n === 0n)" },
  { id: "R22", area: "Decimal rounding", file: DEC_FILE, before: "if (den < 0n) { num = -num; den = -den; }", after: "/* sign fix removed */" },
  { id: "R23", area: "Shock", file: LH_FILE, before: "const sh = shockOf(d, shock);", after: "const sh = shockOf(d, shock) / 2n;" },
  { id: "R24", area: "Display rounding", file: PM_FILE, before: "const [i, f = \"\"] = round(decimal, places).split(\".\");", after: "const [i, f = \"\"] = round(decimal, places + 1).slice(0, -1).split(\".\");" },
  { id: "R25", area: "Rounding direction", file: LH_FILE, before: "debt += mul(v, S + sh);", after: "debt += mul(v, S + sh) - (sh ? 1n : 0n);" },
  { id: "R26", area: "Rounding direction", file: LH_FILE, before: "const shocked = mul(v, S + sh);", after: "const shocked = v + mul(v, sh);" },
  { id: "R27", area: "Shock", file: PM_FILE, before: 'const dShock = shocks.debt_pct ? add("1",', after: 'const dShock = shocks.debt_pct ? sub("1",' },
  { id: "R28", area: "Shock", file: PM_FILE, before: 'const cShock = shocks.collateral_pct ? add("1", div(shocks.collateral_pct, "100", 18)) : "1";', after: 'const cShock = shocks.collateral_pct ? add("1", div(shocks.collateral_pct, "100", 18)) : "1"; if (shocks.debt_pct) shocks = { ...shocks, debt_pct: undefined };' },
  { id: "R29", area: "Rounding direction", file: LH_FILE, before: "debt += mul(v, S + sh);", after: "debt += v + mul(v, sh);" },
  { id: "R30", area: "Shock", file: PM_FILE, before: 'const shock = l.side === "collateral" ? cShock : dShock;', after: 'const shock = "1";' },
  { id: "R31", area: "Shock", file: LH_FILE, before: "const shocked = mul(v, S + sh);", after: "const shocked = v;" },
  // Second independent check (2026-12-22): each survived the 23-invariant version. All accept input the modules must refuse.
  { id: "V01", area: "Applicability", file: PM_FILE, before: 'cmp(l.price, "0") <= 0', after: 'cmp(l.price, "0") < 0' },
  { id: "V02", area: "Applicability", file: LH_FILE, before: "t > S ||", after: "t > 2n * S ||" },
  { id: "V03", area: "Applicability", file: LH_FILE, before: "t > S || sh === null || sh < -S", after: "t > S || sh === null" },
  { id: "V04", area: "Applicability", file: LH_FILE, before: "v === null || v < 0n || sh === null", after: "v === null || sh === null" },
  { id: "V05", area: "Applicability", file: LH_FILE, before: "v === null || v < 0n || t === null", after: "v === null || t === null" },
  { id: "V06", area: "Decimal rounding", file: DEC_FILE, before: 'if (y.n === 0n) throw new RangeError("division by zero");', after: 'if (y.n === 0n) return "0";' },
  { id: "W01", area: "Applicability", file: LH_FILE, before: "t > S ||", after: "t >= S ||" },
  { id: "W02", area: "Applicability", file: LH_FILE, before: "t > S || sh === null || sh < -S", after: "t > S || sh === null || sh <= -S" },
  { id: "W03", area: "Applicability", file: LH_FILE, before: "{ missingCol++; continue; }", after: "{ missingCol++; if (t > S) gross += v ?? 0n; continue; }" },
  { id: "W04", area: "Applicability", file: LH_FILE, before: "{ missingCol++; continue; }", after: "{ missingCol += t > S ? 2 : 1; continue; }" },
  // Third review (2026-12-25): these survived the 27-invariant version.
  { id: "X01", area: "Bounds", file: PM_FILE, before: 'const debt = sum(per_leg.filter((l) => l.side === "debt")', after: 'const debt = sum(per_leg.filter((l) => l.side === "debt" && legs.find((x) => x.id === l.id).collateral_enabled !== false)' },
  { id: "X02", area: "Shock", file: LH_FILE, before: "? b > a : b < a) ? b : a", after: "? false : false) ? b : a" },
  { id: "X03", area: "Shock", file: LH_FILE, before: "p.side === 'debt' ? b > a : b < a", after: "b < a" },
  { id: "X04", area: "Shock", file: LH_FILE, before: "p.side === 'debt' ? null : num(p.threshold)", after: "null" },
  { id: "X05", area: "Applicability", file: PM_FILE, before: 'if (l.price_status !== "observed") return', after: 'if (l.price_status === "zzz") return' },
];

// ================================================================ properties
const reports = [];
for (const spec of INVARIANTS) {
  if (ONLY_AREA && spec.area !== ONLY_AREA) continue;
  const args = propertyFor(spec, { sut, reference: defaultReference, seed, runs: RUNS, examples: examplesFor(spec, syntheticFixtures) });
  const r = checkProperty(args);
  reports.push({ spec, r });
  check(`${spec.area}: ${spec.id} ${spec.statement}`, r.ok, r.failure === "counterexample" ? { reproduce: reproduce(), counterexample: r.counterexample } : { failure: r.failure, discard_ratio: r.discard_ratio, passed: r.passed, cases: r.cases, reasons: r.discard_reasons });
  const divs = Object.entries(r.known_divergences).map(([k, n]) => `${k}×${n}`).join(", ");
  const tags = Object.entries(r.tags).sort().map(([k, n]) => `${k}×${n}`).join(", ");
  info(`${spec.id}: ${r.passed} passed (${r.examples_checked} examples, ${r.examples_discarded} of them discarded), ${r.discarded} discarded (${(r.discard_ratio * 100).toFixed(1)}%), seed ${seed}${divs ? `, known divergences ${divs}` : ""}${tags ? `; boundary hits ${tags}` : ""}`);
  const undeclared = Object.keys(r.known_divergences).filter((d) => !spec.known_divergences.includes(d));
  check(`${spec.area}: ${spec.id} reports only its declared divergences`, undeclared.length === 0, undeclared.map((d) => r.divergence_samples[d]));
}

// ================================================================ counterexample register
{
  check("Applicability: register is well formed and every entry names a catalogued property and a divergence that property declares", validateRegisterEntries(register).length === 0, validateRegisterEntries(register));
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
  // ---- the reference's totals against plain integers: one common denominator and no rational code ----
  {
    const gen = I.positionGen(defaultReference, { shocks: I.shocksGen() });
    const int = (text, places) => { const [i, f = ""] = text.replace("-", "").split("."); return (text.startsWith("-") ? -1n : 1n) * BigInt(i + f.padEnd(places, "0")); };
    const hundred = 10n ** 8n, factor = (p) => (p == null ? hundred : hundred + int(p, 6)); // percent with 6 places, so 1 is 10^8
    const units = 10n ** BigInt(60 + 8 + 8 + 4); // places of the amount, the price, the factor and the threshold
    let bad = null, debts = 0;
    for (let i = 0; i < 500 && !bad; i++) {
      const x = gen(prng.mulberry32(prng.caseSeed(seed, i))), want = { eligible: 0n, weighted: 0n, debt: 0n };
      for (const l of x.legs) {
        const v = int(l.amount, 60) * int(l.price, 8), lt = x.shocks.lt_bps ?? l.lt_bps;
        if (l.side === "debt") { want.debt += v * factor(x.shocks.debt_pct) * 10_000n; debts++; continue; }
        // A zero threshold leaves the leg out of every collateral total, as Aave V3 does.
        if (l.collateral_enabled === false || lt === 0) continue;
        want.eligible += v * factor(x.shocks.collateral_pct) * 10_000n; want.weighted += v * factor(x.shocks.collateral_pct) * BigInt(lt);
      }
      const got = defaultReference.positionTotals(x);
      for (const k of Object.keys(want)) if (got[k].n * units !== want[k] * got[k].d) bad = { i, k, want: `${want[k]}/${units}`, got: `${got[k].n}/${got[k].d}` };
    }
    check("reference: 500 generated positions give the same exact totals in plain integer arithmetic", !bad && debts > 100, bad ?? debts);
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
  // ---- review fixes (#1114 review of e554e5f4): encoding, example discards, budgets, register catalogue, runner ----
  {
    const rt = (v) => P.decode(JSON.parse(JSON.stringify(P.encode(v))));
    check("harness: -0, NaN and ±Infinity survive the JSON round trip", Object.is(rt(-0), -0) && Number.isNaN(rt(NaN)) && rt(Infinity) === Infinity && rt(-Infinity) === -Infinity);
    const user = { $bigint: "5", $$x: 1, nested: [{ $num: "-0" }] };
    const back = rt(user);
    check("harness: user objects with $-keys are escaped, never decoded as tags", typeof back.$bigint === "string" && back.$bigint === "5" && back.$$x === 1 && back.nested[0].$num === "-0", back);
    const gen = G.int(0, 9);
    const exd = P.checkProperty({ name: "e", gen, prop: (n) => (n < 0 ? { discard: true, reason: "neg" } : true), examples: Array(10).fill(-1), seed: 1, runs: 10 });
    check("harness: examples that are all discarded FAIL (counted apart from random cases)", !exd.ok && exd.failure === "too_many_example_discards" && exd.examples_discarded === 10 && exd.discarded === 0, exd);
    const exOk = P.checkProperty({ name: "e", gen, prop: (n) => (n < 0 ? { discard: true, reason: "neg" } : true), examples: [-1, 1, 2], seed: 1, runs: 10 });
    check("harness: a minority of discarded examples is reported, not failed", exOk.ok && exOk.examples_discarded === 1 && exOk.example_discard_reasons.neg === 1);
    const bud = P.checkProperty({ name: "b", gen, assume: (n) => n !== 3, prop: () => true, seed: 1, runs: 100, discardBudgets: { assume: 0.01 } });
    check("harness: a per-reason discard budget fails a run that exceeds it", !bud.ok && bud.failure === "discard_budget_exceeded" && bud.failure_detail.assume.max === 0.01, bud.failure_detail);
    // Regression (seed 31337, runInvariants runs 20): PM-03 drew 3 stale_input discards in 24 cases (12.5% > 10%)
    // although the measured rate is about 3%. A budget is a binomial bound, not a raw ratio.
    check("harness: budget: 3 of 24 against a 10% budget is chance, not a failure", P.overBudgetCount(3, 24, 0.1) === false && P.binomialUpperTail(3, 24, 0.1) > 0.1);
    check("harness: budget: 30 of 100 against a 10% budget fails (p < 0.001)", P.overBudgetCount(30, 100, 0.1) === true && P.binomialUpperTail(30, 100, 0.1) < 1e-6);
    check("harness: budget: a count at or below the share never fails; binomial tail edges", P.overBudgetCount(10, 100, 0.1) === false && P.overBudgetCount(0, 0, 0.1) === false
      && P.binomialUpperTail(0, 10, 0.3) === 1 && P.binomialUpperTail(11, 10, 0.3) === 0 && Math.abs(P.binomialUpperTail(1, 1, 0.3) - 0.3) < 1e-12 && Math.abs(P.binomialUpperTail(2, 2, 0.5) - 0.25) < 1e-12);
    const budAt = P.checkProperty({ name: "b2", gen: (rnd) => Math.floor(rnd() * 100), assume: (n) => n >= 3, prop: () => true, seed: 31337, runs: 200, discardBudgets: { assume: 0.1 } });
    check("harness: budget: a true 3% rate passes a 10% budget", budAt.ok, budAt.failure_detail);
    check("harness: budget: failure_detail names count, cases and p_value", bud.failure_detail.assume.count > 0 && bud.failure_detail.assume.cases === bud.cases && bud.failure_detail.assume.p_value < P.BUDGET_ALPHA);
    for (const s of [31337, 1, 2, 3, 4]) {
      const small = I.runInvariants({ sut, seed: s, runs: 20, only: ["PM-03", "LH-03"], provenance: { commit: "test" } });
      check(`harness: budget: runInvariants runs 20 at seed ${s} is not failed by discard chance`, small.ok, small.results.filter((r) => !r.ok).map((r) => [r.id, r.failure, r.failure_detail]));
    }
    const tg = P.checkProperty({ name: "t", gen, prop: (n) => ({ ok: true, tags: n === 0 ? ["zero"] : [] }), seed: 1, runs: 200 });
    check("harness: tags from passing cases are counted (boundary reach)", tg.ok && tg.tags.zero > 0);
    const bad = { schema: P.REGISTER_SCHEMA, entries: [
      { id: "X1", property: "NO-SUCH", status: "known_divergence", divergence_id: "DIV-999", reason: "r", input: 1, source: "bogus", seed: "abc" },
      { id: "X2", property: "PM-04", status: "fixed", divergence_id: "DIV-002", reason: "r", input: null },
      { id: "X3", property: "PM-04", status: "known_divergence", divergence_id: "DIV-002", reason: "r", input: null, case_index: -1 },
    ] };
    const probs = validateRegisterEntries(bad);
    const has = (re) => probs.some((x) => re.test(x));
    check("harness: register validation refuses unknown property and divergence, a fixed entry with a divergence, a bogus source, a non-numeric seed, a negative case index and an undeclared divergence",
      has(/X1|entries\[0\]\.property NO-SUCH/) && has(/DIV-999/) && has(/entries\[1\]\.divergence_id only/) && has(/source/) && has(/seed/) && has(/case_index/) && has(/DIV-002 is not declared by PM-04/), probs);
    const refuses = (f) => { try { f(); return false; } catch (e) { return e instanceof TypeError; } };
    check("harness: a run that would test nothing is refused (runs 0, -1, NaN, null; unknown or empty only)", [0, -1, NaN, null, 1.5].every((runs) => refuses(() => P.checkProperty({ name: "t", gen, prop: () => false, seed: 1, runs }))) && [["PM-4"], [], ["PM-04", "x"]].every((only) => refuses(() => I.runInvariants({ sut, seed: 1, runs: 1, only }))));
    check("contract: SOURCES are the ones the harness produces", JSON.stringify(P.SOURCES) === JSON.stringify(["random", "example"]));
  }
  {
    const os = await import("node:os");
    const fake = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "fininv-fake-"));
    try {
      fs.mkdirSync(path.join(fake, "src"));
      fs.writeFileSync(path.join(fake, "src", "m.js"), "export const f = (x) => x + 1;\nexport const g = (x) => x * 2;\n");
      fs.writeFileSync(path.join(fake, "suite.mjs"), [
        'import { f, g } from "./src/m.js"; import fs from "node:fs";',
        'console.log((f(1) === 2 ? "PASS  " : "FAIL  ") + "A: f"); console.log((g(3) === 6 ? "PASS  " : "FAIL  ") + "B: g");',
        'if (process.env.WRITE_OUTSIDE) fs.writeFileSync(process.env.WRITE_OUTSIDE, "x");',
        'process.exit(f(1) === 2 && g(3) === 6 ? 0 : 1);'].join("\n"));
      const run = (mutants, env = {}, more = {}) => M.runMutants({ ...more, root: fake, copy: ["src", "suite.mjs"], mutants, command: { args: ["suite.mjs"], env } });
      const del = await run([{ id: "d", area: "A", file: "src/m.js", before: " + 1", after: "" }]);
      check("runner: a deletion mutant (empty after) is accepted and detected", del.results[0].outcome === "detected", del.results[0]);
      const pair = ["f1", "g1", "f2", "g2"].map((id) => ({ id, area: id[0] === "f" ? "A" : "B", file: "src/m.js", before: id[0] === "f" ? "x + 1" : "x * 2", after: id[1] === "1" ? "x + 5" : "x" }));
      const both = await run(pair, {}, { jobs: 3 }), one = await run(pair, {}, { jobs: 1 });
      const view = (r) => JSON.stringify(r.results.map(({ ms, ...x }) => x));
      check("runner: mutants run together give the same results, in order, as one at a time", view(both) === view(one) && both.results.every((r) => r.outcome === "detected" && r.elsewhere.length === 0), both);
      // areaEnv: the child is told the mutant's area; the unchanged copy is not, so it always runs in full.
      fs.writeFileSync(path.join(fake, "area.mjs"), 'import { f } from "./src/m.js"; const a = process.env.ONLY ?? "all"; if (f(1) !== 2) console.log(`FAIL  A: f in ${a}`); else if (a !== "all") console.log("FAIL  A: the unchanged copy was limited"); process.exit(f(1) !== 2 || a !== "all" ? 1 : 0);');
      const scoped = await M.runMutants({ root: fake, copy: ["src", "area.mjs"], mutants: [{ id: "S", area: "A", file: "src/m.js", before: "x + 1", after: "x + 2" }], command: { args: ["area.mjs"], areaEnv: "ONLY" } });
      check("runner: areaEnv gives a mutant's child its area, and the unchanged copy none", scoped.setup_error === null && scoped.results[0].witnesses.join() === "A: f in A", scoped);
      const slow = await M.runMutants({ root: fake, copy: ["src", "suite.mjs"], mutants: pair.slice(0, 1), command: { args: ["-e", "setInterval(() => {}, 1000)"], timeoutMs: 300 } });
      check("runner: a suite that never ends is stopped and is a setup error", /does not pass on the unchanged copy/.test(slow.setup_error ?? ""), slow);
      check("runner: jobs must be a positive integer", [0, 1.5, "2"].every((jobs) => { try { run(pair, {}, { jobs }); return false; } catch { return true; } }));
      let threw = null;
      try { await run([{ id: "w", area: "A", file: "src/m.js", before: "x + 1", after: "x + 2" }], { WRITE_OUTSIDE: path.join(fake, "src", "victim.txt") }); } catch (e) { threw = e.message; }
      check("runner: a suite that writes into the real checkout (any file under the copied paths) fails the run", /checkout changed.*victim\.txt/.test(threw ?? ""), threw);
      check("runner: snapshot() hashes every file under the copied paths", Object.keys(M.snapshot(fake, ["src", "suite.mjs"])).length === 3);
    } finally { fs.rmSync(fake, { recursive: true, force: true }); }
  }
  // ---- boundary reach: the properties actually reach the boundaries they are about ----
  {
    const tagsOf = (id) => reports.find((x) => x.spec.id === id).r.tags;
    for (const id of ["PM-01", "PM-02", "PM-04"]) check(`reach: ${id} reaches HF exactly 1 (relation at) and both sides`, tagsOf(id)["relation:at"] > 0 && tagsOf(id)["relation:below"] > 0 && tagsOf(id)["relation:above"] > 0, tagsOf(id));
    check("reach: PM-11 exercises collateral, debt and threshold shocks together and apart", ["shocks:collateral_pct", "shocks:debt_pct", "shocks:lt_bps", "shocks:collateral_pct+debt_pct+lt_bps"].every((k) => tagsOf("PM-11")[k] > 0), tagsOf("PM-11"));
    const pm13 = tagsOf("PM-13");
    check("reach: PM-13 produces every outcome kind (computed, invalid_input, duplicate_input, no_position)", ["computed", "invalid_input", "duplicate_input", "no_position"].every((k) => pm13[`outcome:${k}`] > 0), pm13);
    check("reach: LH-01 reaches breached, at_threshold and healthy exactly", ["breached", "at_threshold", "healthy"].every((k) => tagsOf("LH-01")[`state:${k}`] > 0), tagsOf("LH-01"));
    // LH-02's values are below the 18-place step by construction, so an exact at_threshold is rare there (LH-01 covers it).
    check("reach: LH-02 reaches breached and healthy exactly", ["breached", "healthy"].every((k) => tagsOf("LH-02")[`state:${k}`] > 0), tagsOf("LH-02"));
    check("reach: LH-10 repeats collateral, debt and disputed claims", ["collateral", "debt", "dispute"].every((k) => tagsOf("LH-10")[`repeat:${k}`] > 0), tagsOf("LH-10"));
    check("reach: LH-04 sees strictly lower weighted collateral under a deeper shock", tagsOf("LH-04").strictly_lower > 0);
  }
  // ---- catalogue, interfaces and contract ----
  {
    check("contract: invariant catalogue is well formed", validateCatalogue().length === 0, validateCatalogue());
    check("contract: the injected SUT matches SUT_INTERFACE", validateSut(sut).length === 0, validateSut(sut));
    check("contract: the reference computes with INT-044's module, and one that names other arithmetic is refused", I.validateReference(defaultReference).length === 0 && defaultReference.arithmetic === NUMREF_VERSION && I.validateReference({ ...defaultReference, arithmetic: "own/1" }).length === 1);
    check("contract: the synthetic fixture source satisfies FIXTURE_INTERFACE", I.validateFixtureSource(syntheticFixtures).length === 0, I.validateFixtureSource(syntheticFixtures));
    check("contract: a fixture source that is not marked synthetic is refused", [false, undefined, "yes"].every((synthetic) => I.validateFixtureSource({ ...syntheticFixtures, synthetic }).length > 0));
    check("fixtures: amounts replayed by INT-045 are the ones its fixtures state (pool claim 1011, borrows 320, claims 3 and 306)", poolAmounts.claim === "1011.000000" && String(pool.borrows) === poolCase.expected.borrows && poolAmounts.borrows === "320.000000"
      && claimAmounts.join() === "3.000000000000000000,306.000000", { poolAmounts, claimAmounts });
    check("contract: an incomplete SUT or reference is refused", validateSut({ positionMeasures }).length > 0 && I.validateReference({ id: "x" }).length > 0);
    let refused = false; try { I.runInvariants({ sut: {}, seed: 1 }); } catch { refused = true; }
    check("contract: runInvariants refuses an invalid SUT before running anything", refused);
    const c = readJson("tools/intel/contracts/financial-invariants.v1.json");
    const pick = (s) => ({ id: s.id, area: s.area, sut: s.sut, statement: s.statement, applicability: s.applicability, units: s.units, rounding: s.rounding, fixture: s.fixture, known_divergences: s.known_divergences });
    check("contract: catalogue in financial-invariants.v1.json equals the module's", JSON.stringify(c.invariants) === JSON.stringify(INVARIANTS.map(pick)), { contract: c.invariants?.length });
    check("contract: areas, divergences and interfaces match", JSON.stringify(c.areas) === JSON.stringify(I.AREAS) && JSON.stringify(c.divergences) === JSON.stringify(DIVERGENCES)
      && JSON.stringify(c.interfaces.sut) === JSON.stringify(I.SUT_INTERFACE) && JSON.stringify(c.interfaces.reference.shape) === JSON.stringify(I.REFERENCE_INTERFACE) && JSON.stringify(c.interfaces.fixtures.shape) === JSON.stringify(I.FIXTURE_INTERFACE));
    check("contract: schemas and markers match", c.report.schema === I.REPORT_SCHEMA && c.counterexample_register.schema === P.REGISTER_SCHEMA
      && c.interfaces.reference.arithmetic === defaultReference.arithmetic && c.interfaces.reference.default_id === defaultReference.id && c.interfaces.fixtures.synthetic_only === true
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
    check("adversarial: dust debt (< 1e-8 base) keeps the exact HF and has no protocol-rounded one", dust.outcome === "computed" && dust.health_factor.exact === "80000000000/1" && dust.health_factor.protocol_wad === null && dust.health_factor.protocol_reason === "debt_below_base_unit", String(dust));
    const lhDust = scopeHealth([lhPos("c", "a", "collateral", "1", { threshold: "1" }), lhPos("d", "a", "debt", "0.000000000000000001")]).scopes[0];
    check("adversarial: loan-health dust debt (1e-18) is exact: HF 1e18, healthy", lhDust.state === "healthy", lhDust);
    const lh19 = scopeHealth([lhPos("c", "a", "collateral", "1.0000000000000000001"), lhPos("d", "a", "debt", "1")]).scopes[0];
    check("adversarial: loan-health value with 19 decimals is treated as missing (unknown), not rounded", lh19.state === "unknown" && lh19.missing_prices === 1, lh19);
    const lhHuge = scopeHealth([lhPos("c", "a", "collateral", "9".repeat(30), { threshold: "1" }), lhPos("d", "a", "debt", "9".repeat(30))]).scopes[0];
    check("adversarial: loan-health 1e30 values reach at_threshold exactly", lhHuge.state === "at_threshold" && lhHuge.health_factor === "1.0000", lhHuge);
    let rejected = 0; for (const v of [1, 1e21, "1e3", "0x10"]) { try { decimal.add(v, "1"); } catch { rejected++; } }
    check("adversarial: decimal.js refuses numbers and exponent/hex strings", rejected === 4);
    const pm8 = reports.find((x) => x.spec.id === "PM-08").r;
    check("adversarial: PM-08 accepts no display divergence, and the exact 0.994999999996 example displays 0.99", pm8.ok && Object.keys(pm8.known_divergences).length === 0
      && positionMeasures({ legs: [leg("c", "collateral", "1243.749999995"), leg("d", "debt", "1000")] }).health_factor.display === "0.99", pm8.known_divergences);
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
    check("docs: the page names the modules that the reference and the fixtures use, and what they lack", ["numref.js", "chainacct.js", "no health factor", "no price"].every((x) => doc.includes(x)) && !/provisional until/i.test(doc));
    check("docs: no github.com/DeFiScoring links and no real-time wording", !/github\.com\/DeFiScoring/i.test(doc) && !/real[- ]time/i.test(doc));
    check("docs: every mutant is listed", MUTANTS.every((m) => doc.includes(m.id)));
  }
  // ---- mutation check ----
  if (NO_MUTANTS) { console.log("SKIP  mutation check (--no-mutants)"); return; }
  {
    const t0 = Date.now();
    let report;
    try {
      report = await M.runMutants({
        root, mutants: MUTANTS,
        copy: ["package.json", "worker/lib", "test/lib/net-guard.mjs", "test/intel-financial-invariants.mjs", "tools/intel/finance", "tools/intel/lib/numref.js", "tools/intel/lib/chainacct.js", "tools/intel/lib/finmath.js", "test/fixtures/intel/chain", "tools/intel/contracts/financial-invariants.v1.json"],
        command: { args: ["--no-warnings", "--import", "./test/lib/net-guard.mjs", "test/intel-financial-invariants.mjs", "--properties-only"], env: { DEFI_NET_GUARD: "enforce" }, areaEnv: "INTEL_ONLY_AREA", timeoutMs: 60_000 },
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
