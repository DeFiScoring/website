// Shared setup for the unchanged, redacted two-wallet acceptance specimen.
import * as membership from "../../../worker/lib/portfolio-membership.js";
import { sealView } from "../../../worker/lib/portfolio-cutoff.js";
import { reconcile } from "../../../worker/lib/flow-reconcile.js";
import { reportInputFromPortfolio } from "../../../worker/lib/pro/portfolio-report.js";

export function reportFixture(fixture) {
  const acct = (wallet) => "eip155:1:" + fixture.accounts[wallet].toLowerCase();
  const CUT = fixture.times.cutoff, OBS = fixture.times.observed;
  let book = membership.emptyBook(fixture.book_id, fixture.tenant_id);
  for (const change of fixture.membership) {
    const result = membership.applyChange(book, change, { tenant_id: fixture.tenant_id, expected_version: book.version });
    if (!result.ok) throw new Error("fixture membership change refused: " + result.code);
    book = result.book;
  }
  const snapshot = membership.snapshotAt(book, CUT);
  const seal = (b, snap, reads = fixture.reads, cutoff = CUT) => sealView({
    tenant_id: fixture.tenant_id, snapshot: snap, membership_version: b.version, cutoff, policy: fixture.policy, reads,
  });
  const view = seal(book, snapshot);
  const basis = { view_hash: view.view_hash };
  const holdings = fixture.holdings.map((h) => ({ claim_id: h.claim_id, account_id: acct(h.account), asset: h.asset,
    quantity: h.quantity, value: h.value, observed_at: OBS, basis }));
  const wrapped = { basis, holdings: fixture.wrapped.holdings.map((h) => ({ ...h, account_id: acct(h.account), observed_at: OBS })),
    wrappers: fixture.wrapped.wrappers, assets: fixture.wrapped.assets };
  const loanRows = fixture.loans.map((loan) => ({ ...loan, account_id: acct(loan.account), observed_at: OBS }));
  const members = new Set([fixture.accounts.A, fixture.accounts.B].map((address) => address.toLowerCase()));
  const flowResult = reconcile({ members, movements: fixture.movements, branch: { id: "main", head_hash: "0xh1" }, include_account_attribution: true });
  const aliases = fixture.aliases;
  const bridge = (over = {}) => reportInputFromPortfolio({
    book, snapshot, view, aliases, holdings, wrapped, loans: { basis, positions: loanRows }, flows: { basis, result: flowResult },
    excluded_assets: fixture.excluded_assets, notes: fixture.notes, ...over,
  });
  const br = bridge();
  if (!br.ok) throw new Error("report fixture refused: " + br.error);
  const refOf = (wallet) => br.accounts.find((a) => a.label === aliases[acct(wallet)]).ref;
  const scenarios = fixture.scenarios.map(({ id, shock, label, account }) => ({ id, shock, label, ...(account ? { accounts: [refOf(account)] } : {}) }));
  return { acct, CUT, OBS, book, snapshot, seal, view, basis, holdings, wrapped, loanRows, members, flowResult, aliases, bridge, refOf, scenarios,
    lookthrough: br.lookthrough, duplicates: br.duplicates, input: { ...br.input, scenarios } };
}
