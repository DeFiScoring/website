// Risk R11 (#770): vault authority and senior/junior waterfall. Synthetic vault and tranched note.
import { readFileSync } from "node:fs";
import { vaultExposure, waterfall, seniorityFromName, redemptionTiming, syncReadings } from "../worker/lib/risk/vault-waterfall.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const vault = (roles = {}) => ({ assets: "100", allocations: { mkt_test_a: "30" }, caps: { mkt_test_a: "60" }, timelock_hours: 24,
  roles: { curator: { holder: "0xc", active: true }, allocator: { holder: "0xal", active: true }, guardian: { holder: "0xg", active: true }, ...roles } });
{
  const e = vaultExposure(vault(), "mkt_test_a");
  check("100 assets, 30 allocated, cap 60 → current exposure 30", e.current_exposure === "30");
  check("a further ≤30 is a reachable scenario, never a booked holding", e.reachable.additional === "30" && e.reachable.kind === "scenario" && e.reachable.booked === false);
  const d = vaultExposure(vault({ allocator: { holder: "0xal", active: false } }), "mkt_test_a");
  check("a disabled allocator changes the reachable amount to 0", d.reachable.additional === "0" && d.reachable.reason === "allocator_disabled" && d.current_exposure === "30");
  const rv = vaultExposure(vault({ curator: { holder: "0xc", active: false } }), "mkt_test_a");
  check("a revoked curator role also removes the reachable amount", rv.reachable.additional === "0" && rv.reachable.reason === "curator_revoked");
}
{
  const terms = { version: "terms_test_1", reviewed: true, order: ["junior", "senior"], tranches: { junior: "20", senior: "80" } };
  const sen = (l) => waterfall(terms, l).losses.senior;
  check("junior-first, junior 20 / senior 80: losses 15, 20, 35 → senior 0, 0, 15", sen("15") === "0" && sen("20") === "0" && sen("35") === "15");
  for (const l of ["15", "20", "35", "100", "120"]) {
    const w = waterfall(terms, l);
    check(`conservation incl. residual capital at loss ${l}`, w.conserved, w);
  }
  check("a loss above capital leaves an unabsorbed amount", waterfall(terms, "120").unabsorbed === "20");
  const miss = waterfall({ version: "t", reviewed: true, tranches: { junior: "20", senior: "80" } }, "35");
  check("missing order of priority withholds tranche recovery, preserving observed holdings", miss.state === "withheld" && miss.reason === "priority_order_missing" && miss.observed_holdings.senior === "80");
  check("a share named SENIOR is not evidence of seniority", seniorityFromName("SENIOR-test").state === "unknown");
}
{
  const before = redemptionTiming({ assets: "100", shares: "100", loss: "10", redeem_shares: "50", recognized_before_redeem: false });
  const after = redemptionTiming({ assets: "100", shares: "100", loss: "10", redeem_shares: "50", recognized_before_redeem: true });
  check("redemption before recognition pays 50 and moves the loss to remaining holders (price 0.8)", before.paid === "50" && before.remaining_price === "4/5", before);
  check("after recognition pays 45, remaining price 0.9", after.paid === "45" && after.remaining_price === "9/10", after);
  const capped = redemptionTiming({ assets: "100", shares: "100", loss: "0", redeem_shares: "50", recognized_before_redeem: true, queue_cap: "20" });
  check("a queue cap of 20 pays 20 and queues 30 shares", capped.paid === "20" && capped.queued_shares === "30", capped);
}
{
  const r = syncReadings({ shares: "100", price: "1", redeem_fee: "0.02", max_withdraw: "40", version: "vault_test_v1", manifest: "manifest_test_sha_abc" });
  check("synchronous fixture: conversion 100, fee-adjusted preview 98, withdrawal cap 40 — distinct", r.convert_to_assets.value === "100" && r.preview_redeem.value === "98" && r.max_withdraw.value === "40");
  check("each is tied to a version and a source manifest", Object.values(r).every((x) => x.version === "vault_test_v1" && x.manifest === "manifest_test_sha_abc"));
}

/* ---------- independent reference and refusals ---------- */
const oracle = JSON.parse(readFileSync(new URL("./fixtures/risk-ledger-oracle.json", import.meta.url), "utf8")); // scripts/oracle/ledger_oracle.py, frozen
const refused = (f) => { try { f(); return false; } catch (e) { return e instanceof RangeError; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
{
  const bad = oracle.waterfall.filter((c) => {
    const w = waterfall({ version: "t", reviewed: true, order: c.order, tranches: c.tranches }, c.loss);
    return !(w.conserved && w.unabsorbed === c.unabsorbed && Object.keys(c.tranches).every((n) => w.losses[n] === c.losses[n] && w.residual[n] === c.residual[n]));
  });
  check(`${oracle.waterfall.length} waterfalls match the independent reference exactly`, !bad.length, bad[0]);
  const off = oracle.redemption.map((c) => [c, redemptionTiming(c)]).filter(([c, o]) => !same(o, c.out));
  check(`${oracle.redemption.length} redemptions around a loss match it exactly`, !off.length, off[0]);
  const run = redemptionTiming({ assets: "100", shares: "100", loss: "50", redeem_shares: "80", recognized_before_redeem: false });
  check("80 redeemed at the old price with 50 left: 50 paid, 30 unpaid, the rest worth 0 and never less", same(run, { paid: "50", unpaid: "30", queued_shares: "0", remaining_price: "0" }), run);
  const all = redemptionTiming({ assets: "100", shares: "100", loss: "50", redeem_shares: "100", recognized_before_redeem: true });
  check("when every share leaves, there is no remaining price", all.paid === "50" && all.remaining_price === null, all);
  const terms = { version: "t", reviewed: true, order: ["j"], tranches: { j: "20" } };
  const r = { assets: "100", shares: "100", loss: "0", redeem_shares: "50", recognized_before_redeem: true };
  check("a negative loss, a loss above the assets, and more shares than exist are refused",
    refused(() => waterfall(terms, "-10")) && refused(() => redemptionTiming({ ...r, loss: "101" })) && refused(() => redemptionTiming({ ...r, redeem_shares: "101" })) && refused(() => redemptionTiming({ ...r, shares: "0" })));
  const over = vaultExposure({ ...vault(), allocations: { mkt_test_a: "30", mkt_test_b: "90" } }, "mkt_test_a").reachable;
  check("allocations above the assets give no reachable amount, not a negative one", over.additional === null && over.reason === "allocations_exceed_assets", over);
  const reach = (roles) => vaultExposure({ ...vault(), roles }, "mkt_test_a").reachable;
  const on = { active: true };
  check("a role that is not stated is unknown, not disabled and not active", reach({}).reason === "allocator_unknown" && reach({ allocator: on }).reason === "curator_unknown" && reach({ allocator: on }).additional === null && reach({ allocator: on, curator: on }).additional === "30");
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
