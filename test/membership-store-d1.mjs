// Portfolio membership and proof of control on D1 (#844, #846; migration 0056).
// Conditional writes with two stale editors, owner scoping, watched never
// implying ownership, one-use challenges under an eight-way race, binding
// mismatches, withdrawal invalidation, the removal log across a restore,
// secret-material refusal and a populated upgrade.
//
// node:sqlite D1 shim over the real migrations; every user, address and
// block is invented. No network, no signing, no chain read.
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { D1MembershipStore, carriesSecretMaterial } from "../worker/lib/membership-store-d1.js";
import { authorityOf, membersAt, snapshotAt } from "../worker/lib/portfolio-membership.js";
import { loadDir, checkPopulatedUpgrade } from "./migrations-order.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const MIGRATION_NAME = "0056_portfolio_membership.sql";

/* ---------- fixtures ---------- */
const T0 = 1_780_000_000_000;
let now = T0;
let seed = 0;
const random = () => { const b = new Uint8Array(16); b[15] = ++seed & 255; b[14] = (seed >> 8) & 255; return b; };
const ADDR = (h) => "0x" + h.repeat(40).slice(0, 40);
const A1 = ADDR("a1");                                   // lowercase
const A1_CHECKSUM = "0x" + ADDR("a1").slice(2).toUpperCase().replace(/A/g, "a"); // mixed case alias
const A2 = ADDR("b2");
const NET = "eip155:1";
const ACC1 = `${NET}:${A1}`;
const ACC2 = `${NET}:${A2}`;

async function fresh() {
  const db = new D1(MIGRATIONS);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES
    ('usr_a', '0x00000000000000000000000000000000000000a1', 1, 1), ('usr_b', '0x00000000000000000000000000000000000000b2', 1, 1)`);
  // A book holds only wallets on the account (#1024), so the account has them.
  db.db.exec(`INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('usr_a', 'plus', 'active', 1, 1), ('usr_b', 'plus', 'active', 1, 1)`);
  for (const h of ["a1", "b2", "c3", "d4", "e5"]) {
    db.db.prepare("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_a', ?, '', '', 1, 1)").run(ADDR(h));
    for (const u of ["usr_a", "usr_b"]) db.db.prepare("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, ?, ?, 1)").run(u + h, u, ADDR(h));
  }
  const clock = () => now;
  const ports = new D1PortfolioStore(db, { clock, random });
  const store = new D1MembershipStore(db, { clock, random });
  const pa = (await ports.createPortfolio("usr_a", { name: "Treasury" })).portfolio.portfolio_id;
  const pa2 = (await ports.createPortfolio("usr_a", { name: "Cold" })).portfolio.portfolio_id;
  const pb = (await ports.createPortfolio("usr_b", { name: "Other" })).portfolio.portfolio_id;
  return { db, store, ports, pa, pa2, pb };
}
const count = (db, t, where = "1") => db.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${where}`).get().n;
const watch = (address, extra = {}) => ({ op: "join", chain: 1, address, source: "watched", effective_at: 10, known_at: 10, actor: "usr_a", ...extra });

/* ---------- schema ---------- */
{
  const { db } = await fresh();
  const tables = ["portfolio_membership_events", "portfolio_membership_removals", "wallet_proof_challenges", "wallet_proofs"];
  check("0056 creates the four tables", tables.every((t) => db.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t)));
  const cols = tables.flatMap((t) => db.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  check("no column can hold a signature, key, seed or SIWE message", !cols.some((c) => /sig|key|seed|mnemonic|message|secret/i.test(c)), cols);
}

/* ---------- watched, aliases, client-asserted proof ---------- */
{
  const { db, store, pa } = await fresh();
  let r = await store.applyChange("usr_a", pa, watch(A1), { expected_version: 0 });
  check("watching an address is version 1", r.ok && r.version === 1, r);
  r = await store.applyChange("usr_a", pa, { ...watch(A1_CHECKSUM), op: "correct", effective_at: 11, known_at: 11 }, { expected_version: 1 });
  const book = (await store.loadBook("usr_a", pa)).book;
  check("a checksummed alias resolves to the same canonical account", r.ok && new Set(book.events.map((e) => e.account_id)).size === 1 && book.events[0].account_id === ACC1, book.events);
  const m = membersAt(book, Infinity)[0];
  const auth = authorityOf(m);
  check("a watched address confers no signing, identity or other-book access", m.flags.watch && !m.flags.proof && !auth.sign && !auth.identity && !auth.other_books, { m, auth });
  r = await store.applyChange("usr_a", pa, { op: "join", chain: 1, address: A2, source: "linked", flags: { proof: true }, proof: { account_id: ACC2, purpose: "monitor" }, effective_at: 12, known_at: 12 }, { expected_version: 2 });
  const b2 = (await store.loadBook("usr_a", pa)).book;
  const e3 = b2.events[2];
  check("a client cannot assert proof: flags.proof and a proof object are ignored without a stored proof",
    r.ok && e3.flags.proof === false && e3.proof_binding === null && !authorityOf(membersAt(b2, Infinity).find((x) => x.account_id === ACC2)).identity, e3);
  check("the log line holds only opaque references and the version",
    r.log && r.log.version === 3 && !JSON.stringify(r.log).includes(A2.slice(2)) && !JSON.stringify(r.log).includes("usr_a"), r.log);
  check("events are append-only in SQL", (() => { try { db.db.exec(`UPDATE portfolio_membership_events SET purpose='x'`); return false; } catch (e) { return /append-only/.test(e.message); } })());
}

/* ---------- conditional updates: stale editors and tenants ---------- */
{
  const { db, store, pa, pb } = await fresh();
  await store.applyChange("usr_a", pa, watch(A1), { expected_version: 0 });
  const [x, y] = await Promise.all([
    store.applyChange("usr_a", pa, watch(A2, { effective_at: 20, known_at: 20 }), { expected_version: 1 }),
    store.applyChange("usr_a", pa, { op: "remove", chain: 1, address: A1, effective_at: 21, known_at: 21 }, { expected_version: 1 }),
  ]);
  const oks = [x, y].filter((r) => r.ok), conflicts = [x, y].filter((r) => !r.ok);
  check("two editors on version 1: one wins, one gets 409 stale_version", oks.length === 1 && conflicts.length === 1 && conflicts[0].error === "stale_version" && conflicts[0].http === 409, [x, y]);
  check("one resulting version and no partial write", (await store.loadBook("usr_a", pa)).book.version === 2 && count(db, "portfolio_membership_events", `portfolio_id='${pa}'`) === 2
    && count(db, "portfolio_membership_removals") === (y.ok ? 1 : 0));
  // Hold both editors at the write until both have read version 2, so the
  // conflict must be caught by SQL (next-seq trigger, primary key), not by the read.
  let waiting = [];
  const gated = { prepare: (q) => db.prepare(q), batch: (s) => new Promise((res) => { waiting.push(() => res(db.batch(s))); if (waiting.length === 2) waiting.forEach((f) => f()); }) };
  const g1 = new D1MembershipStore(gated, { clock: () => now, random }), g2 = new D1MembershipStore(gated, { clock: () => now, random });
  const [u, v] = await Promise.all([
    g1.applyChange("usr_a", pa, watch(ADDR("d4"), { effective_at: 22, known_at: 22 }), { expected_version: 2 }),
    g2.applyChange("usr_a", pa, watch(ADDR("e5"), { effective_at: 23, known_at: 23 }), { expected_version: 2 }),
  ]);
  check("two editors that both read version 2: SQL lets one write, the other gets 409",
    [u, v].filter((r) => r.ok).length === 1 && [u, v].some((r) => r.error === "stale_version")
    && count(db, "portfolio_membership_events", `portfolio_id='${pa}'`) === 3, [u, v]);
  waiting = [];
  const stale = await store.applyChange("usr_a", pa, watch(ADDR("c3")), { expected_version: 1 });
  check("a third editor still on version 1 is refused", !stale.ok && stale.error === "stale_version");
  const foreign = await store.applyChange("usr_b", pa, watch(ADDR("c3")), { expected_version: 2 });
  const missing = await store.applyChange("usr_b", "prt_doesnotexist0000000000000", watch(ADDR("c3")), { expected_version: 0 });
  check("another tenant's book answers exactly like a missing one", JSON.stringify(foreign) === JSON.stringify(missing) && foreign.http === 404, { foreign, missing });
  check("another tenant cannot read it", (await store.loadBook("usr_b", pa)).http === 404 && (await store.members("usr_b", pa)).http === 404);
  check("the other tenant's own book is untouched", (await store.loadBook("usr_b", pb)).book.version === 0);
}

/* ---------- primary login ---------- */
{
  const { store, pa } = await fresh();
  await store.applyChange("usr_a", pa, { ...watch(A1), role: "primary_login", source: "linked" }, { expected_version: 0 });
  const r = await store.applyChange("usr_a", pa, { op: "remove", account_id: ACC1, effective_at: 30, known_at: 30 }, { expected_version: 1 });
  check("a primary login cannot be removed outside the recovery path", !r.ok && r.error === "primary_login_requires_recovery" && r.http === 403, r);
  const ok = await store.applyChange("usr_a", pa, { op: "remove", account_id: ACC1, effective_at: 30, known_at: 30 }, { expected_version: 1, recovery_path: true });
  check("the recovery path can remove it", ok.ok && ok.version === 2);
}

/* ---------- history: as-operated snapshots, delayed correction ---------- */
{
  const { store, pa } = await fresh();
  await store.applyChange("usr_a", pa, watch(A1, { effective_at: 10, known_at: 10 }), { expected_version: 0 });
  await store.applyChange("usr_a", pa, watch(A2, { effective_at: 20, known_at: 20 }), { expected_version: 1 });
  const before = (await store.snapshot("usr_a", pa, 25, 25)).snapshot;
  // Learned at 40 that A1 actually left at 15.
  await store.applyChange("usr_a", pa, { op: "remove", account_id: ACC1, effective_at: 15, known_at: 40 }, { expected_version: 2 });
  const asKnownThen = (await store.snapshot("usr_a", pa, 25, 25)).snapshot;
  const corrected = (await store.snapshot("usr_a", pa, 25)).snapshot;
  check("a delayed correction never rewrites the snapshot as known then", asKnownThen.snapshot_hash === before.snapshot_hash && before.members.length === 2);
  check("the corrected view drops A1 at 25", corrected.members.length === 1 && corrected.members[0].account_id === ACC2 && corrected.snapshot_hash !== before.snapshot_hash);
  check("the snapshot carries an opaque tenant reference, not the user id", !JSON.stringify(corrected).includes("usr_a"));
  const rv = await store.revertChange("usr_a", pa, 3, { expected_version: 3, actor: "usr_a", effective_at: 50, known_at: 50 });
  const bk = (await store.loadBook("usr_a", pa)).book;
  check("a revert appends an inverse event naming its target; history unchanged", rv.ok && bk.events.length === 4 && bk.events[3].reverts === 3 && bk.events[2].op === "remove", bk.events.at(-1));
}

/* ---------- proof of control: race, mismatches, expiry ---------- */
{
  const { db, store, pa, pa2 } = await fresh();
  await store.applyChange("usr_a", pa, watch(A1), { expected_version: 0 });
  const iss = await store.issueChallenge("usr_a", pa, { network: NET, address: A1, purpose: "monitor", kind: "eoa" });
  const c = iss.challenge;
  check("a challenge binds tenant, book, account, network, purpose, kind and generation",
    iss.ok && c.tenant_id === "usr_a" && c.book_id === pa && c.account_id === ACC1 && c.network === NET && c.generation === 1 && c.expires_at > c.issued_at, c);
  const good = { tenant_id: "usr_a", book_id: pa, account_id: ACC1, network: NET, purpose: "monitor", kind: "eoa", generation: 1, signature_ok: true };
  // Each binding field, wrong, leaves the challenge open.
  const fields = { tenant_id: "usr_b", book_id: pa2, account_id: ACC2, network: "eip155:10", purpose: "report", kind: "contract", generation: 0 };
  const mism = [];
  for (const [k, v] of Object.entries(fields)) mism.push([k, (await store.completeProof("usr_a", pa, c.challenge_id, { ...good, [k]: v })).reason]);
  check("every mismatched binding field is refused by name", mism.every(([k, r]) => r === "mismatch:" + k), mism);
  check("another tenant cannot complete it, and learns nothing", (await store.completeProof("usr_b", pa, c.challenge_id, good)).reason === "unknown_challenge"
    && (await store.completeProof("usr_b", "prt_nope", c.challenge_id, good)).reason === "unknown_challenge");
  const race = await Promise.all(Array.from({ length: 8 }, () => store.completeProof("usr_a", pa, c.challenge_id, good)));
  const winners = race.filter((r) => r.verified);
  check("eight racing completions: exactly one consumes the challenge", winners.length === 1 && race.filter((r) => r.reason === "already_used").length === 7, race);
  check("exactly one proof row", count(db, "wallet_proofs") === 1);
  const replay = await store.completeProof("usr_a", pa, c.challenge_id, good);
  check("a replay after success is refused", !replay.ok && replay.reason === "already_used");

  const c2 = (await store.issueChallenge("usr_a", pa, { network: NET, address: A1, purpose: "monitor", kind: "eoa" }, { ttl_ms: 1000 })).challenge;
  now += 2000;
  check("an expired challenge is refused", (await store.completeProof("usr_a", pa, c2.challenge_id, good)).reason === "expired");
  now = T0;

  // Attach the proof to a relink of A1.
  const proof_id = winners[0].proof_id;
  const st = await store.proofStatus("usr_a", pa, proof_id);
  check("a fresh proof grants identity only: no signing, transfer, beneficial owner or AI spend",
    st.valid && st.grants.identity && !st.grants.sign && !st.grants.transfer && !st.grants.beneficial_owner && !st.grants.ai_spend, st);
  const wrongAcct = await store.applyChange("usr_a", pa, { op: "correct", account_id: ACC2, source: "linked", effective_at: 60, known_at: 60 }, { expected_version: 1, proof_id });
  check("a proof cannot be attached to another account", !wrongAcct.ok && wrongAcct.reason === "mismatch:account_id", wrongAcct);
  const wrongPurpose = await store.applyChange("usr_a", pa, { op: "correct", account_id: ACC1, source: "linked", purpose: "report", effective_at: 60, known_at: 60 }, { expected_version: 1, proof_id });
  check("a proof cannot be attached for another purpose", !wrongPurpose.ok && wrongPurpose.reason === "mismatch:purpose");
  const otherBook = await store.applyChange("usr_a", pa2, { op: "join", account_id: ACC1, source: "linked", effective_at: 60, known_at: 60 }, { expected_version: 0, proof_id });
  check("a proof from one book does not exist in another book of the same owner", !otherBook.ok && otherBook.reason === "unknown_proof");
  const link = await store.applyChange("usr_a", pa, { op: "correct", account_id: ACC1, source: "linked", effective_at: 60, known_at: 60 }, { expected_version: 1, proof_id });
  const bk = (await store.loadBook("usr_a", pa)).book;
  const mem = membersAt(bk, Infinity).find((x) => x.account_id === ACC1);
  check("a stored proof records verified control on the account", link.ok && mem.flags.proof && authorityOf(mem).identity && !authorityOf(mem).sign, mem);
  const again = await store.applyChange("usr_a", pa, { op: "correct", account_id: ACC1, source: "linked", effective_at: 61, known_at: 61 }, { expected_version: 2, proof_id });
  check("a proof attaches to one change only", !again.ok && ["proof_already_used", "proof_invalid"].includes(again.error), again);
  const carry = await store.applyChange("usr_a", pa, { op: "correct", account_id: ACC1, source: "linked", flags: { proof: true, monitor: false }, effective_at: 62, known_at: 62 }, { expected_version: 2 });
  const carried = membersAt((await store.loadBook("usr_a", pa)).book, Infinity).find((x) => x.account_id === ACC1);
  check("a later correction carries the existing proof without a new one", carry.ok && carried.flags.proof && carried.flags.monitor === false, carried);
  const relink = await store.applyChange("usr_a", pa, { op: "relink", account_id: ACC1, source: "linked", flags: { proof: true }, effective_at: 63, known_at: 63 }, { expected_version: 3 });
  const relinked = membersAt((await store.loadBook("usr_a", pa)).book, Infinity).find((x) => x.account_id === ACC1);
  check("a relink drops proof until a fresh one is attached", relink.ok && !relinked.flags.proof);
  check("the stored proof is no longer valid once membership changed", (await store.proofStatus("usr_a", pa, proof_id)).reason === "membership_changed");
}

/* ---------- account kinds, networks ---------- */
{
  const { store, pa } = await fresh();
  await store.applyChange("usr_a", pa, watch(A1), { expected_version: 0 });
  check("no network: refused, never defaulted to mainnet", (await store.issueChallenge("usr_a", pa, { address: A1, purpose: "monitor", kind: "eoa" })).error === "network_required");
  check("an account id on another chain than the named network is refused",
    (await store.issueChallenge("usr_a", pa, { network: "eip155:10", account_id: ACC1, purpose: "monitor", kind: "eoa" })).error === "network_required");
  check("an unknown account kind is refused", (await store.issueChallenge("usr_a", pa, { network: NET, address: A1, purpose: "monitor", kind: "magic" })).error === "unknown_account_kind");
  const run = async (kind, extra) => {
    const c = (await store.issueChallenge("usr_a", pa, { network: NET, address: A1, purpose: "monitor", kind })).challenge;
    return store.completeProof("usr_a", pa, c.challenge_id, { tenant_id: "usr_a", book_id: pa, account_id: ACC1, network: NET, purpose: "monitor", kind, generation: 1, signature_ok: true, ...extra });
  };
  check("a contract account without an admitted state read stays unverified with a reason", (await run("contract")).reason === "state_read_required");
  check("a state read from another network is refused", (await run("contract", { state_read: { network: "eip155:10", block: 5, admitted: true, supports_proof: true, code_hash: "0xc0de" } })).reason === "state_read_wrong_network");
  check("absent state-proof support stays unverified", (await run("delegated", { state_read: { network: NET, block: 5, admitted: true, supports_proof: false } })).reason === "state_proof_unsupported");
  check("a counterfactual account stays unverified", (await run("counterfactual")).reason === "counterfactual_unsupported");
  check("a failed signature stays unverified", (await run("eoa", { signature_ok: false })).reason === "signature_invalid");
  const okc = await run("contract", { state_read: { network: NET, block: 19_000_000, admitted: true, supports_proof: true, code_hash: "0xc0de" } });
  check("an admitted exact-chain state read verifies a contract account", okc.verified, okc);
  const ps = await store.proofStatus("usr_a", pa, okc.proof_id, { code_hash: "0xbeef" });
  check("a changed contract implementation invalidates the proof", !ps.valid && ps.reason === "implementation_changed", ps);
}

/* ---------- withdrawal and relink invalidate pending challenges ---------- */
{
  const { store, pa, pa2 } = await fresh();
  await store.applyChange("usr_a", pa, watch(A1), { expected_version: 0 });
  await store.applyChange("usr_a", pa2, watch(A1), { expected_version: 0 });
  const mk = async (p) => (await store.issueChallenge("usr_a", p, { network: NET, address: A1, purpose: "monitor", kind: "eoa" })).challenge;
  const c1 = await mk(pa), c2 = await mk(pa2);
  await store.applyChange("usr_a", pa, { op: "remove", account_id: ACC1, effective_at: 30, known_at: 30 }, { expected_version: 1 });
  const comp = (p, c) => store.completeProof("usr_a", p, c.challenge_id, { tenant_id: "usr_a", book_id: p, account_id: ACC1, network: NET, purpose: "monitor", kind: "eoa", generation: 1, signature_ok: true });
  const r1 = await comp(pa, c1);
  check("a withdrawal invalidates the pending challenge", !r1.ok && r1.reason === "invalidated:remove", r1);
  const r2 = await comp(pa2, c2);
  check("an independent book's challenge for the same account stays intact", r2.verified, r2);
  await store.applyChange("usr_a", pa2, { op: "join", account_id: ACC2, source: "watched", effective_at: 40, known_at: 40 }, { expected_version: 1 });
  const c3 = (await store.issueChallenge("usr_a", pa2, { network: NET, address: A2, purpose: "monitor", kind: "eoa" })).challenge;
  await store.applyChange("usr_a", pa2, { op: "relink", account_id: ACC2, source: "watched", effective_at: 41, known_at: 41 }, { expected_version: 2 });
  const r3 = await store.completeProof("usr_a", pa2, c3.challenge_id, { tenant_id: "usr_a", book_id: pa2, account_id: ACC2, network: NET, purpose: "monitor", kind: "eoa", generation: 1, signature_ok: true });
  check("a relink invalidates the pending challenge", r3.reason === "invalidated:relink", r3);
}

/* ---------- removal log and restore ---------- */
{
  const { db, store, ports, pa } = await fresh();
  await store.applyChange("usr_a", pa, watch(A1), { expected_version: 0 });
  await store.applyChange("usr_a", pa, watch(A2, { effective_at: 11, known_at: 11 }), { expected_version: 1 });
  // Backup taken here (version 2).
  const backup = db.db.prepare(`SELECT * FROM portfolio_membership_events WHERE portfolio_id = ? ORDER BY seq`).all(pa);
  const portfolioRow = db.db.prepare(`SELECT * FROM portfolios WHERE id = ?`).get(pa);
  await store.applyChange("usr_a", pa, { op: "remove", account_id: ACC1, effective_at: 30, known_at: 30 }, { expected_version: 2 });
  check("the removal is written to the outside log", (await store.removalLog("usr_a", pa)).length === 1);
  // Lose the book, then restore it from the backup.
  await ports.deletePortfolio("usr_a", pa);
  check("the removal log survives the book's deletion", count(db, "portfolio_membership_removals", `portfolio_id='${pa}'`) === 1 && count(db, "portfolio_membership_events", `portfolio_id='${pa}'`) === 0);
  db.db.prepare(`INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(portfolioRow.id, portfolioRow.user_id, portfolioRow.name, portfolioRow.base_currency, portfolioRow.created_at, portfolioRow.updated_at);
  const ins = db.db.prepare(`INSERT INTO portfolio_membership_events (portfolio_id, seq, op, account_id, source, purpose, role, flags_json, proof_json, effective_at, known_at, actor_ref, reverts, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of backup) ins.run(r.portfolio_id, r.seq, r.op, r.account_id, r.source, r.purpose, r.role, r.flags_json, r.proof_json, r.effective_at, r.known_at, r.actor_ref, r.reverts, r.recorded_at);
  const restored = (await store.loadBook("usr_a", pa)).book;
  check("the restored book brought the removed link back", membersAt(restored, Infinity).some((m) => m.account_id === ACC1));
  const rec = await store.reconcileAfterRestore("usr_a", pa);
  const after = (await store.loadBook("usr_a", pa)).book;
  check("reconcileAfterRestore re-applies the logged removal", rec.ok && rec.applied === 1 && !membersAt(after, Infinity).some((m) => m.account_id === ACC1), rec);
  check("reconciling does not log the same removal twice", (await store.removalLog("usr_a", pa)).length === 1);
  const again = await store.reconcileAfterRestore("usr_a", pa);
  check("reconciling again is a no-op", again.ok && again.applied === 0 && again.version === after.version);
  check("another tenant cannot read or reconcile the log", (await store.removalLog("usr_b", pa)).length === 0 && (await store.reconcileAfterRestore("usr_b", pa)).http === 404);
  db.db.exec("DELETE FROM users WHERE id = 'usr_a'");
  check("deleting the user deletes the removal log, challenges and proofs",
    count(db, "portfolio_membership_removals") === 0 && count(db, "wallet_proof_challenges") === 0 && count(db, "wallet_proofs") === 0);
}

/* ---------- secret material ---------- */
{
  const { db, store, pa } = await fresh();
  const words = "abandon ability able about above absent absorb abstract absurd abuse access accident";
  check("a change carrying a private key field is refused", (await store.applyChange("usr_a", pa, { ...watch(A1), private_key: "0x" + "1".repeat(64) }, { expected_version: 0 })).error === "secret_material_refused");
  check("a change carrying a seed phrase is refused", (await store.applyChange("usr_a", pa, { ...watch(A1), label: words }, { expected_version: 0 })).error === "secret_material_refused");
  check("a challenge request carrying a mnemonic field is refused", (await store.issueChallenge("usr_a", pa, { network: NET, address: A1, purpose: "monitor", kind: "eoa", mnemonic: "x" })).error === "secret_material_refused");
  check("a completion carrying a nested seed is refused", (await store.completeProof("usr_a", pa, "pc_x", { wallet: { seedPhrase: "x" } })).error === "secret_material_refused");
  check("nothing was written", count(db, "portfolio_membership_events") === 0 && count(db, "wallet_proof_challenges") === 0);
  check("ordinary fields and hashes are not mistaken for secrets", !carriesSecretMaterial({ code_hash: "0x" + "ab".repeat(32), label: "cold wallet two", account_id: ACC1 }));
}

/* ---------- migration on a populated database ---------- */
{
  const files = loadDir(MIGRATIONS);
  check("the membership schema is in migrations/ as " + MIGRATION_NAME, files.some((f) => f.name === MIGRATION_NAME));
  const r = checkPopulatedUpgrade(files);
  const mine = r.steps.find((s) => s.name === MIGRATION_NAME);
  check("populated upgrade: 0056 applies after main's earlier migrations with no lost row or changed probe", mine?.ok && !r.errors.length, { mine, errors: r.errors });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
