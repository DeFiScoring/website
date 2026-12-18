// Risk R5 (#764): holder-specific redemption rights. Synthetic stablecoin and RWA share class.
import { evaluateDossier, holderCategoryAt, SUSPEND } from "../worker/lib/risk/claim-dossier.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const cutoff = "2026-12-10T00:00:00Z";
const hist = (cat) => [{ category: cat, effective_at: "2026-01-01T00:00:00Z", recorded_at: "2026-01-01T00:00:00Z" }];
const fullAtt = { assets_at: "2026-12-09T00:00:00Z", reviewer: "rev_test_a", vintage: "2026-12-09", liabilities: true, priority: true, segregation: "segregated", seniority: "senior", net_backing: "1.02", recovery_low_pct: "90", recovery_high_pct: "100" };
const base = (over = {}) => ({
  instrument: { id: "ins_test_rwa_a", kind: "rwa_share", eligible_categories: ["qualified_purchaser"], route_limit: "500000" },
  holder: { id: "h_test", category_history: hist("qualified_purchaser"), verified: true },
  balance: "100000", register: { status: "consistent", reviewer: "rev_test_a", vintage: "2026-12-09" },
  attestation: fullAtt, nav: { as_of: "2026-12-09T12:00:00Z", max_age_hours: 24 }, freeze: { applies: false },
  permission: { expires_at: "2027-01-01T00:00:00Z" }, agreement: { available: true },
  payment_destination: "acct_test_1", remedies: "doc_test_remedies", data_rights: { redistribution: "not_permitted" }, ...over,
});

{
  const elig = evaluateDossier(base(), { cutoff });
  const inel = evaluateDossier(base({ holder: { id: "h_test", category_history: hist("retail"), verified: true } }), { cutoff });
  const unv = evaluateDossier(base({ holder: { id: "h_test", category_history: hist("qualified_purchaser"), verified: false } }), { cutoff });
  check("identical balance: eligible holder enters direct redemption", elig.decisions.redemption.state === "eligible" && elig.decisions.redemption.amount === "100000");
  check("explicitly ineligible holder does not", inel.decisions.redemption.state === "ineligible");
  check("unverified holder does not", unv.decisions.redemption.state === "unverified");
  check("secondary sale is a separate decision in all three", [elig, inel, unv].every((r) => r.decisions.secondary_sale.state === "separate"));
  const lim = evaluateDossier(base({ instrument: { ...base().instrument, route_limit: "40000" } }), { cutoff });
  check("route limit caps the eligible redemption amount", lim.decisions.redemption.amount === "40000");
}
{
  const r = evaluateDossier(base({ attestation: { assets_at: "2026-12-09T00:00:00Z", reviewer: "rev_test_b", vintage: "2026-12-09", segregation: "segregated", net_backing: "1.05", recovery_low_pct: "100" } }), { cutoff });
  const b = r.decisions.backing;
  check("asset-only attestation: assets observed", b.assets_observed.state === "evidenced");
  check("…cannot populate seniority, segregation, net backing", b.seniority.state === "unknown" && b.segregation.state === "unknown" && b.net_backing.state === "unknown" && b.net_backing.value === null);
  check("…or a recovery percentage", r.decisions.recovery.state === "withheld");
  check("each unknown recorded separately with reviewer and vintage", JSON.stringify(r.unknowns) === '["seniority","segregation","net_backing"]' && b.seniority.reviewer === "rev_test_b" && r.report.document_vintage === "2026-12-09", r.unknowns);
  const full = evaluateDossier(base(), { cutoff });
  check("with liability and priority evidence, recovery is supported", full.decisions.recovery.state === "supported" && full.unknowns.length === 0);
}
{
  const cases = [
    ["stale NAV", { nav: { as_of: "2026-12-01T00:00:00Z", max_age_hours: 24 } }, SUSPEND.STALE_NAV],
    ["applicable freeze", { freeze: { applies: true } }, SUSPEND.FREEZE],
    ["expired permission", { permission: { expires_at: "2026-12-01T00:00:00Z" } }, SUSPEND.PERMISSION_EXPIRED],
    ["conflicting register", { register: { status: "conflict" } }, SUSPEND.REGISTER_CONFLICT],
    ["unavailable private agreement", { agreement: { available: false } }, SUSPEND.AGREEMENT_UNAVAILABLE],
  ];
  for (const [name, over, reason] of cases) {
    const r = evaluateDossier(base(over), { cutoff });
    check(`${name} suspends the claim and propagates "${reason}" to the report`,
      r.decisions.redemption.state === "suspended" && r.decisions.recovery.state === "suspended" && r.report.suspended_reasons.includes(reason), r.report);
  }
}
{
  const history = [
    { category: "retail", effective_at: "2026-01-01T00:00:00Z", recorded_at: "2026-01-01T00:00:00Z" },
    { category: "qualified_purchaser", effective_at: "2026-11-01T00:00:00Z", recorded_at: "2026-11-15T00:00:00Z" },
  ];
  const c1 = "2026-11-10T00:00:00Z", c2 = "2026-12-10T00:00:00Z";
  const a = evaluateDossier(base({ holder: { id: "h", category_history: history, verified: true } }), { cutoff: c1 });
  const b = evaluateDossier(base({ holder: { id: "h", category_history: history, verified: true } }), { cutoff: c2 });
  check("category change at two cutoffs: earlier cutoff ineligible (change not yet recorded)", a.holder_category === "retail" && a.decisions.redemption.state === "ineligible");
  check("later cutoff eligible", b.holder_category === "qualified_purchaser" && b.decisions.redemption.state === "eligible");
  const again = evaluateDossier(base({ holder: { id: "h", category_history: history, verified: true } }), { cutoff: c1 });
  check("re-evaluating the earlier cutoff does not rewrite history", again.holder_category === "retail");
  check("asset rights are not conflated with data redistribution rights", b.decisions.redemption.state === "eligible" && b.data_rights.redistribution === "not_permitted");
  check("no category recorded before the cutoff → null", holderCategoryAt(history, "2025-01-01T00:00:00Z") === null);
}
{
  const stable = evaluateDossier(base({ instrument: { id: "ins_test_stable", kind: "stablecoin", eligible_categories: ["onboarded_institution"] },
    holder: { id: "h_s", category_history: hist("onboarded_institution"), verified: true }, payment_destination: null }), { cutoff });
  check("stablecoin fixture: eligible redemption but settlement evidence unknown without a payment destination",
    stable.decisions.redemption.state === "eligible" && stable.decisions.settlement.state === "unknown" && stable.decisions.settlement.missing.includes("payment_destination"));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
