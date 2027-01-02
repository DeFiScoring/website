// Chain History account, statement, support lookup and sandbox page (#1883).
// Offline, invented data, fixed clock. Run:
//   node --no-warnings --import ./test/lib/net-guard.mjs test/history-account.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createMemoryLedger } from "../scripts/history-sandbox/memory-ledger.mjs";
import { historySandboxFiles, realHtml } from "../scripts/history-sandbox/page.mjs";
import { SAMPLE_TARIFF, createSession } from "../scripts/history-sandbox/session.mjs";
import { LANGUAGES, snippet } from "../scripts/history-sandbox/snippets.mjs";
import * as W from "../scripts/history-sandbox/words.mjs";
import { CHAINS, COVERAGE_METHODS, ERRORS, SCHEMAS } from "../scripts/chain-history-spec.mjs";
import { createAccount } from "../tools/history/account/account.js";
import { coverageView } from "../tools/history/account/coverage.js";
import { ACTIONS, ROLES, can } from "../tools/history/account/roles.js";
import { alertsOk, enoughLeft, limitView, newAlerts, previewCost } from "../tools/history/account/spend.js";
import { buildStatement, statementCsv } from "../tools/history/account/statement.js";
import { adviceFor, lookUp } from "../tools/history/account/support.js";
import { KEY } from "../tools/history/gateway/authority.js";
import { findCredentials } from "../worker/lib/dev-keys.js";
import { HistoryLedgerDO } from "../worker/do/history-ledger-do.js";
import { HOLD_TTL_MS, monthOf } from "../worker/lib/history/credit-ledger.js";
import { ask, buy, newLedger, sha, sqlite, tariff } from "./fixtures/history-ledger/support.mjs";
import { rights } from "./fixtures/history-gateway/parts.mjs";

let pass = 0, failed = 0;
const check = (name, ok, info) => { if (ok) { pass++; console.log("  ok " + name); } else { failed++; console.log("  FAIL " + name, info === undefined ? "" : JSON.stringify(info)); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const T = Date.parse("2027-03-10T12:00:00Z"), DAY = 864e5, HOUR = 36e5;

console.log("roles");
check("every role and action is used, and an unknown one is refused", ROLES.every((r) => Object.values(ACTIONS).some((l) => l.includes(r))) && !can({ state: "active", role: "owner" }, "other") && !can({ state: "active", role: "admin" }, "see_spend") && !can({ state: "active", role: "owner" }, "toString"));
check("finance never reaches keys or requests, a developer never money settings", !["manage_keys", "see_requests"].some((a) => can({ state: "active", role: "finance" }, a)) && !["set_budget", "see_statement", "manage_members"].some((a) => can({ state: "active", role: "developer" }, a)));
check("a removed member may do nothing", Object.keys(ACTIONS).every((a) => !can({ state: "removed", role: "owner" }, a) && !can(undefined, a)));

console.log("keys");
{
  const clock = { at: T }; let n = 0;
  const A = createAccount({ organization: { id: "org_1", state: "active" }, grant: { product: "chain-history", paid: true, environment: "sandbox", chains: ["1", "10"], methods: ["eth_getLogs", "eth_getBalance"], expires_at: T + 90 * DAY }, now: () => clock.at, random: (b) => (++n).toString(16).padStart(b * 2, "0"),
    members: [{ id: "o", role: "owner" }, { id: "d", role: "developer" }, { id: "f", role: "finance" }], projects: [{ id: "p1" }, { id: "p2", state: "closed" }] });
  const want = { label: "k", project: "p1", chains: ["1"], methods: ["eth_getLogs"], expires_at: T + 30 * DAY }, digest = async (raw) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))).toString("hex");
  const code = (over, who = "d") => A.draftKey(who, { ...want, ...over }).code;
  check("a request outside the grant, project or time is refused by name", same([code({ chains: ["1", "137"] }), code({ chains: [] }), code({ methods: ["transfers"] }), code({ project: "p2" }), code({ project: "x" }), code({ expires_at: T }), code({ expires_at: T + 366 * DAY }), code({ label: "" }), code({ label: "<b>" }), code({ label: "dfs_hst_1" })],
    ["chain_not_covered", "chain_not_covered", "method_not_covered", "not_found", "not_found", "invalid_expiry", "invalid_expiry", "invalid_label", "invalid_label", "invalid_label"]));
  check("finance and strangers make no key", code({}, "f") === "not_allowed" && code({}, "nobody") === "not_allowed");
  const c = A.draftKey("d", want); A.cancelDraft("d", c.draft);
  check("a cancelled draft leaves nothing", (await A.confirmKey("d", c.draft)).code === "not_found" && A.keys("d").keys.length === 0);
  const other = A.draftKey("d", want); check("nobody confirms another person's draft", (await A.confirmKey("o", other.draft)).code === "not_found");
  const twice = await Promise.all([A.confirmKey("d", other.draft), A.confirmKey("d", other.draft)]), k1 = twice[0];
  check("two clicks make one key", k1.ok && twice[1].code === "not_found" && A.keys("d").keys.length === 1);
  const late = A.draftKey("d", want); clock.at += 600_000; check("a draft ends", (await A.confirmKey("d", late.draft)).code === "draft_ended");
  check("the key has its own form and the credential scanner knows it", KEY.test(k1.key_once) && findCredentials(`x ${k1.key_once} y`).length === 1);
  const kept = JSON.stringify([A.keys("d"), A.log(), await A.resolve(await digest(k1.key_once))]);
  check("nothing that can be read later holds the key or its fingerprint", !kept.includes(k1.key_once) && !kept.includes(k1.key_once.slice(8)) && !kept.includes(await digest(k1.key_once)));
  const r = await A.resolve(await digest(k1.key_once));
  check("the gateway gets the key's own networks and reads, not the whole grant", same(r.grant.chains, ["1"]) && same(r.grant.methods, ["eth_getLogs"]) && r.member.id === "d" && (await A.resolve(await digest("dfs_hst_" + "0".repeat(40)))) === null);
  check("an overlap must be named and bounded", (await A.rotateKey("d", k1.key.id, {})).code === "invalid_overlap" && (await A.rotateKey("d", k1.key.id, { overlap_ms: 8 * DAY })).code === "invalid_overlap");
  const both = await Promise.all([A.rotateKey("o", k1.key.id, { overlap_ms: HOUR }), A.rotateKey("o", k1.key.id, { overlap_ms: HOUR })]), k2 = both[0];
  check("replaced once: same rights and end, the old key ends after the overlap", k2.ok && both[1].code === "already_rotated" && k2.key.expires_at === want.expires_at && same(k2.key.chains, ["1"]) && (await A.resolve(await digest(k1.key_once))).key.expires_at === clock.at + HOUR);
  check("a role without key rights cannot replace or revoke, and an unknown key is not found", (await A.rotateKey("f", k2.key.id, { overlap_ms: 0 })).code === "not_allowed" && A.revokeKey("f", k2.key.id).code === "not_allowed" && A.revokeKey("o", "key_x").code === "not_found" && A.keys("f").code === "not_allowed");
  A.revokeKey("o", k2.key.id); A.revokeKey("o", k2.key.id);
  check("a revocation is in the log, once, with who did it", A.log().filter((e) => e.action === "key_revoked" && e.id === k2.key.id && e.actor === "o").length === 1);
  check("a revoked key is revoked for the gateway and cannot be replaced", (await A.resolve(await digest(k2.key_once))).key.state === "revoked" && (await A.rotateKey("o", k2.key.id, { overlap_ms: 0 })).code === "not_found");
  check("the last owner stays", A.removeMember("o", "o").code === "last_owner" && A.setRole("o", "o", "finance").code === "last_owner" && A.removeMember("d", "f").code === "not_allowed");
  const k3 = await A.confirmKey("d", A.draftKey("d", want).draft);
  const ended = A.setRole("o", "d", "finance");
  check("who moves to finance loses the keys they made, with a log entry for each", ended.keys_ended === 2 && (await A.resolve(await digest(k3.key_once))).member.state === "ended" && A.keys("o").keys.find((k) => k.id === k3.key.id).state === "maker_removed" && A.log().filter((e) => e.action === "key_ended").map((e) => e.id).join() === [k1.key.id, k3.key.id].join(), ended);
  clock.at += 5 * DAY; A.setRole("o", "d", "developer"); const back = await A.resolve(await digest(k3.key_once));
  check("the key stays ended when its maker gets the right back", back.key.state === "revoked" && A.keys("o").keys.find((k) => k.id === k3.key.id).state === "maker_removed" && (await A.rotateKey("d", k3.key.id, { overlap_ms: 0 })).code === "not_found");
  const fresh = async (over = {}) => A.confirmKey("d", A.draftKey("d", { ...want, ...over }).draft);
  const short = await fresh({ expires_at: clock.at + HOUR }); await A.rotateKey("d", short.key.id, { overlap_ms: 7 * DAY });
  check("an overlap never gives the old key a later end", (await A.resolve(await digest(short.key_once))).key.expires_at === clock.at + HOUR);
  A.setRole("o", "d", "owner"); const kept2 = await fresh(); const up = [A.setRole("o", "d", "developer"), A.setRole("o", "d", "owner"), A.setRole("o", "d", "developer")];
  check("a move between two roles with key rights ends no key", up.every((r) => r.ok && r.keys_ended === 0) && (await A.resolve(await digest(kept2.key_once))).key.state === "active"); A.revokeKey("o", kept2.key.id);
  const owned = await A.confirmKey("o", A.draftKey("o", want).draft), k4 = await fresh(); await fresh();
  // In the middle of the work: the draft is confirmed, or the key replaced, while the person loses the right.
  const d1 = A.draftKey("d", want), d2 = A.draftKey("d", want), count = A.keys("o").keys.length, busy = [A.confirmKey("d", d1.draft), A.rotateKey("d", owned.key.id, { overlap_ms: 0 })];
  const gone = A.removeMember("o", "d"), lost = await Promise.all(busy);
  check("removing a member ends the keys that still worked and says how many", gone.ok && gone.keys_ended === 4 && (await A.resolve(await digest(k4.key_once))).key.state === "revoked" && A.removeMember("o", "d").code === "not_found", gone);
  check("no key is made for somebody who loses the right meanwhile, and the old one stays as it was", lost.every((r) => r.code === "not_allowed" && !r.key_once) && A.keys("o").keys.length === count && A.keys("o").keys.find((k) => k.id === owned.key.id).state === "active", lost);
  check("a confirmation asks for the right again", (await A.confirmKey("d", d2.draft)).code === "not_allowed");
  const brief = A.draftKey("o", { ...want, expires_at: clock.at + 1000 }); clock.at += 1000;
  check("a draft whose end date has passed makes no key", (await A.confirmKey("o", brief.draft)).code === "invalid_expiry");
  const C = createAccount({ organization: { id: "org_3", state: "active" }, grant: { chains: ["1"], methods: ["eth_getLogs"] }, now: () => T, random: (b) => "1".repeat(b * 2), members: [{ id: "a", role: "owner" }], projects: [{ id: "p1" }] }), half = C.confirmKey("a", C.draftKey("a", want).draft); C.closeProject("a", "p1");
  check("nor does a project that closes meanwhile", (await half).code === "not_found" && C.keys("a").keys.length === 0);
  const d3 = A.draftKey("o", want); check("only an owner closes a project", A.closeProject("f", "p1").code === "not_allowed" && A.closeProject("o", "x").code === "not_found" && A.closeProject("o", "p1").ok && A.closeProject("o", "p1").code === "not_found" && A.log().at(-1).action === "project_closed");
  check("a closed project gets no key, and its keys say so to the gateway", (await A.confirmKey("o", d3.draft)).code === "not_found" && (await A.resolve(await digest(owned.key_once))).project.state === "closed" && A.keys("o").keys.find((k) => k.id === owned.key.id).state === "project_closed" && (await A.rotateKey("o", owned.key.id, { overlap_ms: 0 })).code === "not_found");
  const B = createAccount({ organization: { id: "org_2", state: "active" }, grant: { chains: [], methods: [] }, now: () => T, random: (b) => "0".repeat(b * 2), members: [{ id: "a", role: "owner" }, { id: "b", role: "owner" }], projects: [] });
  check("a removed owner does not count: the last real one stays", B.removeMember("a", "b").ok && B.removeMember("a", "a").code === "last_owner" && B.setRole("a", "a", "developer").code === "last_owner");
}

console.log("cost and limits");
{
  const t = SAMPLE_TARIFF;
  check("a shown cost is the charged cost, for every read", Object.keys(t.methods).every((method) => { const { L } = newLedger({ doc: t }); const r = L.reserve(ask("k", { method })); return r.max_credits === previewCost(t, method, 1).credits && previewCost(t, method, 1000).credits === 1000 * r.max_credits; }));
  check("no price, no number: unknown read, no tariff, bad count", [previewCost(t, "eth_call", 1), previewCost(null, "transfers", 1), ...[0, -1, 1.5, NaN, 1e13].map((n) => previewCost(t, "transfers", n))].every((v) => v === null));
  const v = (credits, cap) => limitView({ credits, cap }, { alerts: [50, 100], tariff: t });
  check("a limit: ok, alert, stopped, none", same([v(0, 10), v(5, 10), v(10, 10), v(0, 0), v(3, null)].map((x) => x.state), ["ok", "alert", "stopped", "stopped", "no_limit_set"]) && v(0, null).percent === null && v(4, 10).percent === 40);
  const least = Math.min(...Object.keys(t.methods).map((m) => previewCost(t, m, 1).credits));
  check("exactly one read left still fits; a limit lowered below its use is stopped with nothing left", v(10 - least, 10).state !== "stopped" && v(11 - least, 10).state === "stopped" && v(8, 5).state === "stopped" && v(8, 5).left === 0);
  check("credits left: enough for the cheapest read, or for none", enoughLeft(least, t) && !enoughLeft(least - 1, t) && !enoughLeft(100, null));
  const sent = new Set(), at = (x) => newAlerts({ period: "2027-03", scope: "organization", view: x }, sent);
  check("an alert goes out once per month and limit", at(v(5, 10)).length === 1 && (at(v(5, 10)).forEach((a) => sent.add(a.id)), at(v(6, 10)).length === 0) && at(v(10, 10)).length === 1 && at(v(50, 100)).length === 1);
  check("alert shares are whole, rising and up to five", alertsOk([50, 80]) && alertsOk([]) && ![[80, 50], [50, 50], [0], [101], [1.5], [NaN], [1, 2, 3, 4, 5, 6], null].some(alertsOk));
}

console.log("statement");
const feed = (L) => async (p) => L.movements(p);
{
  const { L, clock } = newLedger({ credits: 100, caps: { org: 90, p1: 50 }, at: Date.parse("2027-03-31T23:59:58Z") });
  const use = (key, over = {}) => { const a = ask(key, over), r = L.reserve(a); return L.capture({ key, attempt: r.attempt, result: sha(9) }); };
  use("a"); use("b", { method: "eth_getBalance" });
  L.reserve(ask("free")); L.release({ key: "free", attempt: 1, reason: "history_unavailable" });
  L.reserve(ask("open"));
  const march = await buildStatement(feed(L), "2027-03");
  check("it adds up, a free refusal has no line, and a hold still counts as yours", march.ok && !march.closed && march.test && march.opening === 0 && march.closing === 89 && march.held === 1 && march.lines.length === 3 && march.totals.charged === -11, march);
  clock.at = Date.parse("2027-04-01T00:00:00Z"); L.reverse({ key: "b", reason: "wrong_data" }); L.refund({ refund_id: "r1", payment_ref: "pay_0", credits: 20, minor: 40 });
  const again = await buildStatement(feed(L), "2027-03"), april = await buildStatement(feed(L), "2027-04");
  check("a later reversal leaves the closed month as it was", again.closed && same(again.lines, march.lines) && again.closing === march.closing);
  check("the reversal is a line of the month it happened, and the months join", april.ok && april.opening === again.closing && april.totals.reversed === 10 && april.totals.refunded === -20 && april.lines[0].reason === "wrong_data" && april.closing === 79, april);
  check("an empty month is a statement with both balances", (await buildStatement(feed(L), "2027-02")).lines.length === 0 && (await buildStatement(feed(L), "2027-05")).opening === 79);
  check("a month that does not exist is refused", (await Promise.all(["2027-13", "2027-3", "", null, "2027-03-01"].map((p) => buildStatement(feed(L), p)))).every((s) => s.code === "invalid_period") && monthOf("2027-12").to === Date.UTC(2028, 0));
  const csv = statementCsv(april).split("\r\n"), cols = csv[0].split(",");
  const sum = csv.slice(1, -1).map((l) => l.split(",")).slice(0, -1).reduce((t, r) => t + Number(r[cols.indexOf("credits")]), 0);
  check("the CSV adds up by itself and is marked as a test", sum === Number(csv.at(-2).split(",")[cols.indexOf("credits")]) && csv.slice(1, -1).every((l) => l.endsWith(",true")));
  const twin = newLedger({ credits: 0 }); twin.L.fund(buy(0, 50, { payment_ref: "same" })); const tw = twin.L.reserve(ask("same")); twin.L.capture({ key: "same", attempt: tw.attempt, result: sha(1) });
  check("a payment with the same reference as a request takes nothing from it", (await buildStatement(feed(twin.L), "2027-03")).lines.map((l) => l.project).join() === ",p1");
  const evil = { ...april, lines: ["=1+1", "+1", "-1", "@x", " =1", 'a"b,c\r\nd', "\t=1"].map((reference) => ({ ...april.lines[0], reference })) }, out = statementCsv(evil);
  check("no text in the CSV runs as a formula or breaks a row", ["'=1+1", "'+1", "'-1", "'@x", "' =1", '"a""b,c\r\nd"', "'\t=1"].every((v) => out.includes("," + v + ",")));
  check("a list that does not add up, moves or has a new kind is refused", (await buildStatement(async (p) => { const r = L.movements(p); return { ...r, entries: r.entries.slice(1) }; }, "2027-04")).code === "does_not_add_up"
    && (await buildStatement(async (p) => { const r = L.movements(p); return { ...r, entries: r.entries.map((e) => ({ ...e, kind: "gift" })) }; }, "2027-04")).code === "unknown_movement" && (await buildStatement(async () => null, "2027-04")).code === "ledger_unavailable");
  const big = newLedger({ credits: 1000 }); for (let i = 0; i < 400; i++) { const r = big.L.reserve(ask("k" + i)); big.L.capture({ key: "k" + i, attempt: r.attempt, result: sha(1) }); }
  let pages = 0; const all = await buildStatement(async (p) => { pages++; return big.L.movements(p); }, "2027-03");
  check("more movements than one page: every line once", all.ok && pages === 2 && all.lines.length === 401 && new Set(all.lines.map((l) => l.line)).size === 401 && all.groups[0].answers === 400);
  let calls = 0; const moving = await buildStatement(async (p) => { if (calls++ === 1) big.L.fund(buy(1, 5)); return big.L.movements(p); }, "2027-03");
  check("a movement between two pages is noticed", moving.code === "changed_while_reading");
  const held = newLedger({ credits: 1000 }); for (let i = 0; i < 400; i++) { const r = held.L.reserve(ask("k" + i)); held.L.capture({ key: "k" + i, attempt: r.attempt, result: sha(1) }); }
  let turn = 0; const during = await buildStatement(async (p) => { const r = held.L.movements(p); return turn++ === 1 ? { ...r, closing: { ...r.closing, held: r.closing.held + 1 } } : r; }, "2027-03");
  check("so is a hold that changes between two pages", during.code === "changed_while_reading" && turn === 2);
  const per = april.groups.find((g) => g.method === "eth_getBalance");
  check("per project and read: a reversal counts up, a charge down", march.groups.find((g) => g.method === "eth_getBalance").charged === -10 && per.reversed === 10 && per.charged === 0, per);
  const bank = newLedger({ credits: 50 }); bank.L.chargeback({ dispute_id: "dp", payment_ref: "pay_0" }); const taken = await buildStatement(feed(bank.L), "2027-03"); bank.L.chargebackWon({ dispute_id: "dp", payment_ref: "pay_0" }); const won = await buildStatement(feed(bank.L), "2027-03");
  check("a disputed payment counts down, and a won dispute brings it back to 0", taken.totals.disputed === -50 && taken.closing === 0 && won.totals.disputed === 0 && won.closing === 50);
  for (const [name, q] of [["a lost charge", "DELETE FROM entries WHERE effect = 'capture:a/1'"], ["a changed balance", "UPDATE account SET available = available + 1"], ["a lost hold", "DELETE FROM holds WHERE key = 'a'"], ["a charge lowered on both sides", "UPDATE entries SET captured = 0, available = 1 WHERE effect = 'capture:a/1'; UPDATE account SET captured = 0, available = available + 1"]]) {
    const t = newLedger({ credits: 100, at: Date.parse("2027-03-31T12:00:00Z") }), r = t.L.reserve(ask("a")); t.L.capture({ key: "a", attempt: r.attempt, result: sha(1) }); const fine = (await buildStatement(feed(t.L), "2027-03")).ok; t.db.exec(q);
    const open = (await buildStatement(feed(t.L), "2027-03")).code, untouched = t.L.spending().stopped === false; t.clock.at += DAY; const closed = (await buildStatement(feed(t.L), "2027-03")).code; t.L.audit({ full: true });
    check(`${name}: no statement, for an open or a closed month, before and after the audit stops the ledger`, fine && open === "books_differ" && closed === "books_differ" && untouched && (await buildStatement(feed(t.L), "2027-03")).code === "ledger_stopped" && t.L.spending().stopped === true, { open, closed });
  }
  check("a ledger that does not say whether it is stopped or differs gives no statement", (await buildStatement(async (p) => ({ ...L.movements(p), stopped: undefined }), "2027-04")).code === "ledger_stopped" && (await buildStatement(async (p) => ({ ...L.movements(p), differences: undefined }), "2027-04")).code === "books_differ");
  check("reading changes nothing", big.L.audit({ full: true }).ok && L.audit({ full: true }).ok);
  const store = sqlite(), DO = new HistoryLedgerDO({ storage: { sql: store.sql, transactionSync: store.transaction } }), call = async (where, op, args) => (await DO.fetch(new Request("https://do" + where, { method: "POST", body: JSON.stringify({ op, args }) }))).json();
  check("the ledger object offers both reads to the back office only, and an unopened ledger says so", (await call("/control", "spending")).code === "no_account" && (await call("/control", "movements", { period: "2027-03" })).code === "no_account" && (await call("/use", "movements", {})).code === "unknown_op");
}

console.log("support lookup");
{
  const { L } = newLedger(), r = L.reserve(ask("x")); L.capture({ key: "x", attempt: r.attempt, result: sha(1) });
  const rec = { request_id: "req_1", at: T, organization: "org_1", project: "p1", chain: "1", method: "eth_getLogs", status: 200, code: null, charges: ["x"], secret: "0x" + "a1".repeat(20) };
  const find = async (id) => (id === "req_1" ? rec : null), status = async (k) => L.status(k), look = (id, organization = "org_1") => lookUp({ find, status }, { id, organization });
  const a = await look("req_1"); L.reverse({ key: "x", reason: "wrong_data" }); const b = await look("req_1");
  check("the charge is read now, so a later reversal shows", a.charges[0].state === "captured" && b.charges[0].state === "reversed" && b.charges[0].credits === 0);
  check("only listed fields: no ledger key, result, address or anything added later", !/a1a1|sha256|"x"|secret|result/.test(JSON.stringify(a)));
  check("another organization's id looks like one that never was", same(await look("req_1", "org_2"), await look("req_2")) && (await look("' OR 1")).code === "not_found" && (await look(undefined)).code === "not_found");
  check("a record or a question without an organization finds nothing", (await lookUp({ find: async () => ({ ...rec, organization: undefined }), status }, { id: "req_1", organization: undefined })).code === "not_found" && (await look("req_1", null)).code === "not_found");
  check("a charge that cannot be found is unknown, not free", (await lookUp({ find: async () => ({ ...rec, charges: ["lost"] }), status }, { id: "req_1", organization: "org_1" })).charges[0].credits === null);
  check("every refusal of the contract has advice, and only an open charge asks for a repeat with the same key", Object.keys(ERRORS).every((c) => W.ADVICE[adviceFor(c)]) && same(Object.keys(ERRORS).filter((c) => adviceFor(c) === "repeat_same_key"), ["charge_unconfirmed"]) && adviceFor("nothing") === null);
}

console.log("the sandbox ledger behaves like the real one");
{
  let seed = 1883; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  const order = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, order(v[k])])) : Array.isArray(v) ? v.map(order) : v);
  const strip = (r) => JSON.parse(JSON.stringify(r)); let steps = 0, differ = null; const seen = new Set();
  for (let run = 0; run < 60 && !differ; run++) {
    const doc = tariff({ cache_hits: run % 2 ? "free" : "same_price", repeats: [null, { free: 2, within_s: 5 }, { free: 1, within_s: 50_000 }][run % 3] });
    const { L, clock } = newLedger({ credits: 0, caps: {}, doc, at: Date.parse("2027-03-31T23:50:00Z") }), M = createMemoryLedger({ payer: "org_1", tariff: doc, now: () => clock.at });
    let recent = "k0";   // half of the steps stay with one key, so that long stories happen
    for (let i = 0; i < 120 && !differ; i++) {
      const key = (recent = rnd(2) ? recent : "k" + rnd(12)), project = ["p1", "p2"][rnd(8) ? 0 : 1], method = rnd(2) ? "eth_getLogs" : rnd(12) ? "eth_getBalance" : "nope", attempt = 1 + (rnd(5) === 0), pay = rnd(4);
      const [op, arg] = [["fund", buy(pay, 10 + pay)], ["setCap", { project: [null, "p1", "p2"][rnd(3)], credits: rnd(60) }], ["release", { key, attempt, reason: "r" }], ["reverse", { key, reason: "why" }], ["status", key], ["spending"], ["movements", { period: ["2027-03", "2027-04", "x"][rnd(3)], after: rnd(4), limit: 1 + rnd(40) }],
        ...Array(8).fill(["reserve", ask(key, { project, method, tariff_version: rnd(20) ? 1 : 2, environment: rnd(30) ? "sandbox" : "production", fingerprint: sha(rnd(15) ? 1 : 2) })]), ...Array(6).fill(["capture", { key, attempt, result: sha(rnd(12) ? 1 : 2), from_cache: rnd(3) === 0 }])][rnd(21)];
      clock.at += rnd(6) ? rnd(3000) : rnd(200_000);
      const x = strip(L[op](arg)), y = strip(M[op](arg)); steps++; seen.add(`${op}:${x.code ?? (x.replay ? "replay" : "ok")}`);
      if (!same(order(x), order(y))) differ = { run, i, op, arg, x, y };
    }
    if (!L.audit({ full: true }).ok) differ = "audit";
  }
  check(`the same answer at each of ${steps} random steps`, steps === 7200 && !differ, differ);
  const must = ["reserve:ok", "reserve:replay", "reserve:idempotency_conflict", "reserve:in_progress", "reserve:repeat_not_set", "reserve:repeats_used", "reserve:repeat_too_late", "reserve:not_priced", "reserve:wrong_mode", "reserve:quote_changed", "reserve:cap_not_set", "reserve:over_organization_cap", "reserve:over_project_cap", "reserve:insufficient_credits", "capture:ok", "capture:replay", "capture:hold_closed", "capture:result_conflict", "capture:hold_unknown", "release:ok", "release:hold_closed", "release:replay", "reverse:ok", "reverse:replay", "reverse:not_charged", "movements:ok", "movements:invalid_period", "spending:ok"];
  // More holds than one call frees, several of them at the same moment.
  for (let run = 0; run < 20 && !differ; run++) {
    const { L, clock } = newLedger({ credits: 0, caps: {}, at: T }), M = createMemoryLedger({ payer: "org_1", tariff: tariff(), now: () => clock.at }), both = (op, arg) => { const x = strip(L[op](arg)), y = strip(M[op](arg)); steps++; if (!differ && !same(order(x), order(y))) differ = { run, op, arg, x, y }; return x; };
    both("fund", buy(1, 500)); both("setCap", { project: null, credits: 500 }); both("setCap", { project: "p1", credits: 500 });
    const ends = Array.from({ length: 60 + rnd(60) }, (_, i) => { clock.at += rnd(3); return [`k${rnd(1e6)}-${i}`, clock.at + HOLD_TTL_MS]; }).filter(([k], i, l) => { clock.at = l[i][1] - HOLD_TTL_MS; return both("reserve", ask(k)).ok; });
    // One hold is charged a moment before its end, the next one exactly at it.
    clock.at = ends[0][1] - 1; if (both("capture", { key: ends[0][0], attempt: 1, result: sha(1) }).ok !== true) differ ??= "before the end";
    clock.at = ends[1][1]; if (both("capture", { key: ends[1][0], attempt: 1, result: sha(1) }).code !== "hold_closed") differ ??= "at the end";
    both("reserve", ask("edge")); both("spending");
    clock.at += HOLD_TTL_MS; const open = both("spending").held; both("reserve", ask("next")); const left = both("spending").held; if (left !== open - 50 + 1) differ ??= { open, left };
    both("reserve", ask("last")); both("spending"); both("movements", { period: "2027-03", limit: 500 });
    if (!L.audit({ full: true }).ok) differ ??= "audit";
  }
  check("also with more open holds than one call frees, and at the exact end of a hold", !differ, differ);
  check("the steps reached every outcome", must.every((m) => seen.has(m)), must.filter((m) => !seen.has(m)));
}

console.log("one visitor, through the real gateway");
{
  const s = createSession(), ex = (id, chain = "1") => ({ ...s.examples(chain).find((e) => e.id === id), chain });
  const make = async (over = {}) => s.account.confirmKey("mem_dev", s.account.draftKey("mem_dev", { label: "first", project: "prj_app", chains: CHAINS.map((c) => c.id), methods: Object.keys(SAMPLE_TARIFF.methods), expires_at: s.now() + 30 * DAY, ...over }).draft);
  const k = await make(), go = (id, over = {}) => s.send({ ...ex(id, over.chain), key: k.key_once, project: "prj_app", key_id: k.key.id, ...over });
  check("without a key: refused, free, no charge; with an own Idempotency-Key nobody can confirm that", await s.send(ex("receipt")).then((r) => r.status === 401 && r.code === "unauthenticated" && r.receipt === null && r.usage.charged === false) && (await s.send({ ...ex("receipt"), idempotency: "x" })).usage === null);
  const first = await go("receipt");
  check("first request: an answer and its receipt at the shown price", first.status === 200 && first.receipt.state === "captured" && first.receipt.credits === s.preview("eth_getTransactionReceipt", 1).credits && first.body.data.status === "1");
  for (const e of s.examples("1")) { const r = await go(e.id, { idempotency: "each-" + e.id }); check(`“${e.title}”: ${r.code ?? "answered"}, charged as shown`, r.code ? r.usage.charged === false && (r.receipt?.credits ?? 0) === 0 : r.receipt.credits === s.preview(e.method, 1).credits, r); }
  const again = await go("transfers", { idempotency: "each-transfers" }), other = await go("logs", { idempotency: "each-transfers" });
  check("a repeat with the same key costs nothing more, and another request under it conflicts", again.status === 200 && s.ledger.movements({ period: "2027-01", limit: 500 }).entries.filter((e) => e.kind === "capture" && e.ref.includes("each-transfers")).length === 1 && other.code === "idempotency_conflict" && other.usage.charged === true);
  s.flags.conflict = true; const bad = await go("receipt"); s.flags.conflict = false;
  check("sources that disagree: refused, free, and the hold is given back", bad.code === "inconsistent_source" && bad.receipt.state === "released" && s.ledger.spending().held === 0);
  const before = s.ledger.spending().available; s.reverse(first.request_id);
  check("a reversal gives the charge back, and the lookup shows it", s.ledger.spending().available === before + 1 && (await s.lookUp(first.request_id)).charges[0].state === "reversed");
  const st = await s.statement();
  check("the statement holds the charge and its reversal and adds up", st.ok && st.totals.reversed === 1 && st.closing === s.ledger.spending().available && st.lines.some((l) => l.type === "charge_reversed"));
  s.setBudget("prj_app", s.spending().scopes.find((x) => x.scope === "project:prj_app").view.used);
  const stop = await go("receipt"); check("at the limit: refused, free, and the page's view says stopped", stop.status === 402 && stop.code === "spend_limit_reached" && stop.usage.charged === false && s.spending().scopes.find((x) => x.scope === "project:prj_app").view.state === "stopped");
  s.setBudget("prj_app", 100); check("after the limit is raised it answers again", (await go("receipt")).status === 200);
  check("credits run out under a high limit: the view says that nothing can be read", await (async () => { const z = createSession(), full = z.spending().enough; z.ledger.setCap({ credits: 9999 }); z.ledger.setCap({ project: "prj_app", credits: 9999 }); for (let i = 0; z.spending().available > 0; i++) { const m = z.spending().available >= 5 ? "transfers" : "eth_getBlockByNumber", a = { key: "u" + i, environment: "sandbox", fingerprint: sha(1), project: "prj_app", method: m, tariff_version: 1 }; z.ledger.capture({ key: a.key, attempt: z.ledger.reserve(a).attempt, result: sha(1) }); } return full && z.spending().enough === false && z.spending().scopes.every((x) => x.view.state !== "stopped" || x.scope === "project:prj_reports"); })());
  s.actAs("mem_fin"); check("finance sees the statement and sets limits, but no request", (await s.statement()).ok && s.setBudget(null, 150).ok && (await s.lookUp(first.request_id)).code === "not_allowed");
  s.actAs("mem_dev"); check("a developer looks up requests, but sets no limit and sees no statement", (await s.lookUp(first.request_id)).ok && s.setBudget(null, 0).code === "not_allowed" && s.setAlerts([10]).code === "not_allowed" && (await s.statement()).code === "not_allowed");
  s.actAs("mem_owner");
  const narrow = await make({ chains: ["10"] }), n = (o) => s.send({ ...ex("receipt", o), key: narrow.key_once, project: "prj_app", key_id: narrow.key.id });
  check("a key for one network reads no other", (await n("10")).status === 200 && (await n("1")).code === "access_denied");
  const k2 = await s.account.rotateKey("mem_owner", k.key.id, { overlap_ms: HOUR });
  const both = [(await go("receipt")).status, (await go("receipt", { key: k2.key_once })).status]; s.wait(HOUR);
  check("both keys work during the overlap, then only the new one", same(both, [200, 200]) && (await go("receipt")).status === 401 && (await go("receipt", { key: k2.key_once })).status === 200);
  const k3 = await make(), paid = s.ledger.spending().available; s.flags.ends_while_reading = true;
  const lost = await go("receipt", { key: k3.key_once, key_id: k3.key.id }); s.flags.ends_while_reading = false;
  check("revoked while the answer is read: nothing sent, charge given back", lost.status === 401 && !("data" in lost.body) && lost.receipt.state === "reversed" && lost.usage.charged === false && s.ledger.spending().available === paid, lost);
  const k4 = await make(); s.account.removeMember("mem_owner", "mem_dev");
  check("a removed member's key ends at once", (await go("receipt", { key: k4.key_once })).code === "unauthenticated");
  const all = JSON.stringify([await s.lookUp(first.request_id), await s.statement(), s.spending(), s.account.log()]);
  check("no key and no asked address in the statement, lookup, limits or log", !findCredentials(all).length && !/0x[0-9a-f]{40}/.test(all));
}

console.log("coverage");
{
  const s = createSession(), c = await s.coverage("1"), age = (v) => new Set(v.methods.map((m) => m.age));
  check("every kind of data, with its gaps and age", same(c.methods.map((m) => m.method), [...COVERAGE_METHODS]) && c.methods.find((m) => m.method === "logs").gaps[0].reason === "not_ingested" && age(c).has("current"));
  s.flags.old_coverage = true; check("an old measurement is stale", same([...age(await s.coverage("1"))], ["stale"]));
  check("what was never measured has no age, and speed is not invented", (await s.coverage("10")).methods.find((m) => m.method === "state").age === "not_measured" && c.latency_ms === null);
  const raw = s.service.handle({ path: "/v1/chains/1/coverage" }).body, now = Date.parse(raw.data.methods[0].measured.observed_at);
  check("without an age limit nothing is called recent or stale; a time in the future is not trusted", same([...age(coverageView(raw, { now }))], ["not_judged"]) && same([...age(coverageView(raw, { now: now - 1, max_age_ms: DAY }))], ["not_measured"]));
}

console.log("the page");
{
  const files = Object.fromEntries((await historySandboxFiles({ now: T })).map(([n, , b]) => [n, b])), page = files["index.html"], policy = JSON.parse(fs.readFileSync("docs/decisions/commercial-history-rights.json", "utf8"));
  check("every part is filled, it says sample, and search engines stay out", !/<!--[A-Z]+-->/.test(page) && /class="notice"><strong>Sample/.test(page) && /no price is decided/.test(page) && page.includes('content="noindex, nofollow"'));
  check("the real networks follow the rights on record: all blocked today", (realHtml(policy, T).match(/blocked/g) ?? []).length === 5 && (realHtml(rights(), T).match(/not switched on/g) ?? []).length === 5);
  check("no key, no host and no promise in the files", Object.values(files).every((f) => !findCredentials(f).length) && !/unlimited|guarantee|99\.\d|instant/i.test(page) && !/https?:\/\//.test(page));
  check("plain words for every code it can show", Object.keys(SAMPLE_TARIFF.methods).every((m) => W.READ[m]) && COVERAGE_METHODS.every((m) => W.DATA[m]) && same(Object.keys(W.GAP).sort(), [...SCHEMAS.Gap.properties.reason.enum].sort()) && Object.keys(ACTIONS).every((a) => W.ACTION[a]));
  const e = createSession().examples("1"), codes = e.flatMap((x) => Object.keys(LANGUAGES).map((l) => snippet(l, x)));
  check("the code reads key and address from the environment and sends an Idempotency-Key", codes.every((c) => /HISTORY_URL/.test(c) && /HISTORY_KEY/.test(c) && /Idempotency-Key/.test(c)) && !findCredentials(codes.join()).length);
  const sent = []; for (const x of e) { const run = new (Object.getPrototypeOf(async () => {}).constructor)("fetch", "process", "console", snippet("js", x)); await run(async (url, o) => { sent.push([url, o]); return { json: async () => ({ result: 1, data: 1, meta: {} }) }; }, { env: { HISTORY_URL: "https://h.invalid", HISTORY_KEY: "K" } }, { log() {} }); }
  check("the JavaScript sends exactly the request on the page", e.every((x, i) => sent[i][0] === "https://h.invalid" + x.path && (sent[i][1].body ?? null) === (x.body ? JSON.stringify(x.body) : null) && sent[i][1].headers.Authorization === "Bearer K"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "history-site-")), on = path.join(tmp, "on.yml"), { build } = await import("../scripts/build-site.mjs");
  fs.writeFileSync(path.join(tmp, "x.sh"), snippet("curl", e[3]).replace(/^curl/, "args").replace(/\$\(uuidgen\)/, "U")); fs.writeFileSync(on, "history_sandbox: true\npro_shell: true\n");
  const args = execFileSync("bash", ["-c", `args() { printf '%s\\n' "$@"; }; . "${tmp}/x.sh"`], { env: { HISTORY_URL: "https://h.invalid", HISTORY_KEY: "K" }, encoding: "utf8" }).trim().split("\n");
  check("the shell keeps the curl request whole", args.includes("https://h.invalid" + e[3].path) && args.at(-1) === JSON.stringify(e[3].body), args);
  await build({ out: path.join(tmp, "off"), config: "_config.yml", target: "worker" }); await build({ out: path.join(tmp, "on"), config: `_config.yml,${on}`, target: "worker" });
  const link = (d, f) => fs.readFileSync(path.join(tmp, d, f), "utf8").includes("/developers/chain-history/"), places = ["pricing/index.html", "api/index.html", "dashboard/settings/index.html", "dashboard/usage/index.html"];
  check("off by default: no page and no link to it", !fs.existsSync(path.join(tmp, "off/developers")) && places.every((f) => !link("off", f)));
  check("switched on: exactly three files, linked from pricing, API page, keys and usage", fs.readdirSync(path.join(tmp, "on/developers/chain-history")).sort().join() === "index.html,sandbox.css,sandbox.js" && places.every((f) => link("on", f)), places.map((f) => link("on", f)));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${failed} failed`);
if (failed) process.exit(1);
