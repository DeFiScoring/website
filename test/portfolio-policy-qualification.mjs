// End-to-end qualification, second part: from stored exposure to a policy
// limit, an exception, and the same decision rebuilt later (#827, #230, #847).
//
//   wallets → sealed snapshot → stored run → holdings for the limit →
//   proposal and dry run → breach → exception → missing price → later policy →
//   revoked access → reconstruction → deletion
//
// The first part is test/portfolio-qualification.mjs. Every user, address and
// price is invented. No network, no chain read.
//
// Standalone: node --import ./test/lib/net-guard.mjs test/portfolio-policy-qualification.mjs
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { eraseAccountRiskData } from "../worker/lib/account-delete.js";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { sealAndRecord } from "../worker/lib/portfolio-view-run.js";
import { lookThrough } from "../worker/lib/lookthrough.js";
import { evaluatePolicy, NOT_BRIDGED } from "../worker/lib/risk/mandate.js";
import * as B from "../worker/lib/pro/books.js";
import * as P from "../worker/lib/pro/policies.js";
import { policyHoldings } from "../worker/lib/pro/policy-holdings.js";
import { digestOf } from "../assets/js/pro/canon.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 1200)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const KEY = "test-session-key", MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const W = (h) => "0x" + h.repeat(40).slice(0, 40), ast = (c) => "ast_" + c.repeat(26), iso = (ms) => new Date(ms).toISOString();
const STB = ast("1"), WST = ast("2"), GOV = ast("3"), BRG = ast("4"), OPQ = ast("5");

/* ---------- exact fractions, sharing no code with the engines ---------- */
const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a || 1n; };
const fr = (n, d = 1n) => { const g = gcd(n < 0n ? -n : n, d); return [n / g, d / g]; };
const Q = (s) => { const [n, d = "1"] = String(s).split("/"), [i, f = ""] = n.split("."); return fr(BigInt(i + f), 10n ** BigInt(f.length) * BigInt(d)); };
const add = (a, b) => fr(a[0] * b[1] + b[0] * a[1], a[1] * b[1]), mul = (a, b) => fr(a[0] * b[0], a[1] * b[1]), div = (a, b) => fr(a[0] * b[1], a[1] * b[0]);
const less = (a, b) => a[0] * b[1] < b[0] * a[1], same = (a, b) => a[0] === b[0] && a[1] === b[1], sum = (xs) => xs.reduce(add, [0n, 1n]);

/* ---------- the journey ---------- */
{
  let clock = Date.now() - (Date.now() % MIN);
  const START = clock;
  const db = new D1(fileURLToPath(new URL("../migrations", import.meta.url)));
  const run = (q, ...v) => db.db.prepare(q).run(...v), all = (q, ...v) => db.db.prepare(q).all(...v);
  for (const [u, h] of [["usr_a", "a1"], ["usr_n", "b1"], ["usr_r", "c1"]]) {
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, W(h));
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u.slice(-1), u, W(h), clock - DAY, clock + 90 * DAY, clock);
    run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'pro', 'active', 1, 1)", u);
  }
  run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_a', ?, '', '', 1, 1)", W("a1"));
  run("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES ('w1', 'usr_a', ?, 1)", W("d1"));
  const call = async (method, path, body, v) => {
    const res = await handleV1(new Request("https://defiscoring.test/api/v1" + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: "ds_session=" + signSessionToken("ses_a", KEY), ...(v === undefined ? {} : { "if-match": `"${v}"` }) } }),
    { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, PORTFOLIO_API_ENABLED: "true", PORTFOLIO_RISK_API_ENABLED: "true" }, { now: () => clock });
    return { status: res.status, body: await res.json() };
  };
  const pf = (await call("POST", "/portfolios", { name: "Main" })).body.portfolio.portfolio_id;
  let v = 0;
  for (const [h, source] of [["a1", "linked"], ["d1", "watched"]]) v = (await call("POST", `/portfolios/${pf}/members`, { op: "join", chain: 1, address: W(h), source }, v)).body.version;
  // The registry: one issuer behind the stablecoin and its wrapper.
  const graph = async (cutoff) => ({ registry_version: "reg_1", graph: {
    [STB]: { class: "stablecoin", issuer_id: "ent_one", label: "Stable One" }, [GOV]: { class: "governance", issuer_id: "ent_two", label: "Gov" },
    [WST]: { relation: "wraps", to: [{ asset_id: STB, share: "1", as_of: iso(cutoff - DAY), source: "registry", status: "observed" }] },
  } });
  // A snapshot asks for the prices of recorded holdings.
  run("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, created_at) VALUES ('src_f', ?, 'file', 'f', 1)", pf);
  run("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES ('run_f', ?, 'src_f', 'confirmed', '{}', 1)", pf);
  for (const [i, x] of [STB, WST, GOV].entries()) run("INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, holder_ref, chain, asset_id, raw_ref, quantity, read, provenance_json, created_at) VALUES (?, ?, 'src_f', 'run_f', ?, 'ethereum', ?, 'x', '1', 'ok', '{}', ?)", "pos_" + i, pf, W("a1"), x, clock);
  const snapshot = async ({ gov = "40", stable = "1", skip = [] } = {}) => {
    clock += MIN;
    const job = (await call("POST", `/portfolios/${pf}/snapshots`, {})).body.job, at = Date.parse(job.cutoff);
    const wallet = (h, rows) => ({ kind: "wallet", key: `eip155:1:${W(h)}`, outcome: "ok", observed_at: at - 1, chain: "eip155:1", rows, input_hash: "w" + h });
    const market = (asset, price) => ({ kind: "market", key: asset, outcome: "ok", observed_at: at - 1, rows: [{ price }], input_hash: "m" + price });
    const reads = [wallet("a1", [{ asset_id: STB, quantity: "300" }, { asset_id: WST, quantity: "200" }]), wallet("d1", [{ asset_id: STB, quantity: "100" }, { asset_id: GOV, quantity: "10" }]),
      market(STB, stable), market(WST, stable), market(GOV, gov), ...[STB, WST, GOV].map((key) => ({ kind: "token", key, outcome: "ok", observed_at: at, rows: [{ decimals: 18 }], input_hash: "t" }))];
    return sealAndRecord(db, job.job_id, reads.filter((r) => !skip.includes(r.key)), { graph, clock: () => clock });
  };
  const store = new D1PortfolioStore(db);
  const load = async (lkt, by = "issuer", user = "usr_a") => { const f = await store.pinnedLookthroughRun(user, pf, lkt); return f.ok ? policyHoldings(f, by) : f; };

  // Issuer one holds 600 of 1,000: the stablecoin in two wallets and its wrapper.
  const s1 = await snapshot(), h1 = await load(s1.lookthrough_id);
  const cc = (await call("GET", `/portfolios/${pf}/concentration?by=issuer`)).body.data;
  check("the holdings of a stored run carry the run, its snapshot and its date", h1.ok && h1.at === cc.run.as_of && eq(h1.basis, { lookthrough_id: s1.lookthrough_id, price_snapshot_id: s1.view_hash, as_of: cc.run.as_of }), h1.basis);
  check("the owner alone can turn a run into holdings", (await load(s1.lookthrough_id, "issuer", "usr_n")).error === "not_found");

  const book_id = "bk_1", policy_id = "issuer-limit", now = () => iso(clock);
  await B.createBook(db, { book_id, org_id: "usr_a", owner_user_id: "usr_a", kind: "client", client_alias: "Synthetic client", purpose: "client_review", now: now() });
  for (const [user_id, role] of [["usr_n", "analyst"], ["usr_r", "reviewer"]]) await B.grantMandate(db, { mandate_id: "md_" + role, book_id, user_id, role, purpose: "client_review", expires_at: iso(START + 60 * DAY), now: now() });
  const policy = (percent, from, more = {}) => ({ id: policy_id, effective_from: iso(from), effective_to: null, owner: "usr_a", scope: { group_by: "issuer" }, denominator: "portfolio_value", threshold: { percent, op: "gt" }, severity: "breach", override_expiry_days: 30, required_review: "reviewer", ...more });
  const propose = (p) => P.proposeRevision(db, { book_id, actor: "usr_a", policy: p, now: now() });
  const accept = async (version, h) => { const q = { book_id, policy_id, version, actor: "usr_r", positions: h.positions, at: h.at, now: now() }, d = await P.previewRevision(db, q); return { d, a: await P.acceptRevision(db, { ...q, dry_run_digest: d.dry_run_digest }) }; };
  const review = (h, actor = "usr_a") => P.reviewPolicy(db, { book_id, policy_id, actor, positions: h.positions, at: h.at, now: now() });
  const one = (r) => r.decisions?.find((d) => d.key === "ent_one");

  await propose(policy("60", START - DAY));
  const first = await accept(1, h1), r1 = await review(h1);
  check("exactly 60% under a limit of 60% is clear, and the wrapper counts under its issuer", first.a.ok && one(r1).state === "clear" && one(r1).share === "3/5", r1);
  check("the limit sees the same share as the exposure screen", same(Q(one(r1).share), Q(cc.rows.find((x) => x.key === "ent_one").share_of_valued)), cc.rows);

  const s2 = await snapshot({ gov: "39.99" }), h2 = await load(s2.lookthrough_id), r2 = await review(h2);
  check("a small fall in the other asset takes it over the limit", one(r2).state === "breach" && less(Q("0.6"), Q(one(r2).share)) && r2.policy_version === 1, one(r2));
  const evidence = [s2.lookthrough_id, s2.view_hash];
  const asked = await P.requestException(db, { exception_id: "ex1", book_id, policy_id, group_key: "ent_one", actor: "usr_n", assigned_to: "usr_a", expires_at: iso(clock + 20 * DAY), reason: "Reduce at the next rebalance.", evidence_ids: evidence, positions: h2.positions, at: h2.at, now: now() });
  const ok = await P.decideException(db, { exception_id: "ex1", to: "approved", actor: "usr_r", reason: "Accepted until then.", now: now() });
  const r2x = await review(h2);
  check("an approved exception marks the breach and does not clear it", asked.ok && ok.ok && one(r2x).state === "breach" && one(r2x).excepted === true, [asked, ok, one(r2x)]);

  const s3 = await snapshot({ skip: [GOV] }), h3 = await load(s3.lookthrough_id), r3 = await review(h3);
  check("when a price is missing the limit cannot be tested: never clear, no exception and no share offered as final", h3.unknown.length === 1 && one(r3).state === "indeterminate" && one(r3).reason === "missing_valuation" && !("excepted" in one(r3)), [h3.unknown, r3]);
  const s4 = await snapshot({ skip: [`eip155:1:${W("d1")}`] }), h4 = await load(s4.lookthrough_id), r4 = await review(h4);
  check("the same when a wallet was not read", h4.unknown.some((x) => x.reason === "unavailable") && r4.decisions.length > 0 && r4.decisions.every((d) => d.state === "indeterminate"), [h4.unknown, r4]);

  // A tighter limit is accepted for ten days from now.
  const later = clock + 10 * DAY;
  await propose(policy("50", later));
  const two = await accept(2, h2), still = await review(h2);
  check("a tighter limit for a later date changes nothing today", two.a.ok && two.d.tested_as_of === iso(later) && still.policy_version === 1 && one(still).excepted === true, still);
  clock = later;
  const s5 = await snapshot({ gov: "41" }), h5 = await load(s5.lookthrough_id), r5 = await review(h5);
  check("from its date the new limit applies, and the old exception does not carry over", r5.policy_version === 2 && one(r5).state === "breach" && one(r5).exception === null, one(r5));

  // Rebuild the first breach from what is stored, after everything above.
  await B.revokeMandate(db, { mandate_id: "md_reviewer", now: now() });
  const row = all("SELECT * FROM pro_policy_exceptions WHERE exception_id = 'ex1'")[0], ids = JSON.parse(row.evidence_json);
  const back = await load(ids.find((x) => x.startsWith("lkt_"))), then = await review(back);
  check("the exception's evidence leads back to the exact holdings it was granted on", digestOf(back.positions) === row.positions_digest && back.basis.price_snapshot_id === ids.find((x) => x.startsWith("sha256:")), [ids, back.basis]);
  check("rebuilt later, the decision has the limit of its own date, the same share and the same exception", then.policy_version === 1 && eq(one(then), one(r2x)), [one(then), one(r2x)]);
  check("a revoked reviewer reads and decides nothing", (await review(back, "usr_r")).reason === "not_found" && (await P.decideException(db, { exception_id: "ex1", to: "withdrawn", actor: "usr_r", reason: "x", now: now() })).reason === "not_found");
  const kept = JSON.stringify(["pro_policy_revisions", "pro_policy_exceptions", "pro_policy_exception_events"].map((t) => all(`SELECT * FROM ${t}`)));
  check("the book holds no holding, amount or address", !/pos_|0x[0-9a-f]{40}|"300"|"600"/.test(kept));
  await eraseAccountRiskData(db, "usr_a");
  check("deleting the owner's account removes the runs, the policies and the exceptions", ["portfolio_lookthrough_runs", "pro_policy_revisions", "pro_policy_exceptions"].every((t) => all(`SELECT COUNT(*) AS n FROM ${t}`)[0].n === 0));
}

/* ---------- each kind of unknown, and each group ---------- */
{
  const g = { [STB]: { issuer_id: "ent_one", custodian_id: "cus_1" }, [GOV]: {}, [BRG]: { relation: "bridged_from", to: [{ asset_id: STB, share: "1", status: "observed", bridge_id: "ent_b1" }] },
    [WST]: { relation: "bridged_from", to: [{ asset_id: STB, share: "1", status: "observed" }] },
    [OPQ]: { relation: "wraps", to: [{ asset_id: STB, share: "0.4", status: "observed" }, { asset_id: GOV, share: "0.6", status: "unavailable" }] } };
  const p = (position_id, asset_id, value, more = {}) => ({ position_id, source_id: "s", chain: "ethereum", asset_id, quantity: "1", value, read: "ok", ...more });
  const from = (rows, by, graph = g) => policyHoldings({ run: { as_of: "2026-12-01T00:00:00.000Z" }, result: lookThrough(rows, graph), graph, input_positions: rows }, by);
  const pol = (by, percent = "50", denominator = "portfolio_value") => ({ id: "p", version: 1, effective_from: "2026-01-01T00:00:00Z", effective_to: null, scope: { group_by: by }, denominator, threshold: { percent, op: "gt" } });
  const test = (rows, by, percent, den, graph) => evaluatePolicy(pol(by, percent, den), from(rows, by, graph).positions, { at: "2026-12-01T00:00:00Z" });

  const bridge = test([p("a", STB, "70"), p("b", BRG, "30")], "bridge");
  check("a holding that uses no bridge is in the total and is not a bridge", eq(bridge.decisions.map((d) => [d.key, d.state, d.share]), [["ent_b1", "clear", "3/10"]]), bridge);
  const unnamed = test([p("a", STB, "40"), p("b", BRG, "30"), p("c", WST, "30")], "bridge");
  check("a bridge that is not recorded may be the one under test: indeterminate, not clear", unnamed.decisions[0].reason === "unattributed_exposure" && unnamed.unassessed.length === 1, unnamed);
  const chained = { ...g, [WST]: { relation: "bridged_from", to: [{ asset_id: BRG, share: "1", status: "observed", bridge_id: "ent_b2" }] } };
  const both = test([p("a", STB, "40"), p("b", BRG, "30"), p("c", WST, "30")], "bridge", "50", undefined, chained);
  check("a holding behind two bridges is not counted twice and leaves both open", from([p("c", WST, "30")], "bridge", chained).positions.length === 1 && both.decisions.every((d) => d.state === "indeterminate"), both);
  const half = { ...g, [WST]: { relation: "bridged_from", to: [{ asset_id: BRG, share: "1", status: "observed" }] }, [OPQ]: { relation: "bridged_from", to: [{ asset_id: GOV, share: "1", status: "observed", bridge_id: "ent_b1" }] }, [GOV]: { relation: "wraps", to: [{ asset_id: STB, share: "1", status: "unavailable" }] } };
  const groups = (asset) => from([p("x", asset, "30")], "bridge", half).positions.map((x) => [x.assessed, x.groups]);
  check("one named bridge of two, or value beyond a bridge that cannot be followed, names no bridge", eq(groups(WST), [[true, {}]]) && eq(groups(OPQ), [[false, {}]]), [groups(WST), groups(OPQ)]);
  const issuer = test([p("a", STB, "45"), p("b", GOV, "55")], "issuer");
  check("an issuer that is not recorded leaves the limit open", issuer.decisions[0].reason === "unattributed_exposure", issuer);
  const custodian = test([p("a", STB, "60"), p("b", GOV, "40")], "custodian");
  check("a known part over the limit is a breach whatever the unknown part is", custodian.decisions[0].state === "breach" && custodian.decisions[0].key === "cus_1", custodian);
  const part = test([p("a", OPQ, "100")], "issuer", "30"), some = test([p("a", OPQ, "100")], "issuer", "50"), known = test([p("a", OPQ, "100")], "issuer", "50", "assessed_value");
  check("value that cannot be looked through stays in the total and is not assessed", part.decisions[0].state === "breach" && part.decisions[0].share === "2/5" && some.decisions[0].state === "indeterminate" && known.decisions[0].share === "1", [part, some, known]);
  const old = [p("a", STB, "40"), p("b", OPQ, "60", { stale: true })], held = from(old, "issuer");
  check("an old price is no value, also on the part that cannot be looked through", held.unknown.length === 2 && held.unknown.every((x) => x.reason === "stale") && test(old, "issuer").decisions[0].reason === "missing_valuation", held);
  check("an oracle or a market is not in a run: the limit is refused, not passed", ["oracle", "market", "constructor"].every((by) => from([p("a", STB, "1")], by).reason === "group_not_recorded_in_run") && policyHoldings({ run: null, result: null }, "issuer").reason === "no_stored_run");
  check("a made-up bridge name in another group is an ordinary name", evaluatePolicy(pol("issuer"), [{ position_id: "1", value: "1", groups: { issuer: NOT_BRIDGED } }], { at: "2026-12-01T00:00:00Z" }).decisions.length === 1);
}

/* ---------- random portfolios against a direct sum ---------- */
{
  let state = 827, bad = null, certain = 0;
  const rnd = (n) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; };
  const seen = { clear: 0, breach: 0, indeterminate: 0 };
  for (let i = 0; i < 1500 && !bad; i++) {
    // Four base assets, some without an issuer; four wrappers, each on one base for a share of it.
    const base = [0, 1, 2, 3].map((k) => ({ id: ast(String(k + 1)), issuer: rnd(5) ? "ent_" + rnd(3) : null })), wrap = [0, 1, 2, 3].map((k) => ({ id: ast("abcd"[k]), on: base[rnd(4)], share: rnd(3) ? "1" : `0.${1 + rnd(9)}` }));
    const graph = Object.fromEntries([...base.map((b) => [b.id, b.issuer ? { issuer_id: b.issuer } : {}]), ...wrap.map((w) => [w.id, { relation: "wraps", to: [{ asset_id: w.on.id, share: w.share, status: "observed" }] }])]);
    const rows = Array.from({ length: 1 + rnd(7) }, (_, k) => { const w = rnd(2) ? wrap[rnd(4)] : null; return { w, b: w ? w.on : base[rnd(4)], value: rnd(25) ? `${rnd(500)}.${rnd(100)}` : null, id: "p" + k }; });
    const h = policyHoldings({ run: { as_of: "2026-12-01T00:00:00.000Z" }, result: lookThrough(rows.map((r) => ({ position_id: r.id, source_id: "s", chain: "ethereum", asset_id: r.w?.id ?? r.b.id, quantity: "1", value: r.value, read: "ok" })), graph), graph }, "issuer");
    const percent = 10 + rnd(80), got = evaluatePolicy({ id: "p", version: 1, effective_from: "2026-01-01T00:00:00Z", effective_to: null, scope: { group_by: "issuer" }, denominator: "portfolio_value", threshold: { percent: String(percent), op: "gt" } }, h.positions, { at: "2026-12-01T00:00:00Z" });
    const priced = rows.filter((r) => r.value !== null), total = sum(priced.map((r) => Q(r.value))), missing = priced.length < rows.length;
    const through = (r) => mul(Q(r.value), Q(r.w?.share ?? "1")), named = sum(priced.filter((r) => r.b.issuer).map(through));
    if (!same(sum(h.positions.filter((x) => x.value !== null).map((x) => Q(x.value))), total)) bad = { i, why: "total", rows, h };
    for (const d of got.decisions) {
      const mine = sum(priced.filter((r) => r.b.issuer === d.key).map(through)), limit = fr(BigInt(percent), 100n), open = add(total, mul(named, [-1n, 1n]));
      const over = (x) => less(limit, div(x, total));
      // Try the ends of what each unpriced part may be worth: nothing, or far more than all the rest. The limit sees the part that
      // cannot be looked through on its own, and it may be anyone's. A breach in every case is a breach.
      const HUGE = fr(10n ** 12n, 1n), lost = rows.filter((r) => r.value === null), sure = total[0] !== 0n && over(mine)
        && lost.every((r) => { const into = r.b.issuer === d.key && (r.w?.share ?? "1") === "1" ? [1n, 1n] : [0n, 1n]; return less(limit, div(add(mine, mul(HUGE, into)), add(total, HUGE))); });
      if (missing && sure) certain++;
      const want = total[0] === 0n || (missing && !sure) ? "indeterminate" : missing ? "breach" : over(mine) ? "breach" : over(add(mine, open)) ? "indeterminate" : "clear";
      seen[want]++;
      if (d.state !== want || (d.share && !same(Q(d.share), div(mine, total)))) bad = { i, d, want, rows, percent };
    }
  }
  check(`holdings keep the exact total and give the limit of a direct sum, on 1500 random portfolios (${Object.entries(seen).map(([k, n]) => `${n} ${k}`).join(", ")})`, !bad && Object.values(seen).every((n) => n > 100) && certain > 20, bad ?? certain);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
