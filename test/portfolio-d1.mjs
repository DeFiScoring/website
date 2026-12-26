// Requests that really overlap, on workerd's own D1 (#1024, #847, #848): edits
// to one portfolio, plan changes, the owner's choice of wallets and alert rules,
// all running at once through the real routes and stores.
//
// The order is whatever the runtime gives, so each round checks what must hold
// at the end whatever the order was: the wallets that are read are exactly the
// monitored members the plan allows, and they are in the alert lane exactly
// when the portfolio has an active rule. test/portfolio-v1.mjs forces the
// known bad orders one by one on the node:sqlite shim.
//
// Synthetic accounts only; nothing leaves the machine. Run: node test/portfolio-d1.mjs
import { localD1, checker, seeded, uneven } from "./lib/local-d1.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { D1MembershipStore } from "../worker/lib/membership-store-d1.js";
import { syncPlanMembership, syncAlertLanes } from "../worker/lib/plan-membership-sync.js";
import { signSessionToken } from "../worker/lib/auth.js";

const { check, done } = checker(), { db: raw, close } = await localD1("portfolio-d1"), rnd = seeded(1024), db = uneven(raw, seeded(7));
db.on = true;
// Each round is another account. It is set up and checked on the plain database; only what overlaps is uneven.
const KEY = "test-session-key", env = (d) => ({ HEALTH_DB: d, SESSION_HMAC_KEY: KEY, PORTFOLIO_API_ENABLED: "true" }), ENV = env(db);
const run = (sql, ...v) => raw.prepare(sql).bind(...v).run(), all = async (sql, ...v) => (await raw.prepare(sql).bind(...v).all()).results;
const errors = console.error; let faults = 0; console.error = (...a) => { if (/index sync failed|plan sync failed|lane sync failed/.test(a[0])) faults++; };

const ROUNDS = 24, tally = { conflicts: 0, held: 0, alert: 0, removed: 0 }, bad = [];
async function play(round, pick) {
  const u = `usr_${round}`, W = (k) => "0x" + (round * 16 + k + 1).toString(16).padStart(40, "0");
  const call = async (method, path, body, v, on = ENV) => {
    const r = await handleV1(new Request("https://defiscoring.test/api/v1" + path, { method, body: body && JSON.stringify(body), headers: { cookie: "ds_session=" + signSessionToken("ses_" + u, KEY), ...(v === undefined ? {} : { "if-match": `"${v}"` }) } }), on, {});
    const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null };
  };
  await run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, W(0));
  await run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u, u, W(0), Date.now(), Date.now() + 864e5, Date.now());
  await run("INSERT INTO subscriptions (user_id, tier, status, stripe_customer_id, created_at, updated_at) VALUES (?, 'plus', 'active', ?, 1, 1)", u, "cus_" + u);
  for (const k of [0, 1, 2]) await run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES (?, ?, '', '', ?, 1)", u, W(k), k + 1);
  await run("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, ?, ?, 1)", "w" + u, u, W(3));
  const pf = (await call("POST", "/portfolios", { name: "Main" }, undefined, env(raw))).body.portfolio.portfolio_id;
  const member = (op, k, v, on) => call("POST", `/portfolios/${pf}/members`, { op, chain: 1, address: W(k), ...(op === "join" ? { source: k === 3 ? "watched" : "linked" } : {}) }, v, on);
  let v = 0; for (const k of [0, 1, 2]) v = (await member("join", k, v, env(raw))).body.version;
  if (pick.rule) { await run("INSERT INTO subject_alert_rules (id, user_id, target_type, target_id, metric, comparator, trigger_level, clear_level, status, version, created_at, updated_at) VALUES (?, ?, 'portfolio', ?, 'm', 'above', 2, 1, 'active', 1, 1, 1)", "sar_" + u, u, pf); await syncAlertLanes(env(raw), u); }

  // What may happen at once: two edits from one version, a plan change, a choice, a rule change, a repeat of the sync.
  const tier = async (t) => { await db.prepare("UPDATE subscriptions SET tier = ? WHERE user_id = ?").bind(t, u).run(); await syncPlanMembership(ENV, u); };
  const acts = [() => member("remove", 1, v), () => member("join", 3, v), () => member("remove", 2, v), () => tier("free"), () => tier("plus"), () => call("POST", "/portfolio-capacity", { selection: [W(0)] }),
    async () => { await db.prepare("DELETE FROM subject_alert_rules WHERE user_id = ?").bind(u).run(); await syncAlertLanes(ENV, u); }, () => syncPlanMembership(ENV, u)];
  const out = await Promise.all(pick.acts.map((i) => acts[i]()));
  tally.conflicts += out.filter((r) => r?.status === 409).length;

  // The state every order must end in, worked out from the stored membership and plan alone.
  const store = new D1MembershipStore(raw), now = await store.members(u, pf), plan = (await all("SELECT tier FROM subscriptions WHERE user_id = ?", u))[0].tier;
  const cap = await store.applyPlanCapacity(u, {}), over = cap.error === "selection_required", fresh = (await store.members(u, pf)).members;
  const want = fresh.filter((m) => m.flags.monitor !== false && m.source !== "imported" && !(over && m.source === "linked")).map((m) => m.account_id).sort();
  const subs = await all("SELECT s.account_id, s.alerting, s.membership_version, j.lane, j.active FROM shared_observation_subscriptions s JOIN shared_observation_jobs j ON j.job_id = s.job_id WHERE s.portfolio_id = ? ORDER BY s.account_id", pf);
  const alerting = (await all("SELECT 1 AS x FROM subject_alert_rules WHERE user_id = ? AND status = 'active'", u)).length > 0;
  if (over) tally.held++; if (alerting && subs.length) tally.alert++; if (now.members.length < 3) tally.removed++;
  if (JSON.stringify(subs.map((s) => s.account_id)) !== JSON.stringify(want) || !subs.every((s) => s.active === 1 && !!s.alerting === alerting && s.lane === (alerting ? "risk_alert" : "background")))
    bad.push({ round, plan, over, alerting, want, subs, acts: pick.acts });
}
// Eight accounts at a time; what each does is fixed by the seed, only the timing varies.
const plans = Array.from({ length: ROUNDS }, (_, round) => [round, { rule: rnd(2) === 1, acts: Array.from({ length: 3 + rnd(3) }, () => rnd(8)) }]);
await Promise.all(Array.from({ length: 8 }, async () => { for (let p; (p = plans.shift());) await play(...p); }));
const orphan = await all("SELECT j.address FROM shared_observation_jobs j WHERE j.active = 1 AND NOT EXISTS (SELECT 1 FROM shared_observation_subscriptions s WHERE s.job_id = j.job_id)");
console.error = errors;
check(`${ROUNDS} rounds of overlapping edits, plan changes, choices and rule changes end with exactly the allowed wallets read, in the right lane`, !bad.length, bad.slice(0, 2));
check(`no request failed inside the index (${faults} failures), and no wallet is read for nobody`, faults === 0 && !orphan.length, orphan);
check(`the rounds reached the cases that matter: ${JSON.stringify(tally)}`, Object.values(tally).every((n) => n > 0), tally);
await close();
process.exit(done());
