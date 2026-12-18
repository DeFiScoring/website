/* Deployment → chain join for #167 over #164 legs. Standalone:
 * `node test/deployment-chains.mjs`. Pure lines are fixture-only; the lines
 * that hand the result to #397's coverage kernel run only when
 * worker/lib/coverage.js exists (integrated), otherwise SKIP.
 * Synthetic deployments only. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chainOf, chainIndex, legsWithChain, coverageLegs } from "../worker/lib/deployment-chains.js";
import { nettedUniverse } from "../worker/lib/supply-netting.js";
import * as U from "./fixtures/cap/netting-universe.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const modes = { "fixture-only": 0, integrated: 0, skipped: 0 };
function check(mode, name, cond, detail) {
  modes[mode]++;
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + `[${mode}] ` + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const throws = (fn, Cls = Error) => { try { fn(); return false; } catch (e) { return e instanceof Cls; } };
const SOL = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

// Registry-shaped rows (#150 columns) for the #164 netting universe. The
// BASE native coin is on its own fixture chain; NOEV's bridged leg on
// eip155:10 is deliberately missing from the registry.
const { dep } = U;
const row = (id, ns, ref, extra = {}) => ({ id, chain_namespace: ns, chain_reference: ref, status: "active", ...extra });
const rows = [
  row(dep.s1, "eip155", "1"), row(dep.s2, "eip155", "10"), row(dep.s3, "solana", SOL), row(dep.s4, "eip155", "56"),
  row(dep.s5, "eip155", "137", { status: "withdrawn" }),
  row(dep.base, "bip122", "000000000019d6689c085ae165831e93"), row(dep.stk, "eip155", "1"), row(dep.wstk, "eip155", "1"),
  row(dep.wbase, "eip155", "1"), row(dep.rcpt, "eip155", "1"), row(dep.hint, "eip155", "1"), row(dep.orph, "eip155", "1"),
  row(dep.spam, "eip155", "1"), row(dep.b1, "eip155", "1"), row(dep.b2, "eip155", "42161"), row(dep.p1, "eip155", "1"),
  row(dep.p2, "eip155", "10"), row(dep.cya, "eip155", "1"), row(dep.cyb, "eip155", "1"), row(dep.n1, "eip155", "1"),
  // dep.n2 (NOEV bridged leg) has no registry row.
];

/* ---------------------------------------------------------------- pure */
check("fixture-only", "chainOf: CAIP-2 from the registry columns", chainOf(row("dep_x", "eip155", "42161")) === "eip155:42161" && chainOf(row("dep_y", "solana", SOL)) === `solana:${SOL}`);
check("fixture-only", "chainOf: malformed namespace or reference throws, never guessed",
  throws(() => chainOf(row("dep_x", "EIP155", "1")), TypeError) && throws(() => chainOf(row("dep_x", "eip155", "")), TypeError) && throws(() => chainOf({ id: "dep_x" }), TypeError));
const index = chainIndex(rows);
check("fixture-only", "chainIndex: one chain per deployment; a withdrawn deployment still maps to its chain", index.size === rows.length && index.get(dep.s5) === "eip155:137");
check("fixture-only", "chainIndex: the same id on two chains is a registry error",
  throws(() => chainIndex([row("dep_x", "eip155", "1"), row("dep_x", "eip155", "10")])));
check("fixture-only", "chainIndex: a repeated identical row is accepted", chainIndex([row("dep_x", "eip155", "1"), row("dep_x", "eip155", "1")]).size === 1);

const uni = nettedUniverse(U.assets, U.relationships, U.supplyObservations, U.prices, { asOf: U.AS_OF });
const stbl = uni.rows.find((r) => r.assetId === U.ids.stbl);
const j = legsWithChain(stbl.legs, index);
check("fixture-only", "STBL: every leg gets its chain; counted legs on eip155:1, eip155:10 and solana; complete",
  j.status === "complete" && j.unmapped.length === 0
  && JSON.stringify(j.legs.filter((l) => l.counted).map((l) => l.chain).sort()) === JSON.stringify(["eip155:1", "eip155:10", `solana:${SOL}`]), j);
check("fixture-only", "legsWithChain keeps every #164 field (leg, counted, supply, reason) unchanged",
  j.legs.every((l, i) => ["deploymentId", "leg", "counted", "supply", "reason"].every((k) => JSON.stringify(l[k]) === JSON.stringify(stbl.legs[i][k]))));
const noev = legsWithChain(uni.rows.find((r) => r.assetId === U.ids.noev).legs, index);
check("fixture-only", "NOEV: an uncounted leg without a registry row is listed but does not block",
  noev.unmapped.includes(dep.n2) && noev.status === "complete", noev);
const missingCounted = legsWithChain(stbl.legs, new Map([...index].filter(([k]) => k !== dep.s2)));
check("fixture-only", "a counted leg without a registry row → incomplete, chain null, listed (no split on partial information)",
  missingCounted.status === "incomplete" && missingCounted.unmapped.includes(dep.s2) && missingCounted.legs.find((l) => l.deploymentId === dep.s2).chain === null);
check("fixture-only", "legsWithChain refuses an index that is not a Map", throws(() => legsWithChain(stbl.legs, {}), TypeError));
const cl = coverageLegs(uni.rows, new Map([...index].filter(([k]) => k !== dep.s2)));
check("fixture-only", "coverageLegs: complete assets mapped; an asset with an unmapped counted leg listed as incomplete",
  cl.legs.has(U.ids.base) && !cl.legs.has(U.ids.stbl) && cl.incomplete.some((x) => x.assetId === U.ids.stbl && x.unmapped.includes(dep.s2)), cl.incomplete);

/* ---------------------------------------------------------------- integrated with #397 */
if (!fs.existsSync(path.join(root, "worker/lib/coverage.js"))) {
  for (const n of ["#397 splitByChain over joined #164 legs sums exactly to the cap", "#397 computeCoverage chain-sum invariant over the netted universe"]) {
    modes.skipped++; console.log(`SKIP  [integrated] ${n}  (worker/lib/coverage.js (#397) not in this tree)`);
  }
} else {
  const K = await import(pathToFileURL(path.join(root, "worker/lib/coverage.js")).href);
  const split = K.splitByChain(stbl.cap.value, j.legs);
  const micro = (s) => BigInt(s.replace(".", ""));
  check("integrated", "#397 splitByChain over joined #164 legs: three chains, bridged leg has no share, sums exactly to STBL's cap",
    split.status === "computed" && split.shares.length === 3 && !split.shares.some((s) => s.chain === "eip155:56")
    && split.shares.reduce((a, s) => a + micro(s.value), 0n) === micro(stbl.cap.value), split);
  const ranked = uni.rows.filter((r) => r.inUniverseTotal && r.cap?.status === "computed");
  const rowsC = ranked.map((r) => ({ subject_id: r.assetId, row_status: "ranked", reason: null, cap_value: r.cap.value }));
  const all = coverageLegs(uni.rows, index);
  const res = K.computeCoverage({ header: null, rows: rowsC, legs: all.legs });
  check("integrated", "#397 computeCoverage over the netted universe: chain sums + unattributed = cohort sum, exactly",
    res.invariants.chain_sum_exact && res.invariants.cohort_cap_sum === uni.total.value && res.invariants.unattributed.length === 0, res.invariants);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\nModes: fixture-only ${modes["fixture-only"]}, integrated ${modes.integrated}, skipped ${modes.skipped}`);
console.log(`${results.length - failed}/${results.length} passed${modes.skipped ? `, ${modes.skipped} skipped` : ""}`);
process.exit(failed ? 1 : 0);
