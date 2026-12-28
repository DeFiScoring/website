// Precision-safe capitalization arithmetic (#163). Synthetic values only.
import { readFileSync } from "node:fs";
import {
  CAP_MATH_VERSION, OUTPUT_SCALE, CAP_STATUS, MEASURES,
  circulatingCapUsd, parValueUsd, sumCaps, compareCaps, roundHalfEven, formatFixed, parseDecimal,
} from "../worker/lib/cap-math.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const throws = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };
const USD = (amount) => ({ amount, currency: "USD" });

// Independent reference: schoolbook multiplication on digit strings, so the
// golden vectors are not checked against the library's own BigInt path.
function mulStrings(a, b) {
  const r = new Array(a.length + b.length).fill(0);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    const p = (a.charCodeAt(i) - 48) * (b.charCodeAt(j) - 48) + r[i + j + 1];
    r[i + j + 1] = p % 10; r[i + j] += Math.floor(p / 10);
  }
  return r.join("").replace(/^0+(?=\d)/, "");
}
function refExact(base, decimals, price) {
  const [pi, pf = ""] = price.split(".");
  const digits = mulStrings(base, pi + pf);
  const scale = decimals + pf.length;
  const padded = digits.padStart(scale + 1, "0");
  let s = scale ? padded.slice(0, -scale) + "." + padded.slice(-scale) : padded;
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
}

// Deterministic PRNG for property tests.
let seed = 163;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const digits = (n) => { let s = String(1 + Math.floor(rnd() * 9)); for (let i = 1; i < n; i++) s += Math.floor(rnd() * 10); return s; };

// ---- golden vector: 30-digit supply, 18 decimals, 6-decimal price ----------
{
  const base = "123440863086563086123456789012";        // 30 digits (synthetic)
  const price = "1.000000";
  const r = circulatingCapUsd({ base, decimals: 18 }, USD(price));
  const ref = refExact(base, 18, price);
  check("golden: exact value matches an independent digit-string reference", r.status === "computed" && r.exact === ref, { exact: r.exact, ref });
  check("golden: published value is the exact value rounded once to 6 places",
    r.value === "123440863086.563086" && r.scale === OUTPUT_SCALE && r.rounding === "half-even", r.value);
  // The same computation through floating point loses the trailing micro-units.
  const floaty = Math.round((Number(base) / 1e18) * Number(price) * 1e6);
  check("golden: floating point would not reproduce the micro-USD digits", String(floaty) !== "123440863086563086", floaty);
  const p2 = circulatingCapUsd({ base: "98765432109876543210987654321", decimals: 18 }, USD("2345.678901"));
  check("golden 2: exact digit-for-digit against the reference",
    p2.exact === refExact("98765432109876543210987654321", 18, "2345.678901"), p2.exact);
}

// ---- depeg ---------------------------------------------------------------
{
  const supply = { base: "1000000000000000", decimals: 6 }; // 1,000,000,000.000000 units
  const depeg = circulatingCapUsd(supply, USD("0.8700"));
  check("depeg: cap uses the observed 0.87, not par", depeg.value === "870000000.000000" && depeg.measure === MEASURES.circulatingMarketCap, depeg);
  const par = parValueUsd(supply, { amount: "1", currency: "USD" });
  check("depeg: a par-valued figure is a separately named measure", par.value === "1000000000.000000" && par.measure === MEASURES.parValue && par.measure !== depeg.measure, par);
  const healthy = circulatingCapUsd(supply, USD("1.0000"));
  check("depeg: rank inputs move with the observed price", compareCaps(depeg, healthy) < 0);
  check("depeg: summing a market cap with a par value is a unit mismatch", sumCaps([depeg, par]).status === CAP_STATUS.unitMismatch);
}

// ---- decimals and size range ---------------------------------------------
for (const d of [0, 6, 8, 18, 36]) {
  const base = digits(40);
  const r = circulatingCapUsd({ base, decimals: d }, USD("3.141592"));
  check(`decimals ${d}, 40-digit supply: exact`, r.status === "computed" && r.exact === refExact(base, d, "3.141592"), { d, exact: r.exact });
}
check("decimals 37 rejected", circulatingCapUsd({ base: "1", decimals: 37 }, USD("1")).reason === "decimals-out-of-range");
{
  const big = "9".repeat(78); // beyond 64-bit and beyond uint256 range of digits
  const r = circulatingCapUsd({ base: big, decimals: 0 }, USD("999999.999999"));
  check("values far beyond 64-bit stay exact", r.exact === refExact(big, 0, "999999.999999"), r.exact);
}

// ---- rounding and ordering -----------------------------------------------
{
  const a = circulatingCapUsd({ base: "1000000000000000001", decimals: 18 }, USD("1.0000001")); // 1.000000100…0001
  const b = circulatingCapUsd({ base: "1000000000000000002", decimals: 18 }, USD("1.0000001"));
  check("equal at the published precision", a.value === b.value, [a.value, b.value]);
  check("…but sort keys differ deterministically by exact value", a.sortKey < b.sortKey && compareCaps(a, b) === -1, [a.sortKey, b.sortKey]);
  check("half-even rounding: 0.5 → 0, 1.5 → 2, 2.5 → 2, 2.51 → 3",
    roundHalfEven(5n, 1, 0) === 0n && roundHalfEven(15n, 1, 0) === 2n && roundHalfEven(25n, 1, 0) === 2n && roundHalfEven(251n, 2, 0) === 3n);
  check("formatFixed pads small values", formatFixed(5n, 6) === "0.000005" && formatFixed(1234567n, 6) === "1.234567");
  // Sort keys order like numbers across magnitudes.
  const vals = ["0", "0.000001", "0.5", "1", "9.99", "10", "123456789", "1000000000000"].map((p) =>
    p === "0" ? circulatingCapUsd({ base: "0", decimals: 0 }, USD("1")) : circulatingCapUsd({ base: "1", decimals: 0 }, USD(p)));
  const sorted = [...vals].sort(compareCaps).map((x) => x.exact);
  check("sort keys order numerically across magnitudes", sorted.join() === vals.map((x) => x.exact).join(), sorted);
}

// ---- zero, bad input, numbers --------------------------------------------
{
  const z = circulatingCapUsd({ base: "0", decimals: 18 }, USD("2.5"));
  check("zero supply → observed-zero (not missing)", z.status === CAP_STATUS.observedZero && z.value === "0.000000", z);
  check("zero price → rejected-input (no market observation)", circulatingCapUsd({ base: "1", decimals: 0 }, USD("0.000")).reason === "price-zero");
  for (const bad of ["-1", "1e18", "", "0x10", "1.", ".5", "01", " 1"]) {
    check(`malformed price ${JSON.stringify(bad)} rejected`, circulatingCapUsd({ base: "1", decimals: 0 }, USD(bad)).status === CAP_STATUS.rejectedInput);
  }
  for (const bad of ["-1", "1.5", "1e3", "", "abc"]) {
    check(`malformed supply ${JSON.stringify(bad)} rejected`, circulatingCapUsd({ base: bad, decimals: 0 }, USD("1")).status === CAP_STATUS.rejectedInput);
  }
  check("a JavaScript number for price throws", throws(() => circulatingCapUsd({ base: "1", decimals: 0 }, { amount: 1.5, currency: "USD" })));
  check("a JavaScript number for supply throws", throws(() => circulatingCapUsd({ base: 1000, decimals: 0 }, USD("1"))));
  check("a JavaScript number for an FX rate throws", throws(() => circulatingCapUsd({ base: "1", decimals: 0 }, { amount: "1", currency: "EUR" },
    { base: "EUR", quote: "USD", rate: 1.1, date: "2026-12-01", kind: "fiat" })));
  check("no state yields a number", typeof circulatingCapUsd({ base: "1", decimals: 0 }, USD("1")).value === "string");
}

// ---- FX ------------------------------------------------------------------
{
  const supply = { base: "2000000", decimals: 0 };
  const eur = { amount: "0.50", currency: "EUR" };
  const fx = { base: "EUR", quote: "USD", rate: "1.0850", date: "2026-12-01", kind: "fiat", source: "synthetic-fx" };
  const r = circulatingCapUsd(supply, eur, fx);
  check("non-USD quote with an FX observation → converted, FX date recorded",
    r.status === "computed" && r.value === "1085000.000000" && r.fx.date === "2026-12-01" && r.fx.rate === "1.0850", r);
  const miss = circulatingCapUsd(supply, eur);
  check("non-USD quote without FX → missing-fx, no 1:1 fallback", miss.status === CAP_STATUS.missingFx && !("value" in miss), miss);
  check("FX for the wrong pair → unit-mismatch", circulatingCapUsd(supply, eur, { ...fx, base: "GBP" }).status === CAP_STATUS.unitMismatch);
  check("FX implied from a stablecoin price is refused", circulatingCapUsd(supply, eur, { ...fx, kind: "stablecoin-implied" }).reason === "fx-not-fiat-observation");
  check("FX without its date is refused", circulatingCapUsd(supply, eur, { ...fx, date: undefined }).reason === "fx-date-missing");
  check("FX passed with a USD price → unit-mismatch", circulatingCapUsd(supply, USD("1"), fx).status === CAP_STATUS.unitMismatch);
  const src = readFileSync(new URL("../worker/lib/cap-math.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  check("the library never returns a rate of 1 on failure", !/rate\s*[:=]\s*['"]?1['"]?\b/.test(src) && !/\|\|\s*1\b/.test(src) && !/\?\?\s*1\b/.test(src));
  check("no floating-point conversion of inputs in the library (Number(, parseFloat, Math.)",
    !/\bNumber\(|parseFloat|parseInt|\bMath\./.test(src), src.match(/.*(Number\(|parseFloat|parseInt|Math\.).*/g));
}

// ---- exact, order-independent sums ----------------------------------------
{
  const caps = Array.from({ length: 1000 }, () => circulatingCapUsd(
    { base: digits(10 + Math.floor(rnd() * 25)), decimals: [0, 6, 8, 18][Math.floor(rnd() * 4)] },
    USD(digits(1 + Math.floor(rnd() * 6)) + "." + digits(1 + Math.floor(rnd() * 8)))));
  check("1,000 synthetic caps all computed", caps.every((c) => c.status === "computed"));
  const ref = sumCaps(caps);
  let same = true;
  for (let k = 0; k < 25; k++) {
    const shuffled = [...caps];
    for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]; }
    const s = sumCaps(shuffled);
    if (s.exact !== ref.exact || s.value !== ref.value || s.sortKey !== ref.sortKey) same = false;
  }
  check("sum of 1,000 shuffled caps is identical for every permutation (25 shuffles)", same && ref.terms === 1000, ref.exact);
  check("summing a USD cap with a non-computed term is refused, not skipped",
    sumCaps([caps[0], circulatingCapUsd({ base: "1", decimals: 0 }, { amount: "1", currency: "EUR" })]).status === CAP_STATUS.rejectedInput);
  check("an empty sum is observed-zero", sumCaps([]).status === CAP_STATUS.observedZero);
}

// ---- additivity property ---------------------------------------------------
{
  let exactOk = true, boundOk = true, bad = null;
  const ulp = 1n;
  for (let i = 0; i < 2000; i++) {
    const d = [0, 6, 8, 18, 36][i % 5];
    const a = digits(1 + Math.floor(rnd() * 39)), b = digits(1 + Math.floor(rnd() * 39));
    const p = USD(digits(1 + Math.floor(rnd() * 5)) + "." + digits(1 + Math.floor(rnd() * 12)));
    const ab = (BigInt(a) + BigInt(b)).toString();
    const cab = circulatingCapUsd({ base: ab, decimals: d }, p);
    const ca = circulatingCapUsd({ base: a, decimals: d }, p), cb = circulatingCapUsd({ base: b, decimals: d }, p);
    const s = sumCaps([ca, cb]);
    if (s.exact !== cab.exact) { exactOk = false; bad = bad || { a, b, d, p, s: s.exact, cab: cab.exact }; }
    const pv = (x) => parseDecimal(x.value).int;
    const diff = pv(cab) - (pv(ca) + pv(cb));
    if (diff > ulp || diff < -ulp) { boundOk = false; bad = bad || { diff: String(diff) }; }
  }
  check("property: exact cap(a+b, p) = cap(a, p) + cap(b, p) (2,000 cases)", exactOk, bad);
  check("property: rounded values agree within one final-rounding unit (1e-6 USD)", boundOk, bad);
}

// ---- stamping ---------------------------------------------------------------
{
  const r = circulatingCapUsd({ base: "1", decimals: 0 }, USD("1"));
  check("every result carries the library version for the observation row", r.libVersion === CAP_MATH_VERSION);
  const again = circulatingCapUsd({ base: "1", decimals: 0 }, USD("1"));
  check("recomputing from the same inputs reproduces the stored strings exactly", JSON.stringify(r) === JSON.stringify(again));
  const doc = readFileSync(new URL("../docs/data-contracts/capitalization.md", import.meta.url), "utf8");
  check("contract doc states rounding mode, internal representation, output precision and version",
    doc.includes("half-even") && doc.includes(`${OUTPUT_SCALE} decimal places`) && doc.includes(`Library version: ${CAP_MATH_VERSION}`) && /BigInt/.test(doc));
}

// ---- boundary cases (#163) -------------------------------------------------
{
  const one = { base: "1", decimals: 0 };
  // Missing inputs get a typed reason; none becomes a number.
  for (const [label, sup, pr, reason] of [
    ["price null", one, null, "price-missing"],
    ["price undefined", one, undefined, "price-missing"],
    ["supply null", null, USD("1"), "supply-missing"],
    ["supply undefined", undefined, USD("1"), "supply-missing"],
    ["price amount null", one, USD(null), "price-not-decimal"],
    ["supply base null", { base: null, decimals: 0 }, USD("1"), "supply-not-base-unit-integer"],
  ]) {
    const r = circulatingCapUsd(sup, pr);
    check(`boundary: ${label} is rejected-input (${reason}), with no value`, r.status === CAP_STATUS.rejectedInput && r.reason === reason && r.value === undefined, r);
  }
  // A cap below one micro-USD is computed, publishes 0.000000, and keeps its
  // exact value: it is not an observed zero and still orders above one.
  const tiny = circulatingCapUsd(one, USD("0.0000001"));
  const zero = circulatingCapUsd({ base: "0", decimals: 0 }, USD("1"));
  check("boundary: a sub-micro cap is computed and publishes 0.000000", tiny.status === CAP_STATUS.computed && tiny.value === "0.000000", tiny);
  check("boundary: the sub-micro cap keeps its exact value", tiny.exact === "0.0000001", tiny.exact);
  check("boundary: a sub-micro cap is not an observed zero and sorts above one", zero.status === CAP_STATUS.observedZero && compareCaps(tiny, zero) > 0, { tiny, zero });
  check("boundary: half-even at the micro digit (0.0000005 → 0.000000, 0.0000015 → 0.000002)",
    circulatingCapUsd(one, USD("0.0000005")).value === "0.000000" && circulatingCapUsd({ base: "3", decimals: 0 }, USD("0.0000005")).value === "0.000002");
  // Price precision: up to MAX_INPUT_SCALE (30) places is exact; beyond is refused, never truncated.
  const p30 = "0.123456789012345678901234567890";
  const r30 = circulatingCapUsd(one, USD(p30));
  check("boundary: a 30-place price is kept exactly and rounded once", r30.status === CAP_STATUS.computed && r30.value === "0.123457" && r30.exact === "0.12345678901234567890123456789", r30);
  const r31 = circulatingCapUsd(one, USD(p30 + "1"));
  check("boundary: a price with more than 30 places is refused, not truncated", r31.status === CAP_STATUS.rejectedInput && r31.reason === "price-scale-too-large", r31);
  // BigInt and non-string inputs are a caller error, not a silent conversion.
  check("boundary: a BigInt supply throws", throws(() => circulatingCapUsd({ base: 10n, decimals: 0 }, USD("1"))));
  check("boundary: a BigInt price throws", throws(() => circulatingCapUsd({ base: "10", decimals: 0 }, { amount: 1n, currency: "USD" })));
  check("boundary: decimals given as a string are refused", circulatingCapUsd({ base: "10", decimals: "18" }, USD("1")).reason === "decimals-out-of-range");
  check("boundary: a negative zero price is not a decimal", circulatingCapUsd(one, USD("-0")).reason === "price-not-decimal");
  // The published methodology page links the rounding rule.
  const meth = readFileSync(new URL("../methodology.md", import.meta.url), "utf8");
  check("methodology page states the rounding rule (#163)", /\{#cap-arithmetic\}/.test(meth) && /never treated as a zero/.test(meth) && /half-even/.test(meth) && /6 decimal places/.test(meth));
}

const failed = results.filter((r) => !r.ok).length;
// ---- the methodology page states the library's rounding (#163) -------------------
{
  const { OUTPUT_SCALE, ROUNDING } = await import("../worker/lib/cap-math.js");
  const fsm = await import("node:fs");
  const meth = fsm.readFileSync(new URL("../methodology.md", import.meta.url), "utf8");
  const contract = fsm.readFileSync(new URL("../docs/data-contracts/capitalization.md", import.meta.url), "utf8");
  const sec = meth.slice(meth.indexOf("### 7.1 Ranking and ties"), meth.indexOf("### 7.2"));
  check("methodology §7.1 states the library's rounding mode and output precision",
    ROUNDING === "half-even" && /\*\*half-even\*\*/.test(sec) && sec.includes(`**${OUTPUT_SCALE} decimal places**`), sec.slice(0, 200));
  // A reader cannot open a file of the repository: the page links its own
  // section on the arithmetic, and that section must state the same rule.
  const cap = meth.slice(meth.indexOf("{#cap-arithmetic}"), meth.indexOf("### 7.8"));
  check("methodology §7.1 links the arithmetic section, which states the library's mode and precision, and the contract still has its section",
    sec.includes("](#cap-arithmetic)") && cap.includes(ROUNDING) && cap.includes(`${OUTPUT_SCALE} decimal places`)
      && contract.includes("### Internal representation and rounding"));
  check("methodology names no file of the repository", !/`(?:docs|test|worker|scripts)\/[^`]*`/.test(meth), meth.match(/`(?:docs|test|worker|scripts)\/[^`]*`/)?.[0]);
  check("the contract states the same mode and precision as the library",
    contract.includes(`**half-even**`) && contract.includes(`**${OUTPUT_SCALE} decimal places**`));
  check("methodology §7.1 says missing FX is never 1 and stablecoins are priced, not at par",
    /missing-fx/.test(sec) && /never assumed/.test(sec) && /not at par/.test(sec));
}

console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
