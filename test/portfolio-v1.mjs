// Private portfolio routes and stored snapshots (#847), and the plan's wallet
// limits carried into portfolios (#1024): worker/handlers/portfolio-v1.js
// through handleV1, on migrations 0056, 0059 and 0069.
//
// Every user, address, block and price is invented. No network, no chain read.
// Standalone: node --import ./test/lib/net-guard.mjs test/portfolio-v1.mjs
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { handleAccountRiskV1 } from "../worker/handlers/account-risk-v1.js";
import { handleStripeWebhook } from "../worker/handlers/billing.js";
import { signSessionToken, eip191Digest } from "../worker/lib/auth.js";
import { handleAuthNonce } from "../worker/handlers/auth-siwe.js";
import { handleWalletLink, handleWalletUnlink } from "../worker/handlers/wallets.js";
import { handleWatchedWalletsAdd, handleWatchedWalletsDelete } from "../worker/handlers/watched-wallets.js";
import { D1MembershipStore } from "../worker/lib/membership-store-d1.js";
import { D1PortfolioViewStore, MAX_PENDING_JOBS } from "../worker/lib/portfolio-view-store-d1.js";
import { D1SharedObservationStore } from "../worker/lib/shared-observation-store-d1.js";
import { syncPlanMembership } from "../worker/lib/plan-membership-sync.js";
import { CEILINGS } from "../worker/handlers/portfolio-v1.js";
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { defaultLayout, previewModel } from "../assets/js/pro/composer.js";
import { toCSV, toJSON, toPrintHTML } from "../assets/js/pro/export.js";
import { collectAccountExport } from "../worker/lib/account-export.js";
import { eraseAccountRiskData } from "../worker/lib/account-delete.js";
import * as R from "../worker/lib/registry.js";
import { mintId } from "../worker/lib/ids.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { secp256k1 } from "@noble/curves/secp256k1";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const KEY = "test-session-key", DAY = 86_400_000, MIN = 60_000;
const ON = { PORTFOLIO_API_ENABLED: "true" };
const W = (h) => "0x" + h.repeat(40).slice(0, 40);
const acct = (h, chain = 1) => `eip155:${chain}:${W(h)}`;
let clock = Math.floor(Date.now() / MIN) * MIN;
const START = clock;

function world({ linked = ["a1"], watched = ["d1", "d2"], tier = "pro" } = {}) {
  const db = new D1(fileURLToPath(new URL("../migrations", import.meta.url)));
  const run = (q, ...v) => db.db.prepare(q).run(...v);
  const all = (q, ...v) => db.db.prepare(q).all(...v);
  for (const [u, primary] of [["usr_a", "a1"], ["usr_b", "b1"]]) {
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, W(primary));
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u.slice(-1), u, W(primary), START - DAY, START + 30 * DAY, START);
    run("INSERT INTO subscriptions (user_id, tier, status, stripe_customer_id, created_at, updated_at) VALUES (?, ?, 'active', ?, 1, 1)", u, tier, "cus_" + u);
  }
  linked.forEach((h, i) => run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_a', ?, '', '', ?, 1)", W(h), i + 1));
  watched.forEach((h, i) => run("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, 'usr_a', ?, ?)", "w" + h, W(h), i + 1));
  run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_b', ?, '', '', 1, 1)", W("b1"));
  async function call(method, path, body, { sid = "ses_a", env = ON, v, headers = {} } = {}) {
    const res = await handleV1(new Request("https://defiscoring.test/api/v1" + path, { method,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      headers: { ...(sid ? { cookie: "ds_session=" + signSessionToken(sid, KEY) } : {}), ...(v === undefined ? {} : { "if-match": `"${v}"` }), ...headers } }),
    { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ...env }, { now: () => clock });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }
  const membership = new D1MembershipStore(db, { clock: () => clock });
  const views = new D1PortfolioViewStore(db, membership, { clock: () => clock });
  const create = async (name = "Main", o) => (await call("POST", "/portfolios", { name }, o)).body.portfolio.portfolio_id;
  const join = (id, h, source, v, extra = {}) => call("POST", `/portfolios/${id}/members`, { op: "join", chain: 1, address: W(h), source, ...extra }, { v });
  const n = (t) => all(`SELECT COUNT(*) AS n FROM ${t}`)[0].n;
  const rule = (id, status = "active", user = "usr_a") => run(`INSERT INTO subject_alert_rules (id, user_id, target_type, target_id, metric, comparator, trigger_level, clear_level, status, version, created_at, updated_at)
    VALUES (?, ?, 'portfolio', ?, 'largest_exposure', 'above', 50, 40, ?, 1, 1, 1)`, `sar_${user}_${id}_${status}`, user, id, status);
  return { db, run, all, call, views, membership, create, join, n, rule };
}

/* ---------- gate, session, method ---------- */
{
  const w = world();
  const off = await w.call("GET", "/portfolios", undefined, { env: {} });
  check("off by default: the typed 404", off.status === 404 && off.body.data?.error?.code === "not_found", off);
  const id = "prt_" + "z".repeat(26);
  const probes = [["GET", "/portfolios"], ["POST", "/portfolios"], ["GET", `/portfolios/${id}`], ["DELETE", `/portfolios/${id}`], ["GET", `/portfolios/${id}/members`], ["POST", `/portfolios/${id}/members`],
    ["POST", `/portfolios/${id}/members/revert`], ["POST", `/portfolios/${id}/imports`], ["GET", `/portfolios/${id}/imports/run_x`], ["POST", `/portfolios/${id}/imports/run_x/confirm`],
    ["GET", `/portfolios/${id}/snapshots`], ["POST", `/portfolios/${id}/snapshots`], ["GET", `/portfolios/${id}/snapshots/job_x`], ["GET", "/portfolio-capacity"], ["POST", "/portfolio-capacity"]];
  const codes = [];
  for (const [m, p] of probes) codes.push((await w.call(m, p, m === "POST" ? {} : undefined, { sid: null })).status);
  check("every route needs a session", codes.every((c) => c === 401), codes);
  const pf = await w.create();
  w.run("DELETE FROM sessions WHERE id = 'ses_a'");
  check("a revoked session reads and writes nothing", (await w.call("GET", `/portfolios/${pf}/members`)).status === 401 && (await w.join(pf, "a1", "linked", 0)).status === 401 && w.n("portfolio_membership_events") === 0);
  check("wrong method: 405 with the allowed ones", (await w.call("PUT", "/portfolios")).headers.get("allow") === "GET, POST");
  check("a path this handler does not own is still the typed 404", (await w.call("GET", `/portfolios/${pf}/lookthrough`)).body.data?.error?.code === "not_found");
}

/* ---------- portfolios, members, isolation ---------- */
{
  const w = world({ linked: ["a1", "a2"], tier: "plus" });
  const pf = await w.create(), theirs = await w.create("Theirs", { sid: "ses_b" });
  const mine = await w.call("GET", "/portfolios");
  check("a list holds the account's own portfolios only, never cached", mine.body.portfolios.length === 1 && mine.body.portfolios[0].portfolio_id === pf && mine.headers.get("cache-control") === "no-store", mine.body);
  const j = await w.join(pf, "a1", "linked", 0);
  check("a linked wallet joins: version 1, ETag, primary role taken from the account", j.status === 200 && j.body.version === 1 && j.headers.get("etag") === '"1"' && j.body.members[0].role === "primary_login" && j.body.members[0].proven === false, j);
  check("the observation index follows the change", w.all("SELECT account_id FROM shared_observation_subscriptions").map((r) => r.account_id).join() === acct("a1"));

  const missing = "prt_" + "z".repeat(26), diff = [];
  const writes = [["GET", ""], ["DELETE", ""], ["GET", "/members"], ["POST", "/members", { op: "join", chain: 1, address: W("b1"), source: "linked" }], ["POST", "/members/revert", { seq: 1 }],
    ["POST", "/imports", { format: "csv", text: "asset_id,quantity\nast_x,1\n" }], ["GET", "/imports/run_x"], ["DELETE", "/imports/run_x"], ["POST", "/imports/run_x/confirm", {}],
    ["GET", "/snapshots"], ["POST", "/snapshots", {}], ["GET", "/snapshots/job_x"]];
  for (const [m, p, b] of writes) for (const v of [undefined, 0, 1, 7]) {
    const a = await w.call(m, `/portfolios/${pf}${p}`, b, { sid: "ses_b", v }), z = await w.call(m, `/portfolios/${missing}${p}`, b, { sid: "ses_b", v });
    if (a.status !== z.status || !eq(a.body, z.body) || !(a.status === 404 || (a.status === 428 && v === undefined))) diff.push([m, p, v, a.status, z.status]);
  }
  check("another account's portfolio answers exactly like a missing one, at any version", diff.length === 0, diff);
  check("and nothing of either account changed", (await w.call("GET", `/portfolios/${pf}/members`)).body.version === 1 && (await w.call("GET", `/portfolios/${theirs}/members`, undefined, { sid: "ses_b" })).body.version === 0);

  check("a write without If-Match is 428", (await w.join(pf, "a2", "linked", undefined)).status === 428);
  const [r1, r2] = await Promise.all([w.join(pf, "a2", "linked", 1), w.join(pf, "d1", "watched", 1)]);
  check("two editors at the same version: one is stored, the other is 409 stale", eq([r1.status, r2.status].sort(), [200, 409]) && w.n("portfolio_membership_events") === 2, [r1.body, r2.body]);
  let v = 2;
  const bad = [];
  for (const [name, extra, code] of [["role", { role: "member" }, 400], ["proof", { proof: true }, 400], ["flags", { flags: { proof: true } }, 400], ["recovery_path", { recovery_path: true }, 400], ["balance", { balance: "1" }, 400],
    ["future", { effective_at: new Date(clock + MIN).toISOString() }, 400], ["no zone", { effective_at: "2026-01-01T00:00:00" }, 400], ["purpose", { purpose: "trade" }, 400], ["monitor", { monitor: "yes" }, 400]]) {
    const r = await w.join(pf, "d2", "watched", v, extra);
    if (r.status !== code) bad.push([name, r.status, r.body]);
  }
  check("a role, proof, recovery path, balance or future date from the request is refused", bad.length === 0, bad);
  const seed = await w.call("POST", `/portfolios/${pf}/members`, { op: "join", chain: 1, address: W("d2"), source: "watched", private_key: "test-not-a-key" }, { v });
  check("a private key is refused, not echoed and not stored", seed.body.error === "secret_material_refused" && !JSON.stringify(seed.body).includes("test-not-a-key") && !JSON.stringify(w.all("SELECT * FROM portfolio_membership_events")).includes("test-not-a-key"));
  check("a wallet that is not on the account cannot join", (await w.join(pf, "c9", "watched", v)).body.error === "wallet_not_on_account");
  check("joining twice, or removing a non-member, is refused", (await w.join(pf, "a1", "linked", v)).body.error === "already_member"
    && (await w.call("POST", `/portfolios/${pf}/members`, { op: "remove", chain: 1, address: W("d2") }, { v })).body.error === "not_a_member");

  const del = (h, extra) => w.call("POST", `/portfolios/${pf}/members`, { op: "remove", chain: 1, address: W(h), ...extra }, { v });
  check("the sign-in wallet cannot be removed here", (await del("a1")).body.error === "primary_login_requires_recovery");
  const out = await w.call("POST", `/portfolios/${pf}/members`, { op: "correct", chain: 1, address: W("a1"), source: "linked", include: false }, { v });
  v = out.body.version;
  check("it can be left out of the totals, and is still listed", out.status === 200 && out.body.members.find((m) => m.account_id === acct("a1")).included === false, out.body);
  check("leaving it out first does not open a way to remove it", (await del("a1")).body.error === "primary_login_requires_recovery");
  const second = r1.status === 200 ? "a2" : "d1";
  clock += MIN;
  check("a change dated before the wallet's latest one is refused, not stored without effect", (await del(second, { effective_at: new Date(START - DAY).toISOString() })).body.error === "superseded_by_later_change");
  const gone = await del(second); v = gone.body.version;
  const back = await w.call("POST", `/portfolios/${pf}/members/revert`, { seq: v }, { v });
  check("a removal can be reverted; both stay in the history", gone.status === 200 && back.status === 200 && back.body.members.some((m) => m.account_id === acct(second)) && w.n("portfolio_membership_events") === v + 1, back.body);
  check("reverting it twice is refused", (await w.call("POST", `/portfolios/${pf}/members/revert`, { seq: v }, { v: v + 1 })).body.error === "already_reverted");
  const past = await w.call("GET", `/portfolios/${pf}/members?at=${encodeURIComponent(new Date(START - 1).toISOString())}`);
  check("the members at an earlier time are the ones held then", past.body.members.length === 0 && past.body.version === v + 1, past.body);

  for (let i = 1; i < CEILINGS.portfolios; i++) await w.create("P" + i);
  const over = await w.call("POST", "/portfolios", { name: "one too many" });
  check("portfolios per account are bounded", over.status === 409 && over.body.error === "too_many_portfolios", over.body);
  await w.call("DELETE", `/portfolios/${pf}`);
  check("deleting a portfolio stops observing wallets nobody else holds", w.n("shared_observation_subscriptions") === 0 && w.all("SELECT active FROM shared_observation_jobs").every((r) => r.active === 0) && w.n("portfolio_membership_events") === 0);
}

/* ---------- imports ---------- */
{
  const w = world();
  const pf = await w.create();
  const ast = "ast_" + "1".repeat(26);
  const p1 = await w.call("POST", `/portfolios/${pf}/imports`, { format: "csv", label: "May file", text: `chain,contract,quantity\nethereum,${W("e1")},1.50\n` });
  check("a preview stores no holding and keeps an unknown contract visible", p1.status === 201 && p1.body.preview.warnings[0]?.code === "unknown_asset" && p1.body.preview.positions[0].quantity === "1.50" && w.n("portfolio_positions") === 0, p1.body);
  const again = await w.call("GET", `/portfolios/${pf}/imports/${p1.body.run_id}`);
  check("the preview can be reviewed later", again.body.status === "preview" && eq(again.body.preview, p1.body.preview) && again.body.result === null, again.body);
  const c1 = await w.call("POST", `/portfolios/${pf}/imports/${p1.body.run_id}/confirm`, {}), c2 = await w.call("POST", `/portfolios/${pf}/imports/${p1.body.run_id}/confirm`, {});
  check("confirming twice writes once", c1.status === 200 && c2.body.already_confirmed === true && eq(c1.body.written, c2.body.written) && w.n("portfolio_positions") === 1, [c1.body, c2.body]);
  check("a confirmed import cannot be discarded", (await w.call("DELETE", `/portfolios/${pf}/imports/${p1.body.run_id}`)).status === 409);
  const sources = w.n("portfolio_sources");
  const neg = await w.call("POST", `/portfolios/${pf}/imports`, { format: "csv", text: `chain,contract,quantity\nethereum,${W("e1")},-1\n` });
  check("a refused file names the row and leaves no empty source behind", neg.status === 400 && neg.body.rows[0].row === 1 && w.n("portfolio_sources") === sources, neg.body);
  const p2 = await w.call("POST", `/portfolios/${pf}/imports`, { source_id: p1.body.source_id, format: "json", text: JSON.stringify([{ symbol: "ZZZ", quantity: "2" }]) });
  const unchosen = await w.call("POST", `/portfolios/${pf}/imports/${p2.body.run_id}/confirm`, {});
  check("a ticker is never resolved for the user", p2.body.preview.needs_choice.length === 1 && unchosen.body.error === "choices_incomplete" && w.n("portfolio_positions") === 1, unchosen.body);
  check("a preview can be discarded, twice", (await w.call("DELETE", `/portfolios/${pf}/imports/${p2.body.run_id}`)).status === 200 && (await w.call("DELETE", `/portfolios/${pf}/imports/${p2.body.run_id}`)).status === 200);
  // A contract the registry holds, on the named chain only.
  let at = START - DAY;
  const prov = () => ({ sourceRef: "steward", observedAt: START - DAY, recordedAt: ++at, recordedBy: "steward:test", evidenceLocator: "fixture:registry", evidenceHash: "a".repeat(64) });
  const known = mintId("asset"), ev = { reason: "synthetic fixture" };
  await R.createAsset(w.db, { id: known, status: "active" }, prov(), ev);
  await R.addDeployment(w.db, { id: mintId("deployment"), assetId: known, chainNamespace: "eip155", chainReference: "1", assetNamespace: "erc20", assetReference: W("e2"), decimals: 6 }, prov(), ev);
  await R.addName(w.db, { subjectId: known, nameKind: "display_name", value: "Synthetic Dollar" }, prov(), ev);
  const p3 = await w.call("POST", `/portfolios/${pf}/imports`, { format: "csv", text: `chain,contract,quantity\nethereum,${W("e2")},3\nbase,${W("e2")},4\n` });
  check("a contract resolves on the chain the file names, and nowhere else", eq(p3.body.preview?.positions.map((x) => x.asset_id), [known, null]), p3.body);
  const p4 = await w.call("POST", `/portfolios/${pf}/imports`, { format: "csv", text: `chain,contract,quantity\nethereum,${W("e2")},0.1\nethereum,${W("e2")},0.2\n` });
  const refusedDup = await w.call("POST", `/portfolios/${pf}/imports/${p4.body.run_id}/confirm`, {}), okDup = await w.call("POST", `/portfolios/${pf}/imports/${p4.body.run_id}/confirm`, { accept_duplicates: true });
  check("two rows for one asset are added only after a yes, exactly", refusedDup.body.error === "duplicates_unconfirmed" && okDup.body.merged === 1 && w.all("SELECT quantity FROM portfolio_positions WHERE asset_id = ?", known)[0].quantity === "0.3", [refusedDup.body, okDup.body]);
  { // More checked files than may wait: the oldest one never imported makes room, an imported one never does.
    const full = await w.create("Many checks"), one = (n) => (clock += 1000, w.call("POST", `/portfolios/${full}/imports`, { format: "csv", label: "File " + n, text: `chain,contract,quantity\nethereum,${W("e2")},${n}\n` }));
    const first = await one(1); await w.call("POST", `/portfolios/${full}/imports/${first.body.run_id}/confirm`, {});
    const all = []; for (let n = 2; n <= 30; n++) all.push(await one(n));
    check("30 files checked in a row: none is refused, and the imported one is still there", all.every((r) => r.status === 201) && (await w.call("GET", `/portfolios/${full}/imports/${first.body.run_id}`)).body.status === "confirmed" &&
      (await w.call("GET", `/portfolios/${full}/imports/${all[0].body.run_id}`)).status === 404 && (await w.call("GET", `/portfolios/${full}/imports/${all.at(-1).body.run_id}`)).status === 200, all.map((r) => r.status));
    check("a preview names the assets it recognised", Array.isArray(first.body.assets) && eq(first.body.assets, [{ asset_id: known, label: "Synthetic Dollar" }]), first.body.assets);
  }
  check("a run is found only through its own portfolio", (await w.call("GET", `/portfolios/${await w.create("Other")}/imports/${p1.body.run_id}`)).status === 404);
  check("a file over the row limit is refused before it is read", (await w.call("POST", `/portfolios/${pf}/imports`, { format: "csv", text: "asset_id,quantity\n" + `${ast},1\n`.repeat(201) })).body.error === "file_too_large");
}

/* ---------- snapshots ---------- */
{
  const w = world({ linked: ["a1", "a2"], watched: ["d1"], tier: "plus" });
  const pf = await w.create("EUR book");
  w.run("UPDATE portfolios SET base_currency = 'EUR' WHERE id = ?", pf);
  check("an empty portfolio has nothing to snapshot", (await w.call("POST", `/portfolios/${pf}/snapshots`, {})).body.error === "no_members");
  await w.join(pf, "a1", "linked", 0); await w.join(pf, "d1", "watched", 1, { chain: 59144 });
  const AST = "ast_" + "1".repeat(26);
  w.run("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, created_at) VALUES ('src_1', ?, 'file', 'f', 1)", pf);
  w.run("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES ('run_1', ?, 'src_1', 'confirmed', '{}', 1)", pf);
  w.run("INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, chain, asset_id, raw_ref, quantity, read, provenance_json, created_at) VALUES ('pos_1', ?, 'src_1', 'run_1', 'ethereum', ?, 'x', '1', 'ok', '{}', 1)", pf, AST);
  const cutoff = clock, S = `/portfolios/${pf}/snapshots`;
  clock += 20_000;
  const a = await w.call("POST", S, {}), b = await w.call("POST", S, {}), c = await w.call("POST", S, { cutoff: new Date(cutoff).toISOString() });
  const job = a.body.job.job_id;
  check("a request answers 202 with an opaque job id and where to read it", a.status === 202 && /^job_[0-9a-f]{24}$/.test(job) && a.headers.get("location") === `/api/v1${S}/${job}`, a);
  check("repeated requests find the same job", b.body.job.job_id === job && c.body.job.job_id === job && w.n("portfolio_view_jobs") === 1);
  check("the sources it needs are fixed before anything is read", eq(a.body.job.required.map((q) => `${q.kind}|${q.key}`), ["fx|USD/EUR", `market|${AST}`, `token|${AST}`, `wallet|${acct("a1")}`, `wallet|${acct("d1", 59144)}`]), a.body.job.required);
  check("a job nobody has read yet is pending, with no figure", a.body.job.state === "pending" && a.body.view === null && a.body.versions.length === 0);
  for (const k of ["reads", "rows", "price", "policy", "membership_version"]) check(`a request cannot supply ${k}`, (await w.call("POST", S, { [k]: 1 })).status === 400);
  check("a cutoff in the future is refused", (await w.call("POST", S, { cutoff: new Date(clock + 1).toISOString() })).status === 400);

  const br = (height, hash, parent_hash) => ({ height, hash, parent_hash });
  const reads = (over = {}) => [
    { kind: "wallet", key: acct("a1"), outcome: "ok", observed_at: cutoff - 5000, chain: "eip155:1", branch: br(100, "0xh100"), rows: [{ asset_id: AST, quantity: "1.5" }], input_hash: "in1" },
    { kind: "wallet", key: acct("d1", 59144), outcome: "ok", observed_at: cutoff - 4000, chain: "eip155:59144", branch: br(7, "0xl7"), rows: [], input_hash: "in2" },
    { kind: "market", key: AST, outcome: "ok", observed_at: cutoff - 3000, chain: "eip155:1", branch: br(101, "0xh101", "0xh100"), rows: [{ price: "3000.00" }], input_hash: "in3" },
    { kind: "token", key: AST, outcome: "ok", observed_at: cutoff, rows: [{ decimals: 18 }], input_hash: "in4" },
    { kind: "fx", key: "USD/EUR", outcome: "ok", observed_at: cutoff - 1000, rows: [{ rate: "0.92" }], input_hash: "in5" },
  ].map((r) => ({ ...r, ...(over[`${r.kind}|${r.key}`] || {}) }));
  const s1 = await w.views.sealJob(job, reads()), s2 = await w.views.sealJob(job, reads());
  check("two successful refreshes seal one complete view", s1.status === "complete" && s2.already_sealed && s2.view_hash === s1.view_hash && w.n("portfolio_views") === 1, [s1, s2]);
  const got = await w.call("GET", `${S}/${job}`), bot = await w.call("GET", `${S}/${job}?audience=assistant`);
  const part = (r, k) => r.body.view.partitions.find((p) => `${p.kind}|${p.key}` === k);
  check("browser and read-only assistant get the same sealed view", got.status === 200 && got.body.view.status === "complete" && eq(got.body.view, bot.body.view) && !JSON.stringify(got.body).includes("usr_a"), got.body);
  check("an empty wallet is absent, a known zero", part(got, `wallet|${acct("d1", 59144)}`).state === "absent");
  check("an unknown audience or view is refused", (await w.call("GET", `${S}/${job}?audience=public`)).status === 400 && (await w.call("GET", `${S}/${job}?view=sha256:none`)).status === 404);
  check("a job is read only by its owner and through its own portfolio", (await w.call("GET", `${S}/${job}`, undefined, { sid: "ses_b" })).status === 404 && (await w.call("GET", `/portfolios/${await w.create("X")}/snapshots/${job}`)).status === 404);
  const fixed = { [`market|${AST}`]: { rows: [{ price: "3001.00" }], input_hash: "in3b" } };
  const silent = await w.views.sealJob(job, reads(fixed)), corr = await w.views.sealJob(job, reads(fixed), { correction: true });
  check("different evidence never replaces a sealed view unasked", silent.error === "already_sealed" && corr.seq === 2, [silent, corr]);
  const now2 = await w.call("GET", `${S}/${job}`), old = await w.call("GET", `${S}/${job}?view=${encodeURIComponent(s1.view_hash)}`);
  check("the corrected view names the one it replaces, and the original still reads as it was", now2.body.versions[1].supersedes === s1.view_hash && part(now2, `market|${AST}`).rows[0].price === "3001.00"
    && part(old, `market|${AST}`).rows[0].price === "3000.00" && old.body.superseded && !now2.body.superseded, now2.body.versions);
  const again = await w.views.sealJob(job, reads(fixed), { correction: true });
  check("the same correction again changes nothing", again.already_sealed && again.seq === 2, again);
  let kept = 0;
  for (const q of ["UPDATE portfolio_views SET status = 'complete'", "UPDATE portfolio_view_jobs SET cutoff = 1", "INSERT INTO portfolio_views (job_id, seq, view_hash, status, supersedes, view_json, sealed_at) VALUES ('" + job + "', 4, 'h', 'complete', 'x', '{}', 1)"]) try { w.run(q); } catch { kept++; }
  check("the database refuses to edit a job or view, or to skip a version", kept === 3, kept);
  const before = JSON.stringify([w.all("SELECT * FROM portfolio_view_jobs"), w.all("SELECT * FROM portfolio_views")]);
  for (const q of ["INSERT OR REPLACE INTO portfolio_view_jobs SELECT job_id, user_id, portfolio_id, 9, 1, 'x', '{}', '{}', '[]', 1 FROM portfolio_view_jobs", "INSERT OR REPLACE INTO portfolio_views SELECT job_id, seq, view_hash, 'complete', supersedes, '{}', 1 FROM portfolio_views"]) try { w.run(q); } catch { /* refused */ }
  check("nor can a replacing insert rewrite them", JSON.stringify([w.all("SELECT * FROM portfolio_view_jobs"), w.all("SELECT * FROM portfolio_views")]) === before);

  // Each case is its own job, at its own cutoff.
  const caseAt = async (over, mutate = (x) => x) => {
    clock += MIN;
    const t = clock, j = (await w.call("POST", S, { cutoff: new Date(t).toISOString() })).body.job.job_id;
    const shifted = reads(over).map((r) => ({ ...r, observed_at: r.late ? t + 1 : t - 1000 }));
    const s = await w.views.sealJob(j, mutate(shifted));
    return { s, r: await w.call("GET", `${S}/${j}`) };
  };
  const oracle = await caseAt({ [`market|${AST}`]: { outcome: "failed" } });
  check("a missing oracle leaves the view partial, with no price shown", oracle.s.status === "partial" && part(oracle.r, `market|${AST}`).rows === null && oracle.r.body.view.missing[0].reason === "failed", oracle.r.body.view?.missing);
  const late = await caseAt({ "fx|USD/EUR": { late: true } });
  check("a late rate is left out and named", late.s.status === "partial" && eq(late.r.body.view.missing.map((m) => m.reason), ["late"]), late.r.body.view?.missing);
  const unread = await caseAt({}, (x) => x.filter((r) => r.key !== acct("d1", 59144)));
  check("an unread wallet is unread, not empty", unread.s.status === "partial" && part(unread.r, `wallet|${acct("d1", 59144)}`).state === "unread");
  const mixed = await caseAt({ [`market|${AST}`]: { branch: br(101, "0xh101b", "0xother") } });
  check("inputs from two chain branches are rejected and show no rows", mixed.s.status === "rejected" && mixed.r.body.view.partitions === null, mixed.r.body.view);
  const fresh = await caseAt({ [`wallet|${acct("a1")}`]: { rows: [{ asset_id: AST, quantity: "1" }, { asset_id: "ast_" + "2".repeat(26), quantity: "9" }] } });
  check("a holding first found by the read, with no price asked for, keeps the view partial", fresh.s.status === "partial" && fresh.r.body.view.missing[0].reason === "not_in_manifest", fresh.r.body.view?.missing);
  const v = (await w.call("GET", `/portfolios/${pf}/members`)).body.version;
  await w.join(pf, "a2", "linked", v, { chain: 424242 });
  const chain = await caseAt({}, (x) => [...x, { kind: "wallet", key: acct("a2", 424242), outcome: "ok", observed_at: clock - 1, rows: [], input_hash: "in9" }]);
  check("a chain we do not support is never complete, whatever is supplied for it", chain.s.status === "partial" && chain.r.body.view.missing[0].reason === "unsupported_chain", chain.r.body.view?.missing);
  const older = await w.call("GET", `${S}/${job}`);
  check("an older snapshot keeps its members and says the portfolio has changed since", older.body.job.membership_changed_since === true && older.body.job.required.length === 5);

  await w.call("POST", `/portfolios/${pf}/members`, { op: "correct", chain: 59144, address: W("d1"), source: "watched", monitor: false }, { v: v + 1 });
  const paused = await caseAt({});
  check("a paused wallet is named, and evidence for it is not used", eq(paused.r.body.job.not_monitored, [acct("d1", 59144)]) && paused.s.status === "partial" && part(paused.r, `wallet|${acct("d1", 59144)}`).state === "unread", paused.r.body.job);
  let last;
  for (let i = 0; i <= MAX_PENDING_JOBS; i++) { clock += MIN; last = await w.call("POST", S, {}); }
  check("unread jobs per account are bounded", last.status === 429 && last.body.error === "too_many_pending", last.body);

  // Export and erasure hold the new tables.
  const dump = JSON.stringify(await collectAccountExport(w.db, "usr_a"));
  check("the account export holds the jobs and every sealed version", dump.includes(job) && dump.includes(s1.view_hash) && dump.includes(corr.view_hash));
  await eraseAccountRiskData(w.db, "usr_a");
  check("account deletion removes them", w.n("portfolio_view_jobs") === 0 && w.n("portfolio_views") === 0);
}

/* ---------- a member change keeps the plan hold and the alert lane (#1024, #848) ---------- */
{
  const w = world({ linked: ["a1", "a2", "a3"], watched: ["d1", "d2"], tier: "plus" });
  const pf = await w.create();
  let v = 0;
  for (const h of ["a1", "a2", "a3"]) v = (await w.join(pf, h, "linked", v)).body.version;
  v = (await w.join(pf, "d1", "watched", v)).body.version;
  const observed = () => w.all("SELECT DISTINCT account_id FROM shared_observation_subscriptions ORDER BY account_id").map((r) => r.account_id.slice(-2)).join();
  const lanes = () => w.all("SELECT lane, COUNT(*) AS n FROM shared_observation_jobs WHERE active = 1 GROUP BY lane ORDER BY lane").map((r) => `${r.lane}:${r.n}`).join();
  w.rule(pf);
  await new D1SharedObservationStore(w.db, w.membership, { clock: () => clock }).syncBook("usr_a", pf);
  check("before: every wallet is read in the alert lane", observed() === "a1,a2,a3,d1" && lanes() === "risk_alert:4", [observed(), lanes()]);
  const edit = (body) => w.call("POST", `/portfolios/${pf}/members`, { chain: 1, ...body }, { v });
  let r = await edit({ op: "correct", address: W("d1"), source: "watched", purpose: "report" }); v = r.body.version;
  check("a member change leaves the reads in the alert lane", r.status === 200 && lanes() === "risk_alert:4", lanes());
  r = await edit({ op: "join", address: W("d2"), source: "watched" }); v = r.body.version;
  check("a wallet that joins an alerting portfolio is read in the alert lane", r.status === 200 && lanes() === "risk_alert:5", lanes());

  w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'");
  await syncPlanMembership({ HEALTH_DB: w.db, ...ON }, "usr_a");
  check("over the plan and nothing chosen: only the watched wallets are read", observed() === "d1,d2", observed());
  const after = [];
  for (const body of [{ op: "correct", address: W("d1"), source: "watched", purpose: "monitor" }, { op: "correct", address: W("a1"), source: "linked", include: false }, { op: "remove", address: W("d2") }, { op: "join", address: W("d2"), source: "watched" }]) {
    clock += MIN;
    r = await edit(body); v = r.body.version ?? v;
    after.push([body.op, r.status, observed()]);
  }
  check("no edit starts reading a linked wallet before the choice is made", after.every(([, s, o]) => s === 200 && !o.includes("a")), after);
  clock += MIN;
  const undo = await w.call("POST", `/portfolios/${pf}/members/revert`, { seq: v }, { v }); v = undo.body.version ?? v;
  check("neither does undoing a change", undo.status === 200 && !observed().includes("a"), [undo.status, undo.body, observed()]);
  check("an edit chooses nothing for the account", (await w.call("GET", "/portfolio-capacity")).body.selection_required === true);
  check("the wallets still read stay in the alert lane", /^risk_alert:\d+$/.test(lanes()), lanes());

  // The plan ran out with no event: the edit is the first thing to notice.
  const q = world({ linked: ["a1", "a2"], watched: ["d1"], tier: "plus" });
  const p2 = await q.create();
  await q.join(p2, "a1", "linked", 0); await q.join(p2, "a2", "linked", 1);
  q.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'");
  const late = await q.join(p2, "d1", "watched", 2);
  check("an edit after a plan ran out unnoticed applies the hold", late.status === 200 && q.all("SELECT account_id FROM shared_observation_subscriptions").map((x) => x.account_id.slice(-2)).join() === "d1", late.body);

  // The change is stored even when the plan cannot be applied afterwards.
  const f = world({ linked: ["a1"] }), p3 = await f.create();
  f.db.db.exec("CREATE TRIGGER fail_index BEFORE INSERT ON shared_observation_subscriptions BEGIN SELECT RAISE(ABORT, 'index down'); END");
  const kept = await f.join(p3, "a1", "linked", 0);
  check("a failed index update does not undo or refuse the change", kept.status === 200 && kept.body.version === 1 && f.n("portfolio_membership_events") === 1, kept.body);
}

/* ---------- two requests at once, and the lane after a hold (#1024, #848) ---------- */
{
  const read = (w) => w.all("SELECT account_id AS a, alerting AS al FROM shared_observation_subscriptions ORDER BY a").map((r) => r.a.slice(-2) + (r.al ? "!" : "")).join();
  const lanes = (w) => w.all("SELECT DISTINCT lane FROM shared_observation_jobs WHERE active = 1").map((r) => r.lane).join();
  const sync = (w) => syncPlanMembership({ HEALTH_DB: w.db, ...ON }, "usr_a");
  const plus = async () => { const w = world({ linked: ["a1", "a2"], watched: ["d1"], tier: "plus" }), id = await w.create(); await w.join(id, "a1", "linked", 0); await w.join(id, "a2", "linked", 1); clock += MIN; return { w, id }; };
  // Stops the next index write until `during` has finished, as a slower request would.
  const overtake = (w, during) => { const batch = w.db.batch.bind(w.db); w.db.batch = async (st) => { if (st.some((x) => /INTO shared_observation_subscriptions/.test(x.sql))) { w.db.batch = batch; await during(); } return batch(st); }; };

  { const { w, id } = await plus(); let inner;
    overtake(w, async () => { inner = await w.call("POST", `/portfolios/${id}/members`, { op: "remove", chain: 1, address: W("a2") }, { v: 3 }); });
    const r = await w.join(id, "d1", "watched", 2);
    check("a wallet removed while another edit is still finishing is not read", r.status === 200 && inner.status === 200 && read(w) === "a1,d1", [r.body, inner.body, read(w)]); }
  { const { w, id } = await plus();
    overtake(w, () => w.call("POST", `/portfolios/${id}/members`, { op: "remove", chain: 1, address: W("a2") }, { v: 2 }));
    await sync(w);
    check("a slower rebuild does not bring back a wallet removed meanwhile", read(w) === "a1" && w.n("portfolio_membership_events") === 3, read(w)); }
  { const { w, id } = await plus();
    // One wallet unread and one watched wallet not yet indexed, so an overtaken write has something to add and something to delete.
    await sync(w); await w.membership.applyChange("usr_a", id, { op: "remove", chain: 1, address: W("a2"), effective_at: clock, known_at: clock, actor: "usr_a" }, { expected_version: 2 });
    await w.membership.applyChange("usr_a", id, { op: "join", chain: 1, address: W("d1"), source: "watched", effective_at: clock, known_at: clock, actor: "usr_a" }, { expected_version: 3 });
    const store = new D1SharedObservationStore(w.db, w.membership, { clock: () => clock }), batch = w.db.batch.bind(w.db);
    const state = () => [read(w), w.n("shared_observation_jobs")], seen = []; let first = true;
    w.db.batch = async (st) => {
      if (!first || !st.some((x) => /INTO shared_observation_subscriptions/.test(x.sql))) return batch(st);
      first = false; seen.push(state());
      // The other request changes the membership and dies before its own sync.
      await w.membership.applyChange("usr_a", id, { op: "remove", chain: 1, address: W("d1"), effective_at: clock, known_at: clock, actor: "usr_a" }, { expected_version: 4 });
      const out = await batch(st); seen.push(state()); return out;
    };
    const r = await store.syncBook("usr_a", id);
    check("a write from an overtaken membership version adds and deletes nothing", eq(seen[0], ["a1,a2", 2]) && eq(seen[1], seen[0]), seen);
    check("and the rebuild starts again from the newer version, even when nobody else finishes it", r.ok && r.version === 5 && read(w) === "a1", [r, read(w)]); }
  { const { w } = await plus();
    overtake(w, async () => { w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'"); await sync(w); });
    await sync(w);
    check("a slower rebuild does not undo the hold of a downgrade that finished first", read(w) === "", read(w)); }
  { const { w } = await plus();
    w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'");
    // The slower request has found "nothing chosen yet"; the choice is made and applied before it writes.
    const plan = D1MembershipStore.prototype.applyPlanCapacity; let once = true;
    D1MembershipStore.prototype.applyPlanCapacity = async function (...a) { const r = await plan.apply(this, a); if (once) { once = false; await w.call("POST", "/portfolio-capacity", { selection: [W("a1")] }); } return r; };
    try { await sync(w); } finally { D1MembershipStore.prototype.applyPlanCapacity = plan; }
    check("a slower rebuild does not put back the hold after the owner has chosen", read(w) === "a1", read(w)); }
  { const { w, id } = await plus();
    const apply = D1MembershipStore.prototype.applyPlanCapacity;
    D1MembershipStore.prototype.applyPlanCapacity = async () => ({ ok: false, error: "stale_version", http: 409 });
    let r; try { r = await w.call("POST", `/portfolios/${id}/members`, { op: "remove", chain: 1, address: W("a2") }, { v: 2 }); await w.join(id, "d1", "watched", 3); } finally { D1MembershipStore.prototype.applyPlanCapacity = apply; }
    check("when the plan cannot be applied, a removed wallet stops being read and no new one starts", r.status === 200 && read(w) === "a1", read(w));
    await sync(w);
    check("the next successful sync starts the wallet that was added", read(w) === "a1,d1", read(w)); }
  { const { w, id } = await plus();
    w.rule(id); await sync(w);
    const before = read(w); w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'"); await sync(w);
    const held = read(w); await w.call("POST", "/portfolio-capacity", { selection: [W("a1")] });
    check("after a hold and the owner's choice, the portfolio is back in the alert lane", before === "a1!,a2!" && held === "" && read(w) === "a1!" && lanes(w) === "risk_alert", [before, held, read(w), lanes(w)]); }
  { const { w, id } = await plus();
    w.rule(id, "paused"); w.rule(id, "active", "usr_b"); await sync(w);
    check("a paused rule, or another account's rule naming the portfolio, does not use the alert lane", read(w) === "a1,a2" && lanes(w) === "background", [read(w), lanes(w)]);
    const seen = [];
    const store = new D1SharedObservationStore(w.db, w.membership, { clock: () => clock });
    w.rule(id); await store.refreshAlertLanes("usr_a"); seen.push(read(w), lanes(w));
    w.run("DELETE FROM subject_alert_rules WHERE user_id = 'usr_a'"); await store.refreshAlertLanes("usr_a"); seen.push(read(w), lanes(w));
    check("the lane follows the rule when it is created and deleted", eq(seen, ["a1!,a2!", "risk_alert", "a1,a2", "background"]), seen); }
  { const { w, id } = await plus();
    await sync(w);
    const rules = async (method, path, body, v, env = ON) => { const r = await handleAccountRiskV1(new Request("https://defiscoring.test/api/v1/alerts/rules" + path, { method, body: body && JSON.stringify(body),
      headers: { cookie: "ds_session=" + signSessionToken("ses_a", KEY), ...(v ? { "if-match": String(v) } : {}) } }), { HEALTH_DB: w.db, SESSION_HMAC_KEY: KEY, ...env }, { portfolioSeries: async () => true }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };
    const body = { subject_type: "portfolio", subject_id: id, metric: "portfolio.unpriced_share", comparator: "above", trigger: 20, clear: 15, channels: [] };
    const seen = [lanes(w)];
    const made = await rules("POST", "", body); seen.push(lanes(w));
    const rid = made.body.rule?.id, v = made.body.rule?.version;
    const paused = await rules("PUT", "/" + rid, { ...body, status: "paused" }, v); seen.push(lanes(w));
    const back = await rules("PUT", "/" + rid, { ...body, status: "active" }, paused.body.rule?.version); seen.push(lanes(w));
    await rules("DELETE", "/" + rid); seen.push(lanes(w));
    check("through the rule routes: create, pause, resume and delete each move the lane at once",
      made.status === 201 && paused.status === 200 && back.status === 200 && eq(seen, ["background", "risk_alert", "background", "risk_alert", "background"]), [made, paused, back, seen]);
    await rules("POST", "", body, undefined, {});
    check("with the portfolio flag off a rule write leaves the schedule alone", lanes(w) === "background", lanes(w)); }
}

/* ---------- plan changes (#1024) ---------- */
{
  const w = world({ linked: ["a1", "a2", "a3"], watched: ["d1", "d2", "d3", "d4", "d5", "d6"], tier: "plus" });
  const pf = await w.create(), pf2 = await w.create("Second"), joined = clock;
  let v = 0;
  for (const h of ["a1", "a2", "a3"]) v = (await w.join(pf, h, "linked", v)).body.version;
  await w.join(pf2, "a2", "linked", 0); await w.join(pf2, "d6", "watched", 1);
  const observed = () => w.all("SELECT DISTINCT account_id FROM shared_observation_subscriptions ORDER BY account_id").map((r) => r.account_id.slice(-2)).join();
  check("before: four wallets observed", observed() === "a1,a2,a3,d6", observed());
  w.run("UPDATE watched_wallets SET created_at = 9 WHERE wallet = ?", W("d6"));

  w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'");
  await syncPlanMembership({ HEALTH_DB: w.db }, "usr_a");
  check("with the variable unset a plan change touches no portfolio", observed() === "a1,a2,a3,d6" && w.n("portfolio_membership_events") === 5);
  clock += MIN;
  await syncPlanMembership({ HEALTH_DB: w.db, ...ON }, "usr_a");
  check("over the plan and nothing chosen: membership is untouched and no linked wallet is observed", w.n("portfolio_membership_events") === 5 && !/a/.test(observed()), observed());
  const cap = (await w.call("GET", "/portfolio-capacity")).body;
  check("capacity says a choice is needed, from the account's one count", cap.selection_required && cap.linked.used === 3 && cap.linked.limit === 1 && cap.linked.over_by === 2 && cap.watched.used === 6 && cap.watched.limit === 5, cap);
  const snap = await w.call("POST", `/portfolios/${pf}/snapshots`, {});
  check("no snapshot until the choice is made", snap.status === 409 && snap.body.error === "selection_required" && snap.body.keep === 1, snap.body);
  check("the choice must be exactly the wallets the plan allows", (await w.call("POST", "/portfolio-capacity", { selection: [W("a1"), W("a2")] })).status === 400 && (await w.call("POST", "/portfolio-capacity", { selection: [W("c9")] })).status === 400);
  const pick = await w.call("POST", "/portfolio-capacity", { selection: [W("a2")] });
  check("the chosen wallet stays; the rest pause in every portfolio, kept with their history", pick.status === 200 && pick.body.paused.length === 3 && pick.body.deleted.length === 0 && observed() === "a2"
    && (await w.call("GET", `/portfolios/${pf}/members`)).body.members.length === 3, [pick.body, observed()]);
  const events = w.n("portfolio_membership_events");
  await syncPlanMembership({ HEALTH_DB: w.db, ...ON }, "usr_a");
  check("the choice stands: applying the plan again changes nothing", w.n("portfolio_membership_events") === events && observed() === "a2" && (await w.call("GET", "/portfolio-capacity")).body.selection_required === false);
  const old = await w.call("POST", `/portfolios/${pf}/snapshots`, { cutoff: new Date(joined).toISOString() });
  check("a cutoff before the downgrade does not bring a paused wallet back", old.status === 202 && eq(old.body.job.not_monitored, [acct("a1"), acct("a3")]), old.body);
  const v2 = (await w.call("GET", `/portfolios/${pf}/members`)).body.version;
  const cheat = await w.call("POST", `/portfolios/${pf}/members`, { op: "correct", chain: 1, address: W("a1"), source: "linked", monitor: true }, { v: v2 });
  check("a paused wallet cannot be switched back on over the limit", cheat.status === 402 && cheat.body.error === "limit_reached", cheat.body);
  const imp = await w.join(pf2, "c7", "imported", (await w.call("GET", `/portfolios/${pf2}/members`)).body.version);
  check("an imported account is listed but never observed, so it cannot pass the limit", imp.status === 200 && imp.body.members.find((m) => m.source === "imported").monitored === false && observed() === "a2", observed());

  // Renewal and a failed payment, as signed Stripe deliveries to the real webhook.
  const env = { HEALTH_DB: w.db, ...ON, STRIPE_WEBHOOK_SECRET: "test-webhook-secret", STRIPE_PRICE_ID_PLUS: "price_plus" };
  const deliver = (type, object, e = env) => {
    const raw = JSON.stringify({ id: "evt_" + ++sent, type, data: { object } }), t = Math.floor(Date.now() / 1000);
    const mac = Buffer.from(hmac(sha256, new TextEncoder().encode(env.STRIPE_WEBHOOK_SECRET), new TextEncoder().encode(`${t}.${raw}`))).toString("hex");
    return handleStripeWebhook(new Request("https://defiscoring.test/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${mac}` }, body: raw }), e);
  };
  let sent = 0;
  const sub = (o = {}) => ({ id: "sub_1", customer: "cus_usr_a", status: "active", current_period_end: Math.floor(START / 1000) + 86400 * 30, metadata: { user_id: "usr_a" }, items: { data: [{ price: { id: "price_plus" } }] }, ...o });
  const up = await deliver("customer.subscription.updated", sub());
  check("a renewal delivered by Stripe resumes what the plan paused", up.status === 200 && observed() === "a1,a2,a3,d6", [up.status, observed()]);
  const down = await deliver("customer.subscription.deleted", sub({ status: "canceled" }));
  check("a cancellation delivered by Stripe stops the linked wallets until a choice is made", down.status === 200 && !/a/.test(observed()), [down.status, observed()]);
  await deliver("customer.subscription.updated", sub());
  w.run("UPDATE subscriptions SET current_period_end = 2 WHERE user_id = 'usr_a'");
  await deliver("invoice.payment_failed", { customer: "cus_usr_a" });
  check("so does a failed payment once the paid period is over", !/a/.test(observed()), observed());
  await deliver("customer.subscription.updated", sub());
  const broken = { ...env, HEALTH_DB: { prepare: (q) => { if (/FROM portfolios|portfolio_membership/.test(q)) throw new Error("test: portfolio tables unavailable"); return w.db.prepare(q); }, batch: (x) => w.db.batch(x) } };
  const quiet = console.error; console.error = () => {};
  const still = await deliver("customer.subscription.deleted", sub({ status: "canceled" }), broken);
  console.error = quiet;
  check("a portfolio failure never blocks the billing change", still.status === 200 && w.all("SELECT status FROM subscriptions WHERE user_id = 'usr_a'")[0].status === "canceled");
}

/* ---------- a snapshot right after a change ---------- */
{
  clock = START + 9 * DAY + 5 * MIN + 20_000;
  const w = world(), id = await w.create();
  await w.join(id, "a1", "linked", 0);
  clock += 5000;
  await w.join(id, "d1", "watched", 1);
  clock += 5000;
  const one = await w.call("POST", `/portfolios/${id}/snapshots`, {}); clock += 2000;
  const two = await w.call("POST", `/portfolios/${id}/snapshots`, {});
  check("a snapshot asked for in the minute a wallet was added includes it, and a second click finds it",
    one.status === 202 && one.body.job.required.filter((x) => x.kind === "wallet").length === 2 && two.body.job.job_id === one.body.job.job_id, [one.body, two.body]);
}

/* ---------- an edit keeps the plan's hold and the alert lane (#1024) ---------- */
{
  const subs = (w) => w.all("SELECT account_id AS a, alerting AS al FROM shared_observation_subscriptions ORDER BY a").map((r) => [r.a.slice(-2), r.al]);
  const w = world({ linked: ["a1", "a2", "a3"], watched: ["d1", "d2"], tier: "plus" }), pf = await w.create();
  let v = 0;
  for (const h of ["a1", "a2", "a3"]) await w.join(pf, h, "linked", v++);
  await w.join(pf, "d1", "watched", v++);
  w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'");
  await syncPlanMembership({ HEALTH_DB: w.db, ...ON }, "usr_a");
  const held = subs(w);
  const edit = await w.join(pf, "d2", "watched", v);
  check("over the plan with no choice made, an unrelated edit does not start observing the held linked wallets", eq(held, [["d1", 0]]) && edit.status === 200 && eq(subs(w), [["d1", 0], ["d2", 0]]), [held, edit.body, subs(w)]);

  const x = world({ linked: ["a1"] }), px = await x.create();
  await x.join(px, "a1", "linked", 0);
  x.run(`INSERT INTO subject_alert_rules (id, user_id, target_type, target_id, metric, comparator, trigger_level, clear_level, status, version, created_at, updated_at)
    VALUES ('sar_x', 'usr_a', 'portfolio', ?, 'm', 'above', 2, 1, 'active', 1, 1, 1)`, px);
  await x.join(px, "d1", "watched", 1);
  check("an edit keeps a portfolio that raises alerts in the alert lane", eq(subs(x), [["a1", 1], ["d1", 1]]) && x.all("SELECT DISTINCT lane FROM shared_observation_jobs").map((r) => r.lane).join() === "risk_alert", [subs(x), x.all("SELECT lane FROM shared_observation_jobs")]);
}

/* ---------- a wallet taken off the account and put back (#1024) ---------- */
{
  const w = world({ linked: ["a1"], watched: ["d1"] }), pf = await w.create();
  const key = new Uint8Array(32).fill(7), addr = "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key, false).slice(1))).toString("hex").slice(-40);
  const env = { HEALTH_DB: w.db, SESSION_HMAC_KEY: KEY, ...ON };
  w.run("UPDATE sessions SET created_at = ? WHERE id = 'ses_a'", Date.now());
  const req = (path, method = "GET", body) => new Request("https://defiscoring.com" + path, { method, headers: { origin: "https://defiscoring.com", cookie: "ds_session=" + signSessionToken("ses_a", KEY) }, body: body && JSON.stringify(body) });
  const link = async () => {
    const { nonce, address_checksum } = await (await handleAuthNonce(req(`/api/auth/nonce?address=${addr}&intent=link`), env)).json();
    const message = `defiscoring.com wants you to sign in with your Ethereum account:\n${address_checksum}\n\nLink this wallet to your DeFi Scoring account.\n\nURI: https://defiscoring.com\nVersion: 1\nChain ID: 1\nNonce: ${nonce}\nIssued At: ${new Date().toISOString()}`;
    const s = secp256k1.sign(eip191Digest(message), key);
    return handleWalletLink(req("/api/wallets/link", "POST", { message, signature: "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16) }), env);
  };
  const first = await link();
  await w.join(pf, "a1", "linked", 0); await w.join(pf, "d1", "watched", 1);
  await w.call("POST", `/portfolios/${pf}/members`, { op: "join", chain: 1, address: addr, source: "linked" }, { v: 2 });
  const read = () => w.all("SELECT account_id FROM shared_observation_subscriptions ORDER BY account_id").map((r) => r.account_id.split(":")[2]).join();
  const all = [W("a1"), W("d1"), addr].sort().join(), start = read();
  await handleWalletUnlink(req("/api/wallets/" + addr, "DELETE"), env, addr);
  await handleWatchedWalletsDelete(req("/x", "DELETE"), env, "wd1");
  const without = read(), again = [(await link()).status, (await handleWatchedWalletsAdd(req("/x", "POST", { wallet: W("d1") }), env)).status];
  check("a wallet unlinked or no longer watched stops being read, and is read again once it is back on the account",
    first.status === 200 && start === all && without === W("a1") && eq(again, [200, 200]) && read() === all, [first.status, start, without, again, read()]);
}

/* ---------- a report over several wallets, from one stored snapshot (#871) ---------- */
{
  const w = world({ linked: ["a1", "a2"], watched: ["d1", "d2"] }), pf = await w.create("Two wallets");
  w.run("UPDATE wallet_connections SET label = 'Main' WHERE wallet_address = ?", W("a1"));
  w.run("UPDATE watched_wallets SET label = ? WHERE wallet = ?", W("d2"), W("d2")); // an address used as a label
  await w.join(pf, "a1", "linked", 0); await w.join(pf, "a2", "linked", 1); await w.join(pf, "d1", "watched", 2); await w.join(pf, "d2", "watched", 3);
  clock += MIN;
  await w.call("POST", `/portfolios/${pf}/members`, { op: "correct", chain: 1, address: W("d2"), source: "watched", include: false }, { v: 4 });
  const [ONE, TWO, OLD, NIL] = ["1", "2", "3", "4"].map((c) => "ast_" + c.repeat(26));
  w.run("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, created_at) VALUES ('src_1', ?, 'file', 'f', 1)", pf);
  w.run("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES ('run_1', ?, 'src_1', 'confirmed', '{}', 1)", pf);
  [ONE, TWO, OLD, NIL].forEach((a, i) => w.run("INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, chain, asset_id, raw_ref, quantity, read, provenance_json, created_at) VALUES (?, ?, 'src_1', 'run_1', 'base', ?, 'x', '1', 'ok', '{}', 1)", "pos_" + i, pf, a));
  clock += MIN;
  const S = `/portfolios/${pf}/snapshots`, job = (await w.call("POST", S, {})).body.job, at = Date.parse(job.cutoff), R1 = `${S}/${job.job_id}/report`;
  const early = await w.call("GET", R1);
  check("no report from a snapshot nobody has read", early.status === 409 && early.body.error === "snapshot_pending", early);
  const wallet = (h, rows, x = {}) => ({ kind: "wallet", key: acct(h), chain: "eip155:1", outcome: "ok", observed_at: at - 1000, input_hash: "in-" + h, rows, ...x });
  const price = (a, p, seen = at - 1000) => [{ kind: "market", key: a, outcome: "ok", observed_at: seen, rows: [{ price: p }], input_hash: "m" + a[4] }, { kind: "token", key: a, outcome: "ok", observed_at: at, rows: [{ decimals: 18 }], input_hash: "t" + a[4] }];
  const first = await w.views.sealJob(job.job_id, [wallet("a1", [{ asset_id: ONE, quantity: "100.5" }, { asset_id: TWO, quantity: "2" }]),
    wallet("a2", [{ asset_id: ONE, quantity: "49.5" }, { asset_id: OLD, quantity: "7" }, { asset_id: NIL, quantity: "3" }]), ...price(ONE, "1.02"), ...price(TWO, "3000"), ...price(OLD, "5", at - 40 * DAY)]);
  const before = JSON.stringify(w.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((t) => [t.name, w.n(t.name)]));
  const got = await w.call("GET", R1), input = got.body.handoff?.input, rev = buildRevision(input ?? {}), r = rev.revision;
  check("the snapshot becomes a report revision whose digest checks", got.status === 200 && rev.ok && verifyRevision(r).ok && got.body.handoff.view.book_id === input.book_id && got.body.view_status === "partial", [got.body.error, rev.error]);
  const held = r.positions.filter((p) => p.kind === "holding"), of = (label, asset) => held.find((p) => p.account_label === label && p.asset === asset);
  // 100.5 × 1.02 + 2 × 3000 + 49.5 × 1.02 = 6153
  check("holdings of two wallets are valued once each and add up", r.consolidated_exposure.holdings === "6153" && of("Main", ONE).value === "102.51" && held.filter((p) => p.status === "assessed").length === 3, [r.consolidated_exposure, held]);
  check("an old price and a missing price are gaps with their own reason, never a value", held.find((p) => p.asset === OLD).reason === "price_too_old" && held.find((p) => p.asset === NIL).reason === "no_price" && held.filter((p) => p.status === "missing").length === 3, held);
  const scope = Object.fromEntries(r.wallet_scope.accounts.map((a) => [a.label, a.state]));
  check("the wallet that was not read is unread, and the one left out of the totals is named as excluded", eq(Object.entries(r.wallet_scope.counts).sort(), [["excluded", 1], ["included", 2], ["unread", 1]]) && held.every((p) => p.chain === "ethereum") && scope.Main === "included", r.wallet_scope);
  check("loans were not read, so no wallet is shown as free of debt", r.positions.filter((p) => p.reason === "loans_not_read").length === 2 && r.consolidated_exposure.debt === null && r.lending.baseline.length === 2 && r.lending.baseline.every((l) => l.status === "withheld" && l.health_factor === null), r.lending);
  check("holdings from a file are counted as not in the report", got.body.left_out.recorded_holdings === 4 && got.body.left_out.wallets === 1 && !held.some((p) => p.chain === "base"), got.body.left_out);
  check("no address, account, portfolio or person is in the answer, not even through a label", !/0x[0-9a-f]{40}|eip155:|usr_|prt_/i.test(JSON.stringify(got.body)), JSON.stringify(got.body).match(/.{30}(0x[0-9a-f]{40}|eip155|usr_|prt_).{10}/i)?.[0]);
  check("making it stores nothing, charges nothing, and twice gives the same digest", JSON.stringify(w.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((t) => [t.name, w.n(t.name)])) === before
    && buildRevision((await w.call("GET", R1)).body.handoff.input).revision.digest === r.digest);

  const less = await w.call("GET", `${R1}?exclude=${TWO}`), lr = buildRevision(less.body.handoff.input).revision;
  check("one excluded asset: named, not valued, in a different revision", lr.consolidated_exposure.holdings === "153" && lr.exclusions.some((x) => x.reason === "excluded_by_owner") && lr.digest !== r.digest && less.body.assets.find((a) => a.asset_id === TWO).excluded, lr.consolidated_exposure);
  const m = previewModel(lr, defaultLayout(lr.sections)), files = [toJSON(m), toCSV(m), toPrintHTML(m)];
  const why = ["excluded_by_owner", "loans_not_read"], print = ["Excluded: left out by the owner", "No value: loans not read"]; // the PDF says a stored code in words
  check("PDF, CSV and JSON carry the same revision and total, the exclusion and the unread loans", files.every((f, i) => f.includes(lr.digest) && (i === 2 ? print : why).every((x) => f.includes(x))) && files.every((f) => /153(\.0+)?\b/.test(f)) && !files[2].includes("No lending positions"), files.map((f, i) => [f.includes(lr.digest), ...(i === 2 ? print : why).map((x) => f.includes(x)), /153(\.0+)?\b/.test(f)]));
  check("an asset that is not held cannot be excluded", (await w.call("GET", `${R1}?exclude=ast_${"9".repeat(26)}`)).status === 400 && (await w.call("GET", `${R1}?${Array.from({ length: 51 }, (_, i) => "exclude=" + i).join("&")}`)).status === 400);
  check("another account, another portfolio, no session or a write get nothing", (await w.call("GET", R1, undefined, { sid: "ses_b" })).status === 404 && (await w.call("GET", R1.replace(pf, await w.create("Other")))).status === 404
    && (await w.call("GET", R1, undefined, { sid: null })).status === 401 && (await w.call("POST", R1, {})).status === 405 && (await w.call("GET", `${S}/${job.job_id}/other`)).status === 404);

  const fix = await w.views.sealJob(job.job_id, [wallet("a1", [{ asset_id: ONE, quantity: "100.5" }]), wallet("a2", []), wallet("d1", []), ...price(ONE, "1"), ...price(TWO, "1"), ...price(OLD, "1"), ...price(NIL, "1")], { correction: true });
  const fr = buildRevision((await w.call("GET", R1)).body.handoff.input).revision;
  check("a corrected snapshot gives a distinct report on the corrected figures", fix.ok && fr.digest !== r.digest && fr.sources.view_hash !== first.view_hash && fr.consolidated_exposure.holdings === "100.5", fr.consolidated_exposure);
  check("wallets that were read and hold nothing still say their loans were not read", fr.wallet_scope.counts.included === 3 && fr.positions.filter((p) => p.reason === "loans_not_read").length === 3, fr.wallet_scope);
  // Registry names: a ticker that two assets share does not merge them.
  let n = START - 2 * DAY;
  const prov = () => ({ sourceRef: "steward", observedAt: START - 3 * DAY, recordedAt: ++n, recordedBy: "steward:test", evidenceLocator: "fixture:registry", evidenceHash: "a".repeat(64) });
  const [X, Y, Z] = [["x", "SOLO"], ["y", "TWIN"], ["z", "TWIN"]].map(([, ticker]) => ({ id: mintId("asset"), ticker }));
  for (const a of [X, Y, Z]) {
    await R.createAsset(w.db, { id: a.id, status: "active" }, prov(), { reason: "synthetic fixture" });
    await R.addName(w.db, { subjectId: a.id, nameKind: "ticker", value: a.ticker, validFrom: START - 3 * DAY }, prov(), { reason: "synthetic fixture" });
  }
  const named = await w.views.sealJob(job.job_id, [wallet("a1", [X, Y, Z].map((a) => ({ asset_id: a.id, quantity: "1" }))), ...price(ONE, "1")], { correction: true });
  const nr = await w.call("GET", `${R1}?exclude=${Y.id}`), assets = nr.body.handoff?.input.positions.filter((p) => p.kind === "holding" && p.asset);
  check("assets carry their registry ticker; two that share one keep their ids, and leaving out one leaves the other in", named.ok && eq(assets?.map((p) => [p.asset, p.status]).sort(), [["SOLO", "missing"], [`TWIN (${Y.id})`, "excluded"], [`TWIN (${Z.id})`, "missing"]].sort()), assets);
  clock += MIN;
  await w.call("POST", `/portfolios/${pf}/members`, { op: "remove", chain: 1, address: W("a2") }, { v: 5 });
  const moved = await w.call("GET", R1);
  check("once the wallets changed, the old snapshot makes no new report", moved.status === 409 && moved.body.error === "membership_changed" && !moved.body.handoff, moved);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
