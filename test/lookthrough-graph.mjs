// Reviewed economic look-through graph (#749, evidence G6). Offline, synthetic.
// Every expected number below is computed by hand from
// test/fixtures/lookthrough-graph/portfolio.json; the arithmetic is in the comments.
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/lookthrough-graph.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as G from "../worker/lib/lookthrough-graph.js";
import * as D from "../worker/lib/decimal.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/lookthrough-graph/portfolio.json"), "utf8"));
const [rev1, rev2] = fx.revisions;
const clone = (x) => JSON.parse(JSON.stringify(x));
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const without = (rev, claimId) => { const r = clone(rev); r.claims = r.claims.filter((c) => c.id !== claimId); return r; };
const withClaim = (rev, id, patch) => { const r = clone(rev); r.claims = r.claims.map((c) => c.id === id ? { ...c, ...patch } : c); return r; };

// ── validation ──
check("both fixture revisions validate", G.validateRevision(rev1).ok && G.validateRevision(rev2).ok, [G.validateRevision(rev1), G.validateRevision(rev2)]);
{
  const bad = clone(rev1);
  bad.holdings[0].quantity = 2;                          // a number, not a decimal string
  bad.claims[0].evidence = "";
  bad.claims.push({ id: "clm_loop", from: "ast_eth", to: "ast_wrapeth", kind: "backing", state: "verified", evidence: "x" });
  bad.claims.push({ id: "clm_noscn", from: "ast_xrep", to: "ast_eth", kind: "backing", state: "scenario", evidence: "x" });
  const p = G.validateRevision(bad).problems.join(" | ");
  check("validation refuses a float quantity, a claim without evidence, a value cycle and an unnamed scenario",
    /quantity must be a non-negative decimal/.test(p) && /evidence is required/.test(p) && /cycle/.test(p) && /names its scenario/.test(p), p);
  check("an invalid revision is not usable", G.evaluate(bad, "verified").usable === false);
}

// ── wrapper and backing: principal is not doubled ──
const v1 = G.evaluate(rev1, "verified");
// ast_eth after look-through: direct 2×2000 + wrapper 1×2000 + collateral 1×2000 + bridged 0.5×2000 = 9000
check("verified view: ast_eth = 4000 direct + 2000 wrapper + 2000 collateral + 1000 bridged = 9000", v1.totals.by_asset.ast_eth === "9000", v1.totals.by_asset);
{
  const positiveLegs = D.sum(v1.legs.filter((l) => !l.debt).map((l) => l.value));
  const positiveHeld = D.sum(rev1.holdings.filter((h) => h.kind !== "debt").map((h) => D.mul(h.quantity, h.unit_value)));
  // held positive = 4000+2000+1051.2345+2000+1000+300+120 = 10471.2345; legs = held − 120 unresolved (xrep disputed)
  check("a wrapper and its backing do not double principal: positive legs + unresolved = positive holdings (10471.2345)",
    positiveHeld === "10471.2345" && D.add(positiveLegs, v1.totals.unresolved) === positiveHeld, { positiveLegs, positiveHeld });
  check("no wrapper identity survives in the verified view (it is replaced by its backing, not added to it)", !("ast_wrapeth" in v1.totals.by_asset));
}

// ── vault conversion at a common state ──
{
  const c = v1.conversions.find((x) => x.claim === "clm_vault");
  // 1000 shares × 1.0512345 = 1051.2345 gross; fee 0.1% = 1.0512345; net 1050.1832655; 2-decimal asset → 1050.18; residual 0.0032655
  check("vault: gross 1051.2345, fee 1.0512345, paid 1050.18, rounding residual 0.0032655, nothing unexplained",
    c.gross === "1051.2345" && c.fee === "1.0512345" && c.out_qty === "1050.18" && c.rounding_residual_qty === "0.0032655" && c.unexplained_value === "0", c);
  check("vault: in value = paid + fee + rounding residual, exactly",
    D.add(D.add(c.out_value, c.fee_value), c.rounding_residual_value) === c.in_value && c.in_value === "1051.2345", c);
  check("vault: the fee and the rounding residual are legs of their own, so conservation holds to the last digit",
    v1.legs.some((l) => l.role === "fee" && l.value === "1.0512345") && v1.legs.some((l) => l.role === "rounding_residual" && l.value === "0.0032655") && v1.conservation.ok);
  // Share marked above what the conversion pays: 1000 × 1.06 = 1060 held, 1051.2345 explained → 8.7655 unresolved.
  const above = clone(rev1); above.holdings.find((h) => h.id === "pos_vault").unit_value = "1.06";
  const ra = G.evaluate(above, "verified");
  check("vault marked above its conversion: the 8.7655 gap is an explicit unresolved residual, conservation still exact",
    ra.usable && ra.unresolved.some((u) => u.reason === "clm_vault:unexplained_at_common_state" && u.value === "8.7655"), ra.unresolved);
  // Marked below: 1000 × 1.04 = 1040 held but the mapping pays out 1051.2345 → 11.2345 created from nothing.
  const below = clone(rev1); below.holdings.find((h) => h.id === "pos_vault").unit_value = "1.04";
  const rb = G.evaluate(below, "verified");
  check("vault marked below its conversion: the mapping creates 11.2345, conservation fails and the view is blocked",
    rb.usable === false && rb.blocked_reason === "conservation_failed" && rb.conservation.created_value === "11.2345", rb.conservation);
  const cmp = G.compareViews(below, fx.expected).find((x) => x.view === "verified");
  check("a failing conservation test blocks use of that mapping: the view is reported blocked, unscored, with the duplicated value",
    cmp.usable === false && cmp.blocked_reason === "conservation_failed" && cmp.duplicate_value === "11.2345" && !("exposure_weighted_error" in cmp), cmp);
}

// ── custody creates no asset ──
check("a custody edge alone creates no separate asset: no leg or total for the custodian",
  !v1.legs.some((l) => /^dep_|^clm_custody/.test(l.asset_id)) && !Object.keys(v1.totals.by_asset).some((k) => !k.startsWith("ast_")) && v1.custody_only.includes("clm_custody"));
check("removing the custody edge leaves every asset total unchanged",
  JSON.stringify(G.evaluate(without(rev1, "clm_custody"), "verified").totals) === JSON.stringify(v1.totals));

// ── finite facility ──
{
  const f = v1.facilities[0];
  check("two claimants asking 80 each from one 100-unit facility get 100 combined (50 + 50), shortfall 60",
    f.allocated === "100" && f.requests.every((r) => r.allocated === "50") && f.shortfall === "60", f);
  const small = clone(rev1); small.facilities[0].requests = [{ holding: "pos_stable", quantity: "30" }, { holding: "pos_other_claimant", quantity: "40" }];
  const fs2 = G.evaluate(small, "verified").facilities[0];
  check("requests within capacity are filled in full (30 + 40 of 100)", fs2.allocated === "70" && fs2.shortfall === "0", fs2);
  const three = clone(rev1); three.facilities[0].requests = [1, 2, 3].map((i) => ({ holding: "pos_c" + i, quantity: "100" }));
  const f3 = G.evaluate(three, "verified").facilities[0];
  check("three claims of 100 on 100: allocations never exceed capacity after rounding", D.cmp(f3.allocated, "100") <= 0 && f3.requests.every((r) => r.allocated === "33.333333333333"), f3);
}

// ── dependencies counted in several risk totals, net assets unchanged ──
{
  const ex = Object.fromEntries(v1.dependencies.map((d) => [d.id, d.exposure]));
  // oracle serves ast_eth (9000) and ast_usdc (551.2345: 1050.18+1.0512345+0.0032655−800+300) → 9551.2345
  check("oracle exposure 9551.2345, bridge operator 1000, vault administrator 1051.2345 (through the looked-through share)",
    ex.dep_oracle === "9551.2345" && ex.dep_bridge_op === "1000" && ex.dep_vault_admin === "1051.2345", ex);
  const depSum = D.sum(Object.values(ex));
  check("dependency totals overlap and exceed net assets, and net assets do not change", D.cmp(depSum, v1.totals.net_assets) > 0 &&
    G.evaluate({ ...clone(rev1), dependencies: [] }, "verified").totals.net_assets === v1.totals.net_assets, { depSum, net: v1.totals.net_assets });
}

// ── hypothetical edge, masking, correction ──
{
  const noHyp = G.evaluate(without(rev1, "clm_xrep_hyp"), "verified");
  check("a hypothetical edge changes only its scenario: the verified view is identical with or without it",
    G.graphHash({ ...noHyp, revision_id: null }) === G.graphHash({ ...v1, revision_id: null }));
  const sc = G.evaluate(rev1, "scenario", { scenario: "assume_backed" });
  check("the scenario view follows the hypothetical edge: ast_usdc 551.2345 + 120 = 671.2345, nothing unresolved",
    sc.totals.by_asset.ast_usdc === "671.2345" && sc.totals.unresolved === "0" && sc.scenario === "assume_backed");
  check("another scenario name does not pick the edge up", G.evaluate(rev1, "scenario", { scenario: "other" }).totals.unresolved === "120");
  check("the disputed link leaves an explicit unresolved share (120 at ast_xrep, reason names the claim)",
    v1.unresolved.length === 1 && v1.unresolved[0].value === "120" && v1.unresolved[0].reason === "clm_xrep:disputed");
  const masked = G.evaluate(withClaim(rev1, "clm_bridge", { state: "masked" }), "verified");
  check("masking the bridge link leaves 1000 unresolved with reason masked; conservation exact",
    masked.unresolved.some((u) => u.value === "1000" && u.reason === "clm_bridge:masked") && masked.conservation.ok);
  const mcmp = G.compareViews(withClaim(rev1, "clm_bridge", { state: "masked" }), fx.expected).find((x) => x.view === "verified");
  check("masking hides the bridge operator: it is reported as a missed dependency", JSON.stringify(mcmp.missed_dependencies) === '["dep_bridge_op"]', mcmp);

  const before = G.graphHash(G.evaluate(rev1, "verified"));
  check("revisionAsOf: before the correction is known, rev_001; after, rev_002",
    G.revisionAsOf(fx.revisions, "2026-12-02T00:00:00Z").revision_id === "rev_001" && G.revisionAsOf(fx.revisions, "2026-12-04T00:00:00Z").revision_id === "rev_002" &&
    G.revisionAsOf(fx.revisions, "2026-11-30T00:00:00Z") === null);
  check("the correction is a new revision (supersedes rev_001); the earlier cutoff still replays exactly",
    rev2.supersedes === "rev_001" && G.graphHash(G.evaluate(G.revisionAsOf(fx.revisions, "2026-12-02T00:00:00Z"), "verified")) === before);
  const v2 = G.evaluate(rev2, "verified");
  check("after the correction the verified view resolves ast_xrep: ast_usdc 671.2345, unresolved 0", v2.totals.by_asset.ast_usdc === "671.2345" && v2.totals.unresolved === "0");
}

// ── metrics by view (rev_001, reference = fixture expected answers) ──
{
  const m = Object.fromEntries(G.compareViews(rev1, fx.expected, { scenario: "assume_backed" }).map((x) => [x.view, x]));
  // gross reference = 9000 + 671.2345 = 9671.2345
  // verified: |551.2345 − 671.2345| = 120 → 120 / 9671.2345 = 0.012408 (6 dp)
  // direct: |6000−9000| + |−500−671.2345| + 1051.2345 + 1000 + 2000 + 120 = 8342.469 → 0.862606
  check("exposure-weighted error by view: direct 0.862606, verified 0.012408, scenario 0",
    m.direct.exposure_weighted_error === "0.862606" && m.verified.exposure_weighted_error === "0.012408" && m.scenario.exposure_weighted_error === "0", m);
  // alert: ast_usdc share of net assets > 0.065. reference 671.2345/9671.2345 = 0.069405 → alert; verified 0.057 → no alert.
  check("alert reversals by view: direct and verified reverse the reference alert, scenario does not",
    m.direct.alert_reversed && m.verified.alert_reversed && !m.scenario.alert_reversed && m.scenario.alert === "alert");
  check("no usable view duplicates principal (duplicate value 0) and none misses a dependency",
    ["direct", "verified", "scenario"].every((k) => m[k].duplicate_value === "0" && m[k].missed_dependencies.length === 0));
}

// ── reviewers: disagreement kept as data; review status separate from fixture correctness ──
{
  const c = G.compareMappings(fx.mappings.a, fx.mappings.b);
  check("two mappings of ast_xrep differ in share and state; both kept, unresolved 0 vs 60, not resolved here",
    !c.agree && c.disagreements.some((d) => d.link === "ast_xrep>ast_usdc:backing" && d.kind === "differs_share") &&
    c.disagreements.some((d) => d.kind === "differs_state") && c.unresolved["synthetic-a"] === "0" && c.unresolved["synthetic-b"] === "60", c);
  check("the vault mapping agrees between the two mappings", !c.disagreements.some((d) => d.link.startsWith("ast_vshare")));
  check("review status is recorded apart from fixture correctness: these checks pass, and the status stays not_reviewed",
    v1.review.status === "not_reviewed" && G.REVIEW_STATUS.includes("independent_review"));
}

// ── no probability, determinism, debt, refusals ──
{
  const keys = [];
  const walk = (o) => { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { keys.push(k); walk(v); } };
  walk(G.evaluate(rev1, "verified")); walk(G.compareViews(rev1, fx.expected));
  check("no topology score or probability appears in any output", !keys.some((k) => /prob|likelihood|default_rate|loss_rate|score/i.test(k)), keys.filter((k) => /prob|score/i.test(k)));
  check("deterministic: the same revision gives the same hash", G.graphHash(G.evaluate(clone(rev1), "verified")) === G.graphHash(v1));
  check("the debt stays a negative leg of −800, outside duplicate detection", v1.legs.some((l) => l.debt && l.value === "-800"));
  let threw = 0;
  try { G.evaluate(rev1, "nope"); } catch { threw++; }
  try { G.evaluate(rev1, "scenario"); } catch { threw++; }
  check("evaluate refuses an unknown view and a scenario view with no scenario", threw === 2);
  check("the unresolved view lists only what is unresolved", G.evaluate(rev1, "unresolved").legs.length === 0 && G.evaluate(rev1, "unresolved").totals.net_assets === "120");
}

// ── a split nobody stated, shares outside [0, 1], and chains too long to follow ──
{
  const base = { ...clone(rev1), facilities: [], dependencies: [], unit_values: { ast_p: "1", ast_q: "1", ast_r: "1" }, holdings: [{ id: "pos_p", holder: "hld_a", asset_id: "ast_p", quantity: "100", unit_value: "1" }] };
  const cl = (id, to, state, x = {}) => ({ id, from: "ast_p", to, kind: "backing", state, rate: "1", evidence: "synthetic", ...x });
  const ev = (claims, view = "verified", o) => G.evaluate({ ...clone(base), claims }, view, o);
  const mixed = ev([cl("clm_a", "ast_q", "verified"), cl("clm_b", "ast_r", "disputed")]);
  check("a verified and a disputed claim with no stated share: all 100 stays unresolved, none goes to the verified asset",
    mixed.usable && mixed.totals.unresolved === "100" && !mixed.totals.by_asset.ast_q && mixed.unresolved[0].reason === "share_not_stated:clm_b:disputed", mixed);
  const split = ev([cl("clm_a", "ast_q", "verified", { share: "0.6" }), cl("clm_b", "ast_r", "disputed", { share: "0.4" })]);
  check("…with stated shares: 60 to the verified asset, 40 unresolved", split.totals.by_asset.ast_q === "60" && split.totals.unresolved === "40", split.totals);
  const covered = ev([cl("clm_a", "ast_q", "disputed"), cl("clm_h", "ast_q", "scenario", { scenario: "s" })], "scenario", { scenario: "s" });
  check("…a scenario claim to the same target covers the disputed one", covered.totals.by_asset.ast_q === "100" && covered.totals.unresolved === "0", covered.totals);
  const unrated = ev([cl("clm_a", "ast_q", "verified", { rate: undefined })]);
  check("a followed claim with no conversion rate is not one to one: the amount is unresolved", unrated.totals.unresolved === "100" && unrated.unresolved[0].reason === "rate_not_stated:clm_a" && !unrated.totals.by_asset.ast_q, unrated);
  for (const share of ["1.5", "-0.5", 0.5, "x"]) check(`a share of ${JSON.stringify(share)} is refused`, ev([cl("clm_a", "ast_q", "verified", { share })]).usable === false);
  check("shares of 0 and 1 are allowed", ev([cl("clm_a", "ast_q", "verified", { share: "1" }), cl("clm_b", "ast_r", "verified", { share: "0" })]).totals.by_asset.ast_q === "100");
  const chain = (n) => { const id = (i) => `ast_c${i}`; return G.evaluate({ ...clone(base), unit_values: Object.fromEntries(Array.from({ length: n + 1 }, (_, i) => [id(i), "1"])), holdings: [{ ...base.holdings[0], asset_id: id(0) }], claims: Array.from({ length: n }, (_, i) => ({ ...cl(`clm_c${i}`, id(i + 1), "verified"), from: id(i) })) }, "verified"); };
  check("a chain of 9 claims is followed to its end", chain(9).totals.by_asset.ast_c9 === "100" && chain(9).totals.unresolved === "0", chain(9).totals);
  check("a longer chain stops, and what lies beyond is unresolved, not shown as final", chain(11).totals.unresolved === "100" && chain(11).unresolved[0].reason === "depth_limit" && chain(11).legs.length === 0, chain(11).totals);
}

console.log(`\n${pass}/${pass + fail} lookthrough-graph checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "lookthrough-graph", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
