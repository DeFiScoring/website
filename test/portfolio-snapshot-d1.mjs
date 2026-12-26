// Overlapping work on one sealed snapshot, on workerd's own D1 (#847, #230):
// several callers seal, correct and record at once, stop half way and resume.
// Whatever the order, each snapshot version has at most one stored run, every
// run has all its legs, and the newest figures are those of the newest version.
// test/portfolio-qualification.mjs forces the known bad orders one by one.
//
// Synthetic holdings only; nothing leaves the machine. Run: node test/portfolio-snapshot-d1.mjs
import { localD1, checker, seeded, uneven } from "./lib/local-d1.mjs";
import { D1MembershipStore } from "../worker/lib/membership-store-d1.js";
import { D1PortfolioViewStore } from "../worker/lib/portfolio-view-store-d1.js";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { recordViewRun, sealAndRecord } from "../worker/lib/portfolio-view-run.js";

const { check, done } = checker(), { db: raw, close } = await localD1("portfolio-snapshot-d1"), rnd = seeded(847), db = uneven(raw, seeded(7));
const run = (sql, ...v) => db.prepare(sql).bind(...v).run(), all = async (sql, ...v) => (await db.prepare(sql).bind(...v).all()).results;
const ASSET = "ast_" + "s".repeat(26), PF = (n) => "prt_" + String(n).padStart(26, "0");
const graph = async () => ({ registry_version: "reg-" + rnd(3), graph: {} });
await run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u', '0x1111111111111111111111111111111111111111', 1, 1)");
await run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u', 'plus', 'active', 1, 1)");
await run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('u', '0x1111111111111111111111111111111111111111', '', '', 1, 1)");

const ROUNDS = 40, bad = [], tally = { corrected: 0, replaced: 0, repeated: 0 };
for (let n = 0; n < ROUNDS; n++) {
  let clock = Date.now() + n * 6e4; const tick = () => (clock += 1), pf = PF(n), account = "eip155:1:0x1111111111111111111111111111111111111111";
  await run("INSERT INTO portfolios (id, user_id, name, created_at, updated_at) VALUES (?, 'u', 'Main', 1, 1)", pf);
  const members = new D1MembershipStore(db, { clock: tick });
  const joined = await members.applyChange("u", pf, { op: "join", chain: 1, address: account.split(":")[2], source: "linked", effective_at: tick(), known_at: clock, actor: "u" }, { expected_version: 0 });
  const cutoff = tick(), made = await new D1PortfolioViewStore(db, members, { clock: tick }).requestView("u", pf, { cutoff });
  if (!joined.ok || !made.ok) throw new Error(JSON.stringify([joined, made]));
  const job = made.job_id, at = cutoff;
  const reads = (q) => [{ kind: "wallet", key: account, outcome: "ok", observed_at: at, chain: "eip155:1", rows: [{ asset_id: ASSET, quantity: q }], input_hash: "w" + q }];
  const o = { graph, clock: tick }, seal = (q, more = {}) => sealAndRecord(db, job, reads(q), { ...o, ...more });
  const first = await seal("1", rnd(2) ? {} : { graph: async () => null });
  const one = first.sealed.view_hash;
  // A file holding arrives after the cutoff: a run recorded later would not see what an earlier one saw.
  const acts = [() => seal("2", { correction: true }), () => recordViewRun(db, job, { ...o, view_hash: one }), () => recordViewRun(db, job, o), () => seal("1"), () => seal("3", { correction: true, graph: async () => null })];
  db.on = true;
  const out = await Promise.all(Array.from({ length: 4 + rnd(3) }, () => acts[rnd(acts.length)]()));
  db.on = false;
  const last = await recordViewRun(db, job, o);   // a caller that stopped half way is resumed

  const views = await all("SELECT seq, view_hash FROM portfolio_views WHERE job_id = ? ORDER BY seq", job);
  const runs = await all("SELECT r.id, r.price_snapshot_id AS h, (SELECT COUNT(*) FROM portfolio_exposures e WHERE e.run_id = r.id) AS legs FROM portfolio_lookthrough_runs r WHERE r.portfolio_id = ?", pf);
  const newest = await new D1PortfolioStore(db, { clock: tick }).latestLookthroughRun("u", pf);
  if (views.length > 1) tally.corrected++;
  tally.replaced += out.filter((r) => r.error === "view_superseded").length; tally.repeated += out.filter((r) => r.already_stored).length;
  if (!last.ok || newest.run?.price_snapshot_id !== views.at(-1).view_hash && newest.result?.inputs?.price_snapshot_id !== views.at(-1).view_hash
    || new Set(runs.map((r) => r.h)).size !== runs.length || !runs.every((r) => r.legs === 1 && views.some((v) => v.view_hash === r.h)))
    bad.push({ n, last, views, runs, newest: newest.result?.inputs });
}
check(`${ROUNDS} rounds of overlapping seals, corrections and recordings: one run per version, whole, and the newest version last`, !bad.length, bad.slice(0, 2));
check(`the rounds reached the cases that matter: ${JSON.stringify(tally)}`, Object.values(tally).every((n) => n > 0), tally);
await close();
process.exit(done());
