// #850 isolated loan breaches. Synthetic positions only.
import * as L from "../worker/lib/loan-health.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const pos = (claim_id, account_id, side, value_usd, extra = {}) => ({ claim_id, account_id, protocol: "lend-x", scope: "account", side, asset_id: side === "debt" ? "ast_usdc" : "ast_eth", value_usd, threshold: side === "debt" ? undefined : "0.80", issuer: "iss_1", oracle: "orc_1", ...extra });
const AB = [pos("a-c", "acct_A", "collateral", "12500"), pos("a-d", "acct_A", "debt", "8000"), pos("b-c", "acct_B", "collateral", "2000"), pos("b-d", "acct_B", "debt", "2000")];

console.log("A at 1.25, B at 0.80 with a 400 deficit; no pooled HF");
const v = L.portfolioLoans(AB);
const sa = v.scopes.find((s) => s.account_id === "acct_A"), sb = v.scopes.find((s) => s.account_id === "acct_B");
check("A health 1.2500", sa.health_factor === "1.2500" && sa.state === "healthy", sa);
check("B health 0.8000, breached", sb.health_factor === "0.8000" && sb.state === "breached", sb);
check("B deficit 400.00", sb.deficit_usd === "400.00", sb);
check("B is ranked first and listed as breached", v.scopes[0].account_id === "acct_B" && v.breached.length === 1, v.breached);
check("no portfolio HF is produced (cross-scope suppressed)", v.cross_scope_health_factor === "suppressed" && !JSON.stringify(v).includes("1.16"), null);
// Independent recomputation of the misleading pooled figure, to show what is suppressed.
check("(the pooled figure would be 1.16: (12500+2000)×0.8/10000)", (14500 * 0.8) / 10000 === 1.16, null);

console.log("−15% on A alone; B price missing");
const shocked = L.scopeHealth(AB.map((p) => (p.account_id === "acct_A" ? { ...p, asset_id: p.side === "debt" ? "ast_usdc" : "ast_eth_a" } : p)), { shock: { ast_eth_a: "-0.15" } }).scopes;
const sha = shocked.find((s) => s.account_id === "acct_A");
check("A under −15%: 1.0625 with a 500 buffer", sha.health_factor === "1.0625" && sha.buffer_usd === "500.00", sha);
const noPrice = L.portfolioLoans(AB.map((p) => (p.claim_id === "b-c" ? { ...p, value_usd: null } : p)));
const nb = noPrice.scopes.find((s) => s.account_id === "acct_B");
check("B with a missing collateral price: state unknown, no HF", nb.state === "unknown" && nb.health_factor === null, nb);
check("B's known debt is preserved", nb.known_debt_usd === "2000.00" && noPrice.known_debt_usd === "10000.00", noPrice.known_debt_usd);
check("portfolio coverage is incomplete", noPrice.coverage === "incomplete", noPrice.coverage);

console.log("scopes, zero debt, exact threshold, wrappers");
const iso = [
  pos("m1-c", "acct_C", "collateral", "1000", { protocol: "iso-y", scope: "market", market: "m1" }), pos("m1-d", "acct_C", "debt", "900", { protocol: "iso-y", scope: "market", market: "m1" }),
  pos("m2-c", "acct_C", "collateral", "5000", { protocol: "iso-y", scope: "market", market: "m2" }), pos("m2-d", "acct_C", "debt", "100", { protocol: "iso-y", scope: "market", market: "m2" }),
];
const isoV = L.portfolioLoans(iso);
check("isolated markets in one account are separate scopes; m1 is breached (0.8889)", isoV.scopes.length === 2 && isoV.scopes[0].market === "m1" && isoV.scopes[0].health_factor === "0.8889", isoV.scopes);
const shared = L.portfolioLoans(iso.map((p) => ({ ...p, scope: "account" })));
check("the same positions under shared collateral net into one scope (4.8000)", shared.scopes.length === 1 && shared.scopes[0].health_factor === "4.8000", shared.scopes);
const two = L.portfolioLoans([pos("x1", "acct_D", "collateral", "100"), pos("x2", "acct_D", "debt", "50"), pos("y1", "acct_E", "collateral", "100"), pos("y2", "acct_E", "debt", "50")]);
check("two accounts in one protocol stay separate", two.scopes.length === 2, two.scopes.length);
check("zero debt: no_debt, no HF", L.scopeHealth([pos("z", "acct_F", "collateral", "10")]).scopes[0].state === "no_debt", null);
const exact = L.scopeHealth([pos("e1", "acct_G", "collateral", "1000"), pos("e2", "acct_G", "debt", "800")]).scopes[0];
check("exactly at threshold: 1.0000, at_threshold (not breached)", exact.health_factor === "1.0000" && exact.state === "at_threshold", exact);
const wrap = L.portfolioLoans([pos("claim-1", "acct_H", "collateral", "1000"), pos("claim-1", "acct_H", "collateral", "1000", { asset_id: "ast_aeth" }), pos("h-d", "acct_H", "debt", "400")]);
check("a wrapper and its underlying claim are counted once", wrap.scopes[0].known_collateral_usd === "1000.00" && wrap.duplicate_claims.join() === "claim-1", wrap.scopes[0]);
check("exposure keeps asset, protocol, issuer and oracle categories", wrap.exposure.gross_usd.issuer.iss_1 === "1000.00" && wrap.exposure.gross_usd.oracle.orc_1 === "1000.00", wrap.exposure);

console.log("projections agree at one revision");
const api = L.project(v, "api"), mob = L.project(v, "mobile"), csv = L.project(v, "export").split("\n");
const indep = { acct_A: (12500 * 0.8 / 8000).toFixed(4), acct_B: (2000 * 0.8 / 2000).toFixed(4) };
check("API rows match the independent recomputation", api.rows.every((r) => r.hf === indep[r.scope.split("|")[1]]), api.rows);
check("mobile cards carry the same HF values", mob.cards.map((c) => c.value).join() === api.rows.map((r) => r.hf).join(), mob.cards);
check("export carries the same HF values", csv.slice(1).map((l) => l.split(",")[2]).join() === api.rows.map((r) => r.hf).join(), csv);
check("no projection has a portfolio HF field", !/portfolio_h(ealth|f)/i.test(JSON.stringify([api, mob]) + csv.join()), null);

console.log("check 22: isolated breaches before aggregate summaries (#850)");
{
  // C is deep in breach, D barely; E (HF 10) and G (HF 2) are healthy. Pooled they look safe.
  const ps = [
    pos("c-c", "acct_C", "collateral", "500"), pos("c-d", "acct_C", "debt", "800"),
    pos("d-c", "acct_D", "collateral", "1180"), pos("d-d", "acct_D", "debt", "1000"),
    pos("e-c", "acct_E", "collateral", "125000"), pos("e-d", "acct_E", "debt", "10000"),
    pos("g-c", "acct_G", "collateral", "25000"), pos("g-d", "acct_G", "debt", "10000"),
  ];
  const w = L.portfolioLoans(ps);
  const ids = w.scopes.map((s) => s.account_id);
  check("both breached scopes come before any healthy one, worst first", ids.slice(0, 2).join() === "acct_C,acct_D" && w.breached.length === 2, w.scopes.map((s) => [s.account_id, s.health_factor]));
  check("healthy scopes order by health factor numerically (2 before 10)", ids.indexOf("acct_G") < ids.indexOf("acct_E"), ids);
  const keys = Object.keys(w);
  check("the view lists scopes and breaches before its debt totals", keys.indexOf("scopes") < keys.indexOf("known_debt_usd") && keys.indexOf("breached") < keys.indexOf("known_debt_usd"), keys);
  const api = L.project(w, "api"), mob = L.project(w, "mobile"), csv = L.project(w, "export").split("\n");
  check("API, mobile and export each lead with the breached scopes", api.rows[0].state === "breached" && mob.cards[0].badge === "breached" && csv[1].split(",")[1] === "breached", { api: api.rows[0], mob: mob.cards[0], csv: csv[1] });
  check("no projection carries a pooled or portfolio-wide health factor", !/cross_scope_health_factor|portfolio_h/i.test(JSON.stringify([api, mob]) + csv.join()) && w.cross_scope_health_factor === "suppressed", null);
}

console.log("exact isolated thresholds, totals and invalid valuation domains");
{
  const tiny = L.portfolioLoans([
    pos("a-c", "acct_A", "collateral", "100000000000000000001", { threshold: "1" }),
    pos("a-d", "acct_A", "debt", "100000000000000000000"),
  ]).scopes[0];
  check("strictly above threshold is healthy even when fixed-point HF display is 1.0000",
    tiny.state === "healthy" && tiny.health_factor === "1.0000", tiny);
  const near = L.portfolioLoans([
    pos("a-c", "acct_A", "collateral", "99.999", { threshold: "1" }), pos("a-d", "acct_A", "debt", "100"),
    pos("z-c", "acct_Z", "collateral", "99.997", { threshold: "1" }), pos("z-d", "acct_Z", "debt", "100"),
  ]);
  check("two breaches with the same displayed HF order by exact unrounded risk, and neither shows 1.0000",
    near.scopes.every((s) => s.health_factor === "0.9999" && s.deficit_usd === "0.01" && s.state === "breached") && near.scopes[0].account_id === "acct_Z", near.scopes);
  const rounded = L.portfolioLoans([
    pos("a-c", "acct_A", "collateral", "0.004"), pos("a-d", "acct_A", "debt", "0.004"),
    pos("b-c", "acct_B", "collateral", "0.004"), pos("b-d", "acct_B", "debt", "0.004"),
  ]);
  check("aggregate known and breached debt sum exact values before rounding",
    rounded.known_debt_usd === "0.01" && rounded.breached_debt_usd === "0.01", rounded);
  check("gross exposure also sums before rounding", rounded.exposure.gross_usd.asset.ast_eth === "0.01", rounded.exposure);
  const bad = [
    { value_usd: "-1" }, { threshold: "1.01" }, { threshold: "-0.1" },
  ];
  for (const extra of bad) {
    const r = L.portfolioLoans([pos("a-c", "acct_A", "collateral", "100", extra), pos("a-d", "acct_A", "debt", "50")]);
    check("invalid collateral value or threshold leaves the scope unknown and known debt intact",
      r.coverage === "incomplete" && r.scopes[0].state === "unknown" && r.known_debt_usd === "50.00", r.scopes);
  }
  for (const shock of ["invalid", "-1.01"]) {
    let r;
    try { r = L.portfolioLoans([pos("a-c", "acct_A", "collateral", "100"), pos("a-d", "acct_A", "debt", "50")], { shock: { ast_eth: shock } }); } catch {}
    check("invalid shock produces incomplete coverage rather than throwing or implying safety",
      r?.coverage === "incomplete" && r.scopes[0].state === "unknown" && r.known_debt_usd === "50.00", r);
  }
}

console.log("rows that share a claim id, or cannot be placed, never hide a loan (#850)");
{
  const order = (xs) => [xs, [...xs].reverse(), [xs[1], xs[0], ...xs.slice(2)]];
  // B owes 100 on 10 of collateral. Its debt row reuses the id of A's debt row.
  const reused = [pos("a-c", "acct_A", "collateral", "100"), pos("d", "acct_A", "debt", "10"), pos("b-c", "acct_B", "collateral", "10"), pos("d", "acct_B", "debt", "100")];
  for (const [i, xs] of order(reused).entries()) {
    const r = L.portfolioLoans(xs);
    check(`order ${i + 1}: a debt id used by two accounts leaves both unknown, never "no debt"`,
      r.coverage === "incomplete" && r.scopes.length === 2 && r.scopes.every((s) => s.state === "unknown" && s.health_factor === null) && r.conflicting_claims.join() === "d", r);
  }
  const twoValues = [pos("c", "acct_A", "collateral", "100"), pos("d", "acct_A", "debt", "10"), pos("d", "acct_A", "debt", "1000")];
  for (const [i, xs] of order(twoValues).entries()) {
    const r = L.portfolioLoans(xs);
    check(`order ${i + 1}: one debt reported with two values is unknown`, r.scopes[0].state === "unknown" && r.known_debt_usd === "0.00" && r.duplicate_claims.length === 0, r);
  }
  const other = L.portfolioLoans([...twoValues, pos("z-c", "acct_Z", "collateral", "80"), pos("z-d", "acct_Z", "debt", "100")]);
  check("a breach elsewhere is still ranked first with its own figures", other.scopes[0].account_id === "acct_Z" && other.scopes[0].state === "breached" && other.breached_debt_usd === "100.00", other.scopes);
  const c = { threshold: "0.80" };
  for (const [name, rows, reason] of [
    ["no claim id", [pos(undefined, "acct_A", "collateral", "1000"), pos(undefined, "acct_A", "debt", "5000")], "no_claim_id"],
    ["an unknown side", [pos("c", "acct_A", "collateral", "100", c), pos("d", "acct_A", "Debt", "5000", c)], "unknown_side"],
    ["an unknown scope", [pos("c", "acct_A", "collateral", "100", { scope: "pool" })], "unknown_scope"],
    ["an isolated market that is not named", [pos("c", "acct_A", "collateral", "5000", { scope: "market" }), pos("d", "acct_A", "debt", "100", { scope: "market" })], "no_market"],
  ]) {
    const r = L.portfolioLoans(rows);
    check(`a row with ${name} makes its scope unknown and is listed`, r.coverage === "incomplete" && r.scopes[0].state === "unknown" && r.unidentified.some((u) => u.reason === reason), r);
  }
  const same = L.scopeHealth([pos("c", "acct_A", "collateral", "100"), pos("c", "acct_A", "collateral", "100.00"), pos("d", "acct_A", "debt", "50")]);
  check("the same claim written with other trailing zeros still counts once", same.scopes[0].health_factor === "1.6000" && same.duplicate_claims.join() === "c", same);
  // One claim known as the token and as its wrapper; the shock names only one of them.
  const wrapped = [pos("c", "acct_A", "collateral", "100"), pos("c", "acct_A", "collateral", "100", { asset_id: "ast_wrapped" }), pos("d", "acct_A", "debt", "70")];
  for (const [i, xs] of order(wrapped).entries()) {
    const r = L.scopeHealth(xs, { shock: { ast_wrapped: "-0.5" } }).scopes[0];
    check(`order ${i + 1}: a shock on the wrapper reaches the claim counted under its underlying`, r.state === "breached" && r.weighted_collateral_usd === "40.00", r);
  }
  const packetless = L.exposureBy(reused);
  check("exposure counts each collateral once and does not depend on the disputed debt", packetless.gross_usd.asset.ast_eth === "110.00", packetless);
}

console.log("one protocol on two chains is two loans (#850)");
{
  const eth = { chain: "eip155:1" }, arb = { chain: "eip155:42161" };
  const rows = [pos("e-c", "acct_A", "collateral", "10000", eth), pos("a-c", "acct_A", "collateral", "50", arb), pos("a-d", "acct_A", "debt", "1000", arb)];
  const r = L.portfolioLoans(rows);
  check("collateral on one chain does not cover debt on the other", r.scopes.length === 2 && r.breached.length === 1 && r.scopes[0].chain === "eip155:42161" && r.scopes[0].health_factor === "0.0400" && r.scopes[1].state === "no_debt", r.scopes);
  const vague = L.portfolioLoans([...rows, pos("x-d", "acct_A", "debt", "7")]);
  check("one row without its chain makes every scope it could belong to unknown", vague.scopes.length === 3 && vague.scopes.every((s) => s.state === "unknown") && vague.unidentified.some((u) => u.reason === "no_chain"), vague.scopes);
  check("another account in the same protocol is not affected by it", L.portfolioLoans([...rows, pos("x-d", "acct_A", "debt", "7"), pos("b-c", "acct_B", "collateral", "100", eth), pos("b-d", "acct_B", "debt", "40", eth)]).scopes.find((s) => s.account_id === "acct_B").health_factor === "2.0000", null);
  const upper = "0x" + "AB".repeat(20), one = L.portfolioLoans([pos("c", upper, "collateral", "1000"), pos("d", upper.toLowerCase().replace("0X", "0x"), "debt", "100")]);
  check("one address in two spellings is one account", one.scopes.length === 1 && one.scopes[0].health_factor === "8.0000", one.scopes);
  check("without any chain the scope keeps its earlier key", L.scopeKey(pos("c", "acct_A", "collateral", "1")) === "lend-x|acct_A|account", null);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
