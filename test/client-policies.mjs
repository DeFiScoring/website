// Investment policies and limit exceptions through the real router (#827):
// propose, dry run, accept, review, request and decide, over the real
// migrations. Synthetic accounts and holdings; no network.
// node test/client-policies.mjs
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { POLICY_LIMITS } from "../worker/handlers/client-policies.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 600)}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const db = new D1("./migrations");
const run = (sql, ...a) => db.db.prepare(sql).run(...a);
const T = Date.now(), DAY = 864e5, iso = (ms) => new Date(ms).toISOString();
const USERS = ["u-owner", "u-analyst", "u-reviewer", "u-client", "u-stranger"];
for (const uid of USERS) {
  run("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)", uid, T, T);
  run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, 'plus', 'active', ?, ?, ?)", uid, T + 40 * DAY, T, T);
}
const seen = [];
const spy = new Proxy(db, { get(t, p) { if (p === "prepare") return (sql) => { seen.push(sql); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });
const ORIGIN = "https://defiscoring.com";
const base = { HEALTH_DB: spy, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN };
const env = { ...base, PRO_REPORT_FLAGS: JSON.stringify({ pro_reports: true, client_books: true }), PRO_CLIENT_BOOK_ACCOUNTS: '["u-owner","u-stranger"]' };
const cookies = {};
for (const uid of USERS) {
  const s = await createSession(env, { userId: uid, walletAddress: null, request: new Request(ORIGIN + "/") });
  cookies[uid] = "ds_session=" + signSessionToken(s.id, "k");
}
async function call(uid, method, path, body, { e = env, origin = ORIGIN } = {}) {
  const res = await worker.fetch(new Request(ORIGIN + "/api/v2/reports" + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { origin, ...(uid && { cookie: cookies[uid] }), ...(body !== undefined && { "content-type": "application/json" }) } }), e, { waitUntil() {}, passThroughOnException() {} });
  return { status: res.status, body: JSON.parse(await res.text()), headers: res.headers };
}
const said = async (rs) => (await Promise.all(rs)).map((r) => `${r.status} ${r.body.error}`);

const newBook = async (uid) => (await call(uid, "POST", "/books", { client_alias: "Synthetic client" })).body.book.book_id;
const BOOK = await newBook("u-owner"), OTHER = await newBook("u-stranger");
for (const [user_id, role] of [["u-analyst", "analyst"], ["u-reviewer", "reviewer"], ["u-client", "client_viewer"]])
  await call("u-owner", "POST", `/books/${BOOK}/members`, { user_id, role, expires_at: iso(T + 30 * DAY) });

const AT = iso(T - DAY);
const pos = (position_id, value, issuer) => ({ position_id, value, assessed: true, groups: { issuer } });
// issuer-x holds `share` percent of 10000: 80% is 8000 of 10000.
const book = (share) => [pos("p1", String(share * 100), "issuer-x"), pos("p2", String(10000 - share * 100), "issuer-y")];
const policy = (percent = "80", more = {}) => ({ id: "issuer-limit", effective_from: iso(T - 30 * DAY), effective_to: null, owner: "u-owner", scope: { group_by: "issuer" }, denominator: "portfolio_value",
  threshold: { percent, op: "gt" }, severity: "breach", override_expiry_days: 20, required_review: "reviewer", ...more });
const LIST = `/books/${BOOK}/policies`, ONE = `${LIST}/issuer-limit`, EXS = `/books/${BOOK}/exceptions`;
const act = (uid, action, version, share = 81, more = {}) => call(uid, "POST", ONE, { action, ...(version && { version }), positions: book(share), at: AT, ...more });

// ── access ──────────────────────────────────────────────────────────────────
{
  const all = [["GET", LIST], ["POST", LIST, { policy: policy() }], ["GET", ONE], ["POST", ONE, { action: "review", positions: book(81), at: AT }], ["GET", EXS], ["POST", EXS, {}], ["POST", "/exceptions/ex_1/state", { to: "approved", expected_version: 1, reason: "x" }]];
  seen.length = 0;
  const off = await said(all.map(([m, p, b]) => call("u-owner", m, p, b, { e: base })));
  check("with client books off, every route is 404 feature_disabled and no Pro table is read", off.every((x) => x === "404 feature_disabled") && !seen.some((s) => /\bpro_/.test(s)), off);
  check("signed out is 401, and another site cannot post", (await call(null, "GET", LIST)).status === 401 && (await call("u-owner", "POST", LIST, { policy: policy() }, { origin: "https://evil.example" })).status === 403, null);
  const strange = await said(all.map(([m, p, b]) => call("u-stranger", m, p, b)));
  check("someone outside the book gets 404 on every route", strange.every((x) => x === "404 not_found"), strange);
  const client = await said(all.slice(0, 6).map(([m, p, b]) => call("u-client", m, p, b)));
  check("a client viewer is refused on every route", client.every((x) => x === "403 role_not_permitted"), client);
  check("an empty book has no policy: an empty list and 404", same((await call("u-owner", "GET", LIST)).body, { policies: [] }) && (await call("u-owner", "GET", ONE)).body.error === "no_policy_in_force", null);
}

// ── a policy comes into force ───────────────────────────────────────────────
{
  const bad = await said([undefined, null, [], { ...policy(), note: "x" }, policy("80", { id: "a/b" }), policy("80", { threshold: { percent: 80, op: "gt" } }), policy("80", { threshold: { percent: ["80"], op: "gt" } }), policy("80", { scope: { group_by: "issuer", x: 1 } }), policy("eighty"), policy("80", { denominator: "guess" })]
    .map((p) => call("u-analyst", "POST", LIST, { policy: p })));
  check("a missing, extended or misread policy is refused: 400 invalid_policy", bad.every((x) => x === "400 invalid_policy"), bad);
  check("a reviewer cannot propose", (await call("u-reviewer", "POST", LIST, { policy: policy() })).status === 403, null);
  const p = await call("u-analyst", "POST", LIST, { policy: policy() });
  check("an analyst proposes version 1; nothing is in force yet", p.status === 201 && p.body.version === 1 && p.body.accepted === false && (await call("u-owner", "GET", ONE)).status === 404, p.body);
  const seenRun = await act("u-reviewer", "preview", 1);
  const x = seenRun.body.comparison?.proposed.decisions.find((d) => d.key === "issuer-x");
  check("the dry run shows 81% against 80% as a breach", seenRun.status === 200 && x.state === "breach", x);
  const dig = { dry_run_digest: seenRun.body.dry_run_digest };
  const refusedAccept = await said([act("u-reviewer", "accept", 1), act("u-reviewer", "accept", 1, 79, dig), act("u-analyst", "accept", 1, 81, dig), act("u-owner", "accept", 1, 81, dig), act("u-reviewer", "accept", undefined, 81, dig), act("u-reviewer", "accept", 9, 81, dig)]);
  check("accepting needs the dry run that was seen, that portfolio, a reviewer and a version", same(refusedAccept, ["409 dry_run_changed", "409 dry_run_changed", "403 role_not_permitted", "403 role_not_permitted", "400 version_required", "404 not_found"]), refusedAccept);
  const done = await act("u-reviewer", "accept", 1, 81, dig);
  const inForce = (await call("u-analyst", "GET", ONE)).body;
  check("the reviewer accepts it and it is in force", done.status === 200 && inForce.version === 1 && inForce.accepted_by === "u-reviewer" && inForce.policy.threshold.percent === "80", [done.body, inForce]);
  check("a longer path is not read as a shorter one", (await call("u-owner", "GET", `${ONE}/extra`)).body.error === "not_found", null);
  check("accepting twice is 409", (await act("u-reviewer", "accept", 1, 81, dig)).body.error === "already_accepted", null);
  const twice = [await call("u-analyst", "POST", LIST, { policy: policy("85") }), await call("u-owner", "POST", LIST, { policy: policy("70") })];
  const list = (await call("u-reviewer", "GET", LIST)).body.policies;
  check("the list shows what is in force and both waiting proposals", list.length === 1 && list[0].in_force.version === 1 && same(list[0].proposed.map((r) => [r.version, r.policy.threshold.percent]), [[2, "85"], [3, "70"]]) && twice.every((r) => r.status === 201), list);
}

// ── the portfolio a caller sends ────────────────────────────────────────────
{
  const send = (more) => call("u-owner", "POST", ONE, { action: "review", positions: book(81), at: AT, ...more });
  const P1 = book(81)[0];
  const wrong = [{ ...P1, value: 8100 }, { ...P1, value: "1e3" }, { ...P1, note: "x" }, { ...P1, groups: null }, { ...P1, groups: { issuer: 7 } }, { ...P1, assessed: "yes" }, { ...P1, position_id: "" }, { ...P1, position_id: "x".repeat(129) }, null];
  const r = await Promise.all(wrong.map((p) => send({ positions: [book(81)[1], p] })));
  check("a rounded number, an unknown field or an unreadable row is refused and its place named", r.every((x) => x.status === 400 && x.body.error === "invalid_position" && x.body.index === 1), r.map((x) => x.body));
  const other = await said([send({ positions: [] }), send({ positions: Array.from({ length: POLICY_LIMITS.positions + 1 }, (_, i) => pos(`p${i}`, "1", "a")) }), send({ at: iso(T + DAY) }), send({ at: "soon" }), send({ at: undefined }), send({ action: "approve" })]);
  check("no portfolio, one too large, a cutoff still to come and an unknown action are refused", same(other, ["400 positions_required", "400 too_many_positions", "400 invalid_cutoff", "400 invalid_cutoff", "400 invalid_cutoff", "400 invalid_action"]), other);
  const states = await Promise.all([80, 81].map(async (s) => (await act("u-owner", "review", undefined, s)).body.decisions.find((d) => d.key === "issuer-x").state));
  check("exactly 80% is clear and 81% is a breach", same(states, ["clear", "breach"]), states);
  const missing = (await send({ positions: [P1, { ...book(81)[1], value: null }] })).body.decisions.find((d) => d.key === "issuer-x");
  check("a missing value gives indeterminate, not a pass", missing.state === "indeterminate" && missing.reason === "missing_valuation", missing);
}

// ── exceptions ──────────────────────────────────────────────────────────────
const ask = (uid, more = {}) => call(uid, "POST", EXS, { policy_id: "issuer-limit", group_key: "issuer-x", assigned_to: "u-owner", expires_at: iso(T + 10 * DAY), reason: "Reduce by the next rebalance.", evidence_ids: ["ev-1"], positions: book(81), at: AT, ...more });
const decide = (uid, ex, to, expected_version, reason = "Seen.") => call(uid, "POST", `/exceptions/${ex}/state`, { to, expected_version, reason });
const row = async (share = 81) => (await act("u-owner", "review", undefined, share)).body.decisions.find((d) => d.key === "issuer-x");
{
  const no = await said([ask("u-reviewer"), ask("u-analyst", { reason: " " }), ask("u-analyst", { positions: book(80) }), ask("u-analyst", { expires_at: iso(T + 21 * DAY) }), ask("u-analyst", { expires_at: iso(T - DAY) }), ask("u-analyst", { assigned_to: "u-stranger" }), ask("u-analyst", { policy_id: "none" }), ask("u-analyst", { evidence_ids: "ev" })]);
  check("a request needs the right role, a reason, a real breach, a near expiry, a member to act and a policy", same(no, ["403 role_not_permitted", "400 reason_required", "409 no_breach", "400 expiry_beyond_policy_limit", "400 invalid_expiry", "400 assignee_has_no_access", "404 no_policy_in_force", "400 invalid_evidence"]), no);
  const made = await ask("u-analyst"), EX = made.body.exception_id;
  check("an analyst asks; the breach is still not excused", made.status === 201 && made.body.state === "proposed" && (await row()).excepted === false, made.body);
  const list = (await call("u-reviewer", "GET", EXS)).body.exceptions;
  check("the reviewer sees the request with its reason and version", list.length === 1 && list[0].exception_id === EX && list[0].version === 1 && list[0].expired === false && list[0].trace[0].reason === "Reduce by the next rebalance.", list);
  const bad = await said([decide("u-reviewer", EX, "approved"), decide("u-reviewer", EX, "approved", 1, ""), decide("u-reviewer", EX, "approved", 7), decide("u-reviewer", EX, "expired", 1), decide("u-analyst", EX, "approved", 1), decide("u-owner", EX, "approved", 1), decide("u-stranger", EX, "approved", 1), decide("u-client", EX, "approved", 1), decide("u-reviewer", "ex_none", "approved", 1)]);
  check("a decision needs the version on screen, a reason, a real state and a reviewer; others learn nothing", same(bad, ["400 expected_version_required", "400 reason_required", "409 stale_version", "400 invalid_state", "403 role_not_permitted", "403 role_not_permitted", "404 not_found", "404 not_found", "404 not_found"]), bad);
  const race = await Promise.all([decide("u-reviewer", EX, "approved", 1), decide("u-reviewer", EX, "approved", 1)]);
  check("two decisions on one version: one wins", same(race.map((r) => r.status).sort(), [200, 409]), race.map((r) => r.body));
  const d = await row();
  check("approved: the breach is still shown, marked as excepted", d.state === "breach" && d.excepted === true && d.exception.id === EX, d);
  const approvedAt = d.exception.trace.at(-1).at;
  check("withdrawn: the breach stands alone again and the history is kept", (await decide("u-owner", EX, "withdrawn", 2)).status === 200 && (await row()).exception === null && same((await call("u-owner", "GET", EXS)).body.exceptions[0].trace.map((t) => t.action), ["proposed", "approved", "withdrawn"]), null);
  const asOf = (known_at) => act("u-owner", "review", undefined, 81, { known_at });
  const past = await asOf(approvedAt), odd = await said([asOf(iso(T + 5 * DAY)), asOf("soon"), asOf(null).then((r) => ({ status: r.status, body: { error: r.body.decisions?.length } }))]);
  check("the review as it stood when it was approved still shows the exception; a later day or a broken date is refused", past.body.known_at === approvedAt && past.body.decisions.find((x) => x.key === "issuer-x").excepted === true && same(odd, ["400 invalid_known_at", "400 invalid_known_at", "200 2"]), [past.body, odd]);
}

// ── what is kept, limits and failures ───────────────────────────────────────
{
  const kept = JSON.stringify(["pro_policy_revisions", "pro_policy_exceptions", "pro_policy_exception_events"].map((t) => db.db.prepare(`SELECT * FROM ${t}`).all()));
  // Quoted, because a random id or digest can hold the same four digits.
  check("no position or value is stored", !/"(p1|p2|8100|1900)\\*"/.test(kept) && /positions_digest/.test(kept), kept);
  const ex = db.db.prepare("SELECT exception_id FROM pro_policy_exceptions").get().exception_id;
  check("another book's owner reaches neither the policy nor the exception", same(await said([call("u-stranger", "GET", ONE), decide("u-stranger", ex, "withdrawn", 3), call("u-owner", "GET", `/books/${OTHER}/policies`)]), ["404 not_found", "404 not_found", "404 not_found"]), null);
  for (let i = 0; i < POLICY_LIMITS.policies - 1; i++) run("INSERT INTO pro_policy_revisions (book_id, policy_id, version, based_on, policy_json, policy_digest, proposed_by, proposed_at) VALUES (?, ?, 1, 0, '{}', 'x', 'u-owner', ?)", BOOK, `fill-${i}`, AT);
  const over = await said([call("u-owner", "POST", LIST, { policy: policy("80", { id: "one-more" }) })]);
  check("a book holds a limited number of policies, and a new version of an old one still fits", over[0] === "409 limit_reached" && (await call("u-owner", "POST", LIST, { policy: policy("75") })).status === 201, over);
  const broken = { ...env, HEALTH_DB: new Proxy(db, { get(t, p) { if (p === "prepare") return (sql) => { if (/\bpro_policy/.test(sql)) throw new Error("down"); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } }) };
  const down = await said([call("u-owner", "GET", LIST, undefined, { e: broken }), call("u-owner", "GET", EXS, undefined, { e: broken })]);
  check("a storage failure is 503, never an empty list", down.every((x) => x === "503 reports_unavailable"), down);
  await call("u-owner", "DELETE", `/books/${BOOK}/members/u-analyst`);
  check("a removed member is out at once", (await call("u-analyst", "GET", LIST)).status === 404, null);
}
{
  const dry = (await act("u-reviewer", "preview", 2)).body.dry_run_digest;
  const took = await act("u-reviewer", "accept", 2, 81, { dry_run_digest: dry });
  const mine = (await call("u-owner", "GET", LIST)).body.policies.find((x) => x.policy_id === "issuer-limit");
  check("once a version is accepted, proposals made against the old one leave the list and cannot be accepted", took.status === 200 && mine.in_force.version === 2 && mine.proposed.length === 0 && (await act("u-reviewer", "preview", 3)).body.error === "policy_in_force_changed", [took.body, mine]);

  const made = await call("u-owner", "POST", LIST, { policy: policy("60", { effective_from: iso(T + 10 * DAY) }) }), v = made.body.version;
  const seenLater = await act("u-reviewer", "preview", v), later = await act("u-reviewer", "accept", v, 81, { dry_run_digest: seenLater.body.dry_run_digest });
  const listed = (await call("u-owner", "GET", LIST)).body.policies.find((x) => x.policy_id === "issuer-limit"), one = (await call("u-owner", "GET", ONE)).body, now = (await act("u-owner", "review")).body;
  check("a version accepted for a later date is announced as next, and today's limit still decides", later.status === 200 && seenLater.body.tested_as_of === iso(T + 10 * DAY)
    && [listed.in_force, one].every((x) => x.version === 2) && [listed, one].every((x) => x.next.version === v && x.next.effective_from === iso(T + 10 * DAY)) && now.policy_version === 2 && now.decisions.length > 0, [made.body, later.body, listed, one, now]);
  const again = await call("u-owner", "POST", LIST, { policy: policy("65") });
  check("a proposal made while one waits to start is based on the waiting one and stays open", again.body.based_on === v && (await call("u-owner", "GET", LIST)).body.policies.find((x) => x.policy_id === "issuer-limit").proposed.map((r) => r.version).join() === String(again.body.version), again.body);
}
console.log(`\nclient-policies: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
