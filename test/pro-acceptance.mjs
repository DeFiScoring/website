// Acceptance over one frozen synthetic fixture (test/fixtures/pro-acceptance/two-wallet.json).
//
// Verifies, end to end and across modules, what the issue groups promise:
//   §1  #743–#778  create, save, reopen, preview and export a personal report locally
//   §2  #775       every subtotal and source revision reconciles
//   §3  #776–#777  draft state survives; privacy exceptions are shown before export
//   §4  #778       PDF, CSV and JSON agree on values and provenance
//   §5  #779–#782  consent, recipient expiry, correction history, period comparison
//   §7  #813–#815  vault, staking, LP and synthetic exposure counted once
//   §9  #844–#852  one membership revision and one observation cutoff throughout
//   §10 #871       the personal Pro acceptance criteria, item by item
// No network: fetch is replaced by a function that fails the suite if called.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { paidPlan } from "./lib/paid-plan.mjs";
import { reportFixture } from "./fixtures/pro-acceptance/report.mjs";
import { hashOf } from "../worker/lib/pi-hash.js";
import * as M from "../worker/lib/portfolio-membership.js";
import { jobIdFor, clientProjection } from "../worker/lib/portfolio-cutoff.js";
import { reconcile } from "../worker/lib/flow-reconcile.js";
import { scopeHealth, portfolioLoans } from "../worker/lib/loan-health.js";
import { incompatibilities } from "../worker/lib/model-compare.js";
import { reportInputFromPortfolio } from "../worker/lib/pro/portfolio-report.js";
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { createLibrary, memoryStorage, draftFromView, switchBook } from "../assets/js/pro/library.js";
import { defaultLayout, moveSection, setNotes, previewModel, computedFacts } from "../assets/js/pro/composer.js";
import { toJSON, toCSV, parseCSV, toPrintHTML, deliver, filenameFor, verifyExport } from "../assets/js/pro/export.js";
import { resolveCapabilities, can, PERSONAL_ACTIONS, RESTRICTED_ACTIONS } from "../assets/js/pro/capabilities.js";
import { decide as planRight } from "../worker/lib/plan-rights.js";
import { comparePeriods } from "../assets/js/pro/compare.js";
import { availability } from "../assets/js/pro/exposure.js";
import { dec } from "../assets/js/pro/canon.js";
import * as B from "../worker/lib/pro/books.js";
import { createGrant, revokeGrant, retrieve, correct, history } from "../worker/lib/pro/distribution.js";
import { createIssueJob, processIssueJob, ed25519Signer } from "../worker/lib/pro/issuance.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const section = (t) => console.log(`\n── ${t}`);
const clone = (o) => JSON.parse(JSON.stringify(o));

// No external host is reachable from this suite (#871: "with all external hosts disabled").
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error("network disabled in pro-acceptance"); };

/* ---------------- the frozen fixture ---------------- */
const FX = JSON.parse(fs.readFileSync(path.join(here, "fixtures/pro-acceptance/two-wallet.json"), "utf8"));
section("fixture");
{
  const { fixture_digest, ...body } = FX;
  check("fixture is frozen: its digest matches every other field", hashOf(body) === fixture_digest, { fixture_digest, now: hashOf(body) });
}
const { acct, CUT, OBS, book, snapshot, seal, view, basis, holdings, wrapped, loanRows, members, flowResult, aliases, bridge, refOf, scenarios, lookthrough, duplicates, input } = reportFixture(FX);
function bookFrom(changes) {
  let book = M.emptyBook(FX.book_id, FX.tenant_id);
  for (const c of changes) {
    const r = M.applyChange(book, c, { tenant_id: FX.tenant_id, expected_version: book.version });
    if (!r.ok) throw new Error("fixture membership change refused: " + r.code);
    book = r.book;
  }
  return book;
}
const built = buildRevision(input);
if (!built.ok) { console.log("revision refused:", built); process.exit(1); }
const REV = built.revision;
const layout = defaultLayout(REV.sections);
const commentary = (rev, over = {}) => ({
  id: FX.commentary.id, text: FX.commentary.text, method: FX.commentary.method,
  evidence_ids: REV.evidence.filter((e) => e.id.startsWith("ev_market_")).map((e) => e.id),
  accepted_receipt: FX.commentary.accepted_receipt, authorized: FX.commentary.authorized,
  ai_spend_usd: FX.commentary.ai_spend_usd, grant_id: FX.commentary.grant_id, revision_digest: rev.digest, ...over,
});
const owner = previewModel(REV, layout, { audience: "owner", commentary: commentary(REV) });
const outputs = (m) => ({ json: toJSON(m), csv: toCSV(m), pdf: toPrintHTML(m) });
const OUT = outputs(owner);

/* ================= §9 #844–#852 ================= */
section("§9 #844–#852: one membership revision and one observation cutoff");
check("the view is sealed on the book's current membership version and snapshot",
  view.membership_version === book.version && view.snapshot_hash === snapshot.snapshot_hash && view.status === "complete", { v: view.membership_version, b: book.version, s: view.status });
check("job id is deterministic for the same scoped request (#847)",
  view.job_id === jobIdFor({ tenant_id: FX.tenant_id, book_id: FX.book_id, membership_version: book.version, cutoff: CUT, policy_revision: FX.policy.revision }) && seal(book, snapshot).view_hash === view.view_hash);
check("the revision pins the same membership version, snapshot, view and cutoff",
  REV.sources.membership_version === book.version && REV.sources.snapshot_hash === snapshot.snapshot_hash && REV.sources.view_hash === view.view_hash &&
  REV.sources.cutoff === new Date(CUT).toISOString() && REV.cutoff === REV.sources.cutoff, REV.sources);
check("every row was observed at or before that one cutoff", REV.positions.every((p) => p.observed_at <= REV.cutoff), REV.positions.filter((p) => p.observed_at > REV.cutoff));
check("every row's evidence is one of the sealed view's read partitions",
  REV.positions.every((p) => p.evidence_ids.every((id) => REV.evidence.some((e) => e.id === id))) && REV.evidence.length === view.partitions.filter((p) => p.state !== "unread").length);
// Inputs computed on another basis are refused, never blended.
const otherView = seal(book, snapshot, FX.reads.map((r) => ({ ...r, observed_at: r.observed_at - 1000 })), CUT - 500);
check("loans computed on a different sealed view are refused (basis_mismatch)", bridge({ loans: { basis: { view_hash: otherView.view_hash }, positions: loanRows } }).error === "basis_mismatch");
check("flows computed on a different sealed view are refused", bridge({ flows: { basis: { view_hash: otherView.view_hash }, result: flowResult } }).detail?.includes("flows"));
check("a row observed after the cutoff is refused (after_cutoff)", bridge({ holdings: [...holdings, { ...holdings[0], claim_id: "c_late", observed_at: FX.times.late }] }).error === "after_cutoff");
const book3 = M.applyChange(book, FX.later_membership, { tenant_id: FX.tenant_id, expected_version: book.version }).book;
check("a membership change after sealing refuses the old view (membership_changed)", reportInputFromPortfolio({ book: book3, snapshot, view, holdings: [] }).error === "membership_changed");
check("an account outside the membership snapshot is refused, named only by an opaque ref",
  (() => { const r = bridge({ holdings: [{ ...holdings[0], claim_id: "c_c", account_id: acct("C") }] }); return r.error === "not_in_membership" && !JSON.stringify(r).includes(FX.accounts.C.toLowerCase()); })());
const forked = seal(book, snapshot, FX.reads.map((r) => (r.key === acct("B") ? { ...r, branch: { height: 21000000, hash: "0xh2" } } : r)));
check("mixed branch inputs reject the view and the bridge refuses it", forked.status === "rejected" && bridge({ view: forked }).error === "mixed_branch_inputs" && clientProjection(forked, "browser").partitions === null);
check("a snapshot that is not the view's is refused", reportInputFromPortfolio({ book, snapshot: M.snapshotAt(book3, CUT), view, holdings: [] }).error === "snapshot_mismatch");
check("another tenant's change is refused as not_found (#844)", M.applyChange(book, FX.later_membership, { tenant_id: FX.other_tenant_id, expected_version: book.version }).code === "not_found");
check("a stale editor's change is refused (#844)", M.applyChange(book3, FX.later_membership, { tenant_id: FX.tenant_id, expected_version: book.version }).code === "stale_version");
check("watching confers no authority (#844)", (() => { const w = M.membersAt(book, CUT).find((m) => m.account_id === acct("B")); const a = M.authorityOf(w); return a.sign === false && a.identity === false && a.other_books === false; })());
// The delayed membership correction makes a new, distinct revision; the original stays.
const snap3 = M.snapshotAt(book3, CUT);
const reads3 = [...FX.reads, { kind: "wallet", key: acct("C"), outcome: "ok", observed_at: OBS, chain: "eip155:1", branch: { height: 21000000, hash: "0xh1" }, rows: [], input_hash: "sha256:" + "c3".repeat(32) }];
const view3 = seal(book3, snap3, reads3);
const br3 = reportInputFromPortfolio({ book: book3, snapshot: snap3, view: view3, aliases, holdings: holdings.map((h) => ({ ...h, basis: { view_hash: view3.view_hash } })), loans: { basis: { view_hash: view3.view_hash }, positions: loanRows } });
const REV3 = buildRevision({ ...br3.input, scenarios }).revision;
check("a new membership revision yields a visibly distinct revision; the earlier one still verifies",
  br3.ok && REV3.sources.membership_version === book.version + 1 && REV3.digest !== REV.digest && REV3.sources.snapshot_hash !== REV.sources.snapshot_hash && verifyRevision(REV).ok && verifyRevision(REV3).ok);
check("the late joiner with a known-empty wallet is `absent`, not unread (#847)", view3.partitions.find((p) => p.key === acct("C")).state === "absent" && view3.status === "complete");
const viewUnread = seal(book, snapshot, FX.reads.filter((r) => r.key !== acct("B")));
const brU = bridge({ view: viewUnread, holdings: holdings.filter((h) => h.account_id !== acct("B")).map((h) => ({ ...h, basis: { view_hash: viewUnread.view_hash } })),
  wrapped: { ...wrapped, basis: { view_hash: viewUnread.view_hash } }, loans: { basis: { view_hash: viewUnread.view_hash }, positions: loanRows }, flows: undefined });
const REVU = buildRevision(brU.input).revision;
check("an unread wallet is a visible gap (missing, unread_missing) and the view is partial, never complete",
  viewUnread.status === "partial" && REVU.positions.some((p) => p.reason === "unread_missing") && REVU.sources.view_status === "partial" && REVU.state !== "complete");
check("an unread wallet stays in scope without being counted as either assessed or deliberately excluded", REVU.wallet_scope.counts.included === 1
  && REVU.wallet_scope.counts.unread === 1 && REVU.wallet_scope.counts.excluded === 0);
const excludedBook = bridge({
  holdings: holdings.map((p) => p.account_id === acct("B") ? { ...p, asset: "asset_excluded_B" } : p),
  loans: { basis, positions: loanRows.filter((p) => p.account_id === acct("A")) }, wrapped: undefined, flows: undefined,
  excluded_assets: [...FX.excluded_assets, "asset_excluded_B"],
});
const excludedScope = buildRevision(excludedBook.input).revision;
check("a wallet with only intentionally excluded rows is counted as excluded, with no subtotal contribution",
  excludedScope.wallet_scope.counts.excluded === 1 && excludedScope.wallet_scope.accounts.some((a) => a.label === "Cold storage" && a.state === "excluded")
  && excludedScope.account_subtotals.every((a) => a.account_label !== "Cold storage" || dec.cmp(a.holdings_value_assessed, "0") === 0));
// #850, #849, #851 on the same basis.
const indep = scopeHealth(loanRows);
const baseline = REV.lending.baseline;
const hfOf = (L, list = baseline) => list.find((m) => m.account_id === refOf(L));
check("#850 per-account HF in the revision equals an independent recomputation (A 1.25, B 0.80)",
  dec.cmp(hfOf("A").health_factor, "1.25") === 0 && dec.cmp(hfOf("B").health_factor, "0.8") === 0 &&
  indep.scopes.find((s) => s.account_id === acct("A")).health_factor === FX.loans_expected.A.hf && indep.scopes.find((s) => s.account_id === acct("B")).health_factor === FX.loans_expected.B.hf);
check("#850 B is breached with a 400 deficit; no pooled HF is produced anywhere",
  hfOf("B").breach === true && dec.cmp(dec.neg(hfOf("B").buffer), "400") === 0 && baseline.length === 2 && portfolioLoans(loanRows).cross_scope_health_factor === "suppressed");
check("#850 −15% on A alone: HF 1.0625, buffer 500; B unchanged at 0.80",
  dec.cmp(hfOf("A", REV.lending.shock_15_a).health_factor, "1.0625") === 0 && dec.cmp(hfOf("A", REV.lending.shock_15_a).buffer, "500") === 0 && dec.cmp(hfOf("B", REV.lending.shock_15_a).health_factor, "0.8") === 0);
const noBPrice = bridge({ loans: { basis, positions: loanRows.map((p) => (p.claim_id === "c_b_eth_col" ? { ...p, value_usd: null } : p)) } });
const REVnb = buildRevision(noBPrice.input).revision;
check("#850 with B's collateral price missing: B withheld, A still computed, coverage not complete, B's debt kept",
  REVnb.lending.baseline.find((m) => m.account_id === refOf("B")).status === "withheld" && REVnb.lending.baseline.find((m) => m.account_id === refOf("A")).status === "computed" &&
  REVnb.state !== "complete" && REVnb.positions.some((p) => p.kind === "debt" && p.account_id === refOf("B") && p.value === "2000"));
check("#849 the routed trade: member gave 200; 399.50 pool-leg inputs kept as venue detail only",
  REV.flows.economic.length === 1 && REV.flows.economic[0].gave.amount === FX.flows_expected.member_gave && REV.flows.economic[0].venue_detail.pool_leg_inputs_total === "399.5" &&
  /not member volume/.test(REV.flows.economic[0].venue_detail.note));
check("#849 internal transfer, external deposit and the unexplained movement are counted in their own classes",
  REV.flows.counts.internal === FX.flows_expected.internal && REV.flows.counts.contributions === FX.flows_expected.contributions && REV.flows.counts.unresolved === FX.flows_expected.unresolved && REV.flows.manifest_hash === flowResult.manifest_hash);
const runA = { metric: "leverage", snapshot_hash: REV.sources.snapshot_hash, membership_version: REV.sources.membership_version, cutoff: REV.sources.cutoff, price_basis: REV.sources.view_hash };
check("#851 two model runs on this revision's basis are comparable; a run on the new membership is not, with the reason",
  incompatibilities(runA, { ...runA, metric: "exposure" }).length === 0 &&
  incompatibilities(runA, { ...runA, snapshot_hash: REV3.sources.snapshot_hash, membership_version: REV3.sources.membership_version }).includes("membership_version differs"));
{
  // #871: a swap paid from two wallets together names neither of them for the whole amount.
  const second = { ...FX.movements[0], event_index: 4, from: FX.accounts.B, amount: "50" };
  const run = (movements) => reconcile({ members, movements, branch: { id: "main", head_hash: "0xh1" }, include_account_attribution: true });
  const shared = run([...FX.movements, second]);
  const rv = buildRevision(bridge({ flows: { basis, result: shared } }).input).revision;
  const m = previewModel(rv, defaultLayout(rv.sections), { audience: "owner" });
  check("#871 a swap paid by two wallets adds both up and credits neither, in every format",
    rv.flows.economic[0].gave.amount === "250" && rv.flows.economic[0].accounts.gave === null && verifyRevision(rv).ok
    && JSON.parse(toJSON(m)).flows.economic[0].accounts.gave === "More than one wallet" && JSON.parse(toJSON(m)).flows.economic[0].accounts.received === "Main wallet"
    && toCSV(m).includes("gave_from=More than one wallet;received_by=Main wallet") && toPrintHTML(m).includes("More than one wallet"), rv.flows.economic[0]);
  const again = run([...FX.movements, { ...second, from: FX.accounts.A }]);
  check("#871 a swap split over two transfers from one wallet still names that wallet", again.economic[0].gave.amount === "250.00" && again.economic[0].accounts.gave !== null && again.economic[0].accounts.gave === again.economic[0].accounts.received);
}
{
  // Check 24 (#852): links from a transaction to its source receipts, and fees, survive into the revision and a local export.
  const feeMv = { chain: "eip155:1", tx_hash: "0xswap", event_index: 9, kind: "fee", from: FX.accounts.A, to: "0x00000000000000000000000000000000000000f1", asset_id: "ast_eth", amount: "0.002" };
  const fr = reconcile({ members, movements: [...FX.movements, feeMv], branch: { id: "main", head_hash: "0xh1" } });
  const rv = buildRevision(bridge({ flows: { basis, result: fr } }).input).revision;
  const tx = rv.flows.economic[0];
  const csv = toCSV(previewModel(rv, defaultLayout(rv.sections), { audience: "owner" }));
  check("#852 the swap keeps opaque links to each of its source receipts, matching the reconcile manifest",
    tx.evidence.length === fr.economic[0].evidence.length && tx.evidence.length === 3 && tx.evidence.every((x) => /^mv_[0-9a-f]{16}$/.test(x)) && !JSON.stringify(rv.flows).includes("0xswap"));
  check("#852 fees stay visible as their own rows in the revision and the CSV",
    rv.flows.costs.length === 1 && rv.flows.costs[0].amount === "0.002" && csv.includes(",cost,") && csv.includes(tx.evidence[0]));
  check("#852 the revision with links and fees has its own digest and still verifies", rv.digest !== REV.digest && verifyRevision(rv).ok);
}
check("#852 one-wallet view of the same revision does not mutate the membership or the revision",
  (() => { const before = REV.digest; const one = REV.positions.filter((p) => p.account_id === refOf("A")); return one.length > 0 && REV.digest === before && verifyRevision(REV).ok && M.snapshotAt(book, CUT).snapshot_hash === snapshot.snapshot_hash; })());

/* ================= §2 #775 ================= */
section("§2 #775: every subtotal and source revision reconciles");
const assessed = REV.positions.filter((p) => p.status === "assessed");
check("section subtotals sum exactly to the assessed rows", dec.cmp(dec.sum(REV.subtotals.map((s) => s.value_assessed)), dec.sum(assessed.map((p) => p.value))) === 0);
{
  // Residual check 6: per included asset class (section), the class subtotal
  // equals its assessed rows, rows not assessed add nothing but are counted, and
  // the classes together give the book.
  const classes = [...new Set(REV.positions.map((p) => p.section || "holdings"))].sort();
  const per = classes.map((c) => {
    const rows = REV.positions.filter((p) => (p.section || "holdings") === c);
    const subs = REV.subtotals.filter((x) => x.section === c);
    return { c, rows, subs, rowSum: dec.sum(rows.filter((p) => p.status === "assessed").map((p) => p.value)), subSum: dec.sum(subs.map((x) => x.value_assessed)) };
  });
  check("check 6: the fixture spans more than one asset class", classes.length >= 2, classes);
  check("check 6: each asset class subtotal equals the sum of that class's assessed rows",
    per.every((x) => dec.cmp(x.rowSum, x.subSum) === 0), per.map((x) => ({ c: x.c, rows: x.rowSum, subs: x.subSum })));
  check("check 6: rows not assessed (excluded, unpriced) add no value to their class but are counted in its coverage",
    per.every((x) => x.subs.reduce((n, s) => n + s.coverage.total, 0) === x.rows.length) && REV.positions.some((p) => p.status !== "assessed"));
  check("check 6: the asset classes together reconcile to the book and to the account subtotals",
    dec.cmp(dec.sum(per.map((x) => x.subSum)), dec.sum(assessed.map((p) => p.value))) === 0 &&
    dec.cmp(dec.sum(per.map((x) => x.subSum)), dec.sum(REV.account_subtotals.flatMap((a) => [a.holdings_value_assessed, a.debt_value_assessed]))) === 0);
}
check("every row is in exactly one section subtotal", REV.positions.every((p) => REV.subtotals.filter((s) => s.position_ids.includes(p.id)).length === 1));
check("every row is in exactly one account subtotal", REV.positions.every((p) => REV.account_subtotals.filter((a) => a.position_ids.includes(p.id)).length === 1));
check("account subtotals (holdings + debt) sum exactly to the book",
  dec.cmp(dec.sum(REV.account_subtotals.flatMap((a) => [a.holdings_value_assessed, a.debt_value_assessed])), dec.sum(assessed.map((p) => p.value))) === 0);
check("coverage counts add up across subtotals and accounts",
  REV.subtotals.reduce((n, s) => n + s.coverage.total, 0) === REV.positions.length && REV.account_subtotals.reduce((n, a) => n + a.coverage.total, 0) === REV.positions.length &&
  REV.coverage.assessed + REV.coverage.missing + REV.coverage.excluded + REV.coverage.unsupported === REV.coverage.total);
check("each account's debt subtotal equals its known loan debt (A 8000, B 2000)",
  dec.cmp(REV.account_subtotals.find((a) => a.account_id === refOf("A")).debt_value_assessed, "8000") === 0 && dec.cmp(REV.account_subtotals.find((a) => a.account_id === refOf("B")).debt_value_assessed, "2000") === 0);
check("source revisions: model, methods, view policy and bridge versions are recorded",
  REV.model.id && REV.methods.length >= 2 && REV.policy_versions.view_policy === FX.policy.revision && REV.policy_versions.bridge === "portfolio-report/1");
check("the revision verifies and its id derives from its digest", verifyRevision(REV).ok && REV.revision_id === "rev_" + REV.digest.slice(7, 31));
check("reordered inputs give the same digest", buildRevision({ ...input, positions: [...input.positions].reverse(), evidence: [...input.evidence].reverse() }).revision.digest === REV.digest);
check("a changed source basis gives a different digest", buildRevision({ ...input, sources: { ...input.sources, view_hash: otherView.view_hash } }).revision.digest !== REV.digest);
check("an incomplete source basis is refused", buildRevision({ ...input, sources: { ...input.sources, view_hash: undefined } }).error === "source_basis_incomplete");

/* ================= §7 #813–#815 ================= */
section("§7 #813–#815: multi-asset, vault, staking, LP and synthetic exposure counted once");
const lt = lookthrough;
check("look-through NAV equals the fixture's independent derivation (30085)", dec.cmp(lt.nav, FX.wrapped.expected.nav) === 0, lt.nav);
check("each leaf claim appears once per owning path, never twice", (() => { const keys = lt.rows.map((r) => r.holding + "|" + r.path.join(">") + "|" + r.kind); return new Set(keys).size === keys.length; })());
check("a vault both accounts hold shares one exit capacity, listed once and marked not additive",
  lt.shared_capacity.length === 1 && lt.shared_capacity[0].wrapper === "vault_lsd" && lt.shared_capacity[0].shared_by.length === 2 && /not additive/.test(lt.shared_capacity[0].note));
const av = availability(lt.rows);
check("pending withdrawal, fee receivable and margin are not cash available now",
  dec.cmp(av.pending, "3000") === 0 && dec.cmp(av.receivable, "45") === 0 && dec.cmp(av.restricted, "20") === 0 && dec.cmp(av.available_now, dec.sub(lt.nav, "3065")) === 0, av);
check("a claim posted as loan collateral is counted once, in the loan, not again as a holding",
  duplicates.length === 1 && REV.positions.filter((p) => p.asset === "ast_eth" && p.value === "12500").length === 1 && REV.positions.find((p) => p.value === "12500").kind === "collateral");
check("the report's assessed holdings equal look-through NAV + direct holdings, once",
  dec.cmp(dec.sum(REV.positions.filter((p) => p.status === "assessed" && p.kind !== "debt" && p.kind !== "collateral").map((p) => p.value)), dec.add(lt.nav, "1300")) === 0);
check("staking, LP fees, pending exits and synthetic margin keep their own kinds in the report",
  ["pending_withdrawal", "fee_receivable", "margin_restricted"].every((k) => REV.positions.some((p) => p.kind === k)));
const cyc = reportInputFromPortfolio({ book, snapshot, view, wrapped: { basis, holdings: [{ id: "h_cyc", account_id: acct("A"), wrapper: "w1", units: "1", observed_at: OBS }], wrappers: { w1: { total_units: "1", legs: [{ to: "w2", units: "1" }] }, w2: { total_units: "1", legs: [{ to: "w1", units: "1" }] } }, assets: {} } });
check("a wrapper cycle is unresolved value shown as missing, never counted", cyc.ok && cyc.input.positions.length === 1 && cyc.input.positions[0].reason === "unresolved_cycle");

{
  const rev = (over) => { const r = bridge({ holdings: [], wrapped: undefined, loans: undefined, flows: undefined, ...over }); const v = r.ok && buildRevision(r.input); return { r, v: v?.revision, dup: r.duplicates?.length }; };
  const L = (claim_id, side, value_usd, extra = {}) => ({ claim_id, account_id: acct("A"), protocol: "lend-z", scope: "account", side, asset_id: side === "debt" ? "ast_usdc" : "ast_eth", value_usd, threshold: side === "debt" ? undefined : "0.8", observed_at: OBS, ...extra });
  const loans = (...positions) => ({ loans: { basis, positions } });
  const two = [L("c", "collateral", "1000"), L("d", "debt", "100"), L("d", "debt", "2000")], base = (x) => x.v.lending.baseline;
  for (const [name, rows] of [["first", two], ["last", [two[0], two[2], two[1]]]]) {
    const x = rev(loans(...rows));
    check(`one debt reported with two amounts withholds the loan, the smaller one ${name}`, base(x).length === 1 && base(x)[0].status === "withheld" && base(x)[0].health_factor === null && x.v.positions.filter((p) => p.reason === "conflicting_claim" && p.status === "missing").length === 2, base(x));
  }
  const chains = rev(loans(L("e", "collateral", "10000", { chain: "eip155:1" }), L("f", "collateral", "50", { chain: "eip155:42161" }), L("g", "debt", "1000", { chain: "eip155:42161" })));
  check("one protocol on two chains is two loans in the report, and the breached one is shown", base(chains).length === 2 && base(chains).some((m) => m.breach && m.health_factor === "0.04"), base(chains));
  const vault = (o = {}) => ({ wrapped: { basis, holdings: [{ id: "claim_v", account_id: acct("A"), wrapper: "vw", units: "10", observed_at: OBS }], wrappers: { vw: { total_units: "100", legs: o.legs || [{ to: "ast_eth", units: "120", kind: "principal" }] } }, assets: { ast_eth: { price: "100" } } } });
  const held = (value, extra = {}) => ({ claim_id: "claim_v", account_id: acct("A"), asset: "vw", quantity: "10", value, observed_at: OBS, basis, ...extra });
  const worth = (x) => dec.sum(x.v.positions.filter((p) => p.status === "assessed" && p.kind !== "debt").map((p) => p.value));
  const once = rev({ holdings: [held("1200")], ...vault() }), posted = rev({ ...loans(L("claim_v", "collateral", "1200"), L("d", "debt", "100")), ...vault() });
  check("a claim given as a holding or as collateral and again as a wrapper counts once", worth(once) === "1200" && once.dup === 1 && worth(posted) === "1200" && posted.dup === 1, [worth(once), worth(posted)]);
  const split = rev(vault({ legs: [{ to: "ast_eth", units: "60", kind: "principal" }, { to: "ast_eth", units: "60", kind: "principal" }] }));
  check("a wrapper with two legs into one asset is reported with both", split.v && worth(split) === "1200" && split.v.positions.length === 2, split.r.error);
  const odd = rev({ holdings: [held("1200"), held("900"), held("-500", { claim_id: "neg" })] });
  check("a holding with two answers or a negative value has no value", odd.v.positions.length === 2 && odd.v.positions.every((p) => p.status === "missing") && odd.v.positions.some((p) => p.reason === "conflicting_claim"), odd.v.positions);
}

/* ================= §1 #743–#778 ================= */
section("§1 #743–#778: create, save, reopen, preview and export locally");
const caps = resolveCapabilities({ account: { id: "u_solo", plan: "pro", plan_status: "active" }, flags: { pro_reports: true } });
check("a solo Pro account may do every personal action and no restricted one", PERSONAL_ACTIONS.every((a) => caps.allowed.includes(a)) && RESTRICTED_ACTIONS.every((a) => !caps.allowed.includes(a)));
const store = memoryStorage({});
const lib = createLibrary({ storage: store, accountId: "u_solo", now: () => "2026-12-02T09:00:00Z", random: (() => { let i = 0; return () => `r${++i}`; })() });
const viewForDraft = { source: "portfolio", route: "/dashboard/portfolio/", book_id: REV.book_id, cutoff: REV.cutoff,
  selected: REV.positions.map((p) => ({ id: p.id, kind: "position", label: `${p.asset || "—"} · ${p.account_label}` })), excluded: [] };
const draft = draftFromView(viewForDraft, { template: "personal_risk_review", now: "2026-12-02T09:00:00Z" });
draft.input = input;
const saved = lib.save(draft);
check("create and save: confirmed by read-back", saved.ok && lib.get(saved.draft.id)?.revision_digest === null, saved);
const reopened = createLibrary({ storage: store, accountId: "u_solo" }).get(saved.draft.id);
check("reopen from a fresh library instance: same scope and input", reopened && JSON.stringify(reopened.input) === JSON.stringify(input) && reopened.scope.subjects.length === REV.positions.length);
const revAgain = buildRevision(reopened.input).revision;
check("the reopened draft freezes to the same revision", revAgain.digest === REV.digest);
check("preview is ready, exceptions-only (one excluded asset, unresolved flows)", owner.status === "ready" && owner.output_mode === "exceptions_only" && /not a complete book/.test(owner.output_label));
const delivered = [];
const env = { download: async (name, mime, text) => { delivered.push({ name, mime, size: text.length }); return "saved"; }, print: () => "printed" };
for (const [kind, ext, mime] of [["json", "json", "application/json"], ["csv", "csv", "text/csv"]]) {
  const r = await deliver(env, { name: filenameFor(owner, ext), mime, text: OUT[kind] });
  check(`local ${kind.toUpperCase()} export is saved on the device`, r.delivered && delivered.some((d) => d.name.endsWith("." + ext)), r);
}
check("print (PDF) has a document to print with the same revision", /<!DOCTYPE html>/.test(OUT.pdf) && OUT.pdf.includes(REV.digest));
check("nothing in create, save, preview or export touched the network", networkCalls === 0, networkCalls);
{
  // Residual check 7: export is local only. Check 8: every exported file
  // identifies its revision and snapshot.
  check("check 7: export delivers through the device (download/print) only, with zero network calls and no upload target",
    networkCalls === 0 && delivered.length === 2 && delivered.every((d) => !/^https?:/.test(d.name)));
  const Jx = JSON.parse(OUT.json), Cx = parseCSV(OUT.csv);
  const src = REV.sources;
  check("check 8: JSON names the revision id, digest, snapshot hash, membership version and cutoff",
    Jx.revision_id === REV.revision_id && Jx.revision_digest === REV.digest && Jx.sources.snapshot_hash === src.snapshot_hash && Jx.sources.membership_version === src.membership_version && Jx.cutoff === REV.cutoff);
  check("check 8: CSV carries the digest on every row and the snapshot hash as a source record",
    Cx.every((r) => r.revision_digest === REV.digest) && Cx.some((r) => r.record_type === "source" && r.id === "snapshot_hash" && r.detail === src.snapshot_hash));
  check("check 8: print (PDF) states the revision id, digest and snapshot hash",
    OUT.pdf.includes(REV.revision_id) && OUT.pdf.includes(REV.digest) && OUT.pdf.includes(src.snapshot_hash));
  const dig12 = REV.digest.replace(/^sha256:/, "").slice(0, 12);
  check("check 8: each file name carries the cutoff date and the revision digest prefix",
    delivered.every((d) => d.name.includes(REV.cutoff.slice(0, 10)) && d.name.includes(dig12)), delivered.map((d) => d.name));
}

/* ================= §3 #776–#777 ================= */
section("§3 #776–#777: draft state survives; privacy exceptions shown before export");
let lay = moveSection(layout, "loans", -1);
delete lay.moved; delete lay.announce;
lay = setNotes(lay, true);
const d2 = lib.save({ ...reopened, layout: lay, notes: FX.notes });
const back = createLibrary({ storage: store, accountId: "u_solo" }).get(d2.draft.id);
check("layout order, notes switch and notes survive save and reopen", JSON.stringify(back.layout) === JSON.stringify(lay) && back.notes.length === 2);
check("layout order changes presentation only: the revision digest is unchanged", buildRevision({ ...input, sections: lay.sections }).revision.digest === REV.digest);
const dup = lib.duplicate(d2.draft.id);
check("duplicate keeps scope, drops the frozen digest and records its parent", dup.ok && dup.draft.id !== d2.draft.id && dup.draft.revision_digest === null);
check("switching book clears book-bound scope", switchBook(back, "bk_other").scope.subjects.length === 0);
check("another account's library cannot see the draft", createLibrary({ storage: store, accountId: "u_other" }).get(d2.draft.id) == null);
const recip = previewModel(REV, lay, { audience: "recipient", restricted_fields: ["quantity"], commentary: commentary(REV) });
check("privacy review before export: owner-only note hidden from recipients and counted", recip.hidden_notes === 1 && recip.notes.every((n) => n.id !== "n_owner"));
check("privacy review before export: restricted fields are redacted and listed", recip.redactions.length > 0 && recip.positions.every((p) => p.quantity === null));
check("exceptions are visible in the preview model before any export: excluded asset, unpriced and unresolved",
  recip.exclusions.some((x) => x.reason === "excluded_by_owner") && recip.flows.unresolved.length === 1 && recip.output_mode === "exceptions_only");
const R = outputs(recip);
check("the recipient's exports carry the same redactions and no owner note", !R.json.includes(FX.notes[0].text) && !R.csv.includes(FX.notes[0].text) && !R.pdf.includes(FX.notes[0].text) && JSON.parse(R.json).redactions.length === recip.redactions.length);

/* ================= §4 #778 ================= */
section("§4 #778: PDF, CSV and JSON agree on values and provenance");
const J = JSON.parse(OUT.json), C = parseCSV(OUT.csv);
const pos = C.filter((r) => r.record_type === "position");
check("every position value matches between JSON and CSV", J.positions.length === pos.length && J.positions.every((p) => (pos.find((r) => r.id === p.id)?.value ?? null) === (p.value ? p.value.value : null)));
check("every position appears in the PDF with its value", J.positions.every((p) => OUT.pdf.includes(p.id) && (!p.value || OUT.pdf.includes(p.value.display))));
check("account subtotals match in all three", J.account_subtotals.every((a) => C.some((r) => r.record_type === "account_subtotal" && r.id === a.account && r.kind === "holdings" && r.value === (a.holdings?.value ?? null)) && OUT.pdf.includes(a.holdings.display)));
check("per-account HF matches in all three (CSV detail, JSON scenario, PDF table)",
  J.scenarios.find((s) => s.id === "baseline").markets.every((m) => C.some((r) => r.record_type === "scenario" && r.id.startsWith(m.account) && r.detail.includes(`health_factor=${m.health_factor}`)) && OUT.pdf.includes(m.health_factor_display)));
check("revision digest is on every CSV row, in JSON and in the PDF", C.every((r) => r.revision_digest === REV.digest) && J.revision_digest === REV.digest && OUT.pdf.includes(REV.digest));
check("provenance: membership version, view hash and cutoff in all three",
  J.sources.view_hash === view.view_hash && C.some((r) => r.record_type === "source" && r.id === "view_hash" && r.detail === view.view_hash) && OUT.pdf.includes(view.view_hash) &&
  C.some((r) => r.record_type === "source" && r.id === "membership_version" && r.detail === String(book.version)) && OUT.pdf.includes(`Membership version</th><td>${book.version}`));
check("evidence ids of every position are in CSV detail and JSON", J.positions.every((p) => pos.find((r) => r.id === p.id).detail === p.evidence_ids.join(" ")));
check("coverage label and exceptions-only status match in all three",
  J.coverage.label === C.find((r) => r.id === "coverage").coverage && OUT.pdf.includes(J.coverage.label) && C.find((r) => r.id === "output_mode").status === "exceptions_only" && OUT.pdf.includes(owner.output_label));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pro-acc-"));
fs.writeFileSync(path.join(tmp, "r.json"), OUT.json); fs.writeFileSync(path.join(tmp, "r.csv"), OUT.csv);
try {
  const { execFileSync } = await import("node:child_process");
  const PY = `import csv,json,sys,os
d=sys.argv[1]; j=json.load(open(os.path.join(d,"r.json"),encoding="utf-8"))
rows=list(csv.DictReader(open(os.path.join(d,"r.csv"),encoding="utf-8-sig",newline="")))
pos={r["id"]:r["value"] for r in rows if r["record_type"]=="position"}
jp={p["id"]:(p["value"]["value"] if p["value"] else "") for p in j["positions"]}
print(json.dumps({"match":pos==jp,"digests":sorted({r["revision_digest"] for r in rows})==[j["revision_digest"]],"view":j["sources"]["view_hash"]}))`;
  const py = JSON.parse(execFileSync("python3", ["-I", "-c", PY, tmp], { encoding: "utf8" }));
  check("re-imported outside the app (Python csv/json): values and digest agree", py.match && py.digests && py.view === view.view_hash, py);
} catch { console.log("NOT RUN  outside-the-app re-import: python3 unavailable on this runner"); }
fs.rmSync(tmp, { recursive: true, force: true });

/* ================= §5 #779–#782 ================= */
section("§5 #779–#782: consent, recipient expiry, correction history, period comparison");
const NOW = "2026-12-02T10:00:00Z", LATER = "2026-12-03T10:00:00Z";
const db = new D1(path.join(here, "..", "migrations"));
paidPlan(db, "u_solo");
await B.createBook(db, { book_id: "bk_acc", org_id: "org_a", owner_user_id: "u_solo", kind: "client", client_alias: "Client A", purpose: "client_review", now: NOW });
await B.recordConsent(db, { receipt_id: "rc_acc_archive", user_id: "u_solo", book_id: "bk_acc", scope: "archive", now: NOW });
check("#779 no consent receipt → no active consent to share", !(await B.activeConsent(db, { user_id: "u_solo", scope: "client_share", book_id: "bk_acc" })));
const rc = await B.recordConsent(db, { receipt_id: "cr_acc", user_id: "u_solo", book_id: "bk_acc", scope: "client_share", now: NOW });
check("#779 consent receipt records the exact wording digest and is active", rc.ok && /^sha256:/.test(rc.receipt.text_digest) && await B.activeConsent(db, { user_id: "u_solo", scope: "client_share", book_id: "bk_acc" }));
await B.revokeConsent(db, { user_id: "u_solo", scope: "client_share", book_id: "bk_acc", now: LATER });
check("#779 revoking consent ends it", !(await B.activeConsent(db, { user_id: "u_solo", scope: "client_share", book_id: "bk_acc" })));
// Sharing is consented again for the recipient checks below: a link needs an unrevoked client_share consent (#751).
await B.recordConsent(db, { receipt_id: "cr_acc2", user_id: "u_solo", book_id: "bk_acc", scope: "client_share", now: NOW });
check("#779 another tenant's book answers 404", (await B.authorizeBook(db, { user_id: "intruder", book_id: "bk_acc", action: "read", now: NOW })).status === 404);
// Recipient artifacts through the real path: review, independent approval, issue job, signed object.
await B.grantMandate(db, { mandate_id: "md_rev", book_id: "bk_acc", user_id: "u_rev", role: "reviewer", purpose: "client_review", expires_at: "2027-01-01T00:00:00Z", now: NOW });
const bucket = new Map();
const r2 = {
  async put(k, bytes, meta) { bucket.set(k, { bytes, sha256: meta.sha256 }); },
  async head(k) { const o = bucket.get(k); return o ? { sha256: o.sha256 } : null; },
  async get(k) { const o = bucket.get(k); return o ? { bytes: o.bytes } : null; },
};
const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "test-key-1");
let charges = 0;
async function issue(rev, key) {
  const model = previewModel(rev, defaultLayout(rev.sections), { audience: "recipient", commentary: commentary(rev) });
  const { review_id } = await B.openReview(db, { book_id: "bk_acc", revision_digest: rev.digest, manifest_digest: rev.digest, author: "u_solo", now: NOW });
  await B.transition(db, { review_id, to: "submitted", actor: "u_solo", now: NOW });
  const ap = await B.transition(db, { review_id, to: "approved", actor: "u_rev", now: NOW });
  const job = await createIssueJob(db, { org_id: "u_solo", idempotency_key: key, book_id: "bk_acc", review_id, revision_digest: rev.digest, formats: ["json"], archive: true, now: NOW });
  const deps = { now: NOW, r2, signer, charge: async () => { charges++; },
    recheck: async () => ({ ok: true }), render: async () => new TextEncoder().encode(toJSON(model)) };
  const done = await processIssueJob(db, job.job.id, deps);
  const row = await db.prepare("SELECT artifact_id FROM pro_issued WHERE job_id = ?").bind(job.job.id).first();
  return { ok: ap.ok && done.ok, id: row?.artifact_id };
}
const a1 = await issue(REV, "idem-acc-0001");
const a2 = await issue(REV3, "idem-acc-0002");
const issuedOk = a1.ok && a2.ok && a1.id && a2.id;
check("#780 both revisions issued through review, independent approval and a signed job; one charge each", issuedOk && charges === 2, { a1, a2, charges });
let n = 0; const rnd = () => `tok_${(++n).toString(36)}_${"y".repeat(20)}`;
const g = await createGrant(db, { artifact_id: a1.id, book_id: "bk_acc", recipient_ref: "rcp_1", expires_at: "2026-12-10T00:00:00Z", now: NOW, random: rnd });
const ok1 = await retrieve(db, r2, { token: g.token, format: "json", now: NOW });
check("#781 recipient retrieves before expiry: 200, no-store, no owner note inside", ok1.status === 200 && ok1.headers["cache-control"].includes("no-store") && !new TextDecoder().decode(ok1.body).includes(FX.notes[0].text));
check("#781 after expiry: 404 with no body", (await retrieve(db, r2, { token: g.token, format: "json", now: "2026-12-11T00:00:00Z" })).status === 404);
check("#781 the link carries no book, wallet or tenant", !g.link_path.includes("bk_acc") && !g.link_path.includes(FX.accounts.A.toLowerCase()));
const g2 = await createGrant(db, { artifact_id: a1.id, book_id: "bk_acc", recipient_ref: "rcp_2", expires_at: "2026-12-10T00:00:00Z", now: NOW, random: rnd });
await correct(db, { correction_id: "corr_acc", artifact_id: a1.id, replacement_id: a2.id, kind: "correction", reason: "membership corrected", now: LATER });
const h = await history(db, { token: g2.token, now: LATER });
check("#781 correction history lists the original and its replacement with the reason", h.status === 200 && JSON.stringify(h.body).includes("membership corrected") && JSON.stringify(h.body).includes(a2.id), h);
await revokeGrant(db, { grant_id: g2.grant_id, now: LATER });
check("#781 revoked grant: 404", (await retrieve(db, r2, { token: g2.token, format: "json", now: LATER })).status === 404);
// #782: November vs December on this fixture.
const novIn = clone(input); novIn.cutoff = novIn.observed_at = "2026-11-01T00:00:00.000Z";
novIn.positions = novIn.positions.map((p) => ({ ...p, observed_at: "2026-11-01T00:00:00.000Z" }));
novIn.sources = { ...novIn.sources, cutoff: "2026-11-01T00:00:00.000Z" };
const NOV = buildRevision(novIn).revision;
const cmp = comparePeriods(NOV, REV);
check("#782 periods compare pinned digests and suppress the trend while coverage is incomplete",
  cmp.pinned.from.digest === NOV.digest && cmp.pinned.to.digest === REV.digest && !cmp.trend.shown && cmp.trend.reasons.includes("incomplete_coverage"), cmp.trend);
const cmpNew = comparePeriods(REV, REV3);
check("#782 a membership change between periods is attributed, not shown as performance",
  cmpNew.attribution.some((a) => a.cause === "membership_revision" && a.to === book.version + 1) && cmpNew.trend.reasons.includes("membership_changed") && !cmpNew.trend.shown, cmpNew);

/* ================= §10 #871 ================= */
section("§10 #871: personal Pro report acceptance");
check("AC1 two-wallet fixture with one excluded asset: created, saved, reopened, previewed, exported", saved.ok && reopened && owner.status === "ready" && REV.positions.some((p) => p.reason === "excluded_by_owner") && REV.account_subtotals.length === 2);
check("AC1 zero AI budget and no external host: no token, connection, archive or second seat is required",
  networkCalls === 0 && can({ account: { id: "u_solo", plan: "pro", plan_status: "active", ai_balance: "0" }, flags: { pro_reports: true } }, "export_pdf").ok && !caps.allowed.includes("archive") && !caps.allowed.includes("client_review"));
check("AC1 #856 treats all three personal Pro report formats as zero-inference rights",
  ["pdf", "csv", "json"].every((format) => {
    const right = planRight("pro", `report_export_${format}`, { flags: { pro_reports: true }, ai_balance_nano: 0 });
    return right.allowed && right.consumes === "none" && right.inference_tokens === 0;
  }));
const all = [OUT.json, OUT.csv, OUT.pdf];
check("AC2 the report flags account B below threshold in every format",
  J.scenarios.find((s) => s.id === "baseline").markets.find((m) => m.account === "Cold storage").breach && C.some((r) => r.record_type === "scenario" && r.id.startsWith("Cold storage") && /breach=true/.test(r.detail)) && /Cold storage<\/td><td[^>]*>[^<]*<\/td><td[^>]*>[^<]*<\/td><td[^>]*>0\.8000<\/td><td class="num">[^<]*<\/td><td[^>]*>Breach/.test(OUT.pdf));
check("AC2 1.16 is never published as a portfolio HF", all.every((t) => !/\b1\.16\b/.test(t)));
check("AC2 399.50 is never published as trade volume: only as labelled venue detail",
  all.every((t) => !/volume[^\n]{0,40}399\.5|399\.5[^\n]{0,40}volume(?!\))/i.test(t.replace(/not member volume|not volume/gi, ""))) && OUT.pdf.includes("pool-leg inputs 399.5") && OUT.csv.includes("venue_pool_leg_inputs=399.5"));
check("AC2 all formats agree on revision, coverage, units, assumptions and missing observations",
  J.unit === owner.unit && C.every((r) => r.unit === owner.unit) && OUT.pdf.includes(owner.coverage.label) && J.exclusions.length === C.filter((r) => r.record_type === "exclusion").length &&
  J.exclusions.every((x) => OUT.pdf.includes(x.position_id)) && OUT.pdf.includes("Scenarios (assumption"));
check("AC2 scope counts and consolidation survive all three export formats", J.wallet_scope.counts.included === 2 && J.wallet_scope.counts.excluded === 0
  && J.wallet_scope.accounts.some((a) => a.alias === "Cold storage") && C.some((r) => r.record_type === "wallet_scope" && r.id === "included" && r.value === "2")
  && C.some((r) => r.record_type === "consolidated_exposure" && r.kind === "holdings" && r.value === J.consolidated_exposure.holdings.value)
  && OUT.pdf.includes("2 included · 0 excluded · 0 unread") && OUT.pdf.includes("Consolidated assessed holdings"));
check("AC2 input and output wallets and scenario assumptions are visible in all formats", J.flows.economic[0].accounts.gave === "Main wallet"
  && C.some((r) => r.record_type === "flow" && r.detail.includes("gave_from=Main wallet")) && OUT.pdf.includes('<span class="n">200</span> <span class="n">ast_usdc</span><br><span class="n">Main wallet</span>')
  && J.scenarios.find((s) => s.id === "shock_15_a").accounts.join() === "Main wallet"
  && C.some((r) => r.record_type === "scenario_assumption" && r.detail.includes("held fixed"))
  && OUT.pdf.includes("Debt and liquidation thresholds are held fixed"));
{
  // Check 42 (#870): a portable copy detects modification and truncation offline.
  const vj = verifyExport(OUT.json), vc = verifyExport(OUT.csv);
  check("#870 untouched JSON and CSV exports verify and name their revision", vj.ok && vc.ok && vj.revision_digest === REV.digest && vc.revision_digest === REV.digest && vc.rows === C.length - 1, { vj, vc });
  const someValue = J.positions.find((p) => p.value?.value)?.value.value;
  const editedJ = OUT.json.replace(`"value": "${someValue}"`, `"value": "${someValue}1"`);
  const editedC = OUT.csv.replace(`,${someValue},`, `,${someValue}1,`);
  check("#870 one changed figure is reported as modified in JSON and CSV", editedJ !== OUT.json && editedC !== OUT.csv && verifyExport(editedJ).reason === "modified" && verifyExport(editedC).reason === "modified", { j: verifyExport(editedJ), c: verifyExport(editedC) });
  const lines = OUT.csv.split("\r\n");
  const droppedRow = [...lines.slice(0, 5), ...lines.slice(6)].join("\r\n");
  check("#870 a CSV missing a row or its closing seal is detected", verifyExport(droppedRow).reason === "modified" && verifyExport(lines.slice(0, -3).join("\r\n") + "\r\n").reason === "truncated" && verifyExport(OUT.csv.slice(0, -40)).reason === "truncated", null);
  check("#870 a JSON export cut short is reported as truncated", verifyExport(OUT.json.slice(0, Math.floor(OUT.json.length / 2))).reason === "truncated" && verifyExport(JSON.stringify({ ...J, integrity: undefined })).reason === "truncated", null);
  check("#870 the seal is inside the file: no network, key or account is needed to verify", networkCalls === 0 && C.at(-1).record_type === "integrity" && J.integrity?.schema === "export-integrity/1", C.at(-1));
}
check("AC3 an accepted, authorized explanation appears with its evidence and method",
  J.commentary?.method === FX.commentary.method && J.commentary.evidence_ids.length > 0 && C.some((r) => r.record_type === "commentary" && r.kind === FX.commentary.method) && OUT.pdf.includes("Explanation — not a computed figure"));
const off = previewModel(REV, layout, { audience: "owner", commentary: commentary(REV), include_commentary: false });
check("AC3 removing it changes no number and no digest", computedFacts(off) === computedFacts(owner) && off.revision_digest === owner.revision_digest && off.commentary === null && off.commentary_omitted === "turned_off");
check("AC3 an explanation accepted for another revision is not shown", previewModel(REV3, defaultLayout(REV3.sections), { commentary: commentary(REV) }).commentary_omitted === "different_revision");
check("AC3 a missing acceptance receipt or a citation outside the frozen revision blocks commentary",
  previewModel(REV, layout, { commentary: commentary(REV, { accepted_receipt: "" }) }).commentary_omitted === "incomplete"
  && previewModel(REV, layout, { commentary: commentary(REV, { evidence_ids: ["ev_outside"] }) }).commentary_omitted === "evidence_unavailable"
  && !previewModel(REV, layout, { audience: "recipient", commentary: commentary(REV) }).commentary);
const tagOf = (html) => /<p class="tag">(AI-generated text[^<]*)<\/p>/.exec(html)?.[1] ?? "";
check("AC3 the print, CSV and JSON all say the explanation is AI text, and the owner's own notes are not marked so",
  /^AI-generated text, not written by the author of this report$/.test(tagOf(OUT.pdf)) && J.commentary.origin === "ai_generated"
  && C.filter((r) => /(^|;)origin=ai_generated(;|$)/.test(r.reason || "")).map((r) => r.record_type).join() === "commentary"
  && J.notes.length > 0 && J.notes.every((n) => n.kind === "commentary" && !("origin" in n)) && OUT.pdf.split("AI-generated").length === 2, { tag: tagOf(OUT.pdf), json: J.commentary });
{
  const claimed = previewModel(REV, layout, { commentary: commentary(REV, { origin: "author" }) });
  const { origin, ...before } = owner.commentary;
  const old = outputs({ ...owner, commentary: before });
  check("AC3 a stated origin cannot hide AI text, and a preview saved without the field still exports with the label",
    claimed.commentary.origin === "ai_generated" && origin === "ai_generated" && JSON.parse(old.json).commentary.origin === "ai_generated" && old.csv === OUT.csv && old.pdf === OUT.pdf && verifyExport(old.json).ok, null);
}
{
  // Synthetic: EVM with and without 0x, base58 alone, in Markdown emphasis and after a prefix, and bech32.
  const bad = ["0x" + "11".repeat(20), "0X" + "Ab".repeat(20), "4".repeat(44), `_${"4".repeat(44)}_`, "sol_" + "4".repeat(44), "a0".repeat(20), "bc1q" + "0q".repeat(19), "addr_test1" + "0q".repeat(49)].map((address) => {
    const m = previewModel(REV, layout, { commentary: commentary(REV, { text: `Wallet ${address}, is below its threshold.` }) });
    return { address, m, out: outputs(m) };
  });
  const said = "left out because its text or details contain what looks like a wallet address";
  check("AC3 an explanation that contains a wallet address is refused, no file holds it, and every file says why",
    bad.every(({ address, m, out }) => m.status === "ready" && m.commentary === null && m.commentary_omitted === "wallet_address"
      && Object.values(out).every((t) => !t.includes(address)) && out.pdf.includes(said) && JSON.parse(out.json).commentary_omitted === "wallet_address"
      && parseCSV(out.csv).some((r) => r.id === "commentary_omitted" && r.reason === "wallet_address" && r.detail.includes(said))), bad.map((b) => b.m.commentary_omitted));
  check("AC3 an address in the id, method or receipt is refused in the same way", ["id", "method", "accepted_receipt"].every((field) => {
    const address = "0x" + "11".repeat(20), m = previewModel(REV, layout, { commentary: commentary(REV, { [field]: `ref ${address}` }) });
    return m.commentary === null && m.commentary_omitted === "wallet_address" && Object.values(outputs(m)).every((t) => !t.includes(address)) && outputs(m).pdf.includes(said);
  }));
  check("AC3 a digest, a UUID or an opaque reference is not taken for an address", [REV.digest, "0a1b2c3d-1111-4222-8333-444455556666", "note_1a2b3c4d5e6f7a8b"].every((ref) =>
    previewModel(REV, layout, { commentary: commentary(REV, { text: `See ${ref}.` }) }).commentary?.text.includes(ref)));
  check("AC3 a wallet alias that holds an address in one of these forms is replaced", [`sol_${"4".repeat(44)}`, "a0".repeat(20), "bc1q" + "0q".repeat(19)].every((label) => {
    const built = buildRevision({ ...input, wallet_scope: input.wallet_scope.map((w, i) => (i ? w : { ...w, label })) });
    return built.ok && !JSON.stringify(built.revision.wallet_scope).includes(label);
  }));
  check("AC3 refusing it changes no figure and no digest", bad.every(({ m }) => computedFacts(m) === computedFacts(owner) && m.revision_digest === owner.revision_digest));
  check("AC3 the reason is not given for an explanation that was only turned off", !Object.values(outputs(previewModel(REV, layout, { commentary: commentary(REV), include_commentary: false }))).some((t) => t.includes("left out because") || t.includes("commentary_omitted")));
}
{
  const table = (html, title) => new RegExp(`<h2>${title}</h2>[\\s\\S]*?</section>`).exec(html)[0];
  const plain = (over) => { const r = buildRevision({ ...input, ...over }).revision; return toPrintHTML(previewModel(r, defaultLayout(r.sections), {})); };
  const noStress = plain({ scenarios: [] });
  const noLoans = plain({ positions: input.positions.filter((p) => p.kind !== "collateral" && p.kind !== "debt") });
  check("a report with loans but no stress scenarios says so, and keeps its loans",
    table(noStress, "Scenario comparison").includes("This report has no stress scenarios") && !noStress.includes("No lending positions") && /Cold storage/.test(table(noStress, "Loans")), table(noStress, "Scenario comparison"));
  check("a report with stress scenarios but no loans still says that there are no lending positions",
    input.scenarios.length > 0 && ["Loans", "Scenario comparison"].every((t) => table(noLoans, t).includes("No lending positions")), table(noLoans, "Loans"));
}
check("AC3 opening and printing call no charge hook (preview and export have no billing path)", (() => { let charged = 0; const m = previewModel(REV, layout, { commentary: commentary(REV), charge: () => charged++ }); toPrintHTML(m); toJSON(m); return charged === 0; })());
check("AC4 new membership → visibly distinct revision (printed digest and membership version differ)",
  (() => { const p3 = toPrintHTML(previewModel(REV3, defaultLayout(REV3.sections), {})); return p3.includes(REV3.digest) && !p3.includes(REV.digest) && p3.includes(`Membership version</th><td>${book.version + 1}`); })());
const retracted = buildRevision({ ...input, evidence: input.evidence.map((e, i) => (i === 0 ? { ...e, status: "retracted" } : e)) }).revision;
check("AC4 a withdrawn claim (retracted evidence) → distinct, withheld revision with no figures printed",
  retracted.digest !== REV.digest && retracted.state === "withheld" && /No figures are printed/.test(toPrintHTML(previewModel(retracted, layout, {}))));
const reorgReads = FX.reads.map((r) => (r.kind === "wallet" ? { ...r, branch: { height: 21000001, hash: "0xh9" } } : r));
const reorgView = seal(book, snapshot, reorgReads);
const reorgRev = buildRevision({ ...bridge({ view: reorgView, holdings: holdings.map((x) => ({ ...x, basis: { view_hash: reorgView.view_hash } })), wrapped: { ...wrapped, basis: { view_hash: reorgView.view_hash } }, loans: { basis: { view_hash: reorgView.view_hash }, positions: loanRows }, flows: { basis: { view_hash: reorgView.view_hash }, result: flowResult } }).input, scenarios }).revision;
check("AC4 a reorg (new branch head) → distinct revision naming the new view", reorgRev.digest !== REV.digest && reorgRev.sources.view_hash === reorgView.view_hash);
const printed = R.pdf + R.csv + R.json;
check("AC4 printed recipient output leaks no private note, AI spend, grant detail, other wallet or tenant",
  !printed.includes(FX.notes[0].text) && !printed.includes(FX.commentary.ai_spend_usd) && !printed.includes(FX.commentary.grant_id) &&
  !Object.values(FX.accounts).some((a) => printed.toLowerCase().includes(a.toLowerCase())) && !printed.includes(FX.tenant_id) && !printed.includes(FX.other_tenant_id));
check("AC4 owner output also carries no wallet address or tenant id (opaque refs and aliases only)",
  all.every((t) => !Object.values(FX.accounts).some((a) => t.toLowerCase().includes(a.toLowerCase())) && !t.includes(FX.tenant_id)));
check("AC4 personal print never includes an owner-only note", !OUT.pdf.includes(FX.notes[0].text));
console.log("AC5 Chromium and PDF evidence is exercised separately by scripts/validation/multi-wallet-reports-browser.mjs.");

const failed = results.filter((r) => !r.ok).length;
console.log(`\npro-acceptance: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
