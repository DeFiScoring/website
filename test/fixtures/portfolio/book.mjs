// Synthetic portfolio fixture for #867–#870. Every value below is computed by
// the deterministic libraries from invented inputs; nothing is real.
//   subtotal of supported holdings  12,500.00 + 2,500.00 + 3,000.00 = 18,000.00
//   unsupported holding             H-04 on an unsupported chain (excluded, not zero)
//   breached loan                   scope B: HF 0.8000, deficit 500.00
//   flow-adjusted P&L               10,650 − 10,000 − 500 = 150.00
//   linked return                   (10,100/10,000) × (10,650/10,600) − 1
import { portfolioLoans } from "../../../worker/lib/loan-health.js";
import { netPnl } from "../../../worker/lib/flow-reconcile.js";
import { linkedReturn } from "../../../worker/lib/model-compare.js";
import { hashOf } from "../../../worker/lib/pi-hash.js";
import { conflictTable } from "../../../assets/js/pro/claim-groups.js";

export const T0 = Date.parse("2026-12-16T12:00:00Z");
const H = 3600_000;

export const POSITIONS = [
  { claim_id: "c-a1", account_id: "W1", protocol: "lend_fixture", scope: "account", side: "collateral", asset_id: "ETHX", value_usd: "12500", threshold: "0.8" },
  { claim_id: "d-a1", account_id: "W1", protocol: "lend_fixture", scope: "account", side: "debt", asset_id: "USDX", value_usd: "8000" },
  { claim_id: "c-b1", account_id: "W2", protocol: "lend_fixture", scope: "account", side: "collateral", asset_id: "ETHX", value_usd: "2500", threshold: "0.8" },
  { claim_id: "d-b1", account_id: "W2", protocol: "lend_fixture", scope: "account", side: "debt", asset_id: "USDX", value_usd: "2500" },
];
export const HOLDINGS = [
  { id: "H-01", alias: "W1", asset: "ETHX", value_usd: "12500.00", supported: true },
  { id: "H-02", alias: "W2", asset: "ETHX", value_usd: "2500.00", supported: true },
  { id: "H-03", alias: "W1", asset: "USDX", value_usd: "3000.00", supported: true },
  { id: "H-04", alias: "W3", asset: "BRIDGEX", value_usd: null, supported: false, reason: "chain not supported" },
];
export const VALUATION = { start: "10000", close: "10650", contributions: ["500"], withdrawals: [] };
export const PERIODS = [{ start: "10000", end: "10100", flow_after: "500" }, { start: "10600", end: "10650" }];

export function buildPortfolioStore({ now = T0 } = {}) {
  const loans = portfolioLoans(POSITIONS);
  const shocked = portfolioLoans(POSITIONS, { shock: { ETHX: "-0.15" } });
  const pnl = netPnl(VALUATION);
  const ret = linkedReturn(PERIODS);
  const snapshot = (revision, cutoff, extra = {}) => ({
    revision, cutoff: new Date(cutoff).toISOString(), method: { id: "pi-core", version: "1" },
    holdings: HOLDINGS.map((h) => ({ ...h })), subtotal_usd: "18000.00", unsupported: ["H-04"],
    coverage: { assessed_usd: "18000.00", holdings_total: 4, holdings_assessed: 3, state: "incomplete" },
    loans: structuredClone(loans), flow: { pnl_usd: pnl.pnl, linked_return_pct: ret.return_pct },
    provenance: [{ id: "src_chain_fixture", class: "chain" }, { id: "src_price_fixture", class: "price" }],
    // private fields that must never leave through MCP or the offline packet:
    notes: "advisor note: client nervous about ETHX", client_name: "C-017 Fixture Client",
    addresses: { W1: "0x00000000000000000000000000000000000000a1", W2: "0x00000000000000000000000000000000000000b2" },
    ...extra,
  });
  const flows = Array.from({ length: 7 }, (_, i) => ({ id: `F-${i + 1}`, alias: i % 2 ? "W2" : "W1", class: i === 6 ? "contribution" : i === 5 ? "internal" : "economic", asset: "USDX", amount: String(100 + i * 10) + ".00", tx_ref: `tx_ref_${i + 1}` }));
  const marketCutoff = new Date(now - 2 * H).toISOString();
  // Same family, window and time: #854 only calls comparable readings disputed.
  const observations = [["src_price_fixture", "market", "2500.00"], ["src_price_alt", "market", "2440.00"]];
  const reports = observations.map(([report_id, family, value], i) => ({ report_id: `rp-${i}`, origin_ref: report_id, lineage: "independent", first_observed_at: marketCutoff,
    claim: { subject: "ETHX", measure: "price_usd", family, value, unit: "USD", window: "point_in_time", at: marketCutoff } }));
  const [priceFinding] = conflictTable(reports, marketCutoff).rows;
  const books = new Map([
    ["book_north", { id: "book_north", alias: "North", tenant: "ten_fixture_a", holders: new Set(["usr_a"]), client_restricted: false,
      revisions: [snapshot("pr-north-1", now - 30 * H), snapshot("pr-north-2", now - 2 * H)], flows,
      scenarios: new Map([
        ["base", { id: "base", method: { id: "loan-health", version: "1" }, cutoff: new Date(now - 2 * H).toISOString(), revision: "pr-north-2", result: loans }],
        ["ethx_-15", { id: "ethx_-15", method: { id: "loan-health", version: "1" }, cutoff: new Date(now - 2 * H).toISOString(), revision: "pr-north-2", shock: { ETHX: "-0.15" }, result: shocked }],
        ["old_method", { id: "old_method", method: { id: "loan-health", version: "0" }, cutoff: new Date(now - 30 * H).toISOString(), revision: "pr-north-1", result: loans }],
      ]),
      claims: [
        { claim_id: "cl-1", mcp_subject: "lend_fixture|W2|account", measure: "loan_health_factor",
          statement: "Scope B is below its liquidation threshold", class: "supported", sources: [{ origin: "ledger", value: "0.8000" }] },
        { claim_id: "cl-2", mcp_subject: priceFinding.subject, measure: priceFinding.measure, statement: "ETHX price", class: "contested",
          disagreement: priceFinding.disputed, sources: priceFinding.entries.map((row) => ({ origin: reports.find((r) => r.report_id === row.report_id).origin_ref, value: row.value })) },
        { claim_id: "cl-3", mcp_subject: "H-04", measure: "holding_value_usd", statement: "Holding H-04 value", class: "unsupported", sources: [] },
      ] }],
    ["book_south", { id: "book_south", alias: "South", tenant: "ten_fixture_a", holders: new Set(["usr_a"]), client_restricted: true,
      revisions: [snapshot("pr-south-1", now - 2 * H)], flows: [], scenarios: new Map(), claims: [] }],
    ["book_stale", { id: "book_stale", alias: "Archive", tenant: "ten_fixture_a", holders: new Set(["usr_a"]), client_restricted: false,
      revisions: [snapshot("pr-stale-1", now - 20 * 24 * H)], flows: [], scenarios: new Map(), claims: [] }],
    ["book_east", { id: "book_east", alias: "East", tenant: "ten_fixture_b", holders: new Set(["usr_b"]), client_restricted: false,
      revisions: [snapshot("pr-east-1", now - 2 * H)], flows: [], scenarios: new Map(), claims: [] }],
  ]);
  const north = books.get("book_north");
  const current = north.revisions.at(-1), historical = north.revisions[0];
  for (const book of books.values()) {
    book.mcp_alias = book.alias;
    for (const rev of book.revisions) {
      rev.flows = [];
      rev.claims = [];
      rev.model_basis = { snapshot_hash: hashOf({ book: book.id, revision: rev.revision }), membership_version: 1, price_basis: "fixture_usd" };
      rev.scenarios = new Map([...book.scenarios].filter(([, model]) => model.revision === rev.revision)
        .map(([id, model]) => [id, { ...model, basis: { ...rev.model_basis } }]));
    }
  }
  current.flows = structuredClone(north.flows);
  current.claims = structuredClone(north.claims);
  historical.flows = [{ ...flows[0], id: "F-0", amount: "90.00" }];
  historical.claims = [{ ...north.claims[0], sources: [{ origin: "ledger", value: "0.8500" }] }];
  const receipts = new Map([
    ["run_fixture_1", { run_id: "run_fixture_1", payer_id: "pay_a", tenant: north.tenant, book: north.id, revision: current.revision, cutoff: current.cutoff,
      price_version: "synthetic-2026-12-15", lines: [{ task: "portfolio_analyst", model: "gpt-oss-20b", amount: "0.0029025",
        notes: { text: "analysis text never in a receipt" } }], total: "0.0029025", content: "analysis text never in a receipt" }],
  ]);
  const payerRoles = new Map([["pay_a", new Map([["usr_a", "payer_owner"], ["usr_viewer", "viewer"]])]]);
  const accountKinds = new Map([["ten_fixture_a", new Map([["usr_a", "pro"], ["usr_viewer", "pro"]])], ["ten_fixture_b", new Map([["usr_b", "pro"]])]]);
  const sharedSources = new Set(["src_chain_fixture", "src_price_fixture", "src_price_alt", "ledger"]);
  return { books, receipts, payerRoles, accountKinds, sharedSources, max_age_ms: 7 * 24 * H, digest: hashOf({ loans, pnl, ret }),
    accountKindFor: (tenant, user) => accountKinds.get(tenant)?.get(user), canShareSource: ({ source }) => sharedSources.has(source) };
}
