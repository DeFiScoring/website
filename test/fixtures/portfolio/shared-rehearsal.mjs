// Adapters from the #871 sealed fixture to the candidate contracts used by #872.
import { readFileSync } from "node:fs";
import { reportFixture } from "../pro-acceptance/report.mjs";
import { sealView } from "../../../worker/lib/portfolio-cutoff.js";
import { reconcile, netPnl } from "../../../worker/lib/flow-reconcile.js";
import { portfolioLoans, scopeKey } from "../../../worker/lib/loan-health.js";
import { linkedReturn } from "../../../worker/lib/model-compare.js";
import { hashOf } from "../../../worker/lib/pi-hash.js";
import { buildRevision } from "../../../assets/js/pro/revision.js";
import { dec, fixed } from "../../../assets/js/pro/canon.js";
import { defaultLayout, previewModel, setNotes } from "../../../assets/js/pro/composer.js";
import { toJSON } from "../../../assets/js/pro/export.js";
import { buildStore, AUTH_A, quotaCounter } from "../distribution/store.mjs";
import { routeV2 } from "../../../worker/lib/ratings-v2.js";
import { offlineRights } from "./offline-export.mjs";
import { prepareOfflineJSON } from "../../../worker/lib/pro/offline-export.js";

export const fixture = JSON.parse(readFileSync(new URL("../pro-acceptance/two-wallet.json", import.meta.url), "utf8"));
export const A = "lend-x|W1|account";
export const B = "lend-x|W2|account";

export function specimen() {
  const setup = reportFixture(fixture);
  const { CUT, book, snapshot, view, bridge, holdings, wrapped, loanRows, members, refOf, scenarios } = setup;
  const first = buildRevision(setup.input).revision;
  const block = { height: 21000000, hash: "0xreplacement" };
  const marketRows = [{ market: "lend-x", replacement_collateral_usd: "2600" }];
  const replace = (read) => read.kind === "wallet" ? { ...read, branch: block }
    : read.kind === "market" ? { ...read, rows: marketRows, input_hash: hashOf(marketRows) } : read;
  const seal = (reads) => sealView({ tenant_id: fixture.tenant_id, snapshot, membership_version: book.version,
    cutoff: CUT, policy: fixture.policy, reads, supersedes: view.view_hash });
  const mixed = seal(fixture.reads.map((r) => r.key === setup.acct("B") ? replace(r) : r));
  const replacement = seal(fixture.reads.map(replace));
  const basis = { view_hash: replacement.view_hash };
  const correctedLoans = loanRows.map((row) => row.claim_id === "c_b_eth_col" ? { ...row, value_usd: "2600" } : row);
  const correctedFlow = reconcile({ members, movements: fixture.movements, branch: { id: "replacement", head_hash: block.hash },
    include_account_attribution: true });
  const corrected = bridge({ view: replacement, holdings: holdings.map((h) => ({ ...h, basis })), wrapped: { ...wrapped, basis },
    loans: { basis, positions: correctedLoans }, flows: { basis, result: correctedFlow } });
  const second = buildRevision({ ...corrected.input, scenarios, parent_revision: first.digest }).revision;
  const wallet = new Map([[refOf("A"), "W1"], [refOf("B"), "W2"]]);
  const sourceWallet = new Map([[setup.acct("A"), "W1"], [setup.acct("B"), "W2"]]);
  const project = (revision, rows, sealed) => {
    const inputs = rows.map((row) => ({ ...row, account_id: sourceWallet.get(row.account_id) }));
    return projectBook({ revision, inputs, wallet, view: sealed });
  };
  return { CUT, wallet, mixed, mixedRefusal: bridge({ view: mixed }).error,
    original: project(first, loanRows, view), corrected: project(second, correctedLoans, replacement) };
}

function projectBook({ revision, inputs, wallet, view }) {
  const positions = revision.positions.filter((p) => p.kind !== "debt");
  const holdings = positions.map((p) => ({ id: p.id, alias: wallet.get(p.account_id), asset: p.asset, value_usd: p.value,
    supported: p.status === "assessed", ...(p.reason ? { reason: p.reason } : {}) }));
  const assessed = holdings.filter((h) => h.supported);
  const subtotal = fixed(dec.sum(assessed.map((h) => h.value_usd)), 2);
  const loans = portfolioLoans(inputs);
  const cutoff = revision.cutoff;
  const model_basis = { snapshot_hash: view.snapshot_hash, membership_version: view.membership_version, price_basis: "fixture_usd" };
  const method = { id: "loan-health", version: "1" };
  const model = { method, cutoff, revision: revision.revision_id, basis: model_basis };
  // Match the report's account-scoped -15% assumption with a precomputed MCP scenario.
  const shocked = inputs.map((p) => scopeKey(p) === A && p.side === "collateral"
    ? { ...p, value_usd: dec.mul(p.value_usd, "0.85") } : p);
  const close = dec.sub(subtotal, loans.known_debt_usd);
  // One supplemental synthetic USD valuation before and after a recorded deposit.
  const contribution = fixture.movements.find((m) => m.purpose === "deposit").amount;
  const withdrawals = [], contributions = [contribution];
  const valuation = { start: "35500", close, contributions, withdrawals };
  const periods = [{ start: valuation.start, end: "35700", flow_after: contribution, currency: "USD" },
    { start: dec.add("35700", contribution), end: close, currency: "USD" }];
  const provenance = revision.evidence.map((ref) => ({ id: ref.id, class: ref.id.startsWith("ev_wallet_") ? "chain" : "price" }));
  const trade = revision.flows.economic[0];
  const snapshot = { revision: revision.revision_id, cutoff, method, holdings, subtotal_usd: subtotal,
    unsupported: holdings.filter((h) => !h.supported).map((h) => h.id),
    coverage: { assessed_usd: subtotal, holdings_total: holdings.length, holdings_assessed: assessed.length, state: "incomplete" },
    loans, flow: { pnl_usd: netPnl(valuation).pnl, linked_return_pct: linkedReturn(periods).return_pct },
    provenance, model_basis,
    scenarios: new Map([["base", { ...model, result: loans }], ["shock_15_a", { ...model, result: portfolioLoans(shocked) }]]),
    flows: [{ id: trade.id, alias: "W1", class: "economic", asset: trade.gave.asset, amount: trade.gave.amount, tx_ref: "tx_ref_synthetic_swap" }],
    notes: fixture.notes, addresses: fixture.accounts, client_name: "restricted-client-marker",
  };
  const preview = previewModel(revision, setNotes(defaultLayout(revision.sections), false), { audience: "owner" });
  return { revision, preview, report: JSON.parse(toJSON(preview)), snapshot, inputs, valuation, periods, view };
}

export function offlineExport(book, specimen, now, { permitted = true } = {}) {
  return prepareOfflineJSON({ account: { id: "usr_a", plan: "pro", plan_status: "active" }, flags: { pro_reports: true },
    book: { id: book.id, owner_id: "usr_a", kind: "personal", purpose: "personal_review", revisions: book.revisions.map((r) => r.revision) },
    ...offlineRights(specimen.snapshot, { permitted }), policy: { export: "allowed" },
    snapshot: { book, rev: specimen.snapshot, positions: specimen.inputs, valuation: specimen.valuation,
      returnPeriods: specimen.periods, latest_revision: book.revisions.at(-1).revision, latest_checked_at: now, now } });
}

export function stressRoute(initial) {
  const { S, store } = buildStore({ checkedAt: initial.view.cutoff });
  const quota = quotaCounter();
  const ids = new Map([[A, S.position], [B, S.positionP02]]);
  const install = (state, at) => {
    const market = state.revision.evidence.find((p) => p.id.startsWith("ev_market_"));
    for (const [scope, id] of ids) {
      const positions = state.inputs.filter((p) => scopeKey(p) === scope);
      const [collateral, debt] = positions;
      const ev = {
        id: market.id + "_" + market.digest.slice(7, 19) + "_" + collateral.account_id,
        digest: market.digest, book: "book_north", final: true, captured_at: Date.parse(market.observed_at),
        block: state.view.partitions.find((p) => p.kind === "wallet").branch.height, method: state.snapshot.method,
        position: { collateral_usd: collateral.value_usd, debt_usd: debt.value_usd, liquidation_threshold: collateral.threshold },
        exclusions: state.snapshot.unsupported,
      };
      store.evidence.set(ev.id, ev);
      const previous = store.ratings.get(id)?.filter((r) => r.fixture_872) || [];
      if (previous.length) previous.at(-1).superseded_at = at;
      store.ratings.set(id, [...previous, { fixture_872: true, revision: state.revision.revision_id, evidence_id: ev.id, published_at: at }]);
    }
    store.publication.checked_at = at;
  };
  const stress = async (scope, now, asOf = null) => {
    const response = await routeV2(new Request("https://sandbox.invalid/v2/stress", { method: "POST",
      body: JSON.stringify({ position: ids.get(scope), shock_pct: "-15", ...(asOf ? { as_of: new Date(asOf).toISOString() } : {}) }) }),
    { store, ctxFor: () => ({ auth: AUTH_A, quota, now }) });
    return { status: response.status, body: await response.json() };
  };
  install(initial, initial.view.cutoff);
  return { install, stress };
}
