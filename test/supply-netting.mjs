// Double-count prevention kernel (#164). Synthetic values only; see
// test/fixtures/cap/netting-universe.mjs for the universe and its
// hand-computed oracle.
import { readFileSync } from "node:fs";
import {
  NETTING_RULES_VERSION, NETTING_STATUS, REASONS,
  nettedSupply, nettedUniverse, detectCycles,
} from "../worker/lib/supply-netting.js";
import { CAP_MATH_VERSION } from "../worker/lib/cap-math.js";
import * as U from "./fixtures/cap/netting-universe.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const throwsType = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };

const { ids, dep, oracle, AS_OF } = U;
const run = (opts = {}) => nettedUniverse(U.assets, U.relationships, U.supplyObservations, U.prices, { asOf: AS_OF, ...opts });
const uni = run();
const row = (id) => uni.rows.find((r) => r.assetId === id);
const ID_RE = /^(ast|dep|col|ent|prt)_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

// ---- identity contract (#149) --------------------------------------------------
check("fixture IDs follow the #149 shape (prefix + 26 Crockford chars, 128-bit)",
  [...Object.values(ids), ...Object.values(dep)].every((x) => ID_RE.test(x)));

// ---- universe oracle ------------------------------------------------------------
for (const [id, want] of Object.entries(oracle.status)) {
  check(`status of ${U.label(id)} is ${want}`, row(id).status === want, { got: row(id).status, reasons: row(id).reasons });
}
check("netted universe total equals the hand-computed total exactly",
  uni.total.value === oracle.total && uni.total.exact === oracle.totalExact, uni.total);
check("naive (un-netted) total equals the hand-computed naive total",
  uni.naiveTotal.value === oracle.naive, uni.naiveTotal);
{
  const diff = BigInt(uni.naiveTotal.value.replace(".", "")) - BigInt(uni.total.value.replace(".", ""));
  check("naive − netted equals exactly the planted duplicate amount", diff === BigInt(oracle.planted) * 1_000_000n, String(diff));
}
check("only the expected rows enter the total",
  JSON.stringify(uni.rows.filter((r) => r.inUniverseTotal && r.cap).map((r) => r.assetId).sort()) === JSON.stringify([...oracle.inTotal].sort()));
check("every row outside the total is listed with a reason (nothing dropped silently)",
  uni.notInTotal.length === U.assets.length - oracle.inTotal.length && uni.notInTotal.every((x) => typeof x.reason === "string" && x.reason));
check("total and rows carry rules and cap-math versions",
  uni.rulesVersion === NETTING_RULES_VERSION && uni.capMathVersion === CAP_MATH_VERSION && uni.rows.every((r) => r.rulesVersion === NETTING_RULES_VERSION));

// ---- cross-chain stablecoin issuance ----------------------------------------------
{
  const s = row(ids.stbl);
  check("cross-chain issuance: counted = sum of the three native legs, exact across 6/18 decimals",
    JSON.stringify(s.counted) === JSON.stringify(oracle.stblCounted), s.counted);
  const native = s.legs.filter((l) => l.leg === "native" && l.counted).map((l) => l.deploymentId).sort();
  check("no native leg is dropped", JSON.stringify(native) === JSON.stringify([dep.s1, dep.s2, dep.s3].sort()), native);
  const br = s.excluded.find((x) => x.deploymentId === dep.s4);
  check("bridged leg is listed and excluded with a reason", br && br.leg === "bridged" && br.reason === REASONS.bridgedLeg, br);
  const leg4 = s.legs.find((l) => l.deploymentId === dep.s4);
  check("bridged leg names the escrowed leg it is backed by and the evidence", leg4.backedBy === dep.s1 && leg4.evidence.startsWith("fixture://"), leg4);
  check("bridged leg reconciles with its escrow (different decimals, exact)", s.residuals.length === 1 && s.residuals[0].reconciled === true && s.residuals[0].residual.base === "0", s.residuals);
  const w = s.excluded.find((x) => x.deploymentId === dep.s5);
  check("withdrawn deployment is listed as excluded, never counted", w && w.reason === REASONS.withdrawn, w);
  // Per-chain coverage: counted legs sum to the asset total (#168 scenario 7).
  const sum = s.legs.filter((l) => l.counted).reduce((acc, l) => acc + BigInt(l.supply.base) * 10n ** BigInt(18 - l.supply.decimals), 0n);
  check("per-chain counted legs sum to the asset's counted supply", sum.toString() === s.counted.base);
  check("stablecoin cap uses its observed price, not par", s.cap.value === "1373625.499500", s.cap);
}

// ---- wrapped, receipt, rebasing vs wrapped ------------------------------------------
{
  const wb = row(ids.wbase);
  check("wrapped token: visible with a `wrapped` representation flag pointing at its underlying",
    wb.representation && wb.representation.kind === "wrapped" && wb.representation.of === ids.base && wb.representation.ratio === "1" && wb.counted, wb.representation);
  check("wrapped token: kept out of the universe total (underlying counted once)", !wb.inUniverseTotal && row(ids.base).inUniverseTotal);
  check("wrapped token keeps its own cap for display", wb.cap && wb.cap.status === "computed");
  const r = row(ids.rcpt);
  check("reserve-backed receipt: `reserve-backed-receipt` of the stablecoin, netted from totals",
    r.representation.kind === "reserve-backed-receipt" && r.representation.of === ids.stbl && !r.inUniverseTotal, r.representation);
  const ws = row(ids.wstk);
  check("rebasing vs wrapped staking token: one exposure (STK counted), the rate-bearing wrapper flagged with its ratio",
    row(ids.stk).inUniverseTotal && !ws.inUniverseTotal && ws.representation.ratio === "1.15");
  check("closed historical edges are ignored (WBASE no longer wraps STK)", wb.representation.of === ids.base);
}

// ---- missing canonical mappings and evidence -----------------------------------------
check("untyped ticker hint without an edge → backing-unknown / representation-unmapped, counted withheld",
  row(ids.hint).reasons.includes(REASONS.unmapped) && row(ids.hint).counted === null && row(ids.hint).cap === null);
check("edge to an asset outside the universe → backing-unknown / canonical-not-in-universe",
  row(ids.orph).reasons.includes(REASONS.canonicalMissing) && row(ids.orph).counted === null);
check("bridge edge with an empty evidence locator → backing-unknown, nothing netted by assumption",
  row(ids.noev).reasons.includes(REASONS.noEvidence) && row(ids.noev).counted === null);
{
  const disputed = U.relationships.map((e) => (e.from_id === ids.wbase && e.state === "current" ? { ...e, state: "disputed" } : e));
  const r = nettedSupply(U.assets.find((a) => a.id === ids.wbase), disputed, U.supplyObservations, { asOf: AS_OF });
  check("a disputed representation edge → backing-unknown / relationship-disputed", r.status === NETTING_STATUS.backingUnknown && r.reasons.includes(REASONS.disputed), r);
}
{
  const bare = U.relationships.map((e) => (e.from_id === ids.wbase && e.state === "current" ? { ...e, evidence_locator: "  " } : e));
  const r = nettedSupply(U.assets.find((a) => a.id === ids.wbase), bare, U.supplyObservations, { asOf: AS_OF });
  check("a wrapper edge without evidence → backing-unknown, not netted", r.status === NETTING_STATUS.backingUnknown && r.reasons.includes(REASONS.noEvidence) && r.counted === null, r);
}
{
  const twoBridges = [...U.relationships, { ...U.relationships[0], to_id: dep.s2 }];
  const r = nettedSupply(U.assets.find((a) => a.id === ids.stbl), twoBridges, U.supplyObservations, { asOf: AS_OF });
  check("a leg bridged from two sources → backing-unknown (duplicate representation unresolved)", r.status === NETTING_STATUS.backingUnknown && r.reasons.includes(REASONS.duplicateUnresolved), r.reasons);
}
{
  const foreign = U.relationships.map((e) => (e.from_id === dep.s4 ? { ...e, to_id: dep.b1 } : e));
  const r = nettedSupply(U.assets.find((a) => a.id === ids.stbl), foreign, U.supplyObservations, { asOf: AS_OF });
  check("a bridged leg backed by another asset's deployment is not netted", r.status === NETTING_STATUS.backingUnknown && r.reasons.includes(REASONS.bridgeTarget), r.reasons);
}

// ---- a representation is "counted via" its canonical asset only when that asset is counted ----
{
  const at = AS_OF, leg = (id) => ({ id, decimals: 0 });
  const obs = (subject_id, base, measure = "circulating") => ({ subject_id, measure, base, decimals: 0, observed_at: at, status: "observed" });
  const edge = (kind, from_id, to_id) => ({ kind, from_id, to_id, state: "current", evidence_locator: "fixture:edge", valid_from: "2020-01-01T00:00:00.000Z" });
  const usd = (amount) => ({ price: { amount, currency: "USD" } });
  const CAN = { id: "ast_CAN", deployments: [leg("d1"), leg("d2")] }, W1 = { id: "ast_W1", deployments: [leg("d3")] }, W2 = { id: "ast_W2", deployments: [leg("d4")] };
  const edges = [edge("bridged_from", "d2", "d1"), edge("wraps", "ast_W1", "ast_CAN"), edge("wraps", "ast_W2", "ast_W1")];
  const seen = [obs("d1", "1000"), obs("d2", "300"), obs("d2", "300", "escrow"), obs("d3", "200"), obs("d4", "50")];
  const all = { ast_CAN: usd("2"), ast_W1: usd("2"), ast_W2: usd("2") };
  const at2 = (can, o, p) => { const u = nettedUniverse([can, W1, W2], edges, o, p, { asOf: at }); return { total: u.total.value, of: (id) => u.notInTotal.find((n) => n.assetId === id) }; };
  const good = at2(CAN, seen, all);
  check("canonical counted: a wrapper and a wrapper of the wrapper are both counted via it", good.total === "2000.000000" &&
    good.of("ast_W1").counted_via === "ast_CAN" && good.of("ast_W2").reason === REASONS.representation, [good.of("ast_W1"), good.of("ast_W2")]);
  const cases = [["has no price", CAN, seen, { ast_W1: usd("2"), ast_W2: usd("2") }], ["is excluded by policy", { ...CAN, exclusion: { reason: "policy" } }, seen, all],
    ["is withheld as unreconciled", CAN, seen.map((o) => (o.measure === "escrow" ? { ...o, base: "10" } : o)), all]];
  for (const [what, can, o, p] of cases) {
    const u = at2(can, o, p);
    check(`canonical ${what}: its wrappers are not said to be counted, and nothing enters the total`, u.total === "0.000000" &&
      ["ast_W1", "ast_W2"].every((id) => u.of(id).reason === REASONS.underlyingNotCounted && !("counted_via" in u.of(id))) && u.of("ast_W1").underlying === "ast_CAN", [u.of("ast_W1"), u.of("ast_W2")]);
  }
}

// ---- exclusions, reconciliation, partial, cycles -------------------------------------
check("inclusion-policy exclusion: out of total and naive total, listed with its reason",
  !row(ids.spam).inUniverseTotal && uni.notInTotal.some((x) => x.assetId === ids.spam && x.reason === REASONS.excludedByPolicy));
{
  const b = row(ids.brdg);
  check("escrow < bridged supply → unreconciled with the residual shown (300 − 250 = 50 tokens)",
    b.residuals[0].residual.base === "50000000" && b.residuals[0].reconciled === false && b.reasons.includes(REASONS.residual), b.residuals);
  check("unreconciled policy (rules 1.1.0): withheld — no counted supply, no cap, out of the total, residual still shown",
    !b.inUniverseTotal && b.counted === null && b.cap === null && uni.notInTotal.some((x) => x.assetId === ids.brdg && x.reason === NETTING_STATUS.unreconciled));
  const tol = nettedSupply(U.assets.find((a) => a.id === ids.brdg), U.relationships, U.supplyObservations, { asOf: AS_OF, tolerance: { base: "50000000", decimals: 6 } });
  check("residual within the tolerance reconciles", tol.status === NETTING_STATUS.netted && tol.residuals[0].reconciled === true, tol);
  const noEsc = nettedSupply(U.assets.find((a) => a.id === ids.brdg), U.relationships, U.supplyObservations.filter((o) => o.measure !== "escrow"), { asOf: AS_OF });
  check("missing escrow observation → unreconciled / escrow-unobserved, residual null (not zero)",
    noEsc.status === NETTING_STATUS.unreconciled && noEsc.residuals[0].residual === null && noEsc.reasons.includes(REASONS.escrowMissing), noEsc);
}
check("missing supply on one native leg → partial, no counted supply, no cap (never understated)",
  row(ids.part).counted === null && row(ids.part).cap === null && row(ids.part).reasons.includes(REASONS.supplyMissing));
{
  const conflict = [...U.supplyObservations, { ...U.supplyObservations.find((o) => o.subject_id === dep.base), base: "1" }];
  const r = nettedSupply(U.assets.find((a) => a.id === ids.base), U.relationships, conflict, { asOf: AS_OF });
  check("two different supplies at the same instant → partial / conflicting, not a guess", r.status === NETTING_STATUS.partial && r.reasons.includes(REASONS.conflicting), r);
}
check("two-node wrapper loop → both cycle-detected, withheld", row(ids.cya).counted === null && row(ids.cyb).counted === null && row(ids.cya).reasons.includes(REASONS.cycle));
check("detectCycles names exactly the loop nodes", JSON.stringify(detectCycles(U.relationships)) === JSON.stringify([ids.cya, ids.cyb].sort()));
check("a deployment bridged from a deployment of the same asset is not a cycle",
  !detectCycles(U.relationships, new Map([[dep.s4, ids.stbl], [dep.s1, ids.stbl]])).includes(ids.stbl));
check("underlying_of is read in reverse: X underlying_of Y plus X wraps Y is a loop",
  detectCycles([{ kind: "underlying_of", from_id: ids.base, to_id: ids.wbase, state: "current" }, { kind: "wraps", from_id: ids.base, to_id: ids.wbase, state: "current" }]).length === 2);

// ---- as-of ---------------------------------------------------------------------------
{
  const before = run({ asOf: U.T0 - 2 });
  const w = before.rows.find((r) => r.assetId === ids.wbase);
  check("as-of before the current edges: the closed historical edge applies (WBASE wrapped STK then)", w.representation && w.representation.of === ids.stk, w.representation);
  check("as-of before any observation: every row withheld, total is an empty (zero-term) sum",
    before.rows.every((r) => r.counted === null) && before.total.terms === 0);
}

// ---- determinism, purity, input guards -------------------------------------------------
{
  let seed = 164;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const shuffle = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  const ref = JSON.stringify(uni);
  let same = true;
  for (let k = 0; k < 25; k++) {
    const assets = shuffle(U.assets).map((a) => ({ ...a, deployments: shuffle(a.deployments) }));
    const out = nettedUniverse(assets, shuffle(U.relationships), shuffle(U.supplyObservations), U.prices, { asOf: AS_OF });
    if (JSON.stringify(out) !== ref) { same = false; break; }
  }
  check("output is byte-identical for 25 shuffles of assets, legs, edges and observations", same);
  const snapshot = JSON.stringify([U.assets, U.relationships, U.supplyObservations, U.prices]);
  run();
  check("kernel does not mutate its inputs", JSON.stringify([U.assets, U.relationships, U.supplyObservations, U.prices]) === snapshot);
}
check("a JavaScript number for a supply throws",
  throwsType(() => nettedSupply({ id: ids.base, deployments: [{ id: dep.base, decimals: 18 }] }, [], [{ subject_id: dep.base, measure: "circulating", base: 1000, decimals: 18, observed_at: 1, status: "observed" }])));
check("a JavaScript number for the tolerance throws",
  throwsType(() => nettedSupply(U.assets[0], U.relationships, U.supplyObservations, { tolerance: { base: 5, decimals: 6 } })));
check("malformed supply string → partial, never coerced to zero",
  nettedSupply({ id: ids.base, deployments: [{ id: dep.base, decimals: 18 }] }, [], [{ subject_id: dep.base, measure: "circulating", base: "-5", decimals: 18, observed_at: 1, status: "observed" }]).status === NETTING_STATUS.partial);
{
  const src = readFileSync(new URL("../worker/lib/supply-netting.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  const offenders = ["Number(", "parseFloat", "parseInt", "toFixed", "Math.pow", "Math.round", "Math.floor"].filter((t) => src.includes(t));
  // Math.min is used only on Tarjan's integer indices, never on quantities.
  check("no floating-point conversion or rounding on quantities in the kernel", offenders.length === 0, offenders);
  check("kernel is pure: no fetch, env, D1 or KV access", !/\bfetch\(|\benv\.|\.prepare\(|\bKV\b/.test(src));
}
{
  const doc = readFileSync(new URL("../docs/methodology/capitalization-double-counting.md", import.meta.url), "utf8");
  check("rules document carries the kernel's rules version", doc.includes(`Rules version: ${NETTING_RULES_VERSION}`));
  check("rules document names every status and reason code",
    Object.values(NETTING_STATUS).every((s) => doc.includes("`" + s + "`")) && Object.values(REASONS).every((r) => doc.includes("`" + r + "`")),
    [...Object.values(NETTING_STATUS), ...Object.values(REASONS)].filter((x) => !doc.includes("`" + x + "`")));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
