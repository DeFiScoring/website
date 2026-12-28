// End-to-end acceptance on one frozen portfolio (#843: #844–#851, #761).
//
//   node test/e2e-portfolios.mjs            PASS/FAIL/GAP lines, verdict table
//   node test/e2e-portfolios.mjs --json     one JSON object, then the totals
//
// One synthetic book (test/fixtures/e2e-acceptance/portfolios.json): account A
// linked on eip155:1, B watched on eip155:8453, C imported on eip155:1, an
// internal transfer A→C, a three-hop swap from A, an external deposit to B,
// a near-breach loan on B and a clear breach on C. It is driven through the
// modules that are on main, in order:
//   membership → sealed cutoff view → flows → loan health → scenarios → model comparison
// plus the wallet chooser (assets/js/dashboard.js in a vm) and the SIWE proof
// path (worker/lib/auth.js on the D1 shim).
//
// Result lines:
//   PASS  [Cnn] …            a real assertion on module behaviour held
//   FAIL  [Cnn] …  →  …      existing code contradicts the criterion
//   GAP   [Cnn] …            main has no code for this part; not a pass, not a fail
//   NOTE  [Cnn] …            an observation that is neither
// A criterion with passes and gaps is PARTIAL. Exit is non-zero only on FAIL.
//
// No network: fetch is replaced by a stub that refuses and records the URL.
// No paid or external service is called. Output is deterministic.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1 } from "./d1.mjs";
import { suiteResult } from "./lib/suite-result.mjs";
import { hashOf } from "../worker/lib/pi-hash.js";
import * as M from "../worker/lib/portfolio-membership.js";
import * as V from "../worker/lib/portfolio-cutoff.js";
import * as F from "../worker/lib/flow-reconcile.js";
import * as L from "../worker/lib/loan-health.js";
import * as C from "../worker/lib/model-compare.js";
import { runScenario } from "../worker/lib/scenarios.js";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { verifySiwe, mintNonce, eip191Digest } from "../worker/lib/auth.js";

const JSON_MODE = process.argv.includes("--json");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIG = fileURLToPath(new URL("../migrations", import.meta.url));
const FX = JSON.parse(readFileSync(new URL("./fixtures/e2e-acceptance/portfolios.json", import.meta.url), "utf8"));

/* ---------- network stub: refuse and record ---------- */
const fetched = [];
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  fetched.push(url);
  throw new Error("network disabled in e2e-portfolios");
};

/* ---------- result bookkeeping ---------- */
const IDS = Array.from({ length: 16 }, (_, i) => "C" + String(i + 1).padStart(2, "0"));
const crit = Object.fromEntries(IDS.map((id) => [id, { checks: [], gaps: [], notes: [] }]));
let passed = 0, failed = 0, gaps = 0;
const say = (line) => { if (!JSON_MODE) console.log(line); };
const short = (d) => { const s = JSON.stringify(d); return s && s.length > 300 ? s.slice(0, 300) + "…" : s; };
function check(id, what, ok, detail) {
  const c = crit[id] ?? { checks: [] };
  c.checks.push({ what, ok: !!ok, ...(ok ? {} : { detail: short(detail) }) });
  if (ok) { passed++; say(`PASS  [${id}] ${what}`); }
  else { failed++; say(`FAIL  [${id}] ${what}  →  ${short(detail)}`); }
}
function gap(id, reason) { crit[id].gaps.push(reason); gaps++; say(`GAP   [${id}] ${reason}`); }
function note(id, text) { crit[id].notes.push(text); say(`NOTE  [${id}] ${text}`); }

/** file:line of the first line containing `needle` (evidence pointers stay correct as files move). */
function loc(file, needle) {
  const lines = readFileSync(ROOT + file, "utf8").split("\n");
  const i = lines.findIndex((l) => l.includes(needle));
  return `${file}:${i < 0 ? "?" : i + 1}`;
}
const T = (s) => Date.parse(s);
const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
const rotate = (xs, n) => xs.slice(n).concat(xs.slice(0, n));

/* ---------- fixture integrity ---------- */
{
  const { fixture_digest, ...rest } = FX;
  const d = hashOf(rest);
  const ok = d === fixture_digest;
  if (ok) { passed++; say("PASS  [FIX] frozen fixture digest matches"); }
  else { failed++; say(`FAIL  [FIX] frozen fixture digest matches  →  ${d}`); }
}

const ACC = FX.accounts;
const id = (k) => M.canonicalAccount(ACC[k].chain, ACC[k].address);
const ID = { A: id("A"), B: id("B"), C: id("C") };
const tenant = FX.tenant_id;
const CUTOFF = T(FX.times.cutoff), JOIN = T(FX.times.join);

/* ======================= 1. membership (#844) ======================= */
say("— membership (#844)");
const revisions = [M.emptyBook(FX.book_id, tenant)];
const apply = (change, opts = {}) => {
  const cur = revisions.at(-1);
  const r = M.applyChange(cur, change, { tenant_id: tenant, expected_version: cur.version, ...opts });
  if (!r.ok) throw new Error(`fixture change refused: ${r.code}`);
  revisions.push(r.book);
  return r;
};
for (const k of ["A", "B", "C"]) {
  const a = ACC[k];
  apply({ op: "join", chain: a.chain, address: a.address, source: a.source, role: a.role, flags: { proof: a.proof }, effective_at: JOIN, known_at: JOIN });
}
const bookAtCutoff = revisions.at(-1);
const hashesBefore = revisions.map((r) => hashOf(r));
const snapCutoff = M.snapshotAt(bookAtCutoff, CUTOFF, CUTOFF);
const membersCutoff = M.membersAt(bookAtCutoff, CUTOFF);
const memberHash = (book, t, acct) => hashOf(M.membersAt(book, t).find((m) => m.account_id === acct) ?? null);
const memberRecBefore = { A: memberHash(bookAtCutoff, CUTOFF, ID.A), C: memberHash(bookAtCutoff, CUTOFF, ID.C) };

// Later activity: B removed, and a delayed correction (D was in the book from
// day 10, learned on day 17). Neither may rewrite the revision used at the cutoff.
const LC = FX.late_correction_account;
apply({ op: "remove", chain: ACC.B.chain, address: ACC.B.address, effective_at: T(FX.times.remove_b), known_at: T(FX.times.remove_b) });
const bookAfterRemove = revisions.at(-1);
apply({ op: "correct", chain: LC.chain, address: LC.address, source: LC.source, effective_at: T(FX.times.correction_effective), known_at: T(FX.times.correction_known) });
const bookLatest = revisions.at(-1);

/* C01 immutable revisions */
check("C01", "every earlier membership revision is byte-identical (by hash) after later removal and correction",
  revisions.slice(0, hashesBefore.length).every((r, i) => hashOf(r) === hashesBefore[i]), null);
check("C01", "each accepted change adds exactly one version and appends one event (earlier events unchanged)",
  revisions.every((r, i) => r.version === i && r.events.length === i) &&
  revisions.every((r, i) => i === 0 || hashOf(r.events.slice(0, i - 1)) === hashOf(revisions[i - 1].events)), revisions.map((r) => r.version));
check("C01", "the snapshot as known at the cutoff is re-derived with the same hash from the latest revision",
  M.snapshotAt(bookLatest, CUTOFF, CUTOFF).snapshot_hash === snapCutoff.snapshot_hash, null);
{
  const corrected = M.snapshotAt(bookLatest, CUTOFF, Infinity);
  check("C01", "the delayed correction yields a distinct snapshot (new hash, extra member) and leaves the original intact",
    corrected.snapshot_hash !== snapCutoff.snapshot_hash && corrected.members.length === snapCutoff.members.length + 1 && snapCutoff.members.length === 3, corrected.members.map((m) => m.account_id));
  const stale = M.applyChange(bookLatest, { op: "join", chain: 10, address: ACC.A.address, source: "watched", effective_at: CUTOFF, known_at: CUTOFF }, { tenant_id: tenant, expected_version: bookAtCutoff.version });
  check("C01", "a write against an older revision is refused as stale (no silent overwrite)", !stale.ok && stale.code === "stale_version", stale);
  check("C01", "the sealed snapshot object is frozen", Object.isFrozen(snapCutoff), null);
  if (!Object.isFrozen(snapCutoff.members)) note("C01", `snapshotAt() freezes only the top-level object; members[] and the book's event objects are shared, unfrozen references (${loc("worker/lib/portfolio-membership.js", "return Object.freeze({ ...body, snapshot_hash")}) — immutability holds through the API, not against in-process mutation`);
  const db = new D1(MIG);
  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  const memTables = tables.filter((t) => /(portfolio|book).*(member|revision|event)|(member|revision).*(portfolio|book)/i.test(t));
  if (memTables.length === 0) gap("C01", `no persisted membership revision store: after all migrations no membership/revision table exists; the module is pure and says "a later additive migration can persist the event log" (${loc("worker/lib/portfolio-membership.js", "A later additive migration")}); no route exposes it (#844 scope, #847 AC4)`);
  else check("C01", "a persisted membership revision table exists", true, memTables);
}

/* C02 distinct membership types */
{
  const by = Object.fromEntries(membersCutoff.map((m) => [m.account_id, m]));
  check("C02", "linked, watched and imported accounts keep their own source type in the cutoff revision",
    by[ID.A]?.source === "linked" && by[ID.B]?.source === "watched" && by[ID.C]?.source === "imported", membersCutoff.map((m) => [m.account_id, m.source]));
  check("C02", "the watch flag is set only on the watched account", by[ID.B].flags.watch === true && by[ID.A].flags.watch === false && by[ID.C].flags.watch === false, null);
  check("C02", "a proof flag requested for watched and imported accounts is not recorded (only the linked one keeps it)",
    by[ID.A].flags.proof === true && by[ID.B].flags.proof === false && by[ID.C].flags.proof === false, [by[ID.A].flags, by[ID.B].flags, by[ID.C].flags]);
  const { balances } = M.resolveBalances(FX.balance_rows);
  check("C02", "one account reported by linked, watched and imported rows resolves to one balance by source precedence; the differing import row is kept for review",
    balances.length === 1 && balances[0].source === "linked" && balances[0].quantity === "5000" && balances[0].conflicts.length === 1 && balances[0].conflicts[0].row_ref === "csv:A:2", balances);
  check("C02", "the same address on another chain is a different account (types are per chain+address)",
    M.canonicalAccount(8453, ACC.A.address) !== ID.A && !membersCutoff.some((m) => m.account_id === M.canonicalAccount(8453, ACC.A.address)), null);
}
// D1 store (#229, migration 0041): three source kinds persist distinctly; only the confirmed file import writes positions.
{
  const db = new D1(MIG);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('usr_e2e', '${ACC.A.address}', 1, 1), ('usr_other', '0x00000000000000000000000000000000000000d9', 1, 1)`);
  let n = 0;
  const store = new D1PortfolioStore(db, { clock: () => JOIN + n, random: () => { n++; return new Uint8Array(16).fill(n); } });
  const pf = (await store.createPortfolio("usr_e2e", { name: "E2E book" })).portfolio;
  const sA = await store.addSource("usr_e2e", pf.portfolio_id, { type: "wallet_ref", ref: ID.A, label: "A linked" });
  const sB = await store.addSource("usr_e2e", pf.portfolio_id, { type: "address", ref: ACC.B.address, label: "B watched" });
  const sC = await store.addSource("usr_e2e", pf.portfolio_id, { type: "file", ref: "c-import.csv", label: "C imported" });
  const resolver = { byId: (x) => (x === "ast_stbc1" ? { asset_id: "ast_stbc1", chain: "ethereum", contract: "0x00000000000000000000000000000000000000a0", symbol: "USDC" } : null), byContract: () => null, bySymbol: () => [] };
  const prev = await store.previewImport("usr_e2e", sC.source.id, { text: FX.import_csv, format: "csv", resolver, chains: ["ethereum"] });
  const conf = prev.ok ? await store.confirmImport("usr_e2e", prev.run_id, {}) : prev;
  const types = db.db.prepare("SELECT type FROM portfolio_sources WHERE portfolio_id = ? ORDER BY label").all(pf.portfolio_id).map((r) => r.type);
  const pos = await store.listPositions("usr_e2e", pf.portfolio_id);
  check("C02", "D1PortfolioStore persists the three source kinds distinctly (wallet_ref, address, file)",
    sA.ok && sB.ok && sC.ok && types.join() === "wallet_ref,address,file", types);
  check("C02", "only the confirmed file import wrote positions, with the quantity byte for byte",
    conf.ok && Array.isArray(pos) && pos.length === 1 && pos.every((p) => p.source_id === sC.source.id) && pos[0].quantity === "2000.000001", { conf, pos });
  const foreign = await store.addSource("usr_other", pf.portfolio_id, { type: "address", ref: ACC.B.address });
  check("C02", "another owner cannot add a source to this book (not_found)", !foreign.ok && foreign.error === "not_found", foreign);
}

/* C03 removing one account leaves the others alone */
{
  const after = T(FX.times.remove_b) + 1;
  check("C03", "after removing B, A's and C's membership records are hash-identical to before",
    memberHash(bookAfterRemove, after, ID.A) === memberRecBefore.A && memberHash(bookAfterRemove, after, ID.C) === memberRecBefore.C, null);
  check("C03", "B is gone only from the removal time on; the cutoff revision still holds A, B and C",
    M.membersAt(bookAfterRemove, after).map((m) => m.account_id).join() === [ID.A, ID.C].sort().join() &&
    M.membersAt(bookAfterRemove, CUTOFF).length === 3, null);
  check("C03", "constant cohort across the removal is A and C", M.constantCohort(bookAfterRemove, CUTOFF, after).join() === [ID.A, ID.C].sort().join(), M.constantCohort(bookAfterRemove, CUTOFF, after));
  const rp = M.applyChange(bookAfterRemove, { op: "remove", chain: ACC.A.chain, address: ACC.A.address, effective_at: after, known_at: after }, { tenant_id: tenant, expected_version: bookAfterRemove.version });
  check("C03", "the primary login (A) cannot be removed without the recovery path", !rp.ok && rp.code === "primary_login_requires_recovery", rp);
  const other = M.applyChange(bookAfterRemove, { op: "remove", chain: ACC.C.chain, address: ACC.C.address, effective_at: after, known_at: after }, { tenant_id: FX.other_tenant_id, expected_version: bookAfterRemove.version });
  check("C03", "another tenant's removal attempt is not_found and changes nothing", !other.ok && other.code === "not_found", other);
}

/* ======================= 2. sealed cutoff view (#847) ======================= */
say("— sealed cutoff view (#847)");
const readFor = (key, kind, over = {}) => {
  const r = FX.reads[key];
  return { kind, key: kind === "wallet" ? ID[key] : key.split(":")[1], ...r, observed_at: T(r.observed_at), ...over };
};
const baseReads = (over = {}) => [
  readFor("A", "wallet", over.A), readFor("B", "wallet", over.B), readFor("C", "wallet", over.C),
  readFor("market:ast_eth", "market", over.market), readFor("token:ast_usdc", "token"), readFor("fx:EUR", "fx"),
];
const seal = (reads, { snapshot = snapCutoff, version = bookAtCutoff.version, policy = FX.policy, supersedes } = {}) =>
  V.sealView({ tenant_id: tenant, snapshot, membership_version: version, cutoff: CUTOFF, policy, reads, supersedes });
const view = seal(baseReads());

/* C06 common cutoff */
{
  check("C06", "one sealed view covers all three accounts and the market/token/FX inputs, complete",
    view.status === "complete" && view.required === 6 && view.coverage.ok === 6, { status: view.status, missing: view.missing });
  check("C06", "every partition used was observed at or before the one shared cutoff",
    view.partitions.every((p) => p.observed_at !== null && p.observed_at <= view.cutoff) && view.cutoff === CUTOFF, null);
  check("C06", "the view binds the membership revision (snapshot hash and version) it was sealed for",
    view.snapshot_hash === snapCutoff.snapshot_hash && view.membership_version === bookAtCutoff.version, null);
  const again = seal(rotate(baseReads(), 2));
  check("C06", "re-sealing the same scoped request (reads in another order) converges on the same job id and view hash",
    again.job_id === view.job_id && again.view_hash === view.view_hash, null);
  const late = seal(baseReads({ C: { observed_at: T(FX.times.late) } }));
  const lp = late.partitions.find((p) => p.key === ID.C);
  check("C06", "a read for one account after the shared cutoff is excluded as late (no per-account cutoff)",
    late.status === "partial" && lp.state === "unread" && lp.reason === "late" && lp.rows === null, lp);
  const und = seal(baseReads({ A: { observed_at: null } }));
  check("C06", "an undated account read is not used", und.partitions.find((p) => p.key === ID.A).reason === "undated", und.missing);
  const mixed = seal(baseReads({ C: { branch: { height: 100, hash: "0xh100-other" } } }));
  check("C06", "two accounts on eip155:1 citing different blocks at one height reject the whole view",
    mixed.status === "rejected" && mixed.branch_problems.length >= 1 && V.clientProjection(mixed, "browser").partitions === null, mixed.branch_problems);
}

/* C07 partial scans never look complete */
const partialView = seal(baseReads({ B: { outcome: "failed" } }));
{
  const pb = partialView.partitions.find((p) => p.key === ID.B);
  check("C07", "a failed wallet scan makes the view partial with the account listed as missing",
    partialView.status === "partial" && partialView.coverage.unread === 1 && partialView.missing.some((m) => m.key === ID.B && m.reason === "failed"), partialView.missing);
  check("C07", "the failed scan carries no rows (unread), never an empty list that would read as 'no holdings'", pb.state === "unread" && pb.rows === null, pb);
  const proj = ["browser", "assistant"].map((a) => V.clientProjection(partialView, a));
  check("C07", "browser and assistant projections both say partial and list what is missing",
    proj.every((p) => p.status === "partial" && p.missing.length === 1 && p.missing[0].key === ID.B), proj.map((p) => p.status));
  const empty = seal(baseReads({ C: { rows: [] } }));
  check("C07", "a successful empty scan is 'absent' (known zero), distinct from an unread one",
    empty.status === "complete" && empty.partitions.find((p) => p.key === ID.C).state === "absent", empty.partitions.find((p) => p.key === ID.C));
  const unsup = seal(baseReads(), { policy: { ...FX.policy, supported_chains: ["eip155:1"] } });
  check("C07", "an account on an unsupported chain is unread (unsupported_chain), so the view is partial",
    unsup.status === "partial" && unsup.missing.some((m) => m.key === ID.B && m.reason === "unsupported_chain"), unsup.missing);
  const corrected = seal(baseReads({ market: { rows: [{ price: "2501.00" }], input_hash: "in-m2" } }), { supersedes: view.view_hash });
  check("C07", "a corrected refresh is a new view naming the original; the original keeps its rows",
    corrected.view_hash !== view.view_hash && corrected.supersedes === view.view_hash && view.partitions.find((p) => p.key === "ast_eth").rows[0].price === "2500.00", null);
  const loansFromPartial = L.portfolioLoans(loanPositions(partialView));
  if (loansFromPartial.coverage === "complete") {
    gap("C07", `nothing on main carries a partial view's coverage into downstream results: portfolioLoans() takes positions only, and fed the rows of this partial view (B unread) it reports coverage "complete" (${loc("worker/lib/loan-health.js", "coverage: scopes.some")}); #761 AC4 / #847 AC2. IN PR #907 (worker/lib/pro/portfolio-report.js turns unread partitions into missing positions "unread_<reason>" and carries view_status)`);
  } else check("C07", "loan coverage reflects the partial view", true, null);
}

/** Loan positions from the ok wallet partitions of a sealed view. */
function loanPositions(v) {
  const out = [];
  for (const p of v.partitions) if (p.kind === "wallet" && p.state === "ok") {
    for (const r of p.rows) if (r.type === "loan") { const { type, ...rest } = r; out.push({ ...rest, account_id: p.key }); }
  }
  return out;
}

/* ======================= 3. flows (#849) ======================= */
say("— flows (#849)");
const addrOf = (who) => {
  if (ACC[who]) return ID[who];
  if (who === "A@8453") return M.canonicalAccount(8453, ACC.A.address);
  return `${who === "EXT" ? "eip155:8453" : "eip155:1"}:${FX.externals[who]}`;
};
const movements = FX.movements.map(({ duplicate_receipt, ...m }) => ({ ...m, from: addrOf(m.from), to: addrOf(m.to) }));
const members = new Set(snapCutoff.members.map((m) => m.account_id));
const flows = F.reconcile({ members, movements, branch: { chain_heads: { "eip155:1": "0xh100", "eip155:8453": "0xb7" } } });

/* C08 internal transfers are not external inflows */
{
  check("C08", "the A→C transfer is internal (both in the book)", flows.internal.length === 1 && flows.internal[0].ref === "eip155:1:0xint1:0", flows.internal);
  check("C08", "the only external contribution is the 500 deposit to B; the internal 300 is not a contribution",
    flows.contributions.length === 1 && flows.contributions[0].ref === "eip155:8453:0xdep1:0" && flows.contributions[0].amount === "500", flows.contributions);
  const inflow = flows.contributions.reduce((t, c) => t + Number(c.amount), 0);
  check("C08", "external inflow total is 500, not 800 (500 + internal 300) or 850 (+ the unresolved 50)", String(inflow) === FX.expected.external_inflow_total, inflow);
  const pnl = F.netPnl({ ...FX.valuation, contributions: flows.contributions.map((c) => c.amount) });
  check("C08", "flow-adjusted P&L from the reconciled contributions is 17.40", pnl.ok && pnl.pnl === FX.expected.net_pnl, pnl);
  check("C08", "an inbound transfer from a non-member is unresolved, not counted as an inflow",
    flows.unresolved.some((u) => u.ref === "eip155:8453:0xbnd1:0" && u.direction === "in") && !flows.contributions.some((c) => c.ref.includes("0xbnd1")), flows.unresolved);
}

/* C09 multi-hop swap → one economic flow */
{
  const e = flows.economic;
  check("C09", "the three-hop route reconciles to one economic swap: gave 200 USDC, received 0.0655 ETH",
    e.length === 1 && e[0].route_id === "r1" && e[0].gave.asset_id === "ast_usdc" && e[0].gave.amount === "200" && e[0].received.asset_id === "ast_eth" && e[0].received.amount === "0.0655", e);
  check("C09", "pool-leg inputs (399.50) stay venue activity, never added to the member's 200",
    e[0].pool_leg_inputs_total === FX.expected.pool_leg_inputs_total && !JSON.stringify(flows).includes("599.5"), e[0]);
  check("C09", "the duplicated receipt of leg 1 is counted once", flows.duplicates.length === 1 && flows.legs.length === 3 && e[0].hops === 3, { dups: flows.duplicates, legs: flows.legs.length });
  check("C09", "the swap is neither a contribution nor a withdrawal", !flows.contributions.some((c) => c.ref.includes("0xswap1")) && flows.withdrawals.length === 0, null);
}

/* C10 wallet boundaries */
{
  check("C10", "chain-scoped membership: A's address on eip155:8453 (not a member) sending to B is not internal",
    !flows.internal.some((i) => i.ref.includes("0xbnd1")), flows.internal);
  check("C10", "venue legs keep each wallet's side (from/to per leg)",
    flows.legs.filter((l) => l.from === ID.A || l.to === ID.A).length === 2, flows.legs);
  const fromC = F.reconcile({ members, movements: movements.filter((m) => m.tx_hash === "0xint1").map((m) => ({ ...m, from: ID.C, to: ID.A })) });
  check("C10", "a transfer within the book is internal in either direction (boundary is the book, not the wallet)", fromC.internal.length === 1 && fromC.contributions.length === 0, fromC);
  const shuffled = F.reconcile({ members, movements: [...movements].reverse(), branch: flows.branch });
  if (shuffled.manifest_hash !== flows.manifest_hash) note("C10", `reconcile() manifest_hash depends on movement input order (same facts, reversed order → different hash; ${loc("worker/lib/flow-reconcile.js", "return { ...body, manifest_hash")})`);
  gap("C10", `reconciled internal and contribution rows carry no origin/beneficiary account (only a chain:tx:event ref; ${loc("worker/lib/flow-reconcile.js", "out.internal.push")}, ${loc("worker/lib/flow-reconcile.js", "kind: 'external_deposit'")}), so a per-wallet aggregate needs a join back to the raw movements; #849 scope "normalize … origin, beneficiary"`);
  gap("C10", `membership is a static Set with no effective time (${loc("worker/lib/flow-reconcile.js", "export function reconcile({ members")}); a movement before an account joined or after it was removed is classified against today's membership (#849 "classify movement relative to effective book membership")`);
}

/* ======================= 4. loan health (#850) ======================= */
say("— loan health (#850)");
const positions = loanPositions(view);
const loans = L.portfolioLoans(positions);
const scopeOf = (k) => loans.scopes.find((s) => s.account_id === ID[k]);

/* C11 a breach stays visible after consolidation */
{
  check("C11", "per-account health on the consolidated book: A 1.2500, B 0.9999 (display), C 0.8000",
    ["A", "B", "C"].every((k) => scopeOf(k).health_factor === FX.expected.hf[k] && scopeOf(k).state === FX.expected.state[k]), loans.scopes.map((s) => [s.account_id, s.health_factor, s.state]));
  check("C11", "C's breach is listed with its 400.00 deficit and ranked first", loans.scopes[0].account_id === ID.C && scopeOf("C").deficit_usd === FX.expected.deficit.C && loans.breached.includes(scopeOf("C").scope), loans.breached);
  const pooled = L.str((L.dec("12500") + L.dec("1249.9995") + L.dec("2000")) * L.dec("0.80") / L.dec("11000"), 4);
  check("C11", `no pooled health factor is published (the misleading pooled figure would be ${pooled} > 1)`,
    pooled === FX.expected.pooled_hf_4dp && loans.cross_scope_health_factor === "suppressed" && !JSON.stringify(loans).includes(pooled), null);
  const api = L.project(loans, "api"), mob = L.project(loans, "mobile"), csv = L.project(loans, "export").split("\n");
  check("C11", "API, mobile and export projections all show C breached with deficit 400.00",
    api.breached.includes(scopeOf("C").scope) && mob.cards.some((c) => c.title === scopeOf("C").scope && c.badge === "breached" && /400\.00/.test(c.sub)) &&
    csv.some((l) => l.startsWith(scopeOf("C").scope + ",breached,0.8000,2000.00,400.00")), { api: api.rows, csv });
  const shocked = L.portfolioLoans(positions.map((p) => (p.claim_id === "A-col" ? { ...p, asset_id: "ast_eth_a" } : p)), { shock: { ast_eth_a: "-0.15" } });
  const sa = shocked.scopes.find((s) => s.account_id === ID.A);
  check("C11", "−15% on A's collateral alone: A 1.0625 with a 500.00 buffer, C still breached",
    sa.health_factor === FX.expected.a_shocked_hf && sa.buffer_usd === FX.expected.a_shocked_buffer && shocked.breached.includes(scopeOf("C").scope), sa);
  const noPrice = L.portfolioLoans(positions.map((p) => (p.claim_id === "C-col" ? { ...p, value_usd: null } : p)));
  const nc = noPrice.scopes.find((s) => s.account_id === ID.C);
  check("C11", "C with a missing price: unknown (no manufactured breach), known debt kept, coverage incomplete",
    nc.state === "unknown" && nc.health_factor === null && nc.known_debt_usd === "2000.00" && noPrice.known_debt_usd === FX.expected.known_debt_usd && noPrice.coverage === "incomplete", nc);
}

/* C12 exact amounts, not rounded display */
{
  const b = scopeOf("B");
  const exact = L.dec("1249.9995") * L.dec("0.80") / L.dec("1000"); // fixed-point 1e18
  check("C12", `B's exact health is ${FX.expected.b_exact_hf} (independent BigInt recomputation)`, L.str(exact, 7) === FX.expected.b_exact_hf, L.str(exact, 7));
  check("C12", "B is breached on the exact amounts and displays 0.9999, never 1.0000", b.health_factor === "0.9999" && b.state === "breached" && loans.breached.includes(b.scope), b);
  const at = L.scopeHealth([{ claim_id: "x-c", account_id: ID.B, protocol: "lend-y", scope: "account", side: "collateral", asset_id: "ast_eth_base", value_usd: "1250", threshold: "0.80" },
    { claim_id: "x-d", account_id: ID.B, protocol: "lend-y", scope: "account", side: "debt", asset_id: "ast_usdc", value_usd: "1000" }]).scopes[0];
  check("C12", "exact equality (1250 × 0.80 = 1000) is at_threshold, distinct from a breach, which never displays 1.0000", at.health_factor === "1.0000" && at.state === "at_threshold", at);
  check("C12", "zero debt has its own state, no health factor",
    L.scopeHealth([{ claim_id: "z", account_id: ID.A, protocol: "lend-x", scope: "account", side: "collateral", asset_id: "ast_eth", value_usd: "10", threshold: "0.80" }]).scopes[0].state === "no_debt", null);
  const legB = { position_id: "pos_B", path: ["ast_eth_base"], underlying_id: "ast_eth_base", direct: true, value: "1249.9995", status: "observed",
    oracle_feeds: [FX.scenario.feed_id], lending: { collateral_value: "1249.9995", debt_value: "1000", liquidation_threshold: "0.80" } };
  const r = runScenario({ template_id: "oracle_interruption", template_version: 1, subject: { type: "portfolio", id: FX.book_id }, as_of: FX.scenario.as_of,
    parameters: { feed_id: FX.scenario.feed_id, deviation: "0" }, thresholds: { health_factor: "1" } }, { snapshot_ids: [view.view_hash], registry_version: "reg-e2e", legs: [legB] });
  const before = r.ok && r.run.results.find((x) => x.metric === "health_factor_before:pos_B");
  check("C12", "the scenario engine displays B's ratio as 1 (6 dp) and still records the breach on exact amounts",
    r.ok && before.value === "1" && r.run.breaches.some((x) => x.position_id === "pos_B" && /exact/.test(x.rule)), r.ok ? { before, breaches: r.run.breaches } : r);
  if (b.deficit_usd === "0.00") note("C12", `B is breached but its deficit_usd displays "0.00" (exact shortfall 0.0004): deficits are only returned rounded to 2 dp (${loc("worker/lib/loan-health.js", "if (h < S) deficit = str(debt - weighted, 2)")})`);
}

/* ======================= 5. scenarios (#761) ======================= */
say("— scenarios (#761)");
const FEED = FX.scenario.feed_id;
const scnLegs = positions.filter((p) => p.side === "collateral").map((p) => {
  const debt = positions.find((d) => d.account_id === p.account_id && d.side === "debt");
  return { position_id: "pos_" + p.claim_id, path: [p.asset_id], underlying_id: p.asset_id, direct: true, value: p.value_usd, status: "observed",
    oracle_feeds: [FEED], lending: { collateral_value: p.value_usd, debt_value: debt.value_usd, liquidation_threshold: p.threshold } };
});
const req = (template_id, parameters, extra = {}) => ({ template_id, template_version: 1, subject: { type: "portfolio", id: FX.book_id }, as_of: FX.scenario.as_of, parameters, ...extra });
const scnInputs = (legs, evidence) => ({ snapshot_ids: [view.view_hash], registry_version: "reg-e2e", legs, ...(evidence ? { evidence } : {}) });
const depthEv = (over = {}) => ({ depth: { ast_eth: { value: FX.scenario.depth, as_of: FX.scenario.as_of, source: "fixture", ...over } } });

/* C13 valid timestamps and quantities */
{
  const ok = runScenario(req("oracle_interruption", { feed_id: FEED, deviation: "0.1" }), scnInputs(scnLegs));
  check("C13", "a well-formed scenario on the book's legs runs (3 loans, deviation 0.1)", ok.ok && ok.run.status === "computed", ok);
  const refusals = [
    ["a non-decimal leg value", runScenario(req("oracle_interruption", { feed_id: FEED }), scnInputs([{ ...scnLegs[0], value: "12,500" }])), "invalid_request"],
    ["a duplicated leg", runScenario(req("oracle_interruption", { feed_id: FEED }), scnInputs([scnLegs[0], scnLegs[0]])), "invalid_request"],
    ["a deviation above the template maximum (0.95 > 0.9)", runScenario(req("oracle_interruption", { feed_id: FEED, deviation: "0.95" }), scnInputs(scnLegs)), "parameter_out_of_bounds"],
    ["a horizon outside 1–168 hours", runScenario(req("oracle_interruption", { feed_id: FEED }, { horizon: "500" }), scnInputs(scnLegs)), "parameter_out_of_bounds"],
    ["a missing as_of", runScenario(req("oracle_interruption", { feed_id: FEED }, { as_of: undefined }), scnInputs(scnLegs)), "invalid_request"],
    ["a lending leg without a debt amount", runScenario(req("oracle_interruption", { feed_id: FEED }), scnInputs([{ ...scnLegs[0], lending: { ...scnLegs[0].lending, debt_value: null } }])), "insufficient_inputs"],
  ];
  for (const [what, r, code] of refusals) check("C13", `refused with ${code}: ${what}`, !r.ok && r.error === code, r);
  const missingDepth = runScenario(req("liquidity_withdrawal", { asset_id: "ast_eth" }), scnInputs(scnLegs, { depth: {} }));
  const zeroDepth = runScenario(req("liquidity_withdrawal", { asset_id: "ast_eth" }), scnInputs(scnLegs, depthEv({ value: "0" })));
  check("C13", "missing depth (insufficient_inputs) and observed zero depth (computed) are distinct states",
    !missingDepth.ok && missingDepth.error === "insufficient_inputs" && zeroDepth.ok && zeroDepth.run.status === "computed", { missingDepth, zero: zeroDepth.ok });
  const malformed = L.portfolioLoans([...positions.filter((p) => p.account_id !== ID.C), ...positions.filter((p) => p.account_id === ID.C).map((p) => (p.side === "collateral" ? { ...p, value_usd: "2,000" } : p))]);
  check("C13", "a malformed loan amount is treated as missing (unknown), never computed or manufactured into a breach",
    malformed.scopes.find((s) => s.account_id === ID.C).state === "unknown" && !malformed.breached.includes(scopeOf("C").scope), malformed.scopes.find((s) => s.account_id === ID.C));
  // Timestamp and quantity validation #761 asks for, probed on main:
  const lateDepth = runScenario(req("liquidity_withdrawal", { asset_id: "ast_eth" }), scnInputs(scnLegs, depthEv({ as_of: FX.scenario.late_depth_as_of })));
  const noSource = runScenario(req("liquidity_withdrawal", { asset_id: "ast_eth" }), scnInputs(scnLegs, depthEv({ as_of: undefined, source: undefined })));
  const badAsOf = runScenario(req("oracle_interruption", { feed_id: FEED }, { as_of: "not-a-date" }), scnInputs(scnLegs));
  const negDepth = runScenario(req("liquidity_withdrawal", { asset_id: "ast_eth" }), scnInputs(scnLegs, depthEv({ value: "-100" })));
  const state = (r) => (r.ok ? `accepted (${r.run.status})` : `refused (${r.error})`);
  gap("C13", `no per-input time validation: for a 12:00 replay, 13:00 depth is ${state(lateDepth)}, undated/source-free depth is ${state(noSource)}, and as_of "not-a-date" is ${state(badAsOf)}; as_of is only type-checked (${loc("worker/lib/scenarios.js", 'if (typeof request.as_of !== "string")')}) and depth.as_of is copied, never compared (${loc("worker/lib/scenarios.js", "as_of: depth.as_of ?? null")}); #761 AC1`);
  gap("C13", `no quantity-sign or split validation: negative depth "-100" is ${state(negDepth)} (only isDecimal is checked, ${loc("worker/lib/scenarios.js", "if (!depth || !D.isDecimal(depth.value))")}); legs carry no ownership weights, so a 120% / −20% split cannot be expressed or refused; no stable per-leg failure codes or canonical-block field; #761 AC1–AC2`);
}

/* C14 order independence */
{
  const runs = perms(scnLegs).map((legs) => runScenario(req("oracle_interruption", { feed_id: FEED, deviation: "0.1" }, { thresholds: { health_factor: "1" } }), scnInputs(legs)));
  check("C14", `oracle scenario: all ${runs.length} orderings of the book's 3 loan legs give a byte-identical run and run_id`,
    runs.every((r) => r.ok && JSON.stringify(r) === JSON.stringify(runs[0])), runs.map((r) => r.ok && r.run.run_id));
  const liq = perms(scnLegs).map((legs) => runScenario(req("liquidity_withdrawal", { asset_id: "ast_eth" }), scnInputs(legs, depthEv())));
  check("C14", "liquidity scenario: all orderings give a byte-identical run", liq.every((r) => r.ok && JSON.stringify(r) === JSON.stringify(liq[0])), liq.map((r) => r.ok));
  const shockRuns = perms([0, 1, 2, 3, 4, 5]).filter((_, i) => i % 97 === 0).map((ix) => L.portfolioLoans(ix.map((i) => positions[i]), { shock: { ast_eth: "-0.15" } }));
  const canon = shockRuns.map((r) => hashOf(r)), raw = shockRuns.map((r) => JSON.stringify(r));
  check("C14", `loan-health shock on ${shockRuns.length} position orderings gives the same result (canonical JSON: same scopes, ranking, totals and exposure)`, canon.every((h) => h === canon[0]), canon);
  if (!raw.every((s) => s === raw[0])) note("C14", `portfolioLoans().exposure lists its category keys in input order, so the raw JSON bytes differ across orderings while the canonical content is equal (${loc("worker/lib/loan-health.js", "else cats[c][k] = str(")})`);
  const js = (ps) => C.jointShock(ps, { price_shock: { ast_eth: "-0.20" }, depth: { ast_eth: "1000" } });
  const jp = [
    { id: "p_A", asset_id: "ast_eth", collateral_units: "5", price: "2500", debt_usd: "8000", threshold: "0.80" },
    { id: "p_C", asset_id: "ast_eth", collateral_units: "0.8", price: "2500", debt_usd: "2000", threshold: "0.80" },
  ];
  const j1 = JSON.stringify(js(jp)), j2 = JSON.stringify(js([...jp].reverse()));
  check("C14", "joint shock consumes finite depth in a fixed order, independent of input order", j1 === j2, [j1, j2]);
  const joins = ["A", "B", "C"];
  const snaps = perms(joins).map((order) => {
    let b = M.emptyBook(FX.book_id, tenant);
    for (const k of order) b = M.applyChange(b, { op: "join", chain: ACC[k].chain, address: ACC[k].address, source: ACC[k].source, role: ACC[k].role, flags: { proof: ACC[k].proof }, effective_at: JOIN, known_at: JOIN }, { tenant_id: tenant, expected_version: b.version }).book;
    return M.snapshotAt(b, CUTOFF, CUTOFF).snapshot_hash;
  });
  check("C14", "the membership snapshot (scenario basis) is the same whatever order the accounts joined in", snaps.every((h) => h === snapCutoff.snapshot_hash), snaps);
}

/* ======================= 6. model comparison (#851) ======================= */
say("— model comparison (#851)");
const ctxOf = (v, snap, version, extra = {}) => ({ snapshot_hash: snap.snapshot_hash, membership_version: version, cutoff: v.cutoff, price_basis: "close-utc", baseline: v.view_hash, exclusions: v.missing, ...extra });
const exposure = (ctx) => ({ known_debt_usd: L.portfolioLoans(ctx.positions).known_debt_usd });
const leverage = (ctx) => { const s = L.portfolioLoans(ctx.positions).scopes; const col = s.reduce((t, x) => t + L.dec(x.known_collateral_usd), 0n), debt = s.reduce((t, x) => t + L.dec(x.known_debt_usd), 0n); return { debt_to_collateral: L.str(debt * 10n ** 18n / col, 4) }; };
const ctxFull = ctxOf(view, snapCutoff, bookAtCutoff.version, { positions });
const runExp = C.runModel("exposure", exposure, ctxFull);
const runLev = C.runModel("leverage", leverage, ctxFull);

/* C15 frozen revision */
{
  check("C15", "each model run records the frozen revision it used (snapshot hash, cutoff, price basis, baseline view)",
    runExp.ok && runExp.snapshot_hash === snapCutoff.snapshot_hash && runExp.cutoff === CUTOFF && runExp.baseline === view.view_hash && runExp.result.known_debt_usd === FX.expected.known_debt_usd, runExp);
  check("C15", "two models on the same revision are comparable (no incompatibility)", C.incompatibilities(runExp, runLev).length === 0, C.incompatibilities(runExp, runLev));
  check("C15", "re-running on the same frozen facts reproduces the run hash", C.runModel("exposure", exposure, ctxFull).run_hash === runExp.run_hash, null);
  const after = T(FX.times.remove_b) + 1;
  const snapAfter = M.snapshotAt(bookAfterRemove, after, after);
  const viewAfter = V.sealView({ tenant_id: tenant, snapshot: snapAfter, membership_version: bookAfterRemove.version, cutoff: CUTOFF, policy: FX.policy, reads: baseReads() });
  const runAfter = C.runModel("exposure", exposure, ctxOf(viewAfter, snapAfter, bookAfterRemove.version, { positions: loanPositions(viewAfter) }));
  const inc = C.incompatibilities(runExp, runAfter);
  check("C15", "a run on the next membership revision is flagged as not comparable (snapshot_hash differs)", inc.includes("snapshot_hash differs"), inc);
  check("C15", "with the version passed explicitly, the membership revision change is named too",
    C.incompatibilities(ctxFull, ctxOf(viewAfter, snapAfter, bookAfterRemove.version)).includes("membership_version differs"), null);
  check("C15", "deterministic runs record zero inference usage", [runExp, runLev, runAfter].every((r) => r.inference_usage.calls === 0 && r.inference_usage.input_tokens === 0 && r.inference_usage.output_tokens === 0), null);
  const r1 = C.pinComparison(null, { runs: [runExp.run_hash, runLev.run_hash] });
  const r2 = C.pinComparison(r1, { runs: [runExp.run_hash, runAfter.run_hash], incompatibilities: inc });
  check("C15", "pinning a later comparison makes version 2 and leaves version 1 frozen and unchanged",
    r2.versions.length === 2 && r2.versions[0].hash === r1.versions[0].hash && Object.isFrozen(r2.versions[0]) && r2.versions[1].prev === r1.versions[0].hash, null);
}

/* C16 coverage differences are disclosed */
{
  const runPartial = C.runModel("exposure", exposure, ctxOf(partialView, snapCutoff, bookAtCutoff.version, { positions: loanPositions(partialView) }));
  check("C16", "a run over the partial view carries its exclusions (B unread) and a different baseline view; the full run carries none",
    runPartial.exclusions.length === 1 && runPartial.exclusions[0].key === ID.B && runExp.exclusions.length === 0 && runPartial.baseline !== runExp.baseline, runPartial.exclusions);
  check("C16", "the coverage difference changes the result (known debt 10000.00 vs 11000.00), so it must not pass silently",
    runPartial.result.known_debt_usd === "10000.00" && runExp.result.known_debt_usd === FX.expected.known_debt_usd, [runPartial.result, runExp.result]);
  const rk = C.compareRankings({ exposure: { A: 8000, B: 1000, C: 2000 }, liquidity_by_size: { A: 100, B: 900, C: 50 } });
  check("C16", "ranking reversals across different metrics are explained, never combined into one vote",
    rk.combined_rank === null && rk.reversals.length === 1 && /different quantities/.test(rk.reversals[0].explanation), rk);
  const inc = C.incompatibilities(runExp, runPartial);
  if (inc.length === 0) gap("C16", `incompatibilities() does not compare coverage: a complete-view run and a partial-view run on the same snapshot, cutoff and price basis return [] (comparable) although known debt differs by 1000.00 (${loc("worker/lib/model-compare.js", "for (const k of ['snapshot_hash', 'membership_version', 'cutoff', 'price_basis'])")}); runModel() records exclusions but no view_hash or coverage counts to compare (${loc("worker/lib/model-compare.js", "const body = { metric, model_version")}); #851 scope "resolve … coverage … before computing"`);
  else check("C16", "incompatibilities() names the coverage difference", true, inc);
}

/* ======================= 7. wallet chooser (C04) ======================= */
say("— wallet chooser and mobile reload (#845)");
{
  const DASH = readFileSync(ROOT + "assets/js/dashboard.js", "utf8");
  const storage = new Map();
  const load = ({ ua, ethereum = null, auth = false } = {}) => {
    const listeners = {};
    const ls = { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) };
    const document = { getElementById: () => null, dispatchEvent: () => true, addEventListener: (t, f) => { (listeners[t] ||= []).push(f); } };
    const window = { addEventListener() {}, localStorage: ls, document, navigator: { userAgent: ua }, ...(ethereum ? { ethereum } : {}), ...(auth ? { DefiAuth: {} } : {}) };
    window.window = window;
    const sandbox = { window, document, localStorage: ls, navigator: window.navigator, CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } }, console, fetch: globalThis.fetch };
    vm.runInNewContext(DASH, sandbox, { filename: "dashboard.js" });
    for (const f of listeners.DOMContentLoaded || []) f();
    return window;
  };
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148";
  const w1 = load({ ua: IPHONE, auth: true });
  w1.DefiState.setWallet(ACC.B.address);
  const w2 = load({ ua: IPHONE, auth: true }); // reload: new page context, same origin storage
  check("C04", "the chosen wallet survives a mobile reload (restored from origin storage into DefiState)", w2.DefiState.wallet === ACC.B.address && w2.userWallet === ACC.B.address, w2.DefiState.wallet);
  w2.DefiState.setWallet(null);
  const w3 = load({ ua: IPHONE, auth: true });
  check("C04", "clearing the choice also survives the reload (no stale wallet resurrected)", w3.DefiState.wallet === null, w3.DefiState.wallet);
  w3.DefiState.setWallet(ACC.B.address);
  let changed = null;
  const eth = { on: (ev, f) => { if (ev === "accountsChanged") changed = f; } };
  const w4 = load({ ua: IPHONE, ethereum: eth });
  if (changed) changed([ACC.A.address]);
  const w5 = load({ ua: IPHONE });
  if (w5.DefiState.wallet === ACC.A.address) note("C04", `on pages without the account bar (no DefiAuth), an injected wallet's accountsChanged replaces the saved choice and the replacement survives the reload (${loc("assets/js/dashboard.js", 'window.ethereum.on("accountsChanged"')}); #845 AC2 asks that a changed wallet not change the selection silently`);
  gap("C04", `the persisted choice is ONE active wallet ("defi.wallet", ${loc("assets/js/dashboard.js", 'const STORAGE_KEY = "defi.wallet"')}); there is no multi-account "add to this book" selection, no monitored state and no expiring mobile handoff. The mobile deeplink passes only host + path + query into the wallet's in-app browser, a separate storage context (${loc("assets/js/wallet-modal.js", "return { host: location.host, path: location.pathname + location.search }")}); #845 AC1–AC2. Partly IN PR #907 (assets/js/pro/scope.js saveReturn/resumeReturn restores a return path and filters after an access recheck — not a wallet selection)`);
}

/* ======================= 8. proof of control (C05) ======================= */
say("— proof of control (#846)");
{
  const by = Object.fromEntries(membersCutoff.map((m) => [m.account_id, m]));
  const auth = Object.fromEntries(["A", "B", "C"].map((k) => [k, M.authorityOf(by[ID[k]])]));
  check("C05", "proof attaches to the selected linked account only: identity for A, none for watched B or imported C",
    auth.A.identity === true && auth.B.identity === false && auth.C.identity === false, auth);
  check("C05", "proof never grants signing or another book's access, for any account", Object.values(auth).every((a) => a.sign === false && a.other_books === false), auth);
  const relinkB = M.applyChange(bookAtCutoff, { op: "relink", chain: ACC.B.chain, address: ACC.B.address, source: "linked", flags: { proof: true }, proof: { account_id: ID.B, purpose: by[ID.B].purpose }, effective_at: CUTOFF, known_at: CUTOFF }, { tenant_id: tenant, expected_version: bookAtCutoff.version });
  const unproven = M.applyChange(bookAtCutoff, { op: "relink", chain: ACC.B.chain, address: ACC.B.address, source: "linked", flags: { proof: true }, effective_at: CUTOFF, known_at: CUTOFF }, { tenant_id: tenant, expected_version: bookAtCutoff.version });
  check("C05", "relinking B without a fresh proof object leaves it unproven (#846)", unproven.ok && unproven.book.events.at(-1).flags.proof === false, unproven);
  const afterRelink = Object.fromEntries(M.membersAt(relinkB.book, CUTOFF + 1).map((m) => [m.account_id, m]));
  check("C05", "proving B later changes B only; A's and C's records are unchanged",
    relinkB.ok && afterRelink[ID.B].flags.proof === true && hashOf(afterRelink[ID.A]) === hashOf(by[ID.A]) && hashOf(afterRelink[ID.C]) === hashOf(by[ID.C]), null);

  // SIWE on the D1 shim: a signature proves exactly the signing address.
  const db = new D1(MIG);
  const env = { HEALTH_DB: db, SESSION_HMAC_KEY: "e2e-session-key", RPC_URL_1: FX.siwe.rpc_url_chain_1 };
  const keyFor = (n) => new Uint8Array(32).fill(n);
  const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
  const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
  const msgFor = (address, nonce, chainId = 1) => [`${FX.siwe.domain} wants you to sign in with your Ethereum account:`, address, "", "Sign in.", "",
    `URI: https://${FX.siwe.domain}/`, "Version: 1", `Chain ID: ${chainId}`, `Nonce: ${nonce}`, `Issued At: ${new Date().toISOString()}`].join("\n");
  const [k1, k2] = FX.siwe.key_fill;
  const a1 = addrFor(k1), a2 = addrFor(k2);
  const n1 = (await mintNonce(env)).nonce;
  const m1 = msgFor(a1, n1);
  const v1 = await verifySiwe(env, { message: m1, signature: sign(m1, k1), expectedDomains: [FX.siwe.domain] });
  check("C05", "a SIWE proof verifies for exactly the signing address", v1.ok && v1.address === a1, v1);
  const replay = await verifySiwe(env, { message: m1, signature: sign(m1, k1), expectedDomains: [FX.siwe.domain] });
  check("C05", "the same proof cannot be consumed twice (one-use nonce)", !replay.ok && replay.error === "unknown_or_expired_nonce", replay);
  const n2 = (await mintNonce(env)).nonce;
  fetched.length = 0;
  const m2 = msgFor(a2, n2);
  const v2 = await verifySiwe(env, { message: m2, signature: sign(m2, k1), expectedDomains: [FX.siwe.domain] });
  check("C05", "a key cannot prove control of a different address", !v2.ok && v2.error === "signature_address_mismatch", v2);
  const n3 = (await mintNonce(env)).nonce;
  fetched.length = 0;
  const m3 = msgFor(a2, n3, FX.siwe.unsupported_chain_id);
  const v3 = await verifySiwe(env, { message: m3, signature: sign(m3, k1), expectedDomains: [FX.siwe.domain] });
  const hosts = [...new Set(fetched.map((u) => { try { return new URL(u).host; } catch { return u; } }))].sort();
  check("C05", `a proof naming an unsupported chain (${FX.siwe.unsupported_chain_id}) is not checked against another chain's account state`,
    !v3.ok && hosts.length === 0,
    `contract-signature fallback queried ${hosts.join(", ") || "nothing"} (the eip155:1 RPC) for chain ${FX.siwe.unsupported_chain_id}: CHAINS_BY_CHAINID[chainId] || CHAINS_BY_CHAINID[1] at ${loc("worker/lib/auth.js", "CHAINS_BY_CHAINID[chainId] || CHAINS_BY_CHAINID[1]")}; #846 AC2 "never silently default to mainnet"`);
  const nonceCols = db.db.prepare("PRAGMA table_info(siwe_nonces)").all().map((c) => c.name);
  const wcCols = db.db.prepare("PRAGMA table_info(wallet_connections)").all().map((c) => c.name);
  gap("C05", `proof is not bound to book, chain, purpose or membership generation: siwe_nonces has [${nonceCols.join(", ")}] and wallet_connections has no chain column [${wcCols.includes("chain") || wcCols.includes("chain_id") ? "has chain" : "no chain"}], so a linked proof covers the address on every chain and in every book (${loc("worker/lib/auth.js", "export async function mintNonce(env, linkSessionId = null)")}); no account-kind distinction (EOA/delegated/contract/counterfactual) or 8-way race fixture; #846 AC1–AC4`);
}

/* ======================= verdicts ======================= */
const EVIDENCE = {
  C01: loc("worker/lib/portfolio-membership.js", "const next = { ...book, version: book.version + 1"),
  C02: loc("worker/lib/portfolio-membership.js", "watch: change.source === 'watched'"),
  C03: loc("worker/lib/portfolio-membership.js", "if (e.op === 'remove') state.delete(e.account_id)"),
  C04: loc("assets/js/dashboard.js", "if (addr) localStorage.setItem(STORAGE_KEY, addr)"),
  C05: loc("worker/lib/portfolio-membership.js", "const proven = member?.source === 'linked'"),
  C06: loc("worker/lib/portfolio-cutoff.js", "else if (r.observed_at > cutoff)"),
  C07: loc("worker/lib/portfolio-cutoff.js", "const status = branchProblems.length ? 'rejected'"),
  C08: loc("worker/lib/flow-reconcile.js", "if (f && t) {"),
  C09: loc("worker/lib/flow-reconcile.js", "pool_leg_inputs_total: str(poolInputs, 2)"),
  C10: loc("worker/lib/flow-reconcile.js", "const inBook = (a) => members.has"),
  C11: loc("worker/lib/loan-health.js", "cross_scope_health_factor: 'suppressed'"),
  C12: loc("worker/lib/loan-health.js", "state = h < S ? 'breached'"),
  C13: loc("worker/lib/scenarios.js", "const legsCheck = checkLegs(inputs?.legs)"),
  C14: loc("worker/lib/scenarios.js", "const legs = legsCheck.legs;"),
  C15: loc("worker/lib/model-compare.js", "for (const k of ['snapshot_hash', 'membership_version', 'cutoff', 'price_basis'])"),
  C16: loc("worker/lib/model-compare.js", "const body = { metric, model_version"),
};
const verdictOf = (c) => {
  const p = c.checks.filter((x) => x.ok).length, f = c.checks.length - p;
  if (f) return "FAIL";
  if (c.gaps.length) return p ? "PARTIAL" : "GAP";
  return p ? "MET" : "GAP";
};
const summary = {};
for (const k of IDS) {
  const c = crit[k];
  const v = verdictOf(c);
  const p = c.checks.filter((x) => x.ok).length;
  const firstFail = c.checks.find((x) => !x.ok);
  const evidence = `${p}/${c.checks.length} checks` + (c.gaps.length ? `, ${c.gaps.length} gap(s)` : "") + (firstFail ? `; first failure: ${firstFail.what}` : "") + ` — ${EVIDENCE[k]}`;
  summary[k] = { verdict: v, evidence, checks: c.checks, gaps: c.gaps, notes: c.notes };
}
if (JSON_MODE) {
  console.log(JSON.stringify({ suite: "e2e-portfolios", fixture_digest: FX.fixture_digest, fetch_attempts_refused_by_stub: fetched.length, criteria: summary }, null, 2));
} else {
  console.log("");
  for (const k of IDS) console.log(`VERDICT [${k}] ${summary[k].verdict} — ${summary[k].evidence}`);
}
console.log(`\n${passed}/${passed + failed} passed, ${gaps} GAP`);
suiteResult(passed, failed);
