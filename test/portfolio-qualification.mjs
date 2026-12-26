// End-to-end qualification of the portfolio workflow through the real routes
// and migrations (#843, #847, #230, #231, #233, #1024):
//
//   wallets → membership → snapshot → sealed observations → stored look-through
//   run → exposure and concentration → scenario → correction → history →
//   plan change → revoked access → export and deletion
//   and on the same stored snapshot: cash flow → loans → Pro report → saved report
//
// The join is worker/lib/portfolio-view-run.js. Expected amounts come from an
// oracle in exact fractions that shares no code with the engines. Every user,
// address, block and price is invented. No network, no chain read.
//
// Standalone: node --import ./test/lib/net-guard.mjs test/portfolio-qualification.mjs
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { syncPlanMembership } from "../worker/lib/plan-membership-sync.js";
import { collectAccountExport } from "../worker/lib/account-export.js";
import { eraseAccountRiskData } from "../worker/lib/account-delete.js";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { lookThrough } from "../worker/lib/lookthrough.js";
import { availabilityFrom, dryRun, metricCatalogue, observe, validateRule } from "../worker/lib/alert-rules-v1.js";
import { portfolioCurrent, portfolioHistory, portfolioSeriesRecorded } from "../worker/lib/portfolio-alert-source.js";
import { D1MembershipStore } from "../worker/lib/membership-store-d1.js";
import { netPnl, reconcile } from "../worker/lib/flow-reconcile.js";
import { portfolioLoans } from "../worker/lib/loan-health.js";
import { reportInputFromPortfolio } from "../worker/lib/pro/portfolio-report.js";
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { recordViewRun, sealAndRecord, viewRows } from "../worker/lib/portfolio-view-run.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const KEY = "test-session-key", MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const MIG = fileURLToPath(new URL("../migrations", import.meta.url));
const ON = { PORTFOLIO_API_ENABLED: "true", PORTFOLIO_RISK_API_ENABLED: "true" };
const W = (h) => "0x" + h.repeat(40).slice(0, 40);
const acct = (h, chain = 1) => `eip155:${chain}:${W(h)}`;
const ast = (c) => "ast_" + c.repeat(26);
const STB = ast("1"), WST = ast("2"), GOV = ast("3"), DRK = ast("4");
let clock = Date.now() - (Date.now() % MIN);

/* ---------- exact fractions: [numerator, denominator] ---------- */
const Q = (s) => { const [i, f = ""] = String(s).split("."); return [BigInt(i + f), 10n ** BigInt(f.length)]; };
const add = (a, b) => [a[0] * b[1] + b[0] * a[1], a[1] * b[1]];
const mul = (a, b) => [a[0] * b[0], a[1] * b[1]];
const same = (a, b) => a[0] * b[1] === b[0] * a[1];
const sum = (xs) => xs.reduce(add, [0n, 1n]);

// WST wraps STB; the relationship was known a day ago.
const graph = async (cutoff) => ({ registry_version: "reg_1", graph: {
  [STB]: { class: "stablecoin", pegged: true, label: "Stable One" }, [GOV]: { class: "governance", pegged: false, label: "Gov" },
  [WST]: { relation: "wraps", label: "Wrapped One", to: [{ asset_id: STB, share: "1", as_of: new Date(cutoff - DAY).toISOString(), source: "registry", status: "observed" }] },
} });

function world({ tier = "pro", linked = ["a1", "a2"], watched = ["d1"] } = {}) {
  const db = new D1(MIG);
  const run = (q, ...v) => db.db.prepare(q).run(...v), all = (q, ...v) => db.db.prepare(q).all(...v);
  for (const [u, p] of [["usr_a", "a1"], ["usr_b", "b1"]]) {
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, W(p));
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u.slice(-1), u, W(p), clock - DAY, clock + 90 * DAY, clock);
    run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, ?, 'active', 1, 1)", u, tier);
  }
  linked.forEach((h, i) => run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_a', ?, '', '', ?, 1)", W(h), i + 1));
  watched.forEach((h, i) => run("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, 'usr_a', ?, ?)", "w" + h, W(h), i + 1));
  async function call(method, path, body, { sid = "ses_a", v, env = ON } = {}) {
    const res = await handleV1(new Request("https://defiscoring.test/api/v1" + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: "ds_session=" + signSessionToken(sid, KEY), ...(v === undefined ? {} : { "if-match": `"${v}"` }) } }),
    { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ...env }, { now: () => clock });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const create = async (o) => (await call("POST", "/portfolios", { name: "Main" }, o)).body.portfolio.portfolio_id;
  const join = async (id, h, source, v, extra = {}) => { const r = await call("POST", `/portfolios/${id}/members`, { op: "join", chain: 1, address: W(h), source, ...extra }, { v }); if (r.status !== 200) throw new Error(JSON.stringify(r.body)); return r.body.version; };
  // A holding confirmed from a file. holder null: the file names no wallet.
  const file = (pf, pid, asset, quantity, { holder = null, chain = "ethereum", at = clock } = {}) => {
    run("INSERT OR IGNORE INTO portfolio_sources (id, portfolio_id, type, ref, created_at) VALUES (?, ?, 'file', 'f', 1)", "src_" + pf.slice(4, 12), pf);
    run("INSERT OR IGNORE INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES (?, ?, ?, 'confirmed', '{}', 1)", "run_" + pf.slice(4, 12), pf, "src_" + pf.slice(4, 12));
    run("INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, holder_ref, chain, asset_id, raw_ref, quantity, read, provenance_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'x', ?, 'ok', '{}', ?)",
      pid, pf, "src_" + pf.slice(4, 12), "run_" + pf.slice(4, 12), holder ?? "src_" + pf.slice(4, 12), chain, asset, quantity, at);
  };
  const snap = async (pf) => { const r = await call("POST", `/portfolios/${pf}/snapshots`, {}); if (!r.body.ok) throw new Error(JSON.stringify(r.body)); return r.body.job; };
  const n = (t) => all(`SELECT COUNT(*) AS n FROM ${t}`)[0].n;
  const seal = (job, reads, o = {}) => sealAndRecord(db, job, reads, { graph, clock: () => clock, ...o });
  return { db, run, all, call, create, join, file, snap, seal, n };
}

const wallet = (key, at, rows, o = {}) => ({ kind: "wallet", key, outcome: "ok", observed_at: at, chain: key.split(":").slice(0, 2).join(":"), rows, input_hash: "w" + key.slice(-4), ...o });
const market = (asset, at, price, o = {}) => ({ kind: "market", key: asset, outcome: "ok", observed_at: at, rows: [{ price }], input_hash: "m" + price, ...o });
const token = (asset, at) => ({ kind: "token", key: asset, outcome: "ok", observed_at: at, rows: [{ decimals: 18 }], input_hash: "t" });
const totals = (r) => r.body.meta.coverage;

/* ---------- the whole journey ---------- */
{
  const w = world();
  const pf = await w.create();
  let v = await w.join(pf, "a1", "linked", 0); v = await w.join(pf, "a2", "linked", v); v = await w.join(pf, "d1", "watched", v, { chain: 8453 });
  const LT = `/portfolios/${pf}/lookthrough`, CC = `/portfolios/${pf}/concentration`;
  const before = await w.call("GET", LT);
  check("wallets nobody has read yet are unavailable, never an empty portfolio", before.status === 200 && before.body.status === "unavailable" && !JSON.stringify(before.body.data).includes("valued"), before.body);
  check("a portfolio with no wallet and no holding is empty", (await w.call("GET", `/portfolios/${await w.create()}/lookthrough`)).body.status === "empty");
  // The prices a snapshot asks for are those of recorded holdings.
  w.file(pf, "pos_g", GOV, "10"); w.file(pf, "pos_s", STB, "5", { holder: W("a1") }); w.file(pf, "pos_w", WST, "3", { holder: W("a1") });
  clock += MIN;
  const job = await w.snap(pf), at = Date.parse(job.cutoff);
  const reads = (stb = "0.998") => [wallet(acct("a1"), at - 9000, [{ asset_id: STB, quantity: "1000.5" }, { asset_id: WST, quantity: "200" }]),
    wallet(acct("a2"), at - 8000, [{ asset_id: STB, quantity: "300.25" }]), wallet(acct("d1", 8453), at - 7000, []),
    market(STB, at - 5000, stb), market(WST, at - 5000, "1.021"), market(GOV, at - 5000, "3.3"), ...[STB, WST, GOV].map((x) => token(x, at))];
  const s = await w.seal(job.job_id, reads());
  check("a complete snapshot is stored as a look-through run", s.ok && s.view_status === "complete" && s.already_stored === false && w.n("portfolio_lookthrough_runs") === 1, s);
  const lt = await w.call("GET", LT), cc = await w.call("GET", CC + "?by=underlying");
  const row = (r, k) => r.body.data.rows.find((x) => x.key === k)?.value;
  const inStb = sum([mul(Q("1000.5"), Q("0.998")), mul(Q("200"), Q("1.021")), mul(Q("300.25"), Q("0.998"))]), gov = mul(Q("10"), Q("3.3"));
  check("exposure across wallets, a wrapper and a file equals the exact sum", same(Q(totals(lt).valued), add(inStb, gov)) && same(Q(row(cc, STB)), inStb) && same(Q(row(cc, GOV)), gov), [totals(lt), cc.body.data.rows]);
  check("a file row for a wallet the snapshot read is not counted again", eq(s.covered, ["pos_s", "pos_w"]) && lt.body.data.legs.length === 4, [s.covered, lt.body.data.legs.length]);
  check("a wallet read as empty adds no row and leaves nothing unavailable", totals(lt).unavailable === 0 && totals(lt).unpriced === 0, totals(lt));
  check("the read names the snapshot, its version and the membership it came from", eq(lt.body.data.run.snapshot, { job_id: job.job_id, view_hash: s.view_hash, status: "complete", membership_version: v, superseded: false, as_of: job.cutoff })
    && lt.body.data.run.positions_changed_since === false && lt.body.data.inputs.price_snapshot_id === s.view_hash, lt.body.data.run);
  check("no wallet address leaves through a figure", !/0x[0-9a-f]{40}/.test(JSON.stringify([lt.body, cc.body])));

  const again = await Promise.all([w.seal(job.job_id, reads()), w.seal(job.job_id, reads()), recordViewRun(w.db, job.job_id, { graph })]);
  check("the same reads again, three at once, store nothing more", again.every((r) => r.ok && r.already_stored && r.run_id === s.run_id) && w.n("portfolio_lookthrough_runs") === 1 && w.n("portfolio_views") === 1, again);

  const peg = { template_id: "peg_loss", template_version: 1, subject: { type: "portfolio", id: pf }, parameters: { asset_id: STB } };
  const scn = await w.call("POST", "/scenarios/run", peg);
  check("a scenario runs on the stored figures, names the snapshot and is labelled a what-if", scn.status === 201 && scn.body.input_run.snapshot.view_hash === s.view_hash && scn.body.run.inputs.snapshot_ids[0] === s.view_hash && /not a (forecast|prediction)/i.test(scn.body.run.disclaimer ?? ""), scn.body);

  // A corrected price is a new version; the first figure stays readable.
  const silent = await w.seal(job.job_id, reads("0.9")), n1 = w.n("portfolio_lookthrough_runs");
  clock += MIN;
  const fix = await w.seal(job.job_id, reads("0.9"), { correction: true });
  const now = await w.call("GET", LT), old = await w.call("GET", `${LT}?run=${s.lookthrough_id}`);
  check("different evidence is refused unless it is a correction, and stores no run", silent.error === "already_sealed" && n1 === 1, silent);
  check("after a correction the newest run is served", now.body.data.lookthrough_id === fix.lookthrough_id && now.body.data.run.snapshot.view_hash === fix.view_hash && !same(Q(totals(now).valued), Q(totals(lt).valued)), now.body.data.run);
  check("the first run still opens as it was, and says it was replaced", eq(old.body.data.legs, lt.body.data.legs) && old.body.data.run.snapshot.superseded === true && old.body.data.run.snapshot.view_hash === s.view_hash, old.body.data.run);
  const rec = await new D1PortfolioStore(w.db).recomputeLookthroughRun("usr_a", s.run_id);
  check("the first run recomputes to the same figures from what is stored", rec.identical && rec.differing_legs === 0, rec);
  const redo = await recordViewRun(w.db, job.job_id, { graph, view_hash: s.view_hash });
  check("recording the first version again finds the run it made", redo.already_stored && redo.run_id === s.run_id, redo);

  // The portfolio moves on: the stored run says so and does not change.
  clock += MIN;
  await w.call("POST", `/portfolios/${pf}/members`, { op: "remove", chain: 1, address: W("a2") }, { v });
  const moved = await w.call("GET", LT);
  check("after a wallet leaves, the last run is marked as made before the change", moved.body.data.run.positions_changed_since === true && moved.body.status === "stale" && eq(moved.body.data.legs, now.body.data.legs), moved.body.data.run);
  const job2 = await w.snap(pf), at2 = Date.parse(job2.cutoff);
  const s2 = await w.seal(job2.job_id, reads().filter((r) => r.key !== acct("a2")).map((r) => ({ ...r, observed_at: at2 - 1 })));
  const next = await w.call("GET", LT), hist = await w.call("GET", `${LT}?as_of=${encodeURIComponent(job.cutoff)}`);
  check("the next snapshot covers the wallets that remain", s2.ok && same(Q(totals(next).valued), sum([mul(Q("1000.5"), Q("0.998")), mul(Q("200"), Q("1.021")), gov])) && next.body.data.run.positions_changed_since === false, [s2, totals(next)]);
  check("a read as of the first cutoff still answers from the first snapshot", hist.body.data.run.snapshot.job_id === job.job_id && hist.body.data.run.snapshot.membership_version === v, hist.body.data.run);

  for (const p of [LT, CC, `${LT}?run=${s.lookthrough_id}`]) check(`another account cannot read ${p.replace(pf, "{id}").replace(/lkt_.*/, "lkt")}`, (await w.call("GET", p, undefined, { sid: "ses_b" })).status === 404);
  check("another account cannot run a scenario on it", (await w.call("POST", "/scenarios/run", peg, { sid: "ses_b" })).status === 404);
  w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'");
  check("after a downgrade a new scenario needs a plan, and the stored figures stay readable", (await w.call("POST", "/scenarios/run", { ...peg, parameters: { asset_id: STB, deviation: "0.2" } })).status === 402 && (await w.call("GET", LT)).status === 200);
  check("with the routes off, the figures are the typed 404", (await w.call("GET", LT, undefined, { env: {} })).status === 404);
  const dump = await collectAccountExport(w.db, "usr_a");
  check("the account export holds the snapshots and the runs made from them", JSON.stringify(dump).includes(s.view_hash) && JSON.stringify(dump.portfolio_risk_runs).includes(s.lookthrough_id));
  w.run("DELETE FROM sessions WHERE id = 'ses_a'");
  check("a revoked session reads nothing", (await w.call("GET", LT)).status === 401);
  await eraseAccountRiskData(w.db, "usr_a");
  check("account deletion removes snapshots, runs and legs", ["portfolio_views", "portfolio_view_jobs", "portfolio_lookthrough_runs", "portfolio_exposures"].every((t) => w.n(t) === 0));
}

/* ---------- one snapshot, from wallets to cash flow, loans and the report ---------- */
{
  const w = world({ watched: [] }), env = { ...ON, REPORT_RECORDS_ENABLED: "true", REPORT_RETENTION_DAYS: "30" };
  const pf = await w.create(); let v = await w.join(pf, "a1", "linked", 0); v = await w.join(pf, "a2", "linked", v);
  const members = new D1MembershipStore(w.db);
  // One day: a snapshot, its run, and everything the report needs, all read back from what is stored.
  const day = async (held, stb, o = {}) => {
    const job = o.job ?? await w.snap(pf), at = Date.parse(job.cutoff), wallets = Object.entries(held);
    const s = await w.seal(job.job_id, [...wallets.map(([h, q]) => wallet(acct(h), at - 1000, [{ asset_id: STB, quantity: q }])), market(STB, at - 500, stb), token(STB, at)], { correction: !!o.correction });
    const view = JSON.parse(w.all("SELECT view_json FROM portfolio_views WHERE view_hash = ?", s.view_hash)[0].view_json);
    return { job, at, s, view, snapshot: JSON.parse(w.all("SELECT snapshot_json FROM portfolio_view_jobs WHERE job_id = ?", job.job_id)[0].snapshot_json) };
  };
  w.file(pf, "pos_s", STB, "0", { holder: W("a1") }); clock += MIN;
  const d1 = await day({ a1: "1000", a2: "300" }, "0.998");
  clock += DAY;
  const d2 = await day({ a1: "1150", a2: "340.5" }, "1.001");

  // Cash flow between the two cutoffs, on the snapshot's own wallets.
  const OUT = W("ee"), POOL = W("dd"), ev = (n, from, to, asset_id, amount, x = {}) => ({ chain: "eip155:1", tx_hash: "0x" + n.repeat(64), event_index: 0, kind: "transfer", from, to, asset_id, amount, ...x });
  const moves = [ev("1", OUT, W("a1"), STB, "250", { purpose: "deposit" }), ev("2", W("a1"), W("a2"), STB, "100"), ev("3", W("a2"), OUT, STB, "40", { purpose: "withdrawal" }),
    ev("4", OUT, W("a1"), GOV, "9"), ev("5", W("a2"), POOL, STB, "19.5", { kind: "swap_leg", route_id: "r1" }), ev("5", POOL, W("a2"), GOV, "6", { kind: "swap_leg", route_id: "r1", event_index: 1 }),
    ev("1", OUT, W("a1"), STB, "250", { purpose: "deposit" })];
  const walletsOf = (x) => x.snapshot.members.map((m) => m.account_id.split(":")[2]);
  const flow = reconcile({ members: walletsOf(d2), movements: moves, include_account_attribution: true });
  check("money between the portfolio's own wallets is internal; a delivery repeated counts once; a transfer with no stated purpose stays unresolved",
    eq(flow.contributions.map((x) => x.amount), ["250"]) && eq(flow.withdrawals.map((x) => x.amount), ["40"]) && eq(flow.internal.map((x) => x.amount), ["100"]) && flow.duplicates.length === 1 && flow.unresolved.length === 1 && flow.economic.length === 1, flow);
  const strangers = reconcile({ members: [W("a1")], movements: moves });
  check("with a wallet outside the membership the same transfer is no longer internal", strangers.internal.length === 0 && strangers.unresolved.some((x) => x.amount === "100"), strangers);
  const start = await w.call("GET", `/portfolios/${pf}/lookthrough?run=${d1.s.lookthrough_id}`), close = await w.call("GET", `/portfolios/${pf}/lookthrough?run=${d2.s.lookthrough_id}`);
  const pnl = netPnl({ start: totals(start).valued, close: totals(close).valued, contributions: ["250"], withdrawals: ["40"] });
  // 1490.5 × 1.001 − 1300 × 0.998 − 250 + 40 = −15.4095
  check("the change between two stored runs is adjusted for money in and out", pnl.ok && same(sum([Q(totals(close).valued), mul([-1n, 1n], Q(totals(start).valued)), Q("-250"), Q("40")]), Q("-15.4095")) && pnl.pnl === "-15.41", [pnl, totals(start).valued, totals(close).valued]);

  // Loans, per account; the report joins them to the holdings of the same snapshot.
  const loan = (h, collateral, debt) => [{ claim_id: h + "-c", side: "collateral", asset_id: GOV, value_usd: collateral, threshold: "0.8" }, { claim_id: h + "-d", side: "debt", asset_id: STB, value_usd: debt }]
    .map((p) => ({ ...p, account_id: acct(h), protocol: "lend-x", scope: "account", observed_at: d2.at - 1000 }));
  const positions = [...loan("a1", "5000", "1000"), ...loan("a2", "1249.9999", "1000")], health = portfolioLoans(positions);
  check("the wallet whose loan can be liquidated is named, and no pooled health factor hides it", health.breached.length === 1 && health.scopes[0].state === "breached" && health.scopes[0].account_id === acct("a2") && health.cross_scope_health_factor === "suppressed", health);
  const holdings = (d) => viewRows(d.view).rows.map((r) => ({ claim_id: r.position_id, account_id: `eip155:1:${r.holder_ref}`, asset: r.asset_id, quantity: r.quantity, value: r.value, observed_at: d.at - 1000, basis: { view_hash: d.view.view_hash } }));
  const input = async (d, o = {}) => reportInputFromPortfolio({ book: (await members.loadBook("usr_a", pf)).book, snapshot: d.snapshot, view: d.view, holdings: holdings(d),
    loans: { basis: { view_hash: d.view.view_hash }, positions }, flows: { basis: { view_hash: d.view.view_hash }, result: flow }, ...o });
  const made = await input(d2), rev = made.ok ? buildRevision(made.input) : made;
  const held = rev.revision?.positions.filter((p) => p.kind === "holding") ?? [];
  check("the Pro report is built from the stored snapshot, and its holdings add up to the stored run", rev.ok && verifyRevision(rev.revision).ok && rev.revision.sources.view_hash === d2.s.view_hash && rev.revision.sources.membership_version === v
    && same(sum(held.map((p) => Q(p.value))), Q(totals(close).valued)), [made.error, rev.error, held.map((p) => p.value)]);
  const lending = rev.revision?.lending.baseline ?? [];
  const breach = lending.filter((x) => x.breach), a2ref = held.find((p) => p.quantity === "340.5")?.account_id;
  check("the report agrees with the loan figures on which account is in breach", lending.length === 2 && breach.length === 1 && breach[0].account_id === a2ref, lending);
  check("the report's cash flow is the reconciled one, with the unexplained transfer shown", rev.revision?.flows.manifest_hash === flow.manifest_hash && rev.revision.flows.unresolved.length === 1 && !/0x[0-9a-f]{40}/.test(JSON.stringify(rev.revision)), rev.revision?.flows);
  check("figures of another snapshot cannot be mixed in", (await input(d2, { holdings: holdings(d1) })).error === "basis_mismatch" && (await input(d2, { flows: { basis: { view_hash: d1.view.view_hash }, result: flow } })).error === "basis_mismatch");

  // The saved report on the stored run.
  let key = 0;
  const report = (o = {}, x = {}) => w.call("POST", "/reports", { type: "lookthrough", subject: { type: "portfolio", id: pf }, request_key: `flow-report-${++key}`, ...o }, { env, ...x });
  const verify = (r) => w.call("POST", `/reports/${r.body.id}/verify`, {}, { env });
  const saved = await report(), first = await report({ as_of: d2.job.cutoff.slice(0, 10) });
  check("a saved report names the run and snapshot the portfolio page shows, for today and for the earlier date", saved.status === 201 && saved.body.inputs.run_id === d2.s.run_id && saved.body.inputs.price_snapshot_id === d2.s.view_hash
    && first.body.inputs.run_id === d1.s.run_id && (await verify(saved)).body.matches && (await verify(first)).body.matches, [saved.body, first.body]);
  clock += MIN;
  const fixed = await day({ a1: "1150", a2: "340.5" }, "1.002", { job: d2.job, correction: true }), after = await report();
  check("after a corrected price a new report uses the corrected run, and the earlier one still rebuilds as it was issued", after.body.inputs.run_id === fixed.s.run_id && after.body.content_hash !== saved.body.content_hash && (await verify(saved)).body.matches && (await verify(after)).body.matches, [after.body, fixed.s]);
  clock += MIN;
  await w.call("POST", `/portfolios/${pf}/members`, { op: "remove", chain: 1, address: W("a2") }, { v });
  check("once a wallet leaves, a Pro report on the old snapshot is refused until there is a new one", (await input(fixed)).error === "membership_changed");
  clock += MIN;
  const d3 = await day({ a1: "1150" }, "1.002");
  check("on the new snapshot, holdings, loans and cash flow of the wallet that left are refused", (await input(d3, { holdings: holdings(d3) })).error === "not_in_membership"
    && (await input(d3, { loans: undefined })).error === "flow_account_outside_scope" && (await input(d3, { loans: undefined, flows: undefined })).ok);
  check("another account can neither make nor check a report on it", (await report({}, { sid: "ses_b" })).status === 404 && (await w.call("POST", `/reports/${saved.body.id}/verify`, {}, { env, sid: "ses_b" })).status === 404);
  w.run("DELETE FROM sessions WHERE id = 'ses_a'");
  check("after sign-out nothing is made or checked", (await report()).status === 401 && (await verify(saved)).status === 401);
}

/* ---------- incomplete evidence ---------- */
{
  const w = world();
  const pf = await w.create();
  let v = await w.join(pf, "a1", "linked", 0); v = await w.join(pf, "a2", "linked", v); await w.join(pf, "c7", "imported", v);
  for (const x of [STB, WST, GOV]) w.file(pf, "pos_" + x[4], x, "1", { holder: W("c7") });
  // One snapshot, one read of it. `mutate` changes a good set of reads.
  const once = async (mutate, o = {}) => {
    clock += MIN;
    const job = await w.snap(pf), at = Date.parse(job.cutoff);
    const good = [wallet(acct("a1"), at, [{ asset_id: STB, quantity: "100" }]), wallet(acct("a2"), at, [{ asset_id: STB, quantity: "50" }]),
      ...[STB, WST, GOV].flatMap((x) => [market(x, at, "1"), token(x, at)])];
    const s = await w.seal(job.job_id, mutate(good, at), o);
    const r = await w.call("GET", `/portfolios/${pf}/lookthrough?as_of=${encodeURIComponent(job.cutoff)}`);
    return { s, r, legs: r.body.data.legs ?? [], c: totals(r), job };
  };
  const leg = (x, id) => x.legs.filter((l) => l.underlying_id === id);
  const base = await once((x) => x);
  check("an imported account is one unavailable row, and its file holdings are counted", base.c.unavailable === 1 && base.c.valued === "153" && base.s.view_status === "partial", [base.c, base.s]);
  const lost = await once((x) => x.filter((r) => r.key !== acct("a2")));
  check("a wallet that was not read is unavailable and makes the answer partial, never zero", lost.c.unavailable === 2 && lost.c.valued === "103" && lost.r.body.status === "partial", lost.c);
  const none = await once((x) => x.filter((r) => r.kind !== "wallet"));
  check("no wallet read: three unavailable rows beside the file's holdings", none.c.unavailable === 3 && none.c.valued === "3", none.c);
  const noPrice = await once((x) => x.map((r) => (r.kind === "market" && r.key === STB ? { ...r, outcome: "failed" } : r)));
  check("a price that failed leaves the holding unpriced, with no value", noPrice.c.unpriced === 3 && noPrice.c.valued === "2" && leg(noPrice, STB).filter((l) => l.value === null).length === 3, noPrice.c);
  const late = await once((x, at) => x.map((r) => (r.kind === "market" && r.key === STB ? { ...r, observed_at: at + 1 } : r)));
  check("a price one millisecond after the cutoff is not used", late.c.unpriced === 3, late.c);
  const noToken = await once((x) => x.filter((r) => !(r.kind === "token" && r.key === STB)));
  check("without token facts a quantity is not valued", noToken.c.unpriced === 3, noToken.c);
  const two = await once((x) => x.map((r) => (r.kind === "market" && r.key === STB ? { ...r, rows: [{ price: "1" }, { price: "2" }] } : r)));
  const eur = await once((x) => x.map((r) => (r.kind === "market" && r.key === STB ? { ...r, rows: [{ price: "1", currency: "EUR" }] } : r)));
  const num = await once((x) => x.map((r) => (r.kind === "market" && r.key === STB ? { ...r, rows: [{ price: 1 }] } : r)));
  const neg = await once((x) => x.map((r) => (r.kind === "market" && r.key === STB ? { ...r, rows: [{ price: "-1" }] } : r)));
  check("two prices, another currency, a binary number and a negative price are none of them a price", [two, eur, num, neg].every((x) => x.c.unpriced === 3), [two.c, eur.c, num.c, neg.c]);
  const aged = (ms) => once((x, at) => x.map((r) => (r.kind === "market" && r.key === STB ? { ...r, observed_at: at - ms } : r)));
  const edge = await aged(DAY), past = await aged(DAY + 1);
  check("a price exactly 24 hours old is fresh; one millisecond more is stale and still shown", leg(edge, STB).every((l) => l.status === "observed") && leg(past, STB).filter((l) => l.status === "stale").length === 3 && past.c.valued === "153", [leg(edge, STB), leg(past, STB)]);
  const a1 = (rows) => once((x) => x.map((r) => (r.key === acct("a1") ? { ...r, rows } : r)));
  const rep = await a1([{ asset_id: STB, quantity: "100" }, { quantity: "100", asset_id: STB }]), amb = await a1([{ asset_id: STB, quantity: "100" }, { asset_id: STB, quantity: "7" }]);
  check("the same row twice counts once; two different rows for one asset are unavailable, not added", rep.c.valued === "153" && amb.c.valued === "53" && amb.c.unavailable === 2, [rep.c, amb.c]);
  const loan = await a1([{ asset_id: STB, quantity: "100", debt: "90" }]), minus = await a1([{ asset_id: STB, quantity: "-100" }]);
  check("a row with debt, or a negative quantity, is unavailable, not a holding", [loan, minus].every((x) => x.c.valued === "53" && x.c.unavailable === 2), [loan.c, minus.c]);
  const dark = await a1([{ asset_id: null, quantity: "5" }, { asset_id: null, quantity: "5" }, { asset_id: DRK, quantity: "1" }]);
  check("two unknown tokens are two holdings; an asset with no price asked for is unpriced", dark.c.unknown === 2 && dark.c.unpriced === 1, dark.c);
  const zero = await a1([{ asset_id: STB, quantity: "0" }]);
  check("a quantity of zero that was read is a known zero", zero.c.valued === "53" && zero.c.unavailable === 1 && leg(zero, STB).some((l) => l.status === "observed_zero" && l.value === "0"), leg(zero, STB));

  const runs = w.n("portfolio_lookthrough_runs"), br = (hash) => ({ branch: { height: 5, hash } });
  const mixed = await once((x) => x.map((r) => (r.kind === "wallet" ? { ...r, ...br(r.key) } : r)));
  check("inputs from two chain branches store no run", mixed.s.error === "view_rejected" && w.n("portfolio_lookthrough_runs") === runs, mixed.s);
  const blind = await once((x) => x, { graph: async () => null });
  check("without the relationships no run is stored, since a wrapper would read as its own asset", blind.s.error === "insufficient_inputs" && blind.s.sealed.ok && w.n("portfolio_lookthrough_runs") === runs, blind.s);
  const resumed = await recordViewRun(w.db, blind.job.job_id, { graph });
  check("a caller that stopped after sealing finishes by repeating the call", resumed.ok && !resumed.already_stored && w.n("portfolio_lookthrough_runs") === runs + 1, resumed);
  // A correction is sealed, and the caller stops before its run is stored.
  const at = Date.parse(blind.job.cutoff), LT = `/portfolios/${pf}/lookthrough`;
  const half = await w.seal(blind.job.job_id, [wallet(acct("a1"), at, [{ asset_id: STB, quantity: "60" }]), market(STB, at, "1"), token(STB, at)], { correction: true, graph: async () => null });
  const wait = await w.call("GET", LT);
  check("until the corrected run is stored, the earlier one is marked as replaced", half.sealed.seq === 2 && wait.body.data.run.snapshot.view_hash === resumed.view_hash && wait.body.data.run.snapshot.superseded && wait.body.data.run.positions_changed_since === true, wait.body.data.run);
  const newest = await recordViewRun(w.db, blind.job.job_id, { graph });
  check("without a version named, the newest is recorded", newest.view_hash === half.sealed.view_hash && !newest.already_stored && (await w.call("GET", LT)).body.data.run.positions_changed_since === false, newest);
  check("a job that does not exist, or a version that was never sealed, is not found", (await recordViewRun(w.db, "job_none", { graph })).error === "not_found" && (await recordViewRun(w.db, blind.job.job_id, { graph, view_hash: "sha256:no" })).error === "not_found");
}

/* ---------- file holdings beside wallets ---------- */
{
  const w = world({ linked: ["a1"] });
  const pf = await w.create(); await w.join(pf, "a1", "linked", 0);
  w.file(pf, "pos_same", STB, "100"); w.file(pf, "pos_other", GOV, "2"); w.file(pf, "pos_base", STB, "9", { chain: "base" }); w.file(pf, "pos_anychain", STB, "8", { chain: null });
  clock += MIN;
  const job = await w.snap(pf), at = Date.parse(job.cutoff);
  w.file(pf, "pos_late", WST, "1000", { at: at + 1 });
  const s = await w.seal(job.job_id, [wallet(acct("a1"), at, [{ asset_id: STB, quantity: "100" }]), ...[STB, GOV].flatMap((x) => [market(x, at, "1"), token(x, at)])]);
  clock += MIN;
  const r = await w.call("GET", `/portfolios/${pf}/lookthrough`), by = Object.fromEntries(r.body.data.legs.map((l) => [l.position_id, l.status]));
  check("a file row that may be the wallet's own holding is not added", by.pos_same === "unavailable" && by.pos_anychain === "unavailable" && totals(r).valued === "111", [by, totals(r)]);
  check("the same asset on another chain is a different holding", by.pos_base === "observed" && by.pos_other === "observed", by);
  check("a holding recorded after the cutoff is not counted in it, and the run says the portfolio changed", s.ok && by.pos_late === "unavailable" && r.body.data.run.positions_changed_since === true, [by, r.body.data.run]);
  w.run("DELETE FROM portfolio_positions WHERE position_id IN ('pos_late', 'pos_other')");
  check("so does one that was removed since", (await w.call("GET", `/portfolios/${pf}/lookthrough`)).body.data.run.positions_changed_since === true);
}

/* ---------- one snapshot version, one run ---------- */
{
  const w = world({ linked: ["a1"] });
  const pf = await w.create(); await w.join(pf, "a1", "linked", 0); w.file(pf, "pos_g", GOV, "2"); w.file(pf, "pos_x", GOV, "3", { chain: "base" });
  clock += MIN;
  const job = await w.snap(pf), at = Date.parse(job.cutoff), LT = `/portfolios/${pf}/lookthrough`;
  const reads = (q) => [wallet(acct("a1"), at, [{ asset_id: STB, quantity: q }]), ...[STB, GOV].flatMap((x) => [market(x, at, "1"), token(x, at)])];
  const first = await w.seal(job.job_id, reads("100")), served = await w.call("GET", LT);
  clock += MIN; w.file(pf, "pos_after", STB, "50", { chain: "base" }); w.run("DELETE FROM portfolio_positions WHERE position_id = 'pos_x'");
  const late = await recordViewRun(w.db, job.job_id, { graph, clock: () => clock }), after = await w.call("GET", LT);
  check("recorded again after the portfolio changed, a snapshot keeps the run it had", late.ok && late.already_stored && late.run_id === first.run_id && w.n("portfolio_lookthrough_runs") === 1 && eq(after.body.data.legs, served.body.data.legs), [late, w.n("portfolio_lookthrough_runs")]);
  const other = async (cutoff) => { const g = await graph(cutoff); return { ...g, registry_version: "later" }; };
  const reg = await recordViewRun(w.db, job.job_id, { graph: other, clock: () => clock });
  check("nor does a newer version of the relationships replace it", reg.already_stored && reg.run_id === first.run_id && w.n("portfolio_lookthrough_runs") === 1, reg);

  const bare = await recordViewRun(w.db, job.job_id, { graph: async () => null });
  check("a stored run is found again without the registry", bare.ok && bare.run_id === first.run_id, bare);
  // Two callers record one version from two states of the registry.
  clock += MIN;
  const job1 = await w.snap(pf), at1 = Date.parse(job1.cutoff);
  await w.seal(job1.job_id, reads("7").map((r) => ({ ...r, observed_at: at1 })), { graph: async () => null });
  let inner; const had = w.n("portfolio_lookthrough_runs"), legs = () => w.all("SELECT run_id, COUNT(*) AS n FROM portfolio_exposures GROUP BY run_id").length;
  const outer = await recordViewRun(w.db, job1.job_id, { clock: () => clock + 5, graph: async (c) => {
    inner = await recordViewRun(w.db, job1.job_id, { graph, clock: () => clock }); return other(c); } });
  check("two callers that saw different relationships end with one run, and both name it", inner.ok && !inner.already_stored && outer.ok && outer.already_stored && outer.run_id === inner.run_id
    && w.n("portfolio_lookthrough_runs") === had + 1 && legs() === had + 1, [inner, outer]);

  // The caller of version 1 stops before its run is stored; a correction is sealed and stored; then the first caller goes on.
  clock += MIN;
  const job2 = await w.snap(pf), at2 = Date.parse(job2.cutoff), reads2 = (q) => reads(q).map((r) => ({ ...r, observed_at: at2 }));
  const v1 = await w.seal(job2.job_id, reads2("900"), { graph: async () => null });
  clock += MIN; const v2 = await w.seal(job2.job_id, reads2("9"), { correction: true });
  clock += MIN; const resumed = await recordViewRun(w.db, job2.job_id, { graph, view_hash: v1.sealed.view_hash, clock: () => clock });
  const now = await w.call("GET", LT);
  check("a replaced version recorded late does not come back as the newest figures", now.body.data.run.snapshot.view_hash === v2.view_hash && !resumed.ok && resumed.error === "view_superseded", [resumed, now.body.data.run]);
  // The same, with the correction landing between the check and the write.
  clock += MIN;
  const job3 = await w.snap(pf), at3 = Date.parse(job3.cutoff), reads3 = (q) => reads(q).map((r) => ({ ...r, observed_at: at3 }));
  const a = await w.seal(job3.job_id, reads3("900"), { graph: async () => null });
  let b; const runs = w.n("portfolio_lookthrough_runs");
  const raced = await recordViewRun(w.db, job3.job_id, { view_hash: a.sealed.view_hash, clock: () => clock + 5, graph: async (c) => { b = await w.seal(job3.job_id, reads3("9"), { correction: true }); return graph(c); } });
  check("nor when the correction arrives during the call", b.ok && raced.error === "view_superseded" && w.n("portfolio_lookthrough_runs") === runs + 1 && (await w.call("GET", LT)).body.data.run.snapshot.view_hash === b.view_hash, [raced, b]);
}

/* ---------- risk changes and alerts ---------- */
{
  const w = world({ linked: ["a1"], watched: [] });
  const pf = await w.create(); await w.join(pf, "a1", "linked", 0); w.file(pf, "pos_g", GOV, "0", { chain: "base" }); w.file(pf, "pos_s", STB, "0", { chain: "base" });
  check("with no stored run, portfolio alerts are not offered and nothing is observed", !(await portfolioSeriesRecorded(w.db)) && (await portfolioCurrent(w.db, "usr_a", pf)).reason === "portfolio_series_not_recorded");
  const day = async (rows, mutate = (x) => x, o = {}) => {
    clock += HOUR;
    const job = await w.snap(pf), at = Date.parse(job.cutoff);
    const reads = (r) => mutate([wallet(acct("a1"), at, r), ...[STB, GOV].flatMap((x) => [market(x, at, "1"), token(x, at)])], at);
    await w.seal(job.job_id, reads(rows));
    if (o.fix) { clock += MIN; await w.seal(job.job_id, reads(o.fix), { correction: true }); }
  };
  const mix = (stb, gov) => [{ asset_id: STB, quantity: stb }, { asset_id: GOV, quantity: gov }];
  await day(mix("40", "60"));                                         // 60 %
  await day(mix("20", "80"));                                         // exactly 80 %
  await day(mix("19.999999999", "80.000000001"));                     // just over
  await day(mix("50", "50"), (x) => x.filter((r) => r.kind !== "wallet"));  // wallet not read
  await day(mix("50", "50"), (x, at) => x.map((r) => (r.kind === "market" ? { ...r, observed_at: at - DAY - 1 } : r)));  // old prices
  await day(mix("10", "90"), undefined, { fix: mix("50", "50") });     // 90 %, corrected to 50 %
  const offered = metricCatalogue("portfolio", availabilityFrom({ portfolioSeries: await portfolioSeriesRecorded(w.db) }));
  const v = validateRule({ subject_type: "portfolio", subject_id: pf, metric: "portfolio.top_concentration", comparator: "above", trigger: 80, clear: 70 }, { catalogue: offered });
  const h = await portfolioHistory(w.db, "usr_a", pf), seen = h.map((x) => observe(v.rule, x.state, Date.parse(x.at)));
  check("the dated series holds one point per cutoff, oldest first, with the corrected figure", v.ok && eq(seen.map((o) => [o.status, o.value]), [["observed", 60], ["observed", 80], ["observed", 80.000000001], ["unavailable", null], ["stale", null], ["observed", 50]]), seen);
  const replay = dryRun(v.rule, h), breach = replay.events.filter((e) => e.type === "breached"), clear = replay.events.filter((e) => e.type === "cleared");
  check("the rule fires once, and unread wallets or old prices never clear it", breach.length === 1 && clear.length === 1 && clear[0].at === h[5].at && replay.gaps.length === 2, replay);
  check("another account observes nothing for this portfolio", (await portfolioHistory(w.db, "usr_b", pf)).length === 0 && (await portfolioCurrent(w.db, "usr_b", pf)).state === null);
  await day([{ asset_id: STB, quantity: "1" }, { asset_id: null, quantity: "9" }]);
  const cur = await portfolioCurrent(w.db, "usr_a", pf);
  // Two empty file rows, one priced wallet row and one unknown token.
  check("a token nobody can identify counts in the unpriced share", observe({ subject_type: "portfolio", metric: "portfolio.unpriced_share" }, cur.state, 0).value === 25, cur);
  await day([]);
  check("a portfolio read as empty has no largest exposure, not a share of zero", observe(v.rule, (await portfolioCurrent(w.db, "usr_a", pf)).state, 0).status === "insufficient");
}

/* ---------- plan change ---------- */
{
  const w = world({ tier: "plus", linked: ["a1", "a2"], watched: ["d1"] });
  const pf = await w.create(); let v = await w.join(pf, "a1", "linked", 0); v = await w.join(pf, "a2", "linked", v); await w.join(pf, "d1", "watched", v);
  w.file(pf, "pos_1", STB, "1", { chain: "base" });
  w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'"); clock += MIN;
  await syncPlanMembership({ HEALTH_DB: w.db, ...ON }, "usr_a");
  check("over the plan, no snapshot is made before the choice", (await w.call("POST", `/portfolios/${pf}/snapshots`, {})).body.error === "selection_required");
  await w.call("POST", "/portfolio-capacity", { selection: [W("a1")] }); clock += MIN;
  const job = await w.snap(pf), at = Date.parse(job.cutoff);
  // Evidence for the paused wallet arrives anyway: it must not count.
  const s = await w.seal(job.job_id, [...["a1", "a2", "d1"].map((h) => wallet(acct(h), at, [{ asset_id: STB, quantity: "10" }])), market(STB, at, "1"), token(STB, at)]);
  const r = await w.call("GET", `/portfolios/${pf}/lookthrough`);
  check("a wallet paused by the plan is unavailable in the figures, whatever was read for it", s.view_status === "partial" && totals(r).valued === "21" && totals(r).unavailable === 1, [s, totals(r)]);
}

/* ---------- property: exact conservation over random portfolios ---------- */
{
  const rng = (seed) => { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), s | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
  const ASSETS = [STB, WST, GOV, DRK], N = 1500, at = 1_700_000_000_000;
  const G = (await graph(at)).graph;
  let bad = null;
  for (let seed = 1; seed <= N && !bad; seed++) {
    const r = rng(seed), int = (a, b) => a + Math.floor(r() * (b - a + 1)), dec = () => `${int(0, 99999)}.${String(int(0, 999999)).padStart(6, "0")}`;
    const price = Object.fromEntries(ASSETS.map((a) => [a, r() < 0.75 ? dec() : null])), noToken = r() < 0.1 ? ASSETS[int(0, 3)] : null;
    const wallets = ["a1", "a2", "a3", "a4"].slice(0, int(1, 4)).map((h) => ({ h, chain: r() < 0.5 ? 1 : 8453, unread: r() < 0.2, rows: ASSETS.filter(() => r() < 0.5).map((asset_id) => ({ asset_id, quantity: dec() })) }));
    const files = Array.from({ length: int(0, 4) }, (_, i) => ({ position_id: "f" + i, source_id: "src", holder_ref: r() < 0.6 ? W(["a1", "a2", "c8"][int(0, 2)]) : "src", chain: r() < 0.5 ? "ethereum" : "base", asset_id: ASSETS[int(0, 3)], quantity: dec(), read: "ok", created_at: r() < 0.9 ? at : at + 1 }));
    const parts = [...wallets.map((x) => ({ kind: "wallet", key: acct(x.h, x.chain), chain: `eip155:${x.chain}`, state: x.unread ? "unread" : x.rows.length ? "ok" : "absent", rows: x.unread ? null : x.rows, observed_at: at })),
      ...ASSETS.flatMap((a) => [{ kind: "market", key: a, state: price[a] ? "ok" : "unread", rows: price[a] ? [{ price: price[a] }] : null, observed_at: at }, { kind: "token", key: a, state: a === noToken ? "unread" : "ok", rows: [{}], observed_at: at }])];
    parts.sort(() => r() - 0.5);
    const { rows, covered } = viewRows({ cutoff: at, job_id: "job_x", partitions: parts }, files);
    // Expected, from the rules as written: read wallets; then files not covered, on time and not ambiguous.
    const name = { 1: "ethereum", 8453: "base" }, ok = wallets.filter((x) => !x.unread), val = (a, q) => (price[a] && a !== noToken ? mul(Q(q), Q(price[a])) : null);
    const want = ok.flatMap((x) => x.rows.map((y) => val(y.asset_id, y.quantity)));
    let hidden = 0, seen = new Map();
    for (const f of files) {
      const known = f.holder_ref !== "src";
      if (known && ok.some((x) => W(x.h) === f.holder_ref && name[x.chain] === f.chain)) { hidden++; continue; }
      const late = f.created_at > at, dup = !known && ok.some((x) => name[x.chain] === f.chain && x.rows.some((y) => y.asset_id === f.asset_id));
      if (late || dup) continue;
      // Files that name one wallet, chain and asset twice are one holding: the engine keeps the lowest id.
      const k = `${f.holder_ref}|${f.chain}|${f.asset_id}`;
      if (seen.has(k)) continue;
      seen.set(k, 1); want.push(val(f.asset_id, f.quantity));
    }
    const lt = lookThrough(rows, G, { inputs: {} });
    const legs = sum(lt.legs.filter((l) => l.value !== null).map((l) => Q(l.value)));
    if (!same(Q(lt.totals.valued), sum(want.filter(Boolean))) || !same(legs, Q(lt.totals.valued)) || covered.length !== hidden || rows.length + covered.length !== files.length + wallets.filter((x) => x.unread).length + ok.reduce((n, x) => n + x.rows.length, 0)) bad = { seed, got: lt.totals, hidden, covered };
  }
  check(`totals equal the exact sum, and every wallet and file row is accounted for (${N} random portfolios)`, !bad, bad);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
