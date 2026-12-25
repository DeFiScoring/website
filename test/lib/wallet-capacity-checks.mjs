// Plan capacity over portfolio membership (#1024): the account tables are the
// count, a book can never raise it, and a downgrade pauses without deleting.
// Real migrations and the real GET /api/quota; invented users and addresses.
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { D1PortfolioStore } from "../../worker/lib/portfolio-store-d1.js";
import { D1MembershipStore } from "../../worker/lib/membership-store-d1.js";
import { D1SharedObservationStore } from "../../worker/lib/shared-observation-store-d1.js";
import { handleQuota } from "../../worker/handlers/quota.js";
import { createSession, signSessionToken } from "../../worker/lib/auth.js";
import { TIERS } from "../../worker/lib/tiers.js";

const KEY = "test-session-key";
const W = (n) => "0x" + n.toString(16).padStart(40, "0");

export async function walletCapacityChecks(check) {
  let now = 1_780_000_000_000;
  const world = async (tier, { linked = 0, watched = 0 } = {}) => {
    const db = new D1(fileURLToPath(new URL("../../migrations", import.meta.url)));
    const run = (q, ...a) => db.db.prepare(q).run(...a);
    for (const u of ["usr_a", "usr_b"]) run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, W(u === "usr_a" ? 1 : 900));
    const plan = (t) => run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('usr_a', ?, 'active', 1, 1) ON CONFLICT(user_id) DO UPDATE SET tier = excluded.tier", t);
    const link = (n, u = "usr_a") => run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES (?, ?, '', '', ?, 1)", u, W(n), n);
    const watchWallet = (n, u = "usr_a") => run("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, ?, ?, ?)", u + n, u, W(n), n);
    plan(tier);
    for (let i = 1; i <= linked; i++) link(i);
    for (let i = 101; i <= 100 + watched; i++) watchWallet(i);
    const clock = () => ++now;
    const ports = new D1PortfolioStore(db, { clock }), store = new D1MembershipStore(db, { clock });
    const book = async (name) => (await ports.createPortfolio("usr_a", { name })).portfolio.portfolio_id;
    const version = async (p) => (await store.loadBook("usr_a", p)).book.version;
    const put = async (p, n, source = "linked", extra = {}) => store.applyChange("usr_a", p,
      { op: "join", chain: 1, address: W(n), source, effective_at: now, known_at: now, actor: "usr_a", ...extra }, { expected_version: await version(p) });
    const monitored = async (p) => (await store.members("usr_a", p)).members.filter((m) => m.flags.monitor).map((m) => parseInt(m.account_id.split(":")[2], 16)).sort((a, b) => a - b);
    const quota = async () => {
      const s = await createSession({ HEALTH_DB: db, SESSION_HMAC_KEY: KEY }, { userId: "usr_a", walletAddress: null, request: new Request("https://defiscoring.test/") });
      return (await (await handleQuota(new Request("https://defiscoring.test/api/quota", { headers: { cookie: "ds_session=" + signSessionToken(s.id, KEY) } }), { HEALTH_DB: db, SESSION_HMAC_KEY: KEY })).json()).quotas;
    };
    return { db, store, book, version, put, monitored, quota, plan, link, watchWallet, run, clock };
  };
  const refusedAs = (r, error, http, key) => r.ok === false && r.error === error && r.http === http && (!key || r.quota_key === key);

  /* ---------- joins ---------- */
  {
    const w = await world("free", { linked: 1, watched: 5 });
    const p = await w.book("One"), q = await w.book("Two");
    check("capacity: a Free account's one linked wallet joins", (await w.put(p, 1)).ok);
    const over = await w.put(p, 2), overWatched = await w.put(p, 150, "watched");
    check("capacity: a second linked member is refused with the key, count and limit", refusedAs(over, "limit_reached", 402, "wallets.linked") && over.used === 1 && over.limit === TIERS.free.limits["wallets.linked"], over);
    check("capacity: a sixth watched member is refused on its own key", refusedAs(overWatched, "limit_reached", 402, "watchlist.size") && overWatched.used === 5, overWatched);
    check("capacity: nothing was written by either refusal", await w.version(p) === 1);
    check("capacity: the same wallet in a second book, or on a second chain, is not counted again",
      (await w.put(q, 1)).ok && (await w.put(p, 1, "linked", { chain: 8453 })).ok);
    const quota = await w.quota();
    check("capacity: GET /api/quota shows the count the refusals used", quota["wallets.linked"].used === over.used && quota["wallets.linked"].limit === over.limit && quota["watchlist.size"].used === overWatched.used, quota);
    check("capacity: an imported account is not a wallet the plan counts", (await w.put(p, 777, "imported")).ok);
    const relink = await w.store.applyChange("usr_a", p, { op: "relink", chain: 1, address: W(777), source: "linked", effective_at: now, known_at: now }, { expected_version: await w.version(p) });
    check("capacity: an imported member cannot be turned into a linked one past the limit", refusedAs(relink, "limit_reached", 402, "wallets.linked"), relink);
  }
  {
    const w = await world("pro", { linked: 1, watched: 1 });
    const p = await w.book("One");
    w.link(50, "usr_b");
    const r = await w.put(p, 2), theirs = await w.put(p, 50), cross = await w.put(p, 101, "linked");
    check("capacity: with room left, a wallet that is not on the account must be added there first", refusedAs(r, "wallet_not_on_account", 409) && r.source === "linked", r);
    check("capacity: another account's wallet gets the same answer, so nothing is revealed", JSON.stringify(theirs) === JSON.stringify(r), theirs);
    check("capacity: a watched wallet cannot join as linked", refusedAs(cross, "wallet_not_on_account", 409), cross);
    await w.put(p, 1);
    await w.store.applyChange("usr_a", p, { op: "remove", chain: 1, address: W(1), effective_at: now, known_at: now }, { expected_version: 1 });
    w.run("DELETE FROM wallet_connections WHERE user_id = 'usr_a'");
    const undo = await w.store.revertChange("usr_a", p, 2, { expected_version: 2, effective_at: now, known_at: now });
    check("capacity: undoing a removal cannot bring back a wallet that left the account", refusedAs(undo, "wallet_not_on_account", 409) && await w.version(p) === 2, undo);
  }

  {
    const w = await world("enterprise", { linked: 12 });
    const p = await w.book("One");
    await w.put(p, 12); await w.put(p, 777, "imported");
    const kept = await w.store.applyPlanCapacity("usr_a");
    check("capacity: an Enterprise account keeps its own limit, not Free's", kept.ok && kept.linked.active.length === 12 && kept.paused.length === 0, kept);
    w.plan("free");
    const cut = await w.store.applyPlanCapacity("usr_a", { selection: [W(1)] });
    check("capacity: a downgrade leaves imported accounts alone", cut.ok && cut.paused.length === 1 && (await w.monitored(p)).join() === "777", cut);
  }

  /* ---------- ten to three, and back ---------- */
  {
    const w = await world("plus", { linked: 10, watched: 52 });
    const p = await w.book("One"), q = await w.book("Two");
    for (let i = 1; i <= 10; i++) await w.put(p, i);
    for (const i of [2, 9]) await w.put(q, i);
    for (const i of [101, 151, 152]) await w.put(q, i, "watched");
    await w.put(q, 3, "linked", { flags: { monitor: false } });              // paused by the user
    const obs = new D1SharedObservationStore(w.db, w.store, { clock: w.clock });
    const before = await obs.syncBook("usr_a", p);
    w.plan("pro");
    const v = [await w.version(p), await w.version(q)];
    const ask = await w.store.applyPlanCapacity("usr_a");
    const wrong = await w.store.applyPlanCapacity("usr_a", { selection: [W(1), W(2)] }), foreign = await w.store.applyPlanCapacity("usr_a", { selection: [W(1), W(2), W(900)] });
    check("capacity: a ten-to-three downgrade asks which wallets to keep", refusedAs(ask, "selection_required", 409) && ask.keep === 3 && ask.have === 10, ask);
    check("capacity: a selection of the wrong size, or naming another wallet, is refused", refusedAs(wrong, "invalid_selection", 400) && refusedAs(foreign, "invalid_selection", 400), { wrong, foreign });
    check("capacity: no book changed while the selection was missing or wrong", await w.version(p) === v[0] && await w.version(q) === v[1]);
    const early = await w.store.applyChange("usr_a", q, { op: "join", chain: 1, address: W(4), source: "linked", effective_at: now, known_at: now }, { expected_version: v[1] });
    check("capacity: while the account is over its limit no further member can be monitored", refusedAs(early, "limit_reached", 402, "wallets.linked"), early);

    const selection = [W(1), W(2), W(3)];
    const done = await w.store.applyPlanCapacity("usr_a", { selection: [W(1).toUpperCase().replace("0X", "0x"), W(2), W(3)] });
    check("capacity: every book keeps the chosen wallets monitored and pauses the rest",
      done.ok && (await w.monitored(p)).join() === "1,2,3" && (await w.monitored(q)).join() === "2,101", { done, p: await w.monitored(p), q: await w.monitored(q) });
    check("capacity: watched wallets past the limit are paused separately, oldest kept", done.watched.active.length === 50 && done.watched.paused_history_kept.join() === [W(151), W(152)].join(), done.watched);
    const members = (await w.store.members("usr_a", p)).members, events = (await w.store.loadBook("usr_a", p)).book.events;
    check("capacity: nothing is deleted: all ten members and every earlier event remain", members.length === 10 && events.length === v[0] + 7 && events.slice(0, v[0]).every((e) => e.op === "join" && e.flags.monitor) && done.deleted.length === 0, events.length);
    const after = await obs.syncBook("usr_a", p);
    check("capacity: paused members stop their scheduled reads", before.subscribed === 10 && after.subscribed === 3 && after.unsubscribed === 7, { before, after });
    const again = await w.store.applyPlanCapacity("usr_a", { selection });
    check("capacity: repeating it writes nothing", again.ok && again.paused.length === 0 && again.resumed.length === 0 && await w.version(p) === v[0] + 7, again);
    const undo = await w.store.revertChange("usr_a", p, v[0] + 1, { expected_version: v[0] + 7, effective_at: now, known_at: now });
    check("capacity: a plan pause cannot be undone while over the limit", refusedAs(undo, "limit_reached", 402), undo);

    w.plan("plus");
    const up = await w.store.applyPlanCapacity("usr_a");
    check("capacity: upgrading resumes what the plan paused, and leaves what the user paused",
      up.ok && up.paused.length === 0 && (await w.monitored(p)).length === 10 && (await w.monitored(q)).join() === "2,9,101,151,152", { up, q: await w.monitored(q) });

    w.run("DELETE FROM wallet_connections WHERE user_id = 'usr_a' AND wallet_address = ?", W(5));
    const gone = await w.store.applyPlanCapacity("usr_a");
    check("capacity: a wallet unlinked from the account stops being monitored and keeps its place", gone.paused.length === 1 && !(await w.monitored(p)).includes(5) && (await w.store.members("usr_a", p)).members.length === 10, gone);

    w.run("UPDATE subscriptions SET status = 'canceled' WHERE user_id = 'usr_a'");
    const cancelled = await w.store.applyPlanCapacity("usr_a", { selection: [W(2)] });
    check("capacity: a cancelled plan falls to the Free limits", cancelled.ok && (await w.monitored(p)).join() === "2" && cancelled.watched.active.length === 5, cancelled.linked);
  }

  /* ---------- after a selection: the kept wallet elsewhere, and the owner's own edits ---------- */
  {
    const w = await world("plus", { linked: 3 });
    const p = await w.book("One"), q = await w.book("Two");
    for (const i of [1, 2, 3]) await w.put(p, i);
    w.plan("free");
    check("capacity: before a choice is made, a monitored wallet cannot spread to another book", refusedAs(await w.put(q, 1), "limit_reached", 402));
    await w.store.applyPlanCapacity("usr_a", { selection: [W(1)] });
    const kept = await w.put(q, 1), base = await w.put(p, 1, "linked", { chain: 8453 }), paused = await w.put(q, 2);
    check("capacity: the wallet kept after a downgrade joins another book and another chain", kept.ok && base.ok, { kept, base });
    check("capacity: a paused one still cannot be monitored in another book", refusedAs(paused, "limit_reached", 402, "wallets.linked") && (await w.monitored(q)).join() === "1", paused);
    // The owner leaves wallet 2 out of the totals and says nothing about monitoring; wallet 3 they switch off themselves.
    const edit = async (n, flags) => w.store.applyChange("usr_a", p, { op: "correct", chain: 1, address: W(n), source: "linked", flags, effective_at: now, known_at: now, actor: "usr_a" }, { expected_version: await w.version(p) });
    const e2 = await edit(2, { include: false, monitor: false }), e3 = await edit(3, { include: true, monitor: false });
    w.plan("plus");
    const up = await w.store.applyPlanCapacity("usr_a");
    const now2 = (await w.store.loadBook("usr_a", p)).book.events.filter((e) => e.account_id.endsWith(W(2).slice(2))).pop();
    check("capacity: an upgrade resumes a plan pause the owner's other edit passed over, and keeps that edit",
      e2.ok && up.resumed.length === 1 && now2.flags.monitor === true && now2.flags.include === false, { up, now2 });
    check("capacity: a wallet the owner switched off stays off", e3.ok && !(await w.monitored(p)).includes(3), await w.monitored(p));
  }
  {
    const w = await world("free", { linked: 3 });   // over the plan before any portfolio exists
    const p = await w.book("One");
    const first = await w.put(p, 2), second = await w.put(p, 3);
    check("capacity: over the plan with nothing monitored yet, one wallet can join and the next cannot", first.ok && refusedAs(second, "limit_reached", 402), { first, second });
  }
}
