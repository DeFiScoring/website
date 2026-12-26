// Alert channels are confirmed with a code that is sent to them.
//
// The whole way through the real Worker, the real migrations and the real
// scheduled scan: a channel is added, its code is read from the message that
// went out, typed, and the next alert is found at that address. Mail, Telegram
// and the receiving endpoint are stubbed at fetch, so every message is checked
// as the bytes that would have been sent. Synthetic people and addresses only.
//   node --no-warnings --import ./test/lib/net-guard.mjs test/alert-channels.mjs
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { scanAlertRules } from "../worker/handlers/cron.js";
import { TIMEOUT_MS } from "../worker/lib/webhook.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "https://defiscoring.com";
const HOOK = "https://hooks.example.com/defiscoring";
const MAIL = "reader@example.test";
const MIN = 60 * 1000;
const LABEL = "Label <b>zulu</b>"; // letters that no code, time or digest can contain
// What the Alerts page tells people about the code.
const PAGE = readFileSync(path.join(root, "assets/js/dashboard-alerts.js"), "utf8"), API = readFileSync(path.join(root, "api.md"), "utf8");
const PAGE_MINUTES = Number(/var CODE_MINUTES = (\d+);/.exec(PAGE)?.[1]);

let passed = 0, failed = 0;
const say = console.log.bind(console);
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  say((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

/* ---------- the clock, the logs and what must not get out ---------- */

const realNow = Date.now;
let ahead = 0, stopped = null;
Date.now = () => stopped ?? realNow() + ahead;
/** Does `work` while the clock stands still at `time`. */
const at = async (time, work) => { stopped = time; try { return await work(); } finally { stopped = null; } };

const logged = [];
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = (...a) => logged.push(a.map((x) => (x instanceof Error ? x.stack : typeof x === "string" ? x : JSON.stringify(x))).join(" "));

const secretsSeen = { codes: new Set(), stored: new Set(), destinations: new Set([MAIL, HOOK]) };
const answers = [];

/* ---------- the outside world ---------- */

const outbox = [];                     // every message a transport accepted
const mode = {};                       // kind → HTTP status, "throw" or a function
let requests = 0;
const codeIn = (m) => (m.kind === "webhook" ? m.json.code : /\b(\d{8})\b/.exec(m.kind === "email" ? m.text : m.json.text)?.[1]) || null;
const unfold = (mime, type) => {
  const part = mime.split(/\r\n--/).find((p) => p.includes("Content-Type: " + type)) || "";
  const [head, ...body] = part.split("\r\n\r\n");
  const raw = body.join("\r\n\r\n");
  return /base64/i.test(head) ? Buffer.from(raw.replace(/\s+/g, ""), "base64").toString("utf8")
    : /quoted-printable/i.test(head) ? raw.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : raw;
};
async function take(kind, message) {
  const m = mode[kind];
  if (typeof m === "function") { const r = await m(message); if (r) return r; }
  if (m === "throw") throw new TypeError("connection reset by " + message.to);
  if (typeof m === "number") {
    // What a provider says can repeat the destination and the message itself.
    return new Response(JSON.stringify({ ok: false, error_code: m, description: "refused " + message.to + " " + codeIn(message) }),
      { status: m, headers: m >= 300 && m < 400 ? { location: "https://hooks.example.com/elsewhere" } : {} });
  }
  outbox.push(message);
  return Response.json({ ok: true, id: "m", result: { message_id: 1 } });
}
globalThis.fetch = async (raw, init = {}) => {
  const url = new URL(String(raw));
  requests++;
  if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "synthetic", expires_in: 3600 });
  if (url.hostname === "gmail.googleapis.com") {
    const mime = Buffer.from(JSON.parse(init.body).raw, "base64url").toString("utf8");
    return take("email", { kind: "email", to: /^To: (.*)$/m.exec(mime)[1].trim(), subject: /^Subject: (.*)$/m.exec(mime)[1].trim(), mime, text: unfold(mime, "text/plain"), html: unfold(mime, "text/html") });
  }
  if (url.hostname === "api.telegram.org") {
    if (url.pathname.endsWith("/getMe")) return mode.getMe ? new Response("no", { status: mode.getMe }) : Response.json({ ok: true, result: { id: 1, is_bot: true, username: mode.bot || "SyntheticAlertsBot" } });
    const json = JSON.parse(init.body);
    return take("telegram", { kind: "telegram", to: String(json.chat_id), json });
  }
  if (url.hostname === "hooks.example.com") return take("webhook", { kind: "webhook", to: url.href, headers: init.headers, redirect: init.redirect, body: init.body, json: JSON.parse(init.body) });
  throw new Error("no network in this test: " + url.hostname);
};

/* ---------- people ---------- */

const PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const MAIL_SETTINGS = { GOOGLE_SA_EMAIL: "sender@example.test", GMAIL_SENDER: "alerts@example.test", GOOGLE_SA_PRIVATE_KEY: PRIVATE_KEY };
function makeEnv(settings = { ...MAIL_SETTINGS, TELEGRAM_BOT_TOKEN: "synthetic-bot-token" }) {
  return {
    HEALTH_DB: new D1(path.join(root, "migrations")), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "synthetic-key", ALLOWED_ORIGINS: ORIGIN,
    ACCOUNT_API_ORIGIN: ORIGIN, ACCOUNT_APP_ORIGIN: ORIGIN, AUTH_EMAIL_ENABLED: "true", ...settings,
  };
}
async function request(env, cookie, method, route, body, raw) {
  const res = await worker.fetch(new Request(ORIGIN + route, {
    method, headers: { origin: ORIGIN, "cf-connecting-ip": "192.0.2.7", ...(cookie ? { cookie } : {}), ...(body === undefined && raw === undefined ? {} : { "content-type": "application/json" }) },
    body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
  }), env, { waitUntil() {} });
  const text = await res.text();
  // Remembered for the last section: nothing secret in an answer, a log or an export.
  answers.push(route + " " + res.status + " " + JSON.stringify([...res.headers]) + " " + text);
  for (const m of outbox) { const c = codeIn(m); if (c) secretsSeen.codes.add(c); }
  for (const r of env.HEALTH_DB.db.prepare("SELECT verification_token AS v FROM alert_channels WHERE verification_token IS NOT NULL").all()) secretsSeen.stored.add(r.v);
  let json; try { json = JSON.parse(text); } catch { json = { __raw: text.slice(0, 200) }; }
  return { status: res.status, json, headers: res.headers };
}
let people = 0;
/** One account with a session. Everything it does goes through the Worker. */
async function person(env, { tier = "plus", contact = null } = {}) {
  const n = ++people, id = "u" + n, wallet = "0x" + n.toString(16).padStart(2, "0").repeat(20), now = Date.now();
  const sql = (q, ...a) => env.HEALTH_DB.db.prepare(q).run(...a);
  sql("INSERT INTO users (id, primary_wallet, email, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)", id, wallet, contact, now, now);
  sql("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)", id, tier, now, now);
  sql("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES (?, ?, 'x', 'x', 1, ?, ?)", id, wallet, now, now);
  const session = await createSession(env, { userId: id, walletAddress: wallet, request: new Request(ORIGIN + "/") });
  return handle(env, id, wallet, "ds_session=" + signSessionToken(session.id, env.SESSION_HMAC_KEY));
}
function handle(env, id, wallet, cookie) {
  const call = (method, route, body, raw) => request(env, cookie, method, route, body, raw);
  return {
    id, wallet, call,
    add: (kind, destination, label) => call("POST", "/api/alerts/channels", { kind, destination, label }),
    again: (channel) => call("POST", `/api/alerts/channels/${channel}/code`),
    enter: (channel, code) => call("POST", `/api/alerts/channels/${channel}/verify`, { code }),
    remove: (channel) => call("DELETE", "/api/alerts/channels/" + channel),
    list: async () => (await call("GET", "/api/alerts/channels")).json,
    channel: async (channel) => (await call("GET", "/api/alerts/channels")).json.channels.find((c) => c.id === channel),
    contact: () => env.HEALTH_DB.db.prepare("SELECT email FROM users WHERE id = ?").get(id).email,
  };
}
const stored = (env, id) => env.HEALTH_DB.db.prepare("SELECT is_verified, verified_at, verification_token, destination FROM alert_channels WHERE id = ?").get(id);
const counts = (env) => env.HEALTH_DB.db.prepare("SELECT count FROM auth_email_throttles ORDER BY count").all().map((r) => r.count).join();
// Asking for a code adds 1 for the try, and 2 more (account and address) when the code goes out.
const counted = (env) => env.HEALTH_DB.db.prepare("SELECT TOTAL(count) AS n FROM auth_email_throttles").get().n;
const last = () => outbox[outbox.length - 1];
const wrong = (code) => String((Number(code) + 1) % 100000000).padStart(8, "0");
const only = (r, keys) => Object.keys(r.json).sort().join() === keys.slice().sort().join();
const reset = () => { for (const k of Object.keys(mode)) delete mode[k]; };

/** Runs `then` once, just before the first statement that matches is carried out. */
function justBefore(env, pattern, then) {
  const db = env.HEALTH_DB, prepare = db.prepare;
  let armed = true;
  db.prepare = function (sql) {
    const wrap = (st) => new Proxy(st, { get(t, k) {
      if (k === "bind") return (...a) => wrap(t.bind(...a));
      if (!["run", "first", "all"].includes(k)) return t[k];
      return async (...a) => { if (armed && pattern.test(sql)) { armed = false; await then(); } return t[k](...a); };
    } });
    return wrap(prepare.call(db, sql));
  };
  return () => { db.prepare = prepare; return !armed; };
}

/* ============================================================
 * 1. The whole way, for each kind of channel
 * ============================================================ */
for (const [kind, destination] of [["email", MAIL], ["telegram", "424242"], ["webhook", HOOK]]) {
  const env = makeEnv(), me = await person(env);
  secretsSeen.destinations.add(destination);
  const before = Date.now();
  const added = await me.add(kind, destination, LABEL);
  const id = added.json.id;
  const expected = ["success", "id", "confirmed", "code_sent", "code_expires_at", ...(kind === "webhook" ? ["secret", "secret_notice"] : [])];
  check(`${kind}: adding a channel says that a code was sent, until when it is valid, and nothing else`,
    added.status === 200 && added.json.success === true && added.json.confirmed === false && added.json.code_sent === true && only(added, expected), added.json);
  check(`${kind}: the code is valid for 30 minutes, and the page says so`, PAGE_MINUTES === 30 && Math.abs(added.json.code_expires_at - before - 30 * MIN) < 5000, [PAGE_MINUTES, added.json.code_expires_at - before]);

  const message = last(), code = codeIn(message);
  const words = kind === "email" ? message.text : kind === "telegram" ? message.json.text : message.json.message;
  check(`${kind}: one message with an 8-digit code went to that destination`, outbox.length > 0 && message.kind === kind && message.to === destination && /^\d{8}$/.test(code), message);
  check(`${kind}: it says who writes, why, how long the code is valid and what happens when it is ignored`,
    /DeFi Scoring/.test(words) && /defiscoring\.com/.test(words) && /was added to an account/.test(words) && /to receive its alerts/.test(words) && /within 30 minutes/.test(words)
      && /If you did not ask for this, ignore this message/.test(words) && /No alerts are sent here unless the code is entered/.test(words), words);
  check(`${kind}: no text typed by the account holder is in it`, !/zulu/i.test(JSON.stringify(message) + (message.mime || "")), words);
  if (kind === "email") {
    check("email: the text and the formatted part carry the same code and link to the Alerts page",
      message.html.includes(code) && message.text.includes(code) && [/href="([^"]+)"/g, /(https:\/\/\S+)/g].every((link, i) => [...[message.html, message.text][i].matchAll(link)].some((m) => m[1] === "https://defiscoring.com/dashboard/alerts/")), message.html);
    check("email: the code is not in the subject line, which shows on a locked screen", !message.subject.includes(code) && /DeFi Scoring/.test(message.subject), message.subject);
  }
  if (kind === "telegram") check("telegram: the message is sent as HTML with only the tags it means to have",
    message.json.parse_mode === "HTML" && message.json.text.replace(/<\/?(b|code)>|<a href="https:\/\/defiscoring\.com\/dashboard\/alerts\/">|<\/a>/g, "").indexOf("<") === -1, message.json);
  if (kind === "webhook") {
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(message.headers["x-defiscoring-signature"] || "");
    check("webhook: the code comes in a signed event of its own type",
      message.headers["x-defiscoring-event"] === "channel.confirmation" && message.json.event === "channel.confirmation" && message.json.expires_at === added.json.code_expires_at
        && Object.keys(message.json).join() === "event,sent_at,code,expires_at,message,alerts_url" && message.redirect === "manual" && !!message.headers["x-defiscoring-delivery"]
        && m && createHmac("sha256", added.json.secret).update(`${m[1]}.${message.body}`).digest("hex") === m[2], message);
    const documented = JSON.parse(/```json\n\/\/ channel\.confirmation\n([\s\S]*?)```/.exec(API)[1]);
    check("webhook: api.md shows this event: the same fields, the same sentence, codes and times of the same form",
      Object.keys(documented).join() === Object.keys(message.json).join() && documented.message === message.json.message && documented.event === message.json.event
        && documented.alerts_url === message.json.alerts_url && /^\d{8}$/.test(documented.code) && documented.expires_at - documented.sent_at === 30 * MIN, { documented, sent: message.json });
  }
  const row = stored(env, id);
  check(`${kind}: what is stored is a keyed digest with an end and a number of attempts, never the code`,
    /^v1\.\d{13}\.5\.[0-9a-f]{64}$/.test(row.verification_token) && !row.verification_token.includes(code) && row.is_verified === 0, row);

  // A rule that fires while the channel is not confirmed.
  const rule = await me.call("POST", "/api/alerts/rules", { wallet_address: me.wallet, kind: "health_factor", params: { threshold: 1.5, direction: "below" }, channels: [kind] });
  await env.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)").bind(me.wallet, 690, JSON.stringify({ health_factor: 1.05 }), Date.now()).run();
  const n = outbox.length;
  const early = await scanAlertRules(env, { waitUntil() {} });
  const log = (await me.call("GET", "/api/alerts/deliveries")).json.deliveries;
  check(`${kind}: before the channel is confirmed the rule fires, nothing is sent and the log says why`,
    rule.json.success === true && early.fired === 1 && outbox.length === n && log.length === 1 && log[0].status === "suppressed" && log[0].error_message === "no_verified_channel", { early, log });

  const listed = await me.channel(id);
  check(`${kind}: the list says that it is not confirmed and until when a code can be entered`,
    listed.is_verified === 0 && listed.code_expires_at === added.json.code_expires_at && Object.keys(listed).sort().join() === "code_expires_at,created_at,destination,id,is_verified,kind,label,verified_at", listed);
  const done = await me.enter(id, code);
  const after = await me.channel(id);
  check(`${kind}: the code from the message confirms the channel`,
    done.status === 200 && done.json.success === true && done.json.confirmed === true && only(done, ["success", "confirmed"]) && after.is_verified === 1 && after.verified_at > 0 && after.code_expires_at === null, { done: done.json, after });
  check(`${kind}: nothing of the code is kept`, stored(env, id).verification_token === null, stored(env, id));

  // The health factor has not moved since, and the rule's cooldown of an hour has only begun.
  const late = await scanAlertRules(env, { waitUntil() {} });
  const alert = last();
  await scanAlertRules(env, { waitUntil() {} });
  check(`${kind}: once it is confirmed the next run sends the alert to that address, once`,
    late.fired === 1 && outbox.length === n + 1 && alert.kind === kind && alert.to === destination
      && /health factor/i.test(kind === "email" ? alert.text : kind === "telegram" ? alert.json.text : alert.json.summary || JSON.stringify(alert.json).replace(/_/g, " ")), alert);
  if (kind === "webhook") check("webhook: an alert keeps its own event name", alert.headers["x-defiscoring-event"] === "alert.fired" && alert.json.event === "alert.fired", alert.headers);
  const sentRow = env.HEALTH_DB.db.prepare("SELECT status, channel_id FROM alert_deliveries WHERE status = 'sent'").all();
  check(`${kind}: the log has it as sent through this channel`, sentRow.length === 1 && sentRow[0].channel_id === id, sentRow);

  // The account's own copy of its data, with a second channel whose code is open.
  await me.add("email", "second@example.test");
  const copy = await me.call("GET", "/api/account/export");
  const channels = copy.json.sections?.alert_channels || copy.json.alert_channels || copy.json.data?.alert_channels;
  check(`${kind}: the account export lists the channels without a code, a digest or a secret`,
    copy.status === 200 && JSON.stringify(copy.json).includes("second@example.test") && !/verification_token|v1\.\d{13}|whsec_/.test(JSON.stringify(copy.json)), channels || Object.keys(copy.json));
}

/* ============================================================
 * 2. The answers to a code
 * ============================================================ */
{
  const env = makeEnv(), me = await person(env), other = await person(env);
  const { json: { id } } = await me.add("email", MAIL);
  const code = codeIn(last());
  for (const [what, body, raw] of [["no code", {}], ["a number", { code: Number(code) }], ["seven digits", { code: code.slice(1) }], ["nine digits", { code: code + "0" }],
    ["letters", { code: "abcdefgh" }], ["digits of another script", { code: "١٢٣٤٥٦٧٨" }], ["the old token form", { token: code }], ["null", null], ["no JSON", undefined, "code=" + code]]) {
    const r = await me.call("POST", `/api/alerts/channels/${id}/verify`, body, raw);
    check(`not a code (${what}): 400 without using an attempt`, r.status === 400 && /^invalid_(code|json)$/.test(r.json.error) && stored(env, id).verification_token.split(".")[2] === "5", r.json);
  }
  const theirs = [await other.enter(id, code), await other.again(id), await other.enter("none", code), await other.again("none")];
  check("another person's channel, or none, is a 404 that uses nothing up",
    theirs.every((r) => r.status === 404 && r.json.error === "channel_not_found" && only(r, ["success", "error"])) && stored(env, id).verification_token.split(".")[2] === "5", theirs.map((r) => r.json));
  const nobody = [await request(env, null, "POST", `/api/alerts/channels/${id}/verify`, { code }), await request(env, null, "POST", `/api/alerts/channels/${id}/code`)];
  check("without a session: 401, and nothing is sent or used up", nobody.every((r) => r.status === 401) && stored(env, id).verification_token.split(".")[2] === "5", nobody.map((r) => r.json));

  const guesses = [];
  for (let i = 0; i < 6; i++) guesses.push(await me.enter(id, wrong(code)));
  check("wrong codes are answered 422 with the attempts that are left",
    guesses.slice(0, 5).every((r, i) => r.status === 422 && r.json.error === "wrong_code" && r.json.attempts_left === 4 - i && only(r, ["success", "error", "attempts_left"])), guesses.map((r) => r.json));
  check("after five there are no attempts left (429)", guesses[5].status === 429 && guesses[5].json.error === "no_attempts_left" && !guesses[5].headers.has("retry-after"), guesses[5].json);
  const tooLate = await me.enter(id, code);
  check("then the right code does not confirm the channel either", tooLate.status === 429 && stored(env, id).is_verified === 0, tooLate.json);
  check("and the list says that no code can be entered", (await me.channel(id)).code_expires_at === null);

  const next = await me.again(id);
  check("another code can be sent, with five new attempts", next.status === 200 && only(next, ["success", "confirmed", "code_sent", "code_expires_at"]) && next.json.code_sent === true && next.json.confirmed === false, next.json);
  ahead += 30 * MIN + 1000;
  const expired = await me.enter(id, codeIn(last()));
  check("after 30 minutes the right code is answered 410", expired.status === 410 && expired.json.error === "code_expired" && stored(env, id).is_verified === 0, expired.json);
  const end = (await me.again(id)).json.code_expires_at, final = codeIn(last());
  const sharp = await at(end, () => me.enter(id, final));
  check("so is a code that is entered at the end time the answer named", sharp.status === 410 && stored(env, id).is_verified === 0, sharp.json);
  const inTime = await at(end - 1, () => me.enter(id, final));
  const since = stored(env, id).verified_at;
  check("just before that it confirms the channel", inTime.status === 200 && since === end - 1, inTime.json);
  ahead += 31 * MIN;
  const repeat = await me.enter(id, codeIn(last())), n = outbox.length, more = await me.again(id);
  check("a confirmed channel is answered 200 again, without a change", repeat.status === 200 && repeat.json.confirmed === true && stored(env, id).verified_at === since, repeat.json);
  check("and asking for a code says that it is confirmed and sends nothing", more.status === 200 && more.json.confirmed === true && !("code_sent" in more.json) && outbox.length === n && stored(env, id).is_verified === 1, more.json);
}

/* ============================================================
 * 3. Requests at the same time
 * ============================================================ */
{
  const env = makeEnv(), me = await person(env);
  const first = (await me.add("email", "one@example.test")).json.id, code1 = codeIn(last());
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => me.enter(first, String(Number(wrong(code1)) + i).padStart(8, "0").slice(-8)).then((r) => [r.status, r.json.attempts_left])));
  check("twelve guesses at once get five attempts between them, each its own number",
    many.filter((r) => r[0] === 422).map((r) => r[1]).sort().join() === "0,1,2,3,4" && many.filter((r) => r[0] === 429).length === 7, many);
  check("and the right code is of no use after them", (await me.enter(first, code1)).status === 429 && stored(env, first).is_verified === 0);

  const second = (await me.add("email", "two@example.test")).json.id, code2 = codeIn(last());
  const pair = await Promise.all([me.enter(second, wrong(code2)), me.enter(second, wrong(code2))]);
  check("two parallel guesses use up two attempts", pair.map((r) => r.json.attempts_left).sort().join() === "3,4" && stored(env, second).verification_token.split(".")[2] === "3", pair.map((r) => r.json));
  const same = await Promise.all([me.enter(second, code2), me.enter(second, code2)]);
  check("the right code twice at once is confirmed twice, once in the database", same.every((r) => r.status === 200 && r.json.confirmed) && stored(env, second).is_verified === 1, same.map((r) => r.json));

  // Between the comparison and the confirmation.
  const third = (await me.add("email", "three@example.test")).json.id, code3 = codeIn(last());
  let end = justBefore(env, /SET is_verified = 1/, () => me.enter(third, wrong(code3)));
  const despite = await me.enter(third, code3);
  check("a wrong guess that slips in between does not lose the right one", end() && despite.status === 200 && stored(env, third).is_verified === 1, despite.json);
  const fourth = (await me.add("email", "four@example.test")).json.id, code4 = codeIn(last());
  end = justBefore(env, /SET is_verified = 1/, () => me.again(fourth));
  const replaced = await me.enter(fourth, code4);
  check("a new code that slips in between makes the old one wrong", end() && replaced.status === 422 && replaced.json.attempts_left === 4 && stored(env, fourth).is_verified === 0, replaced.json);
  check("and the new one confirms the channel", (await me.enter(fourth, codeIn(last()))).status === 200);
  const fifth = (await me.add("email", "five@example.test")).json.id, code5 = codeIn(last());
  end = justBefore(env, /SET is_verified = 1/, () => me.remove(fifth));
  const removed = await me.enter(fifth, code5);
  check("a channel removed in between is a 404, not confirmed", end() && removed.status === 404, removed.json);

  // Two new codes at once: both go out, and only the one stored last counts.
  const sixth = (await me.add("email", "six@example.test")).json.id;
  const n = outbox.length;
  const both = await Promise.all([me.again(sixth), me.again(sixth)]);
  const open = stored(env, sixth).verification_token, results = [];
  for (const m of outbox.slice(n)) {
    results.push((await me.enter(sixth, codeIn(m))).status);
    await env.HEALTH_DB.prepare("UPDATE alert_channels SET is_verified = 0, verification_token = ? WHERE id = ?").bind(open, sixth).run();
  }
  check("of two codes asked for at once exactly one is valid", both.every((r) => r.json.code_sent) && results.sort().join() === "200,422", { both: both.map((r) => r.json), results });

  // The channel is confirmed, or removed, while another code for it is prepared.
  for (const [what, address, then, want] of [
    ["the code before it is entered", "seven@example.test", (id, code) => me.enter(id, code), [200, { success: true, confirmed: true }]],
    ["the channel is removed", "eight@example.test", (id) => me.remove(id), [404, { success: false, error: "channel_not_found" }]],
  ]) {
    ahead += 11 * MIN;
    const id = (await me.add("email", address)).json.id, code = codeIn(last()), sent = outbox.length, used = counted(env);
    end = justBefore(env, /SET verification_token/, () => then(id, code));
    const late = await me.again(id);
    check(`a new code is asked for just as ${what}: the answer says so, and no code is sent or counted`,
      end() && late.status === want[0] && JSON.stringify(late.json) === JSON.stringify(want[1]) && outbox.length === sent && counted(env) === used + 1, { late: late.json, used, now: counted(env) });
  }
}

/* ============================================================
 * 4. A code fits one channel of one account, and only the newest
 * ============================================================ */
{
  const env = makeEnv(), me = await person(env), other = await person(env);
  const a = (await me.add("email", MAIL)).json.id, codeA = codeIn(last());
  const b = (await me.add("telegram", "424242")).json.id, codeB = codeIn(last());
  const c = (await other.add("email", MAIL)).json.id, codeC = codeIn(last());
  const crossed = [await me.enter(b, codeA), await me.enter(a, codeB), await me.enter(a, codeC), await other.enter(c, codeA)];
  check("a code of another channel or another account is a wrong code", crossed.every((r) => r.status === 422), crossed.map((r) => r.json));
  await env.HEALTH_DB.prepare("UPDATE alert_channels SET destination = 'elsewhere@example.test' WHERE id = ?").bind(a).run();
  check("a code does not fit the same channel with another destination", (await me.enter(a, codeA)).status === 422);
  await env.HEALTH_DB.prepare("UPDATE alert_channels SET destination = ? WHERE id = ?").bind(MAIL, a).run();
  await me.again(a);
  const newest = codeIn(last());
  const old = await me.enter(a, codeA);
  check("a new code cancels the old one at once and brings five attempts", newest !== codeA && old.status === 422 && old.json.attempts_left === 4, old.json);
  const right = [await me.enter(a, newest), await me.enter(b, codeB), await other.enter(c, codeC)];
  check("each code confirms its own channel", right.every((r) => r.status === 200), right.map((r) => r.json));

  // What is stored for one channel is of no use on another, not even with the same destination.
  const d = (await me.add("telegram", "515151")).json.id, codeD = codeIn(last());
  const sql = (q, ...values) => env.HEALTH_DB.db.prepare(q).run(...values);
  sql("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, verification_token, created_at) SELECT 'twin', user_id, kind, destination, 0, verification_token, created_at FROM alert_channels WHERE id = ?", d);
  const twin = await me.enter("twin", codeD);
  sql("DELETE FROM alert_channels WHERE id = 'twin'");
  sql("UPDATE alert_channels SET user_id = ? WHERE id = ?", other.id, d);
  const moved = await other.enter(d, codeD);
  check("a stored code that is copied to another channel, or to another account, does not fit there", twin.status === 422 && moved.status === 422, [twin.json, moved.json]);
}

/* ============================================================
 * 5. How many codes are sent
 * ============================================================ */
{
  const env = makeEnv(), me = await person(env), other = await person(env);
  for (let i = 0; i < 3; i++) await me.remove((await me.add("email", i % 2 ? "Reader@EXAMPLE.test" : "reader@example.test")).json.id);
  const n = outbox.length, before = counts(env);
  const refused = await me.add("email", MAIL);
  const wait = Number(refused.headers.get("retry-after"));
  check("a fourth code to one address in ten minutes is refused, also when the channel was removed and added again",
    refused.status === 429 && refused.json.error === "too_many_codes" && only(refused, ["success", "error", "retry_after_s"]), refused.json);
  check("the answer says when to try again", wait === refused.json.retry_after_s && wait > 0 && wait <= 600, { wait, body: refused.json });
  check("nothing is stored, sent or counted for it", (await me.list()).channels.length === 0 && outbox.length === n && counts(env) === before, { before, after: counts(env) });
  check("the limit protects the address from other accounts too", (await other.add("email", MAIL)).status === 429);
  check("sign-in codes to the same address have their own count",
    (await request(env, null, "POST", "/api/auth/email/start", { email: MAIL })).status === 202);

  const kept = (await other.add("telegram", "0099")).json.id;
  check("a chat ID with leading zeros is the same chat", stored(env, kept).destination === "99", stored(env, kept));
  await other.again(kept); await other.again(kept);
  const fourth = await other.again(kept);
  check("asking again counts in the same way", fourth.status === 429 && Number(fourth.headers.get("retry-after")) > 0 && stored(env, kept).verification_token !== null, fourth.json);
  check("a refused request leaves the last code valid", (await other.enter(kept, codeIn(last()))).status === 200);

  for (let i = 0; i < 7; i++) await me.remove((await me.add("email", `many${i}@example.test`)).json.id);
  const eleventh = await me.add("telegram", "515151");
  check("an account gets ten codes in ten minutes over all its channels", eleventh.status === 429 && eleventh.json.error === "too_many_codes", eleventh.json);
  check("another account is not held up by that", (await other.add("telegram", "515151")).json.code_sent === true);
  ahead += 10 * MIN + 1000;
  check("ten minutes later both limits are open again", (await me.add("email", MAIL)).json.code_sent === true);

  // A message that fails after its ten minutes are over.
  const third = await person(env), id = (await third.add("webhook", HOOK)).json.id, sent = [];
  let fail, waiting;
  const under = new Promise((r) => { waiting = r; });
  mode.webhook = () => { mode.webhook = null; waiting(); return new Promise((r) => { fail = () => r(new Response("", { status: 500 })); }); };
  const slow = third.again(id);
  await under;
  ahead += 10 * MIN + 1000;
  for (let i = 0; i < 3; i++) sent.push((await third.again(id)).status);
  fail();
  check("a message that fails later than that does not make room for a fourth code in the next ten minutes",
    (await slow).status === 502 && sent.join() === "200,200,200" && (await third.again(id)).status === 429, sent);
  reset();
}

/* ============================================================
 * 6. A message that does not arrive
 * ============================================================ */
{
  const env = makeEnv(), me = await person(env);
  const failing = async (kind, how) => { mode[kind] = how; const r = await me.again(ids[kind]); reset(); return r; };
  const ids = {};

  mode.email = 503;
  const kept = await me.add("email", MAIL, LABEL);
  ids.email = kept.json.id;
  check("email: when this one message fails the channel is kept and the answer says so",
    kept.status === 200 && kept.json.success === true && kept.json.confirmed === false && kept.json.code_sent === false && kept.json.reason === "not_sent" && only(kept, ["success", "id", "confirmed", "code_sent", "reason"]), kept.json);
  check("no code is open then", stored(env, ids.email).verification_token === null && (await me.channel(ids.email)).code_expires_at === null);
  const none = await me.enter(ids.email, "12345678");
  check("so a code is answered 410", none.status === 410 && none.json.error === "code_expired", none.json);
  for (let i = 0; i < 4; i++) await me.again(ids.email);
  reset();
  const works = await me.again(ids.email);
  check("messages that failed do not count as sent", works.status === 200 && works.json.code_sent === true, works.json);
  const valid = codeIn(last());
  const down = await failing("email", 503);
  check("asking again: 502 with the reason", down.status === 502 && down.json.error === "code_not_sent" && down.json.reason === "not_sent" && only(down, ["success", "error", "code_sent", "reason"]), down.json);
  check("a new code that did not arrive leaves none valid, not even the one before", (await me.enter(ids.email, valid)).status === 410);
  // Taken by the provider, and then no answer: the message is on its way.
  for (const [kind, to] of [["email", "slow@example.test"], ["telegram", "434343"]]) {
    ahead += 11 * MIN;
    for (const [what, error] of [["answers too late", () => new DOMException("The operation was aborted due to timeout", "TimeoutError")], ["loses the connection", () => new TypeError("network connection lost")]]) {
      mode[kind] = (message) => { outbox.push(message); throw error(); };
      const r = await me.add(kind, to), id = r.json.id;
      check(`${kind}: when the provider ${what} the code counts as sent, and works`, r.json.code_sent === true && r.json.code_expires_at > 0 && (await me.enter(id, codeIn(last()))).status === 200, r.json);
      await me.remove(id);
    }
    const third = await me.add(kind, to), n = outbox.length;
    check(`${kind}: and it is counted, so a fourth message does not go there`, third.json.code_sent === true && (await me.again(third.json.id)).status === 429 && outbox.length === n, third.json);
    reset();
    await me.remove(third.json.id);
  }

  mode.telegram = 400;
  const chat = await me.add("telegram", "424242");
  ids.telegram = chat.json.id;
  check("telegram: 400 until the person has pressed Start, with the name of the bot to open",
    chat.status === 200 && chat.json.code_sent === false && chat.json.reason === "telegram_start_required" && chat.json.bot === "SyntheticAlertsBot" && only(chat, ["success", "id", "confirmed", "code_sent", "reason", "bot"]), chat.json);
  const blocked = await failing("telegram", 403);
  check("telegram: 403 is the same", blocked.status === 502 && blocked.json.reason === "telegram_start_required" && blocked.json.bot === "SyntheticAlertsBot", blocked.json);
  mode.telegram = 403; mode.getMe = 500;
  check("telegram: without an answer about the bot its name is null, not made up", (await me.again(ids.telegram)).json.bot === null);
  mode.getMe = 0; mode.bot = 'x"><script>';
  check("telegram: a name that is no user name is not passed on", (await me.again(ids.telegram)).json.bot === null);
  reset();
  const busy = await failing("telegram", 500);
  check("telegram: any other failure does not blame the person", busy.json.reason === "not_sent" && !("bot" in busy.json), busy.json);
  check("telegram: after Start the next code arrives and confirms the chat", (await me.again(ids.telegram)).json.code_sent === true && (await me.enter(ids.telegram, codeIn(last()))).status === 200);

  mode.webhook = 500;
  const hook = await me.add("webhook", HOOK);
  ids.webhook = hook.json.id;
  check("webhook: the answer names the status of the endpoint and still carries the secret",
    hook.status === 200 && hook.json.code_sent === false && hook.json.reason === "webhook_refused" && hook.json.endpoint_status === 500 && /^whsec_/.test(hook.json.secret), hook.json);
  const moved = await failing("webhook", 302);
  check("webhook: a redirect is its own reason", moved.json.reason === "webhook_redirect", moved.json);
  const gone = await failing("webhook", "throw");
  check("webhook: an endpoint that cannot be reached", gone.json.reason === "webhook_unreachable" && !("endpoint_status" in gone.json), gone.json);
  const slow = await failing("webhook", () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); });
  check("webhook: an endpoint that does not answer in time", slow.json.reason === "webhook_timeout", slow.json);
  // The URL can be a stranger's, and it may have got those two events.
  const counting = [await failing("webhook", 500), await failing("webhook", "throw"), await failing("webhook", 500)].map((r) => r.status);
  check("webhook: an event without an answer is counted, one that was refused is not", counting.join() === "502,502,429", counting);
  ahead += 11 * MIN;
  const seconds = [...(PAGE + API).matchAll(/within (\d+) seconds/g)].map((m) => Number(m[1]));
  check("webhook: the page and api.md name the time it has", seconds.length === 3 && seconds.every((s) => s * 1000 === TIMEOUT_MS), seconds);

  // Somebody guesses while the message is on its way, and then it fails.
  mode.webhook = async () => { mode.webhook = null; await me.enter(ids.webhook, "00000000"); return new Response("", { status: 500 }); };
  await me.again(ids.webhook);
  reset();
  check("a guess during a failing delivery does not keep its code open", stored(env, ids.webhook).verification_token === null, stored(env, ids.webhook));

  // Tries have their own limit, so a failing endpoint is not an open tap.
  ahead += 11 * MIN;
  mode.webhook = 500;
  const outside = requests, statuses = [];
  for (let i = 0; i < 32; i++) statuses.push((await me.again(ids.webhook)).status);
  reset();
  check("thirty failing tries in ten minutes, then 429", statuses.filter((s) => s === 502).length === 30 && statuses.slice(30).join() === "429,429" && requests - outside === 30, { statuses, requests: requests - outside });

  // Another code is asked for while the message is on its way, arrives, and then the first message fails.
  ahead += 11 * MIN;
  let newer;
  mode.webhook = async () => { mode.webhook = null; await me.again(ids.webhook); newer = codeIn(last()); return new Response("", { status: 500 }); };
  const older = await me.again(ids.webhook);
  reset();
  check("a message that fails late does not take away the newer code that has arrived", older.status === 502 && (await me.enter(ids.webhook, newer)).status === 200, older.json);

  // The database does not take the channel, or its code.
  await me.add("telegram", "616161"); // so that every counter is in this ten minutes
  const refuse = () => { throw new Error("D1_ERROR: synthetic"); };
  const listed = (await me.list()).channels.length, used = counted(env), n = outbox.length;
  let end = justBefore(env, /INSERT INTO alert_channels/, refuse);
  const lost = await me.add("email", "lost@example.test");
  check("a channel that could not be stored gets no code, and none is counted",
    end() && lost.status === 500 && outbox.length === n && counted(env) === used + 1 && (await me.list()).channels.length === listed, { lost: lost.json, used, now: counted(env) });
  end = justBefore(env, /SET verification_token/, refuse);
  const unstored = await me.add("email", "lost@example.test");
  check("a code that could not be stored is not sent", end() && unstored.json.code_sent === false && unstored.json.reason === "not_sent" && outbox.length === n && counted(env) === used + 2, unstored.json);
}

{
  // The database fails while a code that did not arrive is taken back.
  const env = makeEnv(), me = await person(env), refuse = () => { throw new Error("D1_ERROR: synthetic"); };
  mode.email = 503;
  let end = justBefore(env, /SELECT id, user_id, kind, destination, secret/, refuse);
  const added = await me.add("email", MAIL);
  check("a code that did not arrive and cannot be taken back is still answered as not sent", end() && added.status === 200 && added.json.code_sent === false && added.json.reason === "not_sent", added.json);
  end = justBefore(env, /SET count = count - 1/, refuse);
  const again = await me.again(added.json.id);
  check("and so is one that cannot be uncounted", end() && again.status === 502 && again.json.error === "code_not_sent", again.json);
  reset();

  // Half of the ten minutes later the wait is half as long.
  for (let i = 0; i < 2; i++) await me.again(added.json.id);
  ahead += 5 * MIN;
  const wait = (await me.again(added.json.id)).json.retry_after_s;
  check("the wait that is named is what is left of the ten minutes", wait > 200 && wait <= 300, wait);
  ahead += 26 * MIN;
  check("a code whose time is over is not listed as one that can be entered", (await me.channel(added.json.id)).code_expires_at === null && stored(env, added.json.id).verification_token !== null);
}

/* ============================================================
 * 7. A server that cannot send
 * ============================================================ */
{
  const env = makeEnv({}), me = await person(env);
  const mail = await me.add("email", MAIL), chat = await me.add("telegram", "424242");
  check("without mail or Telegram set up no such channel is stored: 503, each with its own code",
    mail.status === 503 && mail.json.error === "email_unavailable" && chat.status === 503 && chat.json.error === "telegram_unavailable" && (await me.list()).channels.length === 0, [mail.json, chat.json]);
  check("a webhook needs neither", (await me.add("webhook", HOOK)).json.code_sent === true);
  Object.assign(env, MAIL_SETTINGS);
  const { json: { id } } = await me.add("email", MAIL);
  const code = codeIn(last());
  delete env.GMAIL_SENDER;
  const off = await me.again(id);
  check("asking for another code then is a 503 too, and the last code stays valid", off.status === 503 && off.json.error === "email_unavailable" && (await me.enter(id, code)).status === 200, off.json);
}

/* ============================================================
 * 8. An address the account has proven by signing in
 * ============================================================ */
{
  const env = makeEnv();
  // A real sign-in with a code, which stores the identity.
  const start = await request(env, null, "POST", "/api/auth/email/start", { email: "Me.Signed@Example.test" });
  const signIn = await request(env, null, "POST", "/api/auth/email/verify", { challenge_id: start.json.challenge_id, code: codeIn(last()) });
  const cookie = signIn.headers.get("set-cookie").split(";")[0];
  const id = env.HEALTH_DB.db.prepare("SELECT user_id FROM account_identities WHERE provider = 'email'").get().user_id;
  await env.HEALTH_DB.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'plus', 'active', 1, 1) ON CONFLICT(user_id) DO UPDATE SET tier = 'plus'").bind(id).run();
  const me = handle(env, id, null, cookie), n = outbox.length;
  check("the list names the address the account signs in with", (await me.list()).sign_in_email === "Me.Signed@example.test", await me.list());
  const buckets = () => env.HEALTH_DB.db.prepare("SELECT COUNT(*) AS n FROM auth_email_throttles").get().n;
  const before = buckets();
  check("an account email from sign-in alone is no contact address yet", me.contact() === null, me.contact());
  const added = await me.add("email", " Me.Signed@EXAMPLE.test ");
  const row = stored(env, added.json.id);
  check("the address of the sign-in is confirmed at once, and the answer says why",
    added.status === 200 && added.json.confirmed === true && added.json.confirmed_by === "sign_in" && only(added, ["success", "id", "confirmed", "confirmed_by"]), added.json);
  check("no code is sent, stored or counted for it", outbox.length === n && row.is_verified === 1 && row.verified_at > 0 && row.verification_token === null && buckets() === before, row);
  check("and it becomes the contact address", me.contact() === "Me.Signed@example.test", me.contact());
  // The same, for an address that was added before the account signed in with it.
  await env.HEALTH_DB.prepare("UPDATE alert_channels SET is_verified = 0, verified_at = NULL, verification_token = 'v1.1.5.x' WHERE id = ?").bind(added.json.id).run();
  const waiting = await me.add("email", "Me.Signed@example.test");
  check("also when it is in the list already and waits for a code",
    waiting.json.id === added.json.id && waiting.json.confirmed === true && waiting.json.confirmed_by === "sign_in" && waiting.json.already_added === true && outbox.length === n
      && stored(env, added.json.id).is_verified === 1 && stored(env, added.json.id).verification_token === null, waiting.json);
  const spelled = await me.add("email", "me.signed@example.test");
  check("another spelling before the @ can be another mailbox, so it needs a code", spelled.json.confirmed === false && spelled.json.code_sent === true, spelled.json);

  const other = await person(env, { contact: MAIL });
  const typed = await other.add("email", MAIL);
  check("an address that only stands in the account's contact field needs a code", typed.json.confirmed === false && typed.json.code_sent === true && stored(env, typed.json.id).is_verified === 0, typed.json);
  check("so does an address that somebody else signs in with", (await other.add("email", "Me.Signed@example.test")).json.confirmed === false);
  check("a wallet account has no sign-in address", (await other.list()).sign_in_email === null);

  // Google's account number is all that is kept of a Google sign-in (0015).
  const google = await person(env);
  await env.HEALTH_DB.prepare("INSERT INTO account_identities (provider, subject, user_id) VALUES ('google', '102938475610293847561', ?)").bind(google.id).run();
  const viaGoogle = await google.add("email", "google@example.test");
  check("a Google sign-in keeps no address, so the address needs a code", (await google.list()).sign_in_email === null && viaGoogle.json.confirmed === false && viaGoogle.json.code_sent === true, viaGoogle.json);
}

/* ============================================================
 * 9. The contact address, the plans and the size of a request
 * ============================================================ */
{
  const env = makeEnv(), me = await person(env), other = await person(env, { contact: "kept@example.test" });
  const a = (await me.add("email", MAIL)).json.id, code = codeIn(last());
  check("an address becomes the contact address only when it is confirmed", me.contact() === null);
  await me.enter(a, wrong(code));
  check("not by a wrong code", me.contact() === null);
  await me.enter(a, code);
  check("but by the right one", me.contact() === MAIL, me.contact());
  const b = (await other.add("email", "new@example.test")).json.id;
  await other.enter(b, codeIn(last()));
  check("a contact address that is there already is kept", other.contact() === "kept@example.test", other.contact());
  const chat = await person(env), t = (await chat.add("telegram", "77")).json.id;
  await chat.enter(t, codeIn(last()));
  check("a chat is no contact address", chat.contact() === null);

  const free = await person(env, { tier: "free" }), pro = await person(env, { tier: "pro" });
  check("a Free account cannot add a channel", (await free.add("email", "free@example.test")).status === 402);
  const hook = (await pro.add("email", "pro@example.test")).json.id, rule = (await pro.call("POST", "/api/alerts/rules", { wallet_address: pro.wallet, kind: "approval_change", params: {}, channels: ["email"] })).json.id;
  await env.HEALTH_DB.prepare("UPDATE subscriptions SET tier = 'free' WHERE user_id = ?").bind(pro.id).run();
  const n = outbox.length, lapsed = await pro.again(hook);
  check("without the plan no further code is sent", lapsed.status === 402 && lapsed.json.error === "upgrade_required" && outbox.length === n, lapsed.json);
  const stored = async () => [(await pro.list()).channels.length, (await pro.call("GET", "/api/alerts/rules")).json.rules.length].join(), kept = await stored();
  const off = await pro.call("PUT", "/api/alerts/rules/" + rule, { is_active: false }), gone = [await pro.call("DELETE", "/api/alerts/rules/" + rule), await pro.call("DELETE", "/api/alerts/channels/" + hook)];
  check("but what is stored can still be seen, turned off and removed", kept === "1,1" && off.status === 200 && gone.every((r) => r.status === 200) && (await stored()) === "0,0", [kept, off.status, gone.map((r) => r.status), await stored()]);
  const plus = await person(env), w = (await plus.add("webhook", HOOK)).json.id;
  await env.HEALTH_DB.prepare("UPDATE subscriptions SET tier = 'pro' WHERE user_id = ?").bind(plus.id).run();
  check("nor to a webhook below its plan", (await plus.again(w)).json.required_tier === "plus");

  // One channel per destination, and no more channels than the plan has.
  const two = await person(env, { tier: "pro" }), row = (r) => [r.status, r.json];
  const one = await two.add("email", "one@example.test", LABEL), sent = outbox.length, used = counted(env);
  const twice = await two.add("email", "one@EXAMPLE.test");
  check("adding a destination again, as after an answer that got lost, gives the channel that is there and until when its code is valid",
    twice.status === 200 && twice.json.id === one.json.id && twice.json.already_added === true && twice.json.confirmed === false && twice.json.code_expires_at === one.json.code_expires_at
      && only(twice, ["success", "id", "already_added", "confirmed", "code_expires_at"]), twice.json);
  check("and stores, sends and counts nothing", (await two.list()).channels.length === 1 && outbox.length === sent && counted(env) === used, [outbox.length - sent, counted(env) - used]);
  const roomy = await person(env);
  let between = null, end = justBefore(env, /INSERT INTO alert_channels/, async () => { between = await roomy.add("telegram", "717171"); });
  const same = await roomy.add("telegram", "717171");
  check("the same destination twice at the same time is one channel with one code",
    end() && same.json.already_added === true && same.json.id === between.json.id && between.json.code_sent === true && (await roomy.list()).channels.length === 1 && outbox.length === sent + 1, [row(same), row(between)]);
  end = justBefore(env, /INSERT INTO alert_channels/, async () => { between = await two.add("email", "last@example.test"); });
  const over = await two.add("email", "over@example.test");
  check("two channels at the same time do not go over the plan's limit: the second is refused, stored nowhere and not sent a code",
    end() && between.status === 200 && over.status === 402 && over.json.error === "channel_limit_reached" && over.json.limit === 2 && over.json.current === 2
      && (await two.list()).channels.length === 2 && outbox.length === sent + 2 && last().to === "last@example.test", [row(over), row(between)]);
  const add = () => two.call("POST", "/api/alerts/rules", { wallet_address: two.wallet, kind: "approval_change", params: {}, channels: ["email"] });
  for (let i = 0; i < 9; i++) await add();
  end = justBefore(env, /INSERT INTO alert_rules/, async () => { between = await add(); });
  const eleventh = await add(), count10 = (await two.call("GET", "/api/alerts/rules")).json.rules.length;
  check("nor do two rules at the same time: the second is refused with the number there is",
    end() && between.status === 200 && eleventh.status === 402 && eleventh.json.error === "alert_limit_reached" && eleventh.json.limit === 10 && eleventh.json.current === 10 && count10 === 10, [row(eleventh), row(between), count10]);
  check("a destination that is there already is no reason to say that the plan is full", (await two.add("email", "last@example.test")).json.already_added === true);
  const again = await plus.call("POST", "/api/alerts/rules", { wallet_address: plus.wallet, kind: "approval_change", params: {}, channels: ["email", "telegram", "email"] });
  const kinds = async () => (await plus.call("GET", "/api/alerts/rules")).json.rules.find((r) => r.id === again.json.id).channels.join();
  const made = await kinds();
  await plus.call("PUT", "/api/alerts/rules/" + again.json.id, { channels: ["webhook", "webhook"] });
  check("a rule names each kind of channel once", made === "email,telegram" && (await kinds()) === "webhook", [made, await kinds()]);

  // Workers limits the database calls and outside requests of one request.
  const count = async (work) => {
    const prepare = env.HEALTH_DB.prepare; let statements = 0; const from = requests;
    env.HEALTH_DB.prepare = function (sql) { statements++; return prepare.call(this, sql); };
    try { await work(); } finally { env.HEALTH_DB.prepare = prepare; }
    return { statements, requests: requests - from };
  };
  const user = await person(env); let id;
  const cost = {
    add: await count(async () => { id = (await user.add("email", "cost@example.test")).json.id; }),
    confirm: await count(() => user.enter(id, codeIn(last()))),
    refused: await count(async () => { mode.telegram = 403; await user.add("telegram", "88"); reset(); }),
  };
  check("adding, confirming and a refused delivery stay far below the limits of a request",
    Object.values(cost).every((c) => c.statements <= 20 && c.requests <= 3), cost);
}

/* ============================================================
 * 10. Rules that fired before the channel was confirmed
 * ============================================================ */
{
  const env = makeEnv(), sql = (q, ...a) => env.HEALTH_DB.db.prepare(q).run(...a);
  env.ALERT_LIVE_BUDGET = "10000"; // every wallet here has its turn in every run
  const reading = (who, score, hf = 2) => sql("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)", who.wallet, score, JSON.stringify({ health_factor: hf }), Date.now());
  const rule = async (who, kind, params, channels = ["email"]) => (await who.call("POST", "/api/alerts/rules", { wallet_address: who.wallet, kind, params, channels })).json.id;
  const state = (id) => { const r = env.HEALTH_DB.db.prepare("SELECT last_value, last_fired_at FROM alert_rules WHERE id = ?").get(id); return { ...JSON.parse(r.last_value), last_fired_at: r.last_fired_at }; };
  /** The next scheduled run, five minutes later, and what it sent. */
  const run = async () => { ahead += 5 * MIN; const n = outbox.length; await scanAlertRules(env, { waitUntil() {} }); return outbox.slice(n); };
  /** Adds a channel, lets `meanwhile` happen and confirms it. */
  const confirm = async (who, kind, destination, meanwhile = () => {}) => {
    const { json: { id } } = await who.add(kind, destination), code = codeIn(last());
    await meanwhile();
    return [id, (await who.enter(id, code)).status];
  };

  // Confirmed in the middle of a run, which has read the rule by then.
  for (const [n, [moment, earlier, statement]] of [["finds no channel", 0, /INSERT INTO alert_deliveries/], ["starts the cooldown", 0, /UPDATE alert_rules SET last_value = \?, updated_at = \?, last_fired_at = \?/], ["reads a rule that fired before", 1, /UPDATE alert_rules SET/]].entries()) {
    const quick = await person(env), to = `quick${n}@example.test`;
    await rule(quick, "health_factor", { threshold: 1.5, direction: "below" });
    reading(quick, 700, 1.4);
    for (let i = 0; i < earlier; i++) await run();
    const { json: { id } } = await quick.add("email", to), code = codeIn(last());
    const end = justBefore(env, statement, () => quick.enter(id, code));
    const during = await run(), hit = end();
    check(`confirmed while a run ${moment}: the next run sends that alert, once`,
      hit && during.length === 0 && (await run()).map((m) => m.to).join() === to && (await run()).length === 0, [hit, during.length]);
  }

  const late = await person(env), again = await rule(late, "liquidation_risk", { threshold: 1.1 });
  reading(late, 700, 1.05);
  await run();
  ahead += 60 * MIN;
  const { json: { id: lateId } } = await late.add("email", "late@example.test"), lateCode = codeIn(last());
  const reached = justBefore(env, /AS in_plan/, () => late.enter(lateId, lateCode));
  const same = await run(), confirmed = reached(), later = await run();
  check("confirmed just before a run looks for channels: that run sends the alert, and the next one does not repeat it",
    confirmed && same.map((m) => m.to).join() === "late@example.test" && later.length === 0 && state(again).last_fired_at > 0, [confirmed, same.length, later.length]);

  // Another kind of channel is confirmed: the rule fires into nothing once in a cooldown, not in every run.
  const half = await person(env), chat = await rule(half, "liquidation_risk", { threshold: 1.1 }, ["telegram"]);
  await confirm(half, "email", "half@example.test");
  reading(half, 700, 1.05);
  await run(); await run();
  const missing = env.HEALTH_DB.db.prepare("SELECT error_message FROM alert_deliveries WHERE rule_id = ?").all(chat);
  check("a rule whose only kind of channel is not confirmed is recorded as not sent once in a cooldown", missing.length === 1 && missing[0].error_message === "no_verified_channel", missing);

  // A score rule compares with the reading before it, a risk rule repeats while it holds.
  const me = await person(env), other = await person(env);
  const mine = { score: await rule(me, "score_change", { delta: 30, direction: "down" }), risk: await rule(me, "liquidation_risk", { threshold: 1.1 }), chat: await rule(me, "liquidation_risk", { threshold: 1.1 }, ["telegram"]) };
  const theirs = await rule(other, "score_change", { delta: 30, direction: "down" });
  for (const who of [me, other]) reading(who, 740);
  await run();
  for (const who of [me, other]) reading(who, 690, 1.05);
  let before;
  await confirm(me, "email", MAIL, async () => { await run(); before = [state(theirs), state(mine.chat)]; });
  check("a confirmed channel changes nothing for rules of another kind of channel, or of other people",
    before.every((s) => s.last_fired_at > 0) && JSON.stringify([state(theirs), state(mine.chat)]) === JSON.stringify(before), [before, state(theirs), state(mine.chat)]);
  const sent = await run();
  check("a score that fell before the address was confirmed is reported after it, with the score from before",
    sent.filter((m) => m.to === MAIL && /^Score fell 50 points, from 740 to 690\n/.test(m.text)).length === 1, sent.map((m) => [m.to, m.text]));
  check("a liquidation risk is reported at once too, not only when the cooldown has passed", sent.filter((m) => /^Liquidation risk: health factor was 1\.05, below 1\.1\n/.test(m.text)).length === 1, sent.map((m) => m.text));
  check("each is sent once, and nothing else is", sent.length === 2 && (await run()).length === 0, sent.length);
  sql("UPDATE alert_rules SET channels_json = '[\"email\",\"telegram\"]' WHERE id = ?", mine.risk);
  before = state(mine.risk);
  await confirm(me, "telegram", "919191");
  check("nor for a rule whose alert has been sent, when it gets another channel", before.hf === 1.05 && JSON.stringify(state(mine.risk)) === JSON.stringify(before) && state(mine.chat).last_fired_at === null, [before, state(mine.risk), state(mine.chat)]);

  // What no longer holds is not sent, and one event is taken back once.
  await confirm(other, "email", "other@example.test", () => reading(other, 736));
  const calm = await run();
  check("a score that is back by the time the address is confirmed is not reported", calm.every((m) => m.to !== "other@example.test") && state(theirs).score === 736, [calm.map((m) => m.to), state(theirs)]);
  sql("UPDATE alert_rules SET channels_json = '[\"email\",\"telegram\"]' WHERE id = ?", theirs);
  await confirm(other, "telegram", "818181");
  check("another channel confirmed later does not bring the old event back", state(theirs).score === 736 && state(theirs).last_fired_at === null, state(theirs));

  // A new address in place of one that has had alerts.
  const mover = await person(env), low = await rule(mover, "health_factor", { threshold: 1.5, direction: "below" });
  const [old] = await confirm(mover, "email", "old@example.test");
  reading(mover, 700, 1.4);
  const first = await run(), firstAt = env.HEALTH_DB.db.prepare("SELECT fired_at FROM alert_deliveries WHERE rule_id = ?").get(low).fired_at;
  reading(mover, 700, 1.9);
  await run();
  await mover.remove(old);
  ahead += 60 * MIN;
  await confirm(mover, "email", "new@example.test", async () => { reading(mover, 700, 1.3); await run(); });
  check("the rule then says when it last fired before that", state(low).last_fired_at === firstAt, [state(low), firstAt]);
  const next = await run();
  check("a health factor that fell while a new address waited for its code is sent to the new address",
    first.map((m) => m.to).join() === "old@example.test" && next.map((m) => m.to).join() === "new@example.test", [first, next].map((l) => l.map((m) => m.to)));

  // New approvals are read once: the scan has moved on, so only the cooldown ends.
  const approver = await person(env), approval = await rule(approver, "approval_change", {});
  const value = JSON.stringify({ approvals: ["ethereum:0x22:0x33"], new: [{ risk: "high" }] });
  sql("UPDATE alert_rules SET last_fired_at = ?, last_value = ? WHERE id = ?", Date.now(), value, approval);
  sql("INSERT INTO alert_deliveries (id, rule_id, user_id, fired_at, status, payload_json, error_message) VALUES ('early', ?, ?, ?, 'suppressed', ?, 'no_verified_channel')", approval, approver.id, Date.now(), JSON.stringify({ kind: "approval_change", snapshot: JSON.parse(value) }));
  await confirm(approver, "email", "approver@example.test");
  check("an approval rule is ready for the next approval, and keeps those it knows", state(approval).last_fired_at === null && state(approval).approvals.length === 1, state(approval));

  // The address of the sign-in is confirmed without a code, and that counts as well.
  const signed = await person(env), risk = await rule(signed, "liquidation_risk", { threshold: 1.1 });
  sql("INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', 'signed@example.test', ?)", signed.id);
  reading(signed, 700, 1.05);
  await run();
  const held = state(risk).last_fired_at;
  await signed.add("email", "signed@example.test");
  check("the address of the sign-in does the same when it is added", held > 0 && (await run()).map((m) => m.to).join() === "signed@example.test", held);

  // The same address was in the list and waited for a code when it signed in.
  const joined = await person(env), waits = await rule(joined, "liquidation_risk", { threshold: 1.1 });
  await joined.add("email", "joined@example.test");
  reading(joined, 700, 1.05);
  await run();
  sql("INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', 'joined@example.test', ?)", joined.id);
  const known = await joined.add("email", "joined@example.test");
  check("and when it was in the list already: the alert is sent, and it becomes the contact address",
    known.json.already_added === true && known.json.confirmed_by === "sign_in" && (await run()).map((m) => m.to).join() === "joined@example.test" && joined.contact() === "joined@example.test" && state(waits).last_fired_at > 0, [known.json, joined.contact()]);

  // A webhook that is left from Plus: on Pro nothing is sent there either.
  for (const [name, others, want] of [["held back", [], true], ["sent by Telegram", ["telegram"], false]]) {
    const down = await person(env), kinds = ["webhook", "email", ...others], to = name.replace(/ /g, "") + "@example.test";
    await confirm(down, "webhook", HOOK + "/" + down.id);
    for (const kind of others) await confirm(down, kind, "717" + down.id.slice(1));
    sql("UPDATE subscriptions SET tier = 'pro' WHERE user_id = ?", down.id);
    await rule(down, "liquidation_risk", { threshold: 1.1 }, kinds);
    reading(down, 700, 1.05);
    let missed;
    await confirm(down, "email", to, async () => { missed = await run(); });
    const now = await run(), after = await run();
    check(`webhook without Plus, and the alert ${name}: once the address is confirmed it is ${want ? "sent there, once" : "not sent a second time"}`,
      missed.length === others.length && now.map((m) => m.to).join() === (want ? to : "") && after.length === 0, [missed.length, now.map((m) => m.to), after.length]);
  }

  // The database fails at just that step.
  const unlucky = await person(env), missed = await rule(unlucky, "liquidation_risk", { threshold: 1.1 });
  reading(unlucky, 700, 1.05);
  let end;
  const [unluckyId, status] = await confirm(unlucky, "email", "unlucky@example.test", async () => { await run(); end = justBefore(env, /UPDATE alert_rules SET/, () => { throw new Error("D1_ERROR: synthetic"); }); });
  check("when the rules cannot be set back the channel is confirmed all the same", end() && status === 200 && state(missed).last_fired_at > 0 && logged.some((l) => /could not be set back/.test(l)), status);
  const repeat = await unlucky.call("POST", `/api/alerts/channels/${unluckyId}/verify`, { code: "00000000" });
  check("sending the code again sets them back, and the alert goes out", repeat.status === 200 && (await run()).map((m) => m.to).join() === "unlucky@example.test", repeat);

  // The rule named a kind of channel that nobody had confirmed, and is then given one that is.
  const editor = await person(env), edited = await rule(editor, "liquidation_risk", { threshold: 1.1 }, ["telegram"]);
  await confirm(editor, "email", "editor@example.test");
  reading(editor, 700, 1.05);
  const unheard = await run(), toEditor = (list) => list.filter((m) => m.to === "editor@example.test").length;
  await editor.call("PUT", "/api/alerts/rules/" + edited, { channels: ["telegram", "email"] });
  const heard = await run();
  await editor.call("PUT", "/api/alerts/rules/" + edited, { channels: ["email"] });
  check("a rule that is edited to use a confirmed channel sends what it could not, once", toEditor(unheard) === 0 && toEditor(heard) === 1 && toEditor(await run()) === 0, [unheard, heard].map((l) => l.map((m) => m.to)));

  // The result of a send was never stored.
  sql("UPDATE alert_deliveries SET status = 'sending' WHERE rule_id = ?", edited);
  const shown = async () => (await editor.call("GET", "/api/alerts/deliveries")).json.deliveries.find((d) => d.status === "sending").reason;
  const early = await shown();
  ahead += 11 * MIN;
  check("a send whose result was not stored is shown as not confirmed once it cannot be running any more", [early, await shown()].join() === ",outcome_unknown", early);
}

/* ============================================================
 * 11. Nothing secret gets out
 * ============================================================ */
{
  const said = { answers: answers.join("\n"), logs: logged.join("\n") };
  // Whole 8-digit words only: a code is also some part of many a timestamp.
  const words = (text) => new Set(text.match(/\b\d{8}\b/g) || []);
  const leaked = Object.entries(said).map(([where, text]) => [where, [...secretsSeen.codes].filter((c) => words(text).has(c)),
    [...secretsSeen.stored].filter((v) => text.includes(v) || text.includes(v.split(".")[3]))]);
  check("codes were sent and stored in this run", secretsSeen.codes.size > 40 && secretsSeen.stored.size > 40 && answers.length > 200, [secretsSeen.codes.size, secretsSeen.stored.size, answers.length]);
  check("no code or digest is in any answer", leaked[0][1].length === 0 && leaked[0][2].length === 0, leaked[0]);
  check("no code or digest is in any log line", leaked[1][1].length === 0 && leaked[1][2].length === 0, leaked[1]);
  check("failed deliveries are logged by kind and reason", logged.some((l) => /channel code not sent: webhook webhook_refused 500/.test(l)) && logged.some((l) => /channel code not sent: telegram telegram_start_required/.test(l)), logged.slice(0, 5));
  check("no destination or bot token is in any log line", ![...secretsSeen.destinations, "synthetic-bot-token"].some((d) => said.logs.includes(d)) && !/@example\.test|hooks\.example\.com|whsec_/.test(said.logs), logged.filter((l) => /example|whsec|424242/.test(l)).slice(0, 5));
  check("what a provider answered is not passed on", !/refused reader|connection reset|description/.test(said.answers.replace(/"error_message":"[^"]*"/g, "")), null);
}

say(`\n${passed}/${passed + failed} alert-channels checks passed`);
process.exitCode = failed ? 1 : 0;
