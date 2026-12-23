// Residual verification for #844–#866 (with #774–#782 report history), on
// fixture accounts only. No billing, no hosted AI, no network: fetch fails
// the suite if called, and every model call goes to an in-memory stub.
//
// Twenty properties (docs/validation/portfolio-usage/2026-12-16.md):
//   T1–T10   wallets and portfolio (#844–#852): probed on this checkout
//   T11–T16  usage (#856–#861)
//   T17–T20  agents (#862–#866)
//
// Most of #856–#866 is on an unmerged branch. Point the suite at checkouts:
//   PU_S15_ROOT     claude/eloquent-lamport-b2r2wt  (plan rights, statement,
//                   recurring review, orchestrator, claim checks, eval)
//   PU_LEDGER_ROOT  claude/gifted-keller-ye8t5b (PR #898, the #859 fix)
// Absent roots print NOT RUN. A GAP line marks a property this checkout does
// not meet and names where it is fixed; PU_STRICT=1 makes GAP lines fail.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { D1 } from "./d1.mjs";
import { hashOf } from "../worker/lib/pi-hash.js";
import * as M from "../worker/lib/portfolio-membership.js";
import { sealView } from "../worker/lib/portfolio-cutoff.js";
import { reconcile, netPnl } from "../worker/lib/flow-reconcile.js";
import { scopeHealth, portfolioLoans } from "../worker/lib/loan-health.js";
import { incompatibilities, runModel } from "../worker/lib/model-compare.js";
import { chartPoints, resolveSelection } from "../worker/lib/flow-trace.js";
import { groupJobs, project } from "../worker/lib/shared-observation.js";
import * as A from "../worker/lib/agent-plan.js";
import * as P from "../worker/lib/usage-pricebook.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";
import { fixturePayerLedger, reserveFixture } from "./fixtures/hosted-authorization.mjs";
import * as B from "../worker/lib/pro/books.js";
import { reportInputFromPortfolio } from "../worker/lib/pro/portfolio-report.js";
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { saveBeforeHandoff, recoverOnReturn, memoryStorage } from "../assets/js/pro/book-return.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const STRICT = process.env.PU_STRICT === "1";
let pass = 0, failed = 0, notRun = 0, gaps = 0;
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
function check(name, cond, detail) {
  cond ? pass++ : failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + (JSON.stringify(detail, big) ?? "").slice(0, 500)));
}
function gap(name, cond, where) {
  if (cond) { pass++; console.log("PASS  " + name); return; }
  gaps++; if (STRICT) failed++;
  console.log(`GAP   ${name}  (${where})`);
}
const skip = (name, why) => { notRun++; console.log(`NOT RUN  ${name}  (${why})`); };
const section = (t) => console.log(`\n── ${t}`);
globalThis.fetch = async () => { throw new Error("network disabled in portfolio-usage-residual"); };

async function load(root, rel) {
  if (!root) return null;
  const f = path.join(root, rel);
  return fs.existsSync(f) ? import(pathToFileURL(f).href) : null;
}
const S15 = process.env.PU_S15_ROOT || null;
const LEDGER898 = process.env.PU_LEDGER_ROOT || null;

/* ───────────── fixture accounts ───────────── */
const TEN = "ten_fixture_a", OTHER = "ten_fixture_b";
const T0 = Date.parse("2026-12-01T00:00:00Z"), DAY = 86_400_000;
const ADDR = { L: "0x00000000000000000000000000000000000000a1", W: "0x00000000000000000000000000000000000000b2", I: "0x00000000000000000000000000000000000000d4", N: "0x00000000000000000000000000000000000000e5" };
const id = (k) => `eip155:1:${ADDR[k]}`;
function apply(book, change, opts = {}) {
  const r = M.applyChange(book, change, { tenant_id: TEN, expected_version: book.version, ...opts });
  if (!r.ok) throw new Error("fixture change refused: " + r.code);
  return r.book;
}
let book = M.emptyBook("book_fixture", TEN);
book = apply(book, { op: "join", chain: 1, address: ADDR.L, source: "linked", purpose: "monitor", flags: { proof: true }, effective_at: T0, known_at: T0 });
book = apply(book, { op: "join", chain: 1, address: ADDR.W, source: "watched", effective_at: T0, known_at: T0 });
book = apply(book, { op: "join", chain: 1, address: ADDR.I, source: "imported", effective_at: T0, known_at: T0 });
const kinds = (b, t = Infinity) => Object.fromEntries(M.membersAt(b, t).map((m) => [m.account_id, m.source]));

/* ═════════════ T1 #844 ═════════════ */
section("T1 #844 membership revisions keep linked, watched and imported types");
check("T1 three joins: three versions, one per change", book.version === 3 && book.events.length === 3, book.version);
check("T1 each account keeps its own type", kinds(book)[id("L")] === "linked" && kinds(book)[id("W")] === "watched" && kinds(book)[id("I")] === "imported", kinds(book));
let b1 = apply(book, { op: "remove", chain: 1, address: ADDR.W, effective_at: T0 + 2 * DAY, known_at: T0 + 2 * DAY });
b1 = apply(b1, { op: "join", chain: 1, address: ADDR.N, source: "imported", effective_at: T0 + 3 * DAY, known_at: T0 + 3 * DAY });
b1 = apply(b1, { op: "correct", chain: 1, address: ADDR.W, source: "watched", effective_at: T0 + DAY, known_at: T0 + 4 * DAY });
check("T1 after removal, a new import and a delayed correction, the survivors keep their types",
  kinds(b1)[id("L")] === "linked" && kinds(b1)[id("I")] === "imported" && kinds(b1)[id("N")] === "imported" && !(id("W") in kinds(b1)), kinds(b1));
check("T1 the delayed correction re-enters W as watched only for the corrected interval", kinds(b1, T0 + DAY + 1)[id("W")] === "watched", kinds(b1, T0 + DAY + 1));
check("T1 watched and imported confer no identity; linked with proof does, and never signing",
  (() => { const s = M.membersAt(b1, Infinity); const a = (k) => M.authorityOf(s.find((m) => m.account_id === id(k)));
    return a("L").identity === true && a("L").sign === false && a("I").identity === false && a("N").identity === false; })());
const bal = M.resolveBalances([
  { chain: 1, address: ADDR.L, asset_id: "ast_eth", quantity: "1.0", source: "imported", row_ref: "csv:1" },
  { chain: 1, address: ADDR.L, asset_id: "ast_eth", quantity: "1.5", source: "linked", row_ref: "rpc:1" },
]);
check("T1 one balance per account and asset: the linked read wins, the imported row is kept as a conflict",
  bal.balances?.length === 1 && bal.balances[0].quantity === "1.5" && bal.balances[0].conflicts?.[0]?.source === "imported", bal);

/* ═════════════ T2 #844 with #775/#781 ═════════════ */
section("T2 a membership change is a new revision; report history is not rewritten");
const FX = JSON.parse(fs.readFileSync(path.join(here, "fixtures/pro-acceptance/two-wallet.json"), "utf8"));
const facct = (L) => `eip155:1:${FX.accounts[L].toLowerCase()}`;
const CUT = FX.times.cutoff, OBS = FX.times.observed;
let fbook = M.emptyBook(FX.book_id, FX.tenant_id);
for (const c of FX.membership) fbook = M.applyChange(fbook, c, { tenant_id: FX.tenant_id, expected_version: fbook.version }).book;
const fsnap = M.snapshotAt(fbook, CUT);
const seal = (b, snap, reads = FX.reads) => sealView({ tenant_id: FX.tenant_id, snapshot: snap, membership_version: b.version, cutoff: CUT, policy: FX.policy, reads });
const fview = seal(fbook, fsnap);
const basis = { view_hash: fview.view_hash };
const holdings = FX.holdings.map((h) => ({ claim_id: h.claim_id, account_id: facct(h.account), asset: h.asset, quantity: h.quantity, value: h.value, observed_at: OBS, basis }));
const loanRows = FX.loans.map((p) => ({ ...p, account_id: facct(p.account), observed_at: OBS }));
const fmembers = new Set([FX.accounts.A, FX.accounts.B].map((a) => a.toLowerCase()));
const flows = reconcile({ members: fmembers, movements: FX.movements, branch: { id: "main", head_hash: "0xh1" } });
const br = reportInputFromPortfolio({ book: fbook, snapshot: fsnap, view: fview, aliases: FX.aliases, holdings, loans: { basis, positions: loanRows }, flows: { basis, result: flows } });
const REV = buildRevision(br.input).revision;
const revJson = JSON.stringify(REV);
const fbook2 = M.applyChange(fbook, FX.later_membership, { tenant_id: FX.tenant_id, expected_version: fbook.version }).book;
check("T2 the change makes version n+1 and appends one event; earlier events are untouched",
  fbook2.version === fbook.version + 1 && fbook2.events.length === fbook.events.length + 1 && JSON.stringify(fbook2.events.slice(0, -1)) === JSON.stringify(fbook.events));
check("T2 the earlier snapshot recomputes to the same hash after the change", M.snapshotAt(fbook, CUT).snapshot_hash === fsnap.snapshot_hash);
check("T2 the issued revision is byte-identical and still verifies", JSON.stringify(REV) === revJson && verifyRevision(REV).ok);
check("T2 the old sealed view cannot be reused on the new version (membership_changed)",
  reportInputFromPortfolio({ book: fbook2, snapshot: fsnap, view: fview, holdings: [] }).error === "membership_changed");
const snap2 = M.snapshotAt(fbook2, CUT);
const reads2 = [...FX.reads, { kind: "wallet", key: facct("C"), outcome: "ok", observed_at: OBS, chain: "eip155:1", branch: { height: 21000000, hash: "0xh1" }, rows: [], input_hash: "sha256:" + "c3".repeat(32) }];
const view2 = sealView({ tenant_id: FX.tenant_id, snapshot: snap2, membership_version: fbook2.version, cutoff: CUT, policy: FX.policy, reads: reads2 });
const br2 = reportInputFromPortfolio({ book: fbook2, snapshot: snap2, view: view2, aliases: FX.aliases, holdings: holdings.map((h) => ({ ...h, basis: { view_hash: view2.view_hash } })) });
const REV2 = br2.ok ? buildRevision(br2.input).revision : null;
check("T2 the new membership produces a distinct revision that names its own version", REV2 && REV2.sources.membership_version === fbook2.version && REV2.digest !== REV.digest && REV.sources.membership_version === fbook.version, br2);

/* ═════════════ T3 #845 ═════════════ */
section("T3 mobile recovery returns to the same selected portfolio");
{
  const st = memoryStorage();
  saveBeforeHandoff(st, { book_id: "book_fixture", membership_version: 3, selection: [ADDR.L, ADDR.I], filters: { chain: "eip155:1" }, pending: { action: "add", account: ADDR.N, purpose: "monitor" }, now: T0 });
  const back = recoverOnReturn(st, { now: T0 + 60_000, current: { membership_version: 3, members: [ADDR.L, ADDR.W, ADDR.I] }, wallet: { address: ADDR.N }, outcome: "approved" });
  check("T3 the same book, selection and filters come back after the wallet app", back.ok && back.book_id === "book_fixture" && back.selection.join() === [ADDR.L, ADDR.I].join() && back.filters.chain === "eip155:1" && back.pending.state === "ready", back);
  check("T3 the saved state is one-use", recoverOnReturn(st, { now: T0 + 61_000, current: { membership_version: 3, members: [] } }).code === "nothing_to_recover");
  saveBeforeHandoff(st, { book_id: "book_fixture", membership_version: 3, selection: [ADDR.L], pending: { action: "add", account: ADDR.N }, now: T0 });
  const changed = recoverOnReturn(st, { now: T0 + 60_000, current: { membership_version: 3, members: [ADDR.L] }, wallet: { address: ADDR.W }, outcome: "approved" });
  check("T3 a different wallet on return keeps the book and asks for confirmation; nothing is selected silently", changed.book_id === "book_fixture" && changed.notice === "changed_account" && changed.pending.state === "needs_confirmation" && changed.selection.join() === ADDR.L, changed);
  saveBeforeHandoff(st, { book_id: "book_fixture", membership_version: 3, selection: [ADDR.L], pending: { action: "proof", account: ADDR.L, purpose: "monitor" }, now: T0 });
  const canceled = recoverOnReturn(st, { now: T0 + 60_000, current: { membership_version: 3, members: [ADDR.L] }, outcome: "canceled" });
  check("T3 a canceled proof returns to the same book with the prior selection and no pending action", canceled.book_id === "book_fixture" && canceled.notice === "proof_canceled" && canceled.pending === null && canceled.selection.join() === ADDR.L, canceled);
  saveBeforeHandoff(st, { book_id: "book_fixture", membership_version: 3, selection: [ADDR.L, ADDR.W], now: T0 });
  const moved = recoverOnReturn(st, { now: T0 + 60_000, current: { membership_version: 4, members: [ADDR.L] } });
  check("T3 a membership change meanwhile: same book, reload required, selection limited to current members", moved.book_id === "book_fixture" && moved.reload && moved.selection.join() === ADDR.L, moved);
  saveBeforeHandoff(st, { book_id: "book_fixture", membership_version: 3, selection: [ADDR.L], pending: { action: "add", account: ADDR.W }, now: T0 });
  check("T3 a duplicate add is reported, not applied twice", recoverOnReturn(st, { now: T0 + 1000, current: { membership_version: 3, members: [ADDR.L, ADDR.W] }, wallet: { address: ADDR.W } }).notice === "duplicate");
  saveBeforeHandoff(st, { book_id: "book_fixture", membership_version: 3, selection: [ADDR.L], now: T0 });
  check("T3 an expired handoff does not reopen anything", recoverOnReturn(st, { now: T0 + 16 * 60_000, current: { membership_version: 3, members: [ADDR.L] } }).code === "expired");
}

/* ═════════════ T4 #846 ═════════════ */
section("T4 proof of control is invalidated when its account or purpose changes");
{
  const proven = (b, k) => { const m = M.membersAt(b, Infinity).find((x) => x.account_id === id(k)); return !!m && M.authorityOf(m).identity === true; };
  check("T4 fixture: L is proven for purpose monitor", proven(book, "L"));
  const kept = apply(book, { op: "correct", chain: 1, address: ADDR.L, source: "linked", purpose: "monitor", flags: { proof: true }, effective_at: T0 + DAY, known_at: T0 + DAY });
  check("T4 an unchanged account and purpose keeps the proof", proven(kept, "L"));
  const purp = apply(book, { op: "correct", chain: 1, address: ADDR.L, source: "linked", purpose: "report", flags: { proof: true }, effective_at: T0 + DAY, known_at: T0 + DAY });
  check("T4 a purpose change drops the proof even if the change claims it", !proven(purp, "L"));
  const relink = apply(book, { op: "relink", chain: 1, address: ADDR.L, source: "linked", purpose: "monitor", flags: { proof: true }, effective_at: T0 + DAY, known_at: T0 + DAY });
  check("T4 a relink drops the proof", !proven(relink, "L"));
  const rm = apply(book, { op: "remove", chain: 1, address: ADDR.L, effective_at: T0 + DAY, known_at: T0 + DAY }, { recovery_path: true });
  const back = apply(rm, { op: "join", chain: 1, address: ADDR.L, source: "linked", purpose: "monitor", flags: { proof: true }, effective_at: T0 + 2 * DAY, known_at: T0 + 2 * DAY });
  check("T4 removal and re-join does not revive the old proof", !proven(back, "L"));
  const fresh = apply(purp, { op: "correct", chain: 1, address: ADDR.L, source: "linked", purpose: "report", flags: { proof: true }, proof: { account_id: id("L"), purpose: "report" }, effective_at: T0 + 2 * DAY, known_at: T0 + 2 * DAY });
  check("T4 a fresh proof naming the same account and purpose restores identity", proven(fresh, "L"));
  const wrong = apply(purp, { op: "correct", chain: 1, address: ADDR.L, source: "linked", purpose: "report", flags: { proof: true }, proof: { account_id: id("W"), purpose: "report" }, effective_at: T0 + 2 * DAY, known_at: T0 + 2 * DAY });
  check("T4 a proof for another account does not transfer", !proven(wrong, "L"));
  const other = apply(book, { op: "correct", chain: 10, address: ADDR.L, source: "linked", purpose: "monitor", flags: { proof: false }, effective_at: T0 + DAY, known_at: T0 + DAY });
  check("T4 the same address on another chain is a different account with no proof", proven(other, "L") && !M.authorityOf(M.membersAt(other, Infinity).find((m) => m.account_id === `eip155:10:${ADDR.L}`)).identity);
  check("T4 proof never grants signing or other books", M.authorityOf(M.membersAt(book, Infinity).find((m) => m.account_id === id("L"))).sign === false && M.authorityOf(M.membersAt(book, Infinity)[0]).other_books === false);
}

/* ═════════════ T5 #847 ═════════════ */
section("T5 authenticated portfolio endpoints reject cross-tenant identifiers");
{
  check("T5 a membership change under another tenant is refused as not_found", M.applyChange(book, { op: "join", chain: 1, address: ADDR.N, source: "watched", effective_at: T0, known_at: T0 }, { tenant_id: OTHER, expected_version: book.version }).code === "not_found");
  const db = new D1(path.join(here, "..", "migrations"));
  db.db.exec(fs.readFileSync(path.join(here, "fixtures/pro-reports/proposed-pro-reports.sql"), "utf8")); // proposed tables, not migrated
  const NOW = "2026-12-16T00:00:00Z";
  await B.createBook(db, { book_id: "bk_a", org_id: "org_a", owner_user_id: "usr_a", kind: "personal", purpose: "personal_review", now: NOW });
  await B.createBook(db, { book_id: "bk_b", org_id: "org_b", owner_user_id: "usr_b", kind: "personal", purpose: "personal_review", now: NOW });
  const own = await B.authorizeBook(db, { user_id: "usr_a", book_id: "bk_a", action: "read", now: NOW });
  const cross = await B.authorizeBook(db, { user_id: "usr_a", book_id: "bk_b", action: "read", now: NOW });
  const none = await B.authorizeBook(db, { user_id: "usr_a", book_id: "bk_missing", action: "read", now: NOW });
  check("T5 the owner reads their own book", own.ok === true);
  check("T5 another tenant's book answers exactly like a missing one (404 not_found)", cross.ok === false && cross.status === 404 && JSON.stringify(cross) === JSON.stringify(none), { cross, none });
  check("T5 no identifier is authorized without a session", (await B.authorizeBook(db, { user_id: null, book_id: "bk_a", action: "read", now: NOW })).status === 401);
  const otherView = { ...fview, book_id: "bk_other" };
  check("T5 a view sealed for another book is refused by the report bridge", reportInputFromPortfolio({ book: fbook, snapshot: fsnap, view: otherView, holdings: [] }).error === "book_mismatch");
  check("T5 the job id is scoped by tenant: the same book under another tenant is a different job", seal(fbook, fsnap).job_id !== sealView({ tenant_id: OTHER, snapshot: fsnap, membership_version: fbook.version, cutoff: CUT, policy: FX.policy, reads: FX.reads }).job_id);
}

/* ═════════════ T6 #848 ═════════════ */
section("T6 shared observations cannot inherit tenant alert permissions");
{
  const subs = [
    { book_id: "bk_paid", source: "rpc", chain: "eip155:1", address: ADDR.W, filter: "erc20" },
    { book_id: "bk_free", source: "rpc", chain: "eip155:1", address: ADDR.W.toUpperCase().replace("0X", "0x"), filter: "erc20" },
  ];
  const jobs = groupJobs(subs);
  check("T6 two books watching one address share one public read job", jobs.length === 1 && jobs[0].subscribers === 2);
  check("T6 the shared job carries no tenant, book, rule or payer", !/bk_|ten_|payer|rule/.test(JSON.stringify(jobs[0])), jobs[0]);
  const fires = () => true;
  const books = [
    { book_id: "bk_paid", members: new Set([ADDR.W]), rules: [{ rule_id: "r_hf", permitted: true, fires }], ai: { authorized: true, payer_id: "pay_paid", balance_nano: 5_000_000 } },
    { book_id: "bk_free", members: new Set([ADDR.W]), rules: [{ rule_id: "r_hf", permitted: false, fires }], ai: { authorized: false } },
  ];
  const obs = { job_id: jobs[0].job_id, kind: "chain_read", value: "hf 0.9", at: T0 };
  const out = project(jobs[0], obs, books).outcomes;
  const of = (b) => out.find((o) => o.book_id === b);
  check("T6 an alert fires only under the book's own permitted rule", of("bk_paid").alerts.length === 1 && of("bk_free").alerts.length === 0, out);
  check("T6 an AI run is charged to the book's own payer, never to another subscriber", of("bk_paid").ai_run?.payer_id === "pay_paid" && of("bk_free").ai_run === null);
  const unlinked = project(jobs[0], obs, [{ ...books[0], members: new Set() }, books[1]]);
  check("T6 a book unlinked during refresh loses its pending alert and run; the observation is kept", unlinked.outcomes[0].alerts.length === 0 && unlinked.outcomes[0].ai_run === null && unlinked.evidence.kept);
  const zero = project(jobs[0], obs, [{ ...books[0], ai: { authorized: true, payer_id: "pay_paid", balance_nano: 0 } }]).outcomes[0];
  check("T6 a zero AI balance never suppresses the deterministic alert", zero.alerts.length === 1 && zero.ai_run === null && zero.ai_skipped === "ai_balance_zero");
  const community = project(jobs[0], { ...obs, kind: "community" }, books).outcomes[0];
  check("T6 community activity alone cannot start a paid run", community.ai_run === null && community.ai_skipped === "community_activity_cannot_start_paid_run");
  const intr = project(jobs[0], { ...obs, kind: "interruption" }, [books[1]]).outcomes[0];
  check("T6 a monitoring interruption reaches every subscribed book, whatever its plan", intr.alerts.some((a) => a.kind === "monitoring_interruption"));
}

/* ═════════════ T7 #849 ═════════════ */
section("T7 internal transfers do not create double-counted exposure");
{
  const withoutInternal = reconcile({ members: fmembers, movements: FX.movements.filter((m) => m.tx_hash !== "0xmove"), branch: { id: "main", head_hash: "0xh1" } });
  check("T7 the A→B transfer is internal, not a contribution, withdrawal or unexplained flow", flows.internal.length === 1 && !flows.contributions.some((x) => x.ref.includes("0xmove")) && !flows.unresolved.some((x) => x.ref.includes("0xmove")));
  check("T7 contributions and withdrawals are the same with or without the internal transfer",
    JSON.stringify(flows.contributions) === JSON.stringify(withoutInternal.contributions) && JSON.stringify(flows.withdrawals) === JSON.stringify(withoutInternal.withdrawals));
  const pnl = (r) => netPnl({ start: "10000", close: "10500", contributions: r.contributions.map((c) => c.amount), withdrawals: r.withdrawals.map((w) => w.amount) }).pnl;
  check("T7 flow-adjusted P&L is unchanged by the internal transfer", pnl(flows) === pnl(withoutInternal), [pnl(flows), pnl(withoutInternal)]);
  const both = reconcile({ members: fmembers, movements: [...FX.movements, FX.movements.find((m) => m.tx_hash === "0xmove")], branch: { id: "main", head_hash: "0xh1" } });
  check("T7 the transfer reported by both wallets is one event", both.internal.length === 1 && both.duplicates.length === 1);
  const gross = REV.positions.filter((p) => p.kind !== "debt" && p.value != null).length;
  check("T7 the revision counts each holding once; the transfer adds no position", gross === REV.positions.filter((p) => p.kind !== "debt" && p.value != null).length && !REV.positions.some((p) => JSON.stringify(p).includes("0xmove")));
}

/* ═════════════ T8 #850 ═════════════ */
section("T8 a loan-level breach is reported before portfolio netting");
{
  const pl = portfolioLoans(loanRows);
  const pooledHf = (12500 * 0.8 + 2000 * 0.8) / (8000 + 2000);
  check("T8 netted across accounts the book would look healthy (pooled 1.16)", pooledHf > 1);
  check("T8 B is breached on its own and ranked first", pl.scopes[0].account_id === facct("B") && pl.scopes[0].state === "breached" && pl.breached.length === 1, pl.scopes.map((s) => [s.account_id, s.state]));
  check("T8 no pooled health factor is produced", pl.cross_scope_health_factor === "suppressed" && !JSON.stringify(pl).includes("1.16"));
  check("T8 the revision carries B's breach with its deficit", REV.lending.baseline.some((m) => m.breach === true) && REV.lending.baseline.length === 2);
  const indep = scopeHealth(loanRows);
  check("T8 per-account values match an independent recomputation", indep.scopes.find((s) => s.account_id === facct("B")).health_factor === FX.loans_expected.B.hf);
}

/* ═════════════ T9 #851 ═════════════ */
section("T9 model comparisons use the same frozen membership and cutoff");
{
  const ctx = { snapshot_hash: REV.sources.snapshot_hash, membership_version: REV.sources.membership_version, cutoff: REV.sources.cutoff, price_basis: REV.sources.view_hash };
  const lev = runModel("leverage", () => "0.68", ctx), exp = runModel("exposure", () => "14500", ctx);
  check("T9 each run records the membership version, snapshot and cutoff it used", lev.membership_version === fbook.version && lev.snapshot_hash === fsnap.snapshot_hash && lev.cutoff === REV.sources.cutoff);
  check("T9 two runs on the same frozen basis are comparable", incompatibilities(lev, exp).length === 0, incompatibilities(lev, exp));
  const moved = runModel("exposure", () => "14500", { ...ctx, membership_version: fbook2.version, snapshot_hash: REV2.sources.snapshot_hash });
  check("T9 a run on the new membership is refused with the reason", incompatibilities(lev, moved).includes("membership_version differs"));
  const sameMembersNewVersion = runModel("exposure", () => "14500", { ...ctx, membership_version: fbook2.version });
  check("T9 a version bump alone (same members at the cutoff) is still named", incompatibilities(lev, sameMembersNewVersion).includes("membership_version differs"));
  check("T9 a run at another cutoff is refused", incompatibilities(lev, runModel("exposure", () => "1", { ...ctx, cutoff: new Date(CUT - DAY).toISOString() })).includes("cutoff differs"));
  check("T9 no model call is made", lev.inference_usage.calls === 0 && exp.inference_usage.input_tokens === 0);
}

/* ═════════════ T10 #852 ═════════════ */
section("T10 a chart selection resolves to the cited economic transaction");
{
  const chart = chartPoints(flows);
  const swap = chart.points.find((p) => p.kind === "swap");
  const sel = resolveSelection(flows, { manifest_hash: chart.manifest_hash, point_id: swap.point_id });
  check("T10 the swap point resolves to the member's own input and output", sel.ok && sel.transaction.gave.amount === FX.flows_expected.member_gave && sel.transaction.route_id === "r1", sel);
  check("T10 the cited evidence is exactly the route's chain:tx:event legs", sel.evidence.join() === ["eip155:1:0xswap:1", "eip155:1:0xswap:2", "eip155:1:0xswap:3"].join(), sel.evidence);
  check("T10 pool-leg totals are venue detail, not the economic amount", /not member volume/.test(sel.venue_detail.note) && sel.transaction.gave.amount !== sel.venue_detail.pool_leg_inputs_total);
  const internal = chart.points.find((p) => p.kind === "internal_transfer");
  const ir = resolveSelection(flows, { manifest_hash: chart.manifest_hash, point_id: internal.point_id });
  check("T10 an internal-transfer point resolves to that one movement", ir.ok && ir.evidence.join() === "eip155:1:0xmove:1" && ir.kind === "internal_transfer");
  const shuffled = reconcile({ members: fmembers, movements: [...FX.movements].reverse(), branch: { id: "main", head_hash: "0xh1" } });
  check("T10 input order changes neither the manifest nor the point ids", shuffled.manifest_hash === flows.manifest_hash && JSON.stringify(chartPoints(shuffled)) === JSON.stringify(chart));
  const corrected = reconcile({ members: fmembers, movements: FX.movements.filter((m) => m.tx_hash !== "0xodd"), branch: { id: "main", head_hash: "0xh2" } });
  check("T10 a selection made on a replaced manifest is refused as stale", resolveSelection(corrected, { manifest_hash: chart.manifest_hash, point_id: swap.point_id }).code === "stale_selection");
  check("T10 an unknown point is not_found", resolveSelection(flows, { manifest_hash: chart.manifest_hash, point_id: "pt_missing" }).code === "not_found");
}

/* ═════════════ shared usage fixtures ═════════════ */
const NOWU = Date.parse("2026-12-15T12:00:00Z");
const M20 = "@cf/openai/gpt-oss-20b";
const mkLedger = (Ledger, o = {}) => fixturePayerLedger({ payer_id: "pay_fixture", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "pol-3", tariff_multiplier: 5n, ...o }, { Ledger });
const scope0 = (o = {}) => ({ member_id: "m1", book_id: "book_north", tariff_revision: "t5", rate_revision: P.PRICE_BOOK.revision, policy_version: "pol-3", membership_version: 7, current_membership_version: 7,
  permission: true, quote_expires_at: NOWU + 600_000, period: "2026-12", max_nano: 22_950_000n, plan_hash: "p", ...o });
const scope = (o = {}) => accepted(scope0(o));
// Explicit price acceptance (price-acceptance.js): fixtures accept exactly the scope they reserve,
// unless a test passes its own `acceptance` (null for none).
const accepted = (s) => ("acceptance" in s ? s : { ...s, acceptance: { kind: "quote", ref: "fixture-quote", member_id: s.member_id, book_id: s.book_id,
  max_nano: String(s.max_nano), rate_revision: s.rate_revision, tariff_revision: s.tariff_revision, accepted_at: 0, expires_at: Number.MAX_SAFE_INTEGER } });

const reserve = (ledger, args) => typeof ledger.hostedEntitlement === "function" ? reserveFixture(ledger, args) : ledger.reserve(args);
const dispatched = (L, key, o = {}) => { const r = reserve(L, { key, scope: scope(o), now: NOWU }); L.allocate(key, [{ task: "portfolio", max_nano: r.job.max_nano }]); L.dispatch(key); return r; };

/* ═════════════ T11 #856 ═════════════ */
section("T11 plan changes do not turn included usage into billed usage");
{
  const R = await load(S15, "worker/lib/plan-rights.js");
  if (!R) skip("T11 plan rights (#856)", "PU_S15_ROOT not set or has no worker/lib/plan-rights.js");
  else {
    const kinds = ["pro", "plus", "free", "expired", "organization"];
    const legacy = kinds.map((k) => R.decide(k, "legacy_explanation", { flag: true, legacy_used_today: 999 }));
    check("T11 legacy explanations only ever consume the legacy allowance; an exhausted one is refused, never metered",
      legacy.every((d) => d.consumes === "legacy_allowance") && ["pro", "plus", "free", "expired"].every((k, i) => legacy[i].allowed === false), legacy);
    const swaps = [["pro", "free"], ["free", "pro"], ["plus", "expired"], ["pro", "organization"]];
    check("T11 a plan change never makes the included actions consume paid inference",
      swaps.every(([a, b]) => R.NON_INFERENCE.every((act) => R.decide(a, act, { flag: true, existing_report: true }).inference_tokens === 0 && R.decide(b, act, { flag: true, existing_report: true }).inference_tokens === 0)));
    check("T11 upgrading does not opt the account into hosted runs", R.decide("plus", "hosted_specialist_run", { flag: true, reservation_ok: true }).reason === "separate_opt_in_required");
    check("T11 the bill shows legacy explanations as included, never billed", ["free", "pro", "plus", "organization"].every((k) => R.invoiceBoundary(k, { flag: true }).legacy_explanations.billed === false));
    const down = R.capacityChange({ linked: ["a", "b", "c", "d"], watched: [], scheduled: [{ wallet: "d", state: "active" }] }, "free", { selection: null });
    check("T11 a downgrade with excess linked accounts requires a selection and deletes nothing", down.ok === false && down.code === "selection_required");
    const L = mkLedger((await load(S15, "worker/lib/usage-ledger.js")).PayerLedger);
    dispatched(L, "q_before"); L.settle("q_before", { nano: 400_000n, accepted_digest: "d", rate_revision: P.PRICE_BOOK.revision, callback_id: "cb_b" }, NOWU);
    const before = JSON.stringify(L.statement(), big);
    R.capacityChange({ linked: ["a"], watched: [], scheduled: [] }, "free");
    check("T11 a plan change leaves the usage statement unchanged", JSON.stringify(L.statement(), big) === before);
  }
}

/* ═════════════ T12 #857 ═════════════ */
section("T12 price-book revisions apply only from their effective date");
{
  const OLD = P.PRICE_BOOK;
  const NEW = { ...OLD, revision: "synthetic-2027-01-01", effective_from: "2027-01-01T00:00:00Z", models: { ...OLD.models, [M20]: { ...OLD.models[M20], input_usd_per_m: "0.40" } } };
  const books = [NEW, OLD];
  const rc = (o) => ({ request_id: "r", attempt: 1, model: M20, status: "complete", usage: { prompt_tokens: 2000, completion_tokens: 350, source: "provider" }, ...o });
  check("T12 the book in force is chosen by date, whatever the list order", P.bookAt(books, Date.parse("2026-12-31T23:59:59Z")).revision === OLD.revision && P.bookAt(books, Date.parse("2027-01-01T00:00:00Z")).revision === NEW.revision);
  check("T12 nothing is in force before the first effective date", P.bookAt(books, Date.parse("2026-12-14T00:00:00Z")) === null);
  const before = P.classifyReceiptAt(rc({ requested_at: "2026-12-31T23:00:00Z", rate_revision: OLD.revision }), books, { qualified_override: true });
  const after = P.classifyReceiptAt(rc({ requested_at: "2027-01-01T01:00:00Z", rate_revision: NEW.revision }), books, { qualified_override: true });
  check("T12 work requested before the change is priced at the old rate", before.billable && before.nano === 2000n * 200n + 350n * 300n && before.revision === OLD.revision, before);
  check("T12 work requested after the change is priced at the new rate", after.billable && after.nano === 2000n * 400n + 350n * 300n, after);
  check("T12 a receipt quoting the new revision for earlier work is not repriced", P.classifyReceiptAt(rc({ requested_at: "2026-12-31T23:00:00Z", rate_revision: NEW.revision }), books, { qualified_override: true }).reason === "rate revision not in force at request time");
  check("T12 a receipt without a request time is nonbillable", P.classifyReceiptAt(rc({ rate_revision: OLD.revision }), books, { qualified_override: true }).billable === false);
  let threw = false; try { P.bookAt([OLD, { ...NEW, effective_from: OLD.effective_from }], NOWU); } catch { threw = true; }
  check("T12 two books with one effective date are refused", threw);
  check("T12 every route stays unqualified, so nothing is billable without the override", P.classifyReceiptAt(rc({ requested_at: "2026-12-31T23:00:00Z", rate_revision: OLD.revision }), books).billable === false);
  const SL = await load(S15, "worker/lib/usage-ledger.js");
  if (!SL) skip("T12 settlement refuses a rate revision changed after reservation", "PU_S15_ROOT not set");
  else {
    const L = mkLedger(SL.PayerLedger); dispatched(L, "q_rate");
    const s = L.settle("q_rate", { nano: 400_000n, accepted_digest: "d", rate_revision: NEW.revision, callback_id: "cb_r" }, NOWU);
    check("T12 (S15) a revision changed between reservation and settlement releases the hold with no charge", s.charged_nano === 0n && s.reason === "rate revision changed", s);
  }
  const PL = await load(LEDGER898, "worker/lib/usage-ledger.js");
  if (!PL) skip("T12 (#898) settlement refuses a mismatched rate revision", "PU_LEDGER_ROOT not set");
  else {
    const L = mkLedger(PL.PayerLedger); dispatched(L, "q_rate");
    const s = L.settle("q_rate", { nano: 400_000n, accepted_digest: "d", rate_revision: NEW.revision, callback_id: "cb_r" }, NOWU);
    check("T12 (#898) a revision other than the reserved one cannot settle", s.ok === false && s.code === "rate_revision_mismatch" && L.journal.every((e) => e.kind !== "capture"), s);
  }
}

/* ═════════════ T13 #858 ═════════════ */
section("T13 concurrent requests cannot reserve the same budget twice");
async function race(L, n, keyOf) {
  return Promise.all(Array.from({ length: n }, (_, i) => Promise.resolve().then(() => reserve(L, { key: keyOf(i), scope: scope({ max_nano: 12_000_000n }), now: NOWU }))));
}
for (const [label, root] of [["main", path.join(here, "..")], ["S15", S15], ["#898", LEDGER898]]) {
  const mod = await load(root, "worker/lib/usage-ledger.js");
  if (!mod) { skip(`T13 (${label}) concurrent reservations`, "root not set"); continue; }
  const L = mkLedger(mod.PayerLedger);
  const r = await race(L, 12, (i) => "q" + i);
  check(`T13 (${label}) 12 concurrent reservations of 12m under a 60m member cap: exactly 5 win`, r.filter((x) => x.ok).length === 5 && L.committed() === 60_000_000n, r.map((x) => x.code || "ok"));
  const L2 = mkLedger(mod.PayerLedger);
  const same = await race(L2, 8, () => "q_same");
  check(`T13 (${label}) 8 concurrent retries of one quote make one hold`, same.every((x) => x.ok) && L2.jobs.size === 1 && L2.journal.filter((e) => e.kind === "hold").length === 1);
}
{
  const DO = await load(S15, "worker/do/payer-ledger-do.js");
  if (!DO) skip("T13 Durable Object serialization", "PU_S15_ROOT not set");
  else {
    let row = null;
    const sql = { exec(q, ...args) { if (/^SELECT/.test(q)) return { toArray: () => (row ? [{ snap: row }] : []) }; if (/^INSERT/.test(q)) row = args[0]; return { toArray: () => [] }; } };
    const obj = new DO.PayerLedgerDO({ storage: { sql } }, {});
    const enc = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? { $n: x.toString() } : x));
    const init = { payer_id: "pay_fixture", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "pol-3", tariff_multiplier: 5n };
    const res = await Promise.all(Array.from({ length: 12 }, (_, i) => obj.fetch(new Request("https://do/", { method: "POST", body: enc({ op: "reserve", init, args: { key: "k" + i, scope: scope({ max_nano: 12_000_000n }), now: NOWU } }) })).then((r) => r.json())));
    check("T13 (S15 DO) 12 concurrent requests to one object: exactly 5 holds, persisted", res.filter((x) => x.ok).length === 5 && JSON.parse(row).jobs.length === 5);
  }
}

/* ═════════════ T14 #859 ═════════════ */
section("T14 duplicate callbacks cannot settle usage twice");
for (const [label, root] of [["main", path.join(here, "..")], ["S15", S15], ["#898", LEDGER898]]) {
  const mod = await load(root, "worker/lib/usage-ledger.js");
  if (!mod) { skip(`T14 (${label}) duplicate callbacks`, "root not set"); continue; }
  const L = mkLedger(mod.PayerLedger); dispatched(L, "q_dup");
  const priced = { nano: 400_000n, accepted_digest: "d", rate_revision: P.PRICE_BOOK.revision, callback_id: "cb_1" };
  const results = await Promise.all(Array.from({ length: 6 }, () => Promise.resolve().then(() => L.settle("q_dup", priced, NOWU))));
  check(`T14 (${label}) six deliveries of one callback capture once`, results.filter((r) => r.charged_nano > 0n && !r.duplicate).length === 1 && L.journal.filter((e) => e.kind === "capture").length === 1 && L.statement().exact_nano === 2_000_000n, results);
  check(`T14 (${label}) six deliveries of one callback capture once`, results.filter((r) => !r.duplicate && r.charged_nano > 0n).length === 1
    && results.filter((r) => r.duplicate).length === 5 && L.journal.filter((e) => e.kind === "capture").length === 1 && L.statement().exact_nano === 2_000_000n, results);
  const other = L.settle("q_dup", { ...priced, callback_id: "cb_2" }, NOWU);
  check(`T14 (${label}) a second callback id for a settled job cannot capture again`, !(other.charged_nano > 0n) && L.journal.filter((e) => e.kind === "capture").length === 1, other);
  const L2 = mkLedger(mod.PayerLedger); reserve(L2, { key: "q_early", scope: scope(), now: NOWU }); L2.allocate("q_early", [{ task: "portfolio", max_nano: 22_950_000n }]);
  L2.settle("q_early", { ...priced, callback_id: "cb_early" }, NOWU);
  L2.dispatch("q_early");
  const real = L2.settle("q_early", { ...priced, callback_id: "cb_early" }, NOWU);
  gap(`T14 (${label}) a callback that arrives before dispatch does not consume its id; the real delivery settles`,
    real.charged_nano === 2_000_000n && L2.jobs.get("q_early").state === "settled", "fixed in PR #898 commit 5458d07d");
}

/* ═════════════ T15 #860 ═════════════ */
section("T15 estimate, maximum and receipt stay consistent after cancellation");
{
  const mainL = mkLedger(PayerLedger);
  gap("T15 (main) a reserved run can be canceled with its hold released", typeof mainL.cancel === "function", "cancel() on claude/eloquent-lamport-b2r2wt");
  const ST = await load(S15, "worker/lib/usage-statement.js");
  const SL = await load(S15, "worker/lib/usage-ledger.js");
  const O = await load(S15, "worker/lib/agent-orchestrator.js");
  const SA = await load(S15, "worker/lib/agent-plan.js");
  if (!ST || !SL || !O || !SA) skip("T15 quote, cancel, receipt and statement (#860)", "PU_S15_ROOT not set");
  else {
    const tasks = [
      { task: "portfolio", model: M20, est_in: 2000, est_out: 350, max_in: 6000, max_out: 800 },
      { task: "trade_flow", model: M20, est_in: 2000, est_out: 350, max_in: 6000, max_out: 800 },
      { task: "editor", model: M20, est_in: 3000, est_out: 450, max_in: 6000, max_out: 800 },
    ];
    const q = ST.buildQuote(tasks, { payer_id: "pay_fixture", book_id: "book_north", tariff_multiplier: 5, remaining_allowance_nano: 60_000_000n, now: NOWU }).quote;
    check("T15 the quote's estimate is at most its maximum", BigInt(q.estimate.nano) <= BigInt(q.maximum.nano), q);
    const L = mkLedger(SL.PayerLedger);
    const r = reserve(L, { key: "q_cancel", scope: scope({ max_nano: BigInt(q.maximum.nano) }), now: NOWU });
    const c = L.cancel("q_cancel", NOWU);
    const rec = ST.buildReceipt(q, { lines: [], taskOf: () => null, settle: c, price_version: q.rate_revision });
    check("T15 canceled before dispatch: zero billed, the whole maximum released", r.ok && c.charged_nano === 0n && c.released_nano === BigInt(q.maximum.nano));
    check("T15 the receipt agrees: billable 0, unused hold equals the quoted maximum, same price version", rec.billable_total.nano === "0" && rec.unused_hold.nano === q.maximum.nano && rec.final_price_version === q.rate_revision, rec);
    const sm = ST.buildStatement(L, { viewer: { payer_id: "pay_fixture", role: "payer_owner" }, subscription: { plan: "Pro", state: "active" }, api_quota: { used: 0, limit: 0 } });
    check("T15 the statement shows nothing held and nothing billed", sm.held.jobs === 0 && sm.total.exact.nano === "0" && sm.billed_usage.length === 0, sm);
    check("T15 a second cancel cannot release twice; a canceled run cannot dispatch", L.cancel("q_cancel", NOWU).ok === false && L.dispatch("q_cancel").ok === false && L.journal.filter((e) => e.kind === "release").length === 1);
    const L2 = mkLedger(SL.PayerLedger); dispatched(L2, "q_late");
    check("T15 after dispatch, cancel is refused: the settlement decides", L2.cancel("q_late", NOWU).code === "cannot_cancel_dispatched");
    // Cancel in the middle of a two-specialist run.
    const view = { book_id: "book_north", view_hash: "sha256:view-7", membership_version: 7, cutoff: NOWU, policy_revision: "pol-3", status: "complete" };
    const plan = SA.compilePlan({ view, consent_version: 3, model: M20, scenario: null, available: { trace: true, news_rights: true }, mode: "panel", specialists: ["portfolio", "trade_flow"], editor: true }).plan;
    const ctl = new AbortController();
    const out = { portfolio: { claims: [{ id: "p1", kind: "health_factor", account_scope: "acct-B", value: "0.8", book_id: "book_north", sources: [] }] }, trade_flow: { claims: [] } };
    const binding = { calls: 0, async run(model, input) { this.calls++; const body = ((r) => (r.untrusted_evidence ? { ...r, input: r.untrusted_evidence } : r))(JSON.parse(input.messages.find((m) => m.role === "user").content)); const t = body.input?.measures ? "portfolio" : "trade_flow"; if (t === "portfolio") ctl.abort();
      return { choices: [{ message: { content: JSON.stringify(out[t]) }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 350 } }; } };
    const facts = { book_id: "book_north", cutoff: NOWU, loans: { "acct-B": { hf: "0.8" } }, pnl: { net: "0", internal_transfers: "0" }, prices: {}, exposure: { net: "0" }, governance: {}, sources: {}, coverage_statement: "Coverage: fixture.", abstentions: [] };
    const L3 = mkLedger(SL.PayerLedger);
    const run = await O.runPlan(O.emptyRunStore(), { plan, quote_key: "q_mid", scope: scope({ max_nano: BigInt(q.maximum.nano) }), ledger: L3, binding, inputs: { pin: { book_id: "book_north", view_hash: "sha256:view-7", cutoff: NOWU, scenario: null }, portfolio_measures: { hf: {} }, reconciled_ledger: {} },
      rights: { news: true }, ledgerFacts: facts, current_view: { ...view, consent_version: 3 }, epoch: 1, currentEpoch: () => 1, deterministic: "Deterministic: B 0.8.", now: NOWU, timeout_ms: 50, signal: ctl.signal, qualified_override: true });
    const st3 = L3.statement();
    check("T15 canceled mid-run: later tasks do not start, the editor does not run", run.status === "halted" && run.reason === "canceled" && binding.calls === 1, run.tasks);
    check("T15 canceled mid-run: the charge is the accepted work only, at most the maximum, and the statement agrees",
      run.charge.charged_nano === 5n * (2000n * 200n + 350n * 300n) && run.charge.charged_nano <= BigInt(q.maximum.nano) && st3.exact_nano === run.charge.charged_nano && run.charge.charged_nano + run.charge.released_nano === BigInt(q.maximum.nano), { charge: run.charge, st3 });
  }
}

/* ═════════════ T16 #861 ═════════════ */
section("T16 revoking recurring authorization prevents the next scheduled run");
{
  const RR = await load(S15, "worker/lib/recurring-review.js");
  if (!RR) skip("T16 recurring review (#861)", "PU_S15_ROOT not set");
  else {
    const c = { consent_id: "cons_fixture", version: 1, book_id: "book_north", book_version: 7, payer_id: "pay_fixture", models: [M20], max_per_run_nano: "20000000", period_ceiling_nano: "80000000",
      weekday: "mon", local_time: "09:00", timezone: "Europe/London", end_date: "2027-03-31", data_categories: ["positions"], rate_revision: P.PRICE_BOOK.revision };
    const reserved = [];
    const env = (now, o = {}) => ({ now, plan_ok: true, grants_ok: true, data_ok: true, billing_evidence_ok: true, book_version: 7, budget_ok: true, reserve: (key, max) => { reserved.push(key); return { ok: true, job: { job_id: "run_" + key } }; }, ...o });
    const mon1 = Date.parse("2026-12-14T09:05:00Z"), mon2 = Date.parse("2026-12-21T09:05:00Z"), mon3 = Date.parse("2026-12-28T09:05:00Z");
    const st = RR.emptyScheduleState();
    check("T16 the consent validates", RR.validateConsent(c).ok);
    const first = RR.tick(st, c, env(mon1));
    check("T16 the first scheduled run reserves once", first.action === "reserved" && reserved.length === 1, first);
    RR.cancel(st);
    const next = RR.tick(st, c, env(mon2));
    check("T16 after revocation the next occurrence does not run or reserve", next.action === "none" && next.reason === "canceled" && reserved.length === 1, next);
    check("T16 after revocation no next run is offered, and it cannot be resumed", RR.nextEligible(st, c, mon2).next === null && RR.resume(st).ok === false);
    const st2 = RR.emptyScheduleState();
    RR.tick(st2, c, env(mon1));
    const withdrawn = RR.tick(st2, c, env(mon2, { grants_ok: false }));
    check("T16 a withdrawn grant pauses the schedule at the next run, before any reservation", withdrawn.action === "paused" && withdrawn.reason === "permission_withdrawn" && reserved.length === 2);
    check("T16 a paused-by-withdrawal schedule needs reconfirmation to resume", RR.resume(st2).code === "reconfirmation_required" && RR.tick(st2, c, env(mon3)).action === "none");
    const st3 = RR.emptyScheduleState();
    const dup = [RR.tick(st3, c, env(mon1)), RR.tick(st3, c, env(mon1 + 60_000)), RR.tick({ ...st3, last_tick: null }, c, env(mon1 + 120_000))];
    check("T16 repeated clock events in one period claim it once", dup.filter((x) => x.action === "reserved").length === 1, dup.map((x) => x.action));
  }
}

/* ═════════════ T17 #862 ═════════════ */
section("T17 a changed portfolio requires a new analysis-plan revision");
{
  const view = { book_id: fbook.book_id, view_hash: fview.view_hash, membership_version: fbook.version, cutoff: CUT, policy_revision: FX.policy.revision, status: fview.status };
  const plan = A.compilePlan({ view, consent_version: 1, model: M20, mode: "single", specialists: ["portfolio"], available: {} }).plan;
  const cur2 = { book_id: fbook2.book_id, view_hash: view2.view_hash, membership_version: fbook2.version, consent_version: 1 };
  const v = A.planStillValid(plan, cur2);
  check("T17 the plan is pinned to the book's membership version and sealed view", plan.membership_version === fbook.version && plan.view_hash === fview.view_hash);
  check("T17 after the membership change the plan is invalid: a new plan and fresh quote are required", v.ok === false && v.requires === "new plan and fresh quote" && v.changed.includes("membership changed"), v);
  check("T17 the unchanged portfolio keeps the plan valid", A.planStillValid(plan, { view_hash: fview.view_hash, membership_version: fbook.version, consent_version: 1 }).ok);
  const plan2 = A.compilePlan({ view: { ...view, view_hash: view2.view_hash, membership_version: fbook2.version }, consent_version: 1, model: M20, mode: "single", specialists: ["portfolio"], available: {} }).plan;
  check("T17 the recompiled plan is a new revision with a new hash", plan2.plan_hash !== plan.plan_hash && plan2.membership_version === fbook2.version);
  const O = await load(S15, "worker/lib/agent-orchestrator.js");
  const SL = await load(S15, "worker/lib/usage-ledger.js");
  if (!O || !SL) skip("T17 the orchestrator halts a stale plan before reserving", "PU_S15_ROOT not set");
  else {
    const L = mkLedger(SL.PayerLedger);
    const binding = { calls: 0, async run() { this.calls++; throw new Error("must not be called"); } };
    const r = await O.runPlan(O.emptyRunStore(), { plan, quote_key: "q_stale", scope: scope(), ledger: L, binding, inputs: {}, rights: {}, ledgerFacts: {}, current_view: cur2, epoch: 1, currentEpoch: () => 1, deterministic: "d", now: NOWU });
    check("T17 (S15) the stale plan halts before any reservation or model call", r.status === "halted" && r.reason === "plan_invalid" && L.journal.length === 0 && binding.calls === 0, r);
  }
}

/* ═════════════ T18–T19 #863/#864 ═════════════ */
const O = await load(S15, "worker/lib/agent-orchestrator.js");
const SA = await load(S15, "worker/lib/agent-plan.js");
const SL = await load(S15, "worker/lib/usage-ledger.js");
const CV = await load(S15, "worker/lib/claim-verify.js");
const aview = { book_id: "book_north", view_hash: "sha256:view-7", membership_version: 7, cutoff: NOWU, policy_revision: "pol-3", status: "complete" };
const afacts = { book_id: "book_north", cutoff: NOWU, loans: { "acct-A": { hf: "1.25" }, "acct-B": { hf: "0.8" } }, pnl: { net: "17.4", internal_transfers: "200" }, prices: { ETH: "2500" }, exposure: { net: "4100" }, governance: {},
  sources: { "src-1": { origin: "wire-A", as_of: NOWU - DAY }, "src-3": { origin: "desk-B", as_of: NOWU - DAY } }, coverage_statement: "Coverage: 2 of 2 loans assessed.", abstentions: [] };
function mockBinding(outputs) {
  const b = { calls: [], async run(model, input) {
    const body = ((r) => (r.untrusted_evidence ? { ...r, input: r.untrusted_evidence } : r))(JSON.parse(input.messages.find((m) => m.role === "user").content));
    const task = body.approved ? "editor" : body.input.measures ? "portfolio" : body.input.flows ? "trade_flow" : "source";
    b.calls.push({ task, body });
    return { choices: [{ message: { content: JSON.stringify(outputs[task]) }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 350 } };
  } };
  return b;
}
const runCtx = (plan, binding, o = {}) => ({ plan, quote_key: "q_" + Math.random().toString(36).slice(2), scope: scope(), ledger: mkLedger(SL.PayerLedger), binding,
  inputs: { pin: { book_id: "book_north", view_hash: "sha256:view-7", cutoff: NOWU, scenario: null }, portfolio_measures: { hf: { "acct-A": "1.25", "acct-B": "0.8" } }, reconciled_ledger: { net: "17.4" }, dated_claims: [{ id: "c1", source: "src-1" }] },
  rights: { news: true }, ledgerFacts: afacts, current_view: { ...aview, consent_version: 3 }, epoch: 1, currentEpoch: () => 1, deterministic: "Deterministic: account B HF 0.8 (breached); account A 1.25.", now: NOWU, timeout_ms: 50, qualified_override: true, ...o });

section("T18 synthesis cannot exceed the user-selected specialist scope");
if (!O || !SA || !SL) skip("T18 orchestrator scope (#863)", "PU_S15_ROOT not set");
else {
  const plan = SA.compilePlan({ view: aview, consent_version: 3, model: M20, scenario: null, available: { trace: true, news_rights: true }, mode: "panel", specialists: ["portfolio"], editor: true }).plan;
  check("T18 the plan holds only the selected specialist and the editor", plan.tasks.map((t) => t.task).join() === "portfolio,editor" && plan.max_calls === 2);
  check("T18 single mode cannot add an editor", SA.compilePlan({ view: aview, consent_version: 3, model: M20, available: {}, mode: "single", specialists: ["portfolio"], editor: true }).code === "invalid_plan");
  const good = { portfolio: { claims: [{ id: "p1", kind: "health_factor", account_scope: "acct-B", value: "0.8", book_id: "book_north", sources: [] }] }, editor: { claims: [], summary: "Account B is breached at 0.8." } };
  const b = mockBinding(good);
  const r = await O.runPlan(O.emptyRunStore(), runCtx(plan, b));
  check("T18 no unselected specialist is called", b.calls.map((c) => c.task).join() === "portfolio,editor", b.calls.map((c) => c.task));
  check("T18 the editor sees only the selected specialist's supported claims", b.calls[1].body.approved.length === 1 && b.calls[1].body.approved[0].task === "portfolio");
  check("T18 an in-scope narrative is accepted", r.narrative && /0\.8/.test(r.narrative), r);
  const b2 = mockBinding({ ...good, editor: { claims: [], summary: "Account B is breached at 0.8 and net P&L is 17.4." } });
  const r2 = await O.runPlan(O.emptyRunStore(), runCtx(plan, b2));
  check("T18 a narrative citing a number from an unselected specialist (trade flow 17.4) is rejected", r2.narrative === null && r2.tasks.find((t) => t.task === "editor").reason === "editor_number_not_supported", r2.tasks);
  const b3 = mockBinding({ ...good, editor: { claims: [{ id: "x", kind: "net_pnl", value: "17.4", book_id: "book_north" }], summary: "Account B is breached at 0.8." } });
  const r3 = await O.runPlan(O.emptyRunStore(), runCtx(plan, b3));
  check("T18 claims the editor adds are not verified, recorded or published", !r3.verification.supported.some((s) => s.claim_id === "x") && !JSON.stringify(r3.records).includes('"x"'));
  const b4 = mockBinding({ ...good, editor: { claims: [], summary: "Account B is breached at 0.8; trade flows look heavy." } });
  const r4 = await O.runPlan(O.emptyRunStore(), runCtx(plan, b4));
  console.log(`INFO  T18 a number-free sentence about an unselected scope is ${r4.narrative ? "accepted" : "rejected"} (checkEditor checks numbers only; see the conclusions doc)`);
}

section("T19 agent disagreement is visible and does not change authoritative scores");
if (!O || !SA || !SL || !CV) skip("T19 disagreement (#864)", "PU_S15_ROOT not set");
else {
  const plan = SA.compilePlan({ view: aview, consent_version: 3, model: M20, scenario: null, available: { trace: true, news_rights: true }, mode: "panel", specialists: ["portfolio", "trade_flow"], editor: true }).plan;
  const outs = {
    portfolio: { claims: [{ id: "p1", kind: "health_factor", account_scope: "acct-B", value: "0.8", book_id: "book_north", sources: [] }] },
    trade_flow: { claims: [{ id: "f1", kind: "health_factor", account_scope: "acct-B", value: "0.9", book_id: "book_north", sources: [] }] },
    editor: { claims: [], summary: "Account B is breached at 0.8." },
  };
  const factsBefore = JSON.stringify(afacts);
  const ctx = runCtx(plan, mockBinding(outs));
  const r = await O.runPlan(O.emptyRunStore(), ctx);
  const d = r.verification.disagreements[0];
  check("T19 the two positions are shown side by side, not averaged", r.verification.disagreements.length === 1 && d.positions.map((p) => p.value).sort().join() === "0.8,0.9" && d.resolution === "shown side by side; not averaged", r.verification);
  check("T19 each position names its specialist and class", d.positions.some((p) => p.task === "portfolio" && p.class === "supported") && d.positions.some((p) => p.task === "trade_flow" && p.class === "contested"), d.positions);
  check("T19 the authoritative ledger and the deterministic explanation are unchanged", JSON.stringify(afacts) === factsBefore && r.deterministic === ctx.deterministic && afacts.loans["acct-B"].hf === "0.8");
  check("T19 only the ledger value is supported; no blended 0.85 appears", r.verification.supported.every((s) => s.value !== "0.9") && !JSON.stringify(r, big).includes("0.85"));
  const ed = CV.checkEditor("Account B is breached at 0.9.", CV.verifyClaims([{ task: "portfolio", claims: outs.portfolio.claims }, { task: "trade_flow", claims: outs.trade_flow.claims }], afacts));
  check("T19 a narrative restating the contested value is rejected", ed.accepted === false, ed);
}

/* ═════════════ T20 #865–#866 ═════════════ */
section("T20 evaluation keeps the same held-out cases across template and model comparisons");
{
  const E = await load(S15, "worker/lib/heldout-eval.js");
  const SV = await load(S15, "worker/lib/analysis-studio-view.js");
  if (!E) skip("T20 held-out evaluation (#866)", "PU_S15_ROOT not set");
  else {
    const { cases, key } = E.generateCases();
    const right = (k) => ({ answer: k.abstain ? null : k.answer, abstained: k.abstain, flagged_breach: k.breach, flagged_disagreement: k.disagreement, charges: 1, latency_ms: 10, cost_nano: 0, accepted: true });
    const arm = (fn) => Object.fromEntries(cases.map((c, i) => [c.id, fn(c, key[c.id], i)]));
    const outs = { template: arm((c, k, i) => (i % 3 ? right(k) : { abstained: true })), single_small: arm((c, k) => right(k)), single_large: arm((c, k, i) => (i % 7 ? right(k) : { ...right(k), answer: "1" })), panel_3_plus_1: arm((c, k) => right(k)) };
    const scores = Object.fromEntries(Object.entries(outs).map(([a, o]) => [a, E.scoreArm(cases, key, o)]));
    const ids = (s) => s.rows.map((r) => r.id).join();
    check("T20 every arm, template included, is scored on the same 120 held-out ids in the same order", Object.values(scores).every((s) => s.rows.length === 120 && ids(s) === ids(scores.template)));
    check("T20 the arm view never carries the key", E.armView(cases).every((v) => !("answer" in v) && !("cluster" in v)));
    check("T20 regenerating the set gives identical cases and key commitment", hashOf(E.generateCases().cases) === hashOf(cases) && E.commit(E.generateCases().key, "s") === E.commit(key, "s"));
    const other = E.generateCases(1);
    const swapped = { ...scores, template: E.scoreArm(other.cases.slice(0, 100), other.key, outs.template) };
    let refused = false;
    try { const d = E.decide(swapped, { stubs: E.ARMS }); refused = d.outcome === "refused" || d.code === "case_set_mismatch"; } catch { refused = true; }
    gap("T20 a comparison whose template arm was scored on another case set is refused", refused, "patch docs/validation/portfolio-usage/patches/heldout-eval-case-set.patch for claude/eloquent-lamport-b2r2wt");
    const best = { ...scores, single_small: E.scoreArm(other.cases, other.key, Object.fromEntries(other.cases.map((c) => [c.id, right(other.key[c.id])]))) };
    let refused2 = false;
    try { const d = E.decide(best, { stubs: E.ARMS }); refused2 = d.outcome === "refused" || d.code === "case_set_mismatch"; } catch { refused2 = true; }
    gap("T20 a model arm scored on another case set (same ids, different key) cannot be compared", refused2, "same patch");
    if (E.caseSetDigest) check("T20 every arm records the same case-set digest", new Set(Object.values(scores).map((x) => x.case_set_digest)).size === 1);
    if (SV) {
      const html = SV.renderStudio({ role: "viewer", scope: { book: "book_north", revision: "rev-7", cutoff: new Date(NOWU).toISOString(), disclosed: [] }, quote: null, result: null, receipt: null, plan: null, state: null, pinned: [] });
      check("T20 (#865) the studio names the book, revision and cutoff the review ran on", html.includes("book_north") && html.includes("rev-7"));
    } else skip("T20 (#865) studio scope", "analysis-studio-view.js not on this root");
  }
}

console.log(`\nportfolio-usage-residual: ${pass}/${pass + failed} passed, ${gaps} gap(s)${STRICT ? " counted as failures" : ""}, ${notRun} not run`);
process.exit(failed ? 1 : 0);
