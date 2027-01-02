// Prepaid credits for the Chain History API: ledger, tariff and the paid path (#1882).
//
//   node test/history-ledger.mjs
//
// Offline, fixed clock. Every credit, price and payment here is synthetic.
import { readFileSync } from "node:fs";
import { CHECKPOINT_EVERY, CreditLedger, HOLD_TTL_MS, PUBLIC_CODE, periodOf } from "../worker/lib/history/credit-ledger.js";
import { createPaidRead, digestOf, memberKey } from "../worker/lib/history/paid-read.js";
import { quote, tariffProblems } from "../worker/lib/history/tariff.js";
import * as P from "../worker/lib/history/commercial-policy.js";
import { ask, buy, newLedger, sha, tariff } from "./fixtures/history-ledger/support.mjs";

const results = [];
function check(name, cond, detail) { results.push(!!cond); console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`); }
const bal = (L) => { const a = L.account(); return [a.available, a.held, a.captured, a.funded].join("/"); };
const pay = (L, key, over = {}) => { const h = L.reserve(ask(key, over)); return h.ok && !h.replay ? L.capture({ key, attempt: h.attempt, result: sha(2) }) : h; };
const clean = (L) => L.audit({ full: true }).ok;

// ---- tariff ----
check("a test tariff fits a test ledger only", tariffProblems(tariff(), "test").length === 0 && tariffProblems(tariff(), "live").includes("state"));
check("a live tariff needs an approval with role, date and reference", tariffProblems(tariff({ state: "approved" }), "live").includes("approval") && tariffProblems(tariff({ state: "approved", approval: { by: "role:test-owner", on: "2027-01-10", reference: "#1882" } }), "live").length === 0);
check("a live tariff must allow repeats, or an unconfirmed charge could leave a customer without the answer", tariffProblems(tariff({ state: "approved", approval: { by: "role:test-owner", on: "2027-01-10", reference: "#1882" }, repeats: null }), "live").join() === "repeats" && tariffProblems(tariff({ repeats: null }), "test").length === 0);
for (const [name, over] of [["no cache rule", { cache_hits: undefined }], ["repeats left out", { repeats: undefined }], ["0 repeats", { repeats: { free: 0, within_s: 60 } }], ["repeats without an end", { repeats: { free: 3 } }], ["version 0", { version: 0 }], ["no methods", { methods: {} }], ["a fraction of a credit", { methods: { a: { units: 1, credits_per_unit: 0.5 } } }], ["a price of 0", { methods: { a: { units: 1, credits_per_unit: 0 } } }], ["an AI price book", { schema: "ai-price-book/1" }]])
  check(`tariff with ${name} is refused`, tariffProblems(tariff(over), "test").length > 0 && newLedger({ doc: tariff(over), credits: 5 }).L.reserve(ask("a")).code === "no_tariff");
check("price = units × credits per unit; an unknown method has none", quote(tariff(), "eth_getBalance").max_credits === 10 && quote(tariff(), "toString") === null && quote(null, "eth_getLogs") === null);

// ---- one answer ----
{
  const { L, clock } = newLedger({ credits: 100 });
  const h = L.reserve(ask("a", { method: "eth_getBalance" }));
  check("a hold moves the full price out of the balance", h.ok && h.max_credits === 10 && bal(L) === "90/10/0/100", bal(L));
  check("the same key while it runs: in progress until the hold ends, no second hold", (({ code, retry_at }) => code === "in_progress" && retry_at === clock.at + HOLD_TTL_MS)(L.reserve(ask("a", { method: "eth_getBalance" }))) && bal(L) === "90/10/0/100");
  const c = L.capture({ key: "a", attempt: 1, result: sha(2) });
  check("a charge takes exactly the hold, with units for the answer", c.ok && c.receipt.credits === 10 && c.receipt.usage.charged && c.receipt.usage.units === "2" && bal(L) === "90/0/10/100", c);
  check("the same charge again is a repeat with the same receipt", JSON.stringify(L.capture({ key: "a", attempt: 1, result: sha(2) }).receipt) === JSON.stringify(c.receipt) && bal(L) === "90/0/10/100");
  check("another result for a charged key is refused", L.capture({ key: "a", attempt: 1, result: sha(3) }).code === "result_conflict");
  const again = L.reserve(ask("a", { method: "eth_getBalance" }));
  check("the same request later returns the original receipt", again.replay && JSON.stringify(again.receipt) === JSON.stringify(c.receipt) && bal(L) === "90/0/10/100");
  for (const [k, v] of [["fingerprint", sha(9)], ["project", "p2"], ["method", "eth_getLogs"]]) check(`the same key with another ${k} conflicts`, L.reserve(ask("a", { method: "eth_getBalance", [k]: v })).code === "idempotency_conflict");
  check("a charged answer cannot be released", L.release({ key: "a", attempt: 1 }).code === "hold_closed");
  check("a charge can be given back once", L.reverse({ key: "a", reason: "right_ended" }).receipt.usage.charged === false && L.reverse({ key: "a" }).replay && bal(L) === "100/0/0/100", bal(L));
  check("a reversed key stays closed", L.reserve(ask("a", { method: "eth_getBalance" })).receipt.state === "reversed" && L.capture({ key: "a", attempt: 1, result: sha(2) }).code === "hold_closed");
  L.reserve(ask("b"));
  check("a release gives the hold back, once", L.release({ key: "b", attempt: 1, reason: "timeout" }).ok && L.release({ key: "b", attempt: 1 }).replay && bal(L) === "100/0/0/100");
  const b2 = L.reserve(ask("b"));
  check("after a release the same key may try again", b2.ok && b2.attempt === 2);
  check("the late first attempt cannot charge or release the second", L.capture({ key: "b", attempt: 1, result: sha(2) }).code === "hold_unknown" && L.release({ key: "b", attempt: 1 }).code === "hold_unknown" && bal(L) === "99/1/0/100");
  clock.at += HOLD_TTL_MS;
  check("a charge after the hold's lifetime is refused", L.capture({ key: "b", attempt: 2, result: sha(2) }).code === "hold_closed");
  check("a lost worker's hold is freed, once", L.expireHolds().released === 1 && L.expireHolds().released === 0 && bal(L) === "100/0/0/100");
  L.reserve(ask("c")); clock.at += HOLD_TTL_MS; L.reserve(ask("d"));
  check("the next request frees old holds too", L.status("c").receipt.reason === "expired" && bal(L) === "99/1/0/100");
  check("the books agree", clean(L), L.audit({ full: true }));
}
for (const [name, over] of [["no key", { key: "" }], ["a key with a slash", { key: "a/1" }], ["a long key", { key: "x".repeat(161) }], ["no fingerprint", { fingerprint: "abc" }], ["no project", { project: null }]])
  check(`a reservation with ${name} is refused and writes nothing`, (() => { const { L } = newLedger(); return L.reserve(ask("a", over)).code === "invalid_reservation" && L.account().held === 0; })());

{
  const { L } = newLedger(), live = newLedger({ doc: null, credits: 0 }).L;
  check("test credits never pay for production data", L.reserve(ask("a", { environment: "production" })).code === "wrong_mode" && L.reserve(ask("a", { environment: undefined })).code === "wrong_mode" && bal(L) === "1000/0/0/1000");
  live.sql.exec("UPDATE account SET mode = 'live'");
  check("a sandbox request never uses a live ledger", live.reserve(ask("a")).code === "wrong_mode" && live.reserve(ask("a", { environment: "production" })).code === "no_tariff");
}

// ---- limits ----
{
  const { L } = newLedger({ credits: 3 });
  const r = ["a", "b", "c", "d"].map((k) => pay(L, k));
  check("the balance is never passed", r.slice(0, 3).every((x) => x.ok) && r[3].code === "insufficient_credits" && r[3].charged === false && bal(L) === "0/0/3/3");
  const o = newLedger({ caps: { org: 3, p1: 2, p2: 100 } }).L;
  check("the project limit holds on its own, the organization's for all", pay(o, "a").ok && pay(o, "b").ok && pay(o, "c").code === "over_project_cap" && pay(o, "d", { project: "p2" }).ok && pay(o, "e", { project: "p2" }).code === "over_organization_cap");
  check("no limit set means no call", newLedger({ caps: { org: 5 } }).L.reserve(ask("a")).code === "cap_not_set" && newLedger({ caps: { p1: 5 } }).L.reserve(ask("a")).code === "cap_not_set");
  const two = newLedger({ credits: 2 }).L; two.reserve(ask("a")); two.reserve(ask("b"));
  check("held credits cannot be spent a second time", two.reserve(ask("c")).code === "insufficient_credits" && bal(two) === "0/2/0/2");
  const h = newLedger({ caps: { org: 1, p1: 1 } }).L; h.reserve(ask("a"));
  check("an open hold counts against the limit, a released one does not", h.reserve(ask("b")).code === "over_organization_cap" && h.release({ key: "a", attempt: 1 }).ok && h.reserve(ask("b")).ok);
  h.setCap({ credits: 0 });
  check("a lower limit stops new holds and leaves the open one", h.reserve(ask("c")).code === "over_organization_cap" && h.capture({ key: "b", attempt: 1, result: sha(2) }).ok);
}
{
  const { L, clock } = newLedger({ caps: { org: 2, p1: 2 }, at: Date.parse("2027-03-31T23:59:30Z") });
  L.reserve(ask("march")); pay(L, "m2");
  clock.at = Date.parse("2027-04-01T00:00:10Z");
  const c = L.capture({ key: "march", attempt: 1, result: sha(2) });
  check("a hold from March charged in April counts for March", c.ok && c.receipt.period === "2027-03" && pay(L, "a1").ok && pay(L, "a2").ok && pay(L, "a3").code === "over_organization_cap" && clean(L));
  L.reverse({ key: "march" });
  check("giving March back leaves April's limit used", pay(L, "a4").code === "over_organization_cap" && clean(L));
  L.reverse({ key: "a1" }); L.reserve(ask("late")); L.release({ key: "late", attempt: 1 }); clock.at = Date.parse("2027-05-01T00:00:00Z"); L.reserve(ask("late"));
  check("a second attempt counts for the month in which it is made", L.capture({ key: "late", attempt: 2, result: sha(2) }).receipt.period === "2027-05" && pay(L, "may2").ok && pay(L, "may3").code === "over_organization_cap" && clean(L));
  check("months are in UTC", periodOf(Date.parse("2027-03-31T23:59:59Z")) === "2027-03" && periodOf(Date.parse("2027-04-01T00:00:00Z")) === "2027-04");
}

// ---- tariff change ----
{
  const { L } = newLedger({ credits: 100 }); pay(L, "old"); L.reserve(ask("open"));
  const dear = tariff({ version: 2, methods: { eth_getLogs: { units: 1, credits_per_unit: 7 } } });
  check("a new version is taken once; an old number with other prices is not", L.setTariff(dear).ok && L.setTariff(dear).replay && L.setTariff(tariff({ version: 2 })).code === "tariff_version_used" && L.setTariff(tariff()).code === "tariff_version_used");
  check("an open hold keeps its old price", L.capture({ key: "open", attempt: 1, result: sha(2) }).receipt.credits === 1);
  const q = L.reserve(ask("new"));
  check("a request with the old price is refused, with the new quote", q.code === "quote_changed" && q.quote.max_credits === 7 && L.reserve(ask("new", { tariff_version: 2 })).max_credits === 7);
  check("an old receipt does not change", L.reserve(ask("old", { tariff_version: 2 })).receipt.credits === 1);
  check("a method without a price is not sold", L.reserve(ask("x", { method: "eth_getBalance", tariff_version: 2 })).code === "not_priced" && L.quote("eth_getBalance").code === "not_priced");
}
{
  const { L } = newLedger({ doc: tariff({ cache_hits: "free" }) }); const h = L.reserve(ask("a")), c = L.capture({ key: "a", attempt: h.attempt, result: sha(2), from_cache: true });
  check("cache rule 'free': nothing is charged and the hold comes back", c.receipt.usage.charged === false && c.receipt.usage.units === "0" && bal(L) === "1000/0/0/1000" && clean(L), c);
  const s = newLedger().L; s.reserve(ask("a"));
  check("cache rule 'same_price': the same price", s.capture({ key: "a", attempt: 1, result: sha(2), from_cache: true }).receipt.credits === 1);
}

// ---- repeats ----
{
  const t = newLedger(); pay(t.L, "a"); const r = [1, 2, 3, 4, 5].map(() => t.L.reserve(ask("a")));
  check("a paid key is repeated as often as the tariff says, then no more", r.map((x) => x.repeats_left ?? x.code).join() === "2,1,0,repeats_used,repeats_used" && r[4].receipt.credits === 1 && bal(t.L) === "999/0/1/1000" && clean(t.L), r);
  const u = newLedger(); pay(u.L, "a"); u.clock.at += 3600_000 - 1; const last = u.L.reserve(ask("a")); u.clock.at += 1;
  check("and only within its time", last.ok && u.L.reserve(ask("a")).code === "repeat_too_late");
  const n = newLedger({ doc: tariff({ repeats: null }) }).L; pay(n, "a");
  check("not decided: no repeat, and the receipt is shown", n.reserve(ask("a")).code === "repeat_not_set" && n.reserve(ask("a")).receipt.credits === 1);
  n.setTariff(tariff({ version: 2 }));
  check("a later rule does not change an old charge", n.reserve(ask("a")).code === "repeat_not_set");
}

// ---- payments ----
{
  const { L } = newLedger({ credits: 0 });
  check("a purchase is credited once per payment", L.fund(buy(1, 100)).ok && L.fund(buy(1, 100)).replay && L.fund(buy(1, 100, { event_id: "evt_other" })).replay && bal(L) === "100/0/0/100");
  for (const [k, v] of [["credits", 200], ["minor", 1], ["currency", "EUR"], ["payment_ref", "pay_x"]]) check(`the same event with another ${k} is refused`, L.fund(buy(1, 100, { [k]: v })).code === "purchase_conflict" && bal(L) === "100/0/0/100");
  check("a live payment never credits a test ledger", L.fund(buy(2, 100, { livemode: true })).code === "wrong_mode" && L.fund(buy(2, 100, { livemode: undefined })).code === "invalid_purchase");
  check("a fraction, 0, a negative or a text amount is refused", [0.5, 0, -1, "5", NaN].every((credits) => L.fund(buy(3, 1, { credits })).code === "invalid_purchase"));
  for (let i = 0; i < 30; i++) pay(L, `k${i}`);
  const back = { refund_id: "re_1", payment_ref: "pay_1", credits: 20, minor: 40 };
  check("unused credits can be refunded, once", L.refund(back).ok && L.refund(back).replay && bal(L) === "50/0/30/80", bal(L));
  check("the same refund number with another amount conflicts", L.refund({ ...back, credits: 5 }).code === "refund_conflict");
  check("used credits are not refunded", L.refund({ refund_id: "re_2", payment_ref: "pay_1", credits: 60, minor: 1 }).code === "credits_used");
  check("never more than was bought, in credits or money", L.refund({ refund_id: "re_3", payment_ref: "pay_1", credits: 81, minor: 1 }).code === "over_purchase" && L.refund({ refund_id: "re_3", payment_ref: "pay_1", credits: 1, minor: 161 }).code === "over_purchase");
  const d = { dispute_id: "dp_1", payment_ref: "pay_1" };
  check("a chargeback takes the rest of the purchase, also below zero", L.chargeback(d).credits === 80 && L.chargeback(d).replay && bal(L) === "-30/0/30/0", bal(L));
  check("below zero nothing new starts, and nothing is refunded", L.reserve(ask("z")).code === "insufficient_credits" && L.refund({ refund_id: "re_4", payment_ref: "pay_1", credits: 1, minor: 1 }).code === "purchase_disputed" && clean(L));
  check("a won dispute gives the same credits back, once", L.chargebackWon(d).credits === 80 && L.chargebackWon(d).replay && bal(L) === "50/0/30/80" && clean(L));
  check("its repeated first notice takes nothing again", L.chargeback(d).replay && bal(L) === "50/0/30/80");
  L.fund(buy(5, 10));
  check("a dispute number cannot move to another purchase", L.chargeback({ dispute_id: "dp_1", payment_ref: "pay_5" }).code === "dispute_conflict" && L.chargebackWon({ dispute_id: "dp_9", payment_ref: "pay_5" }).code === "dispute_unknown");
}

// ---- drift ----
const drifts = [["a changed balance", "UPDATE account SET available = available + 1", ["sum_available"]], ["a lost row", "DELETE FROM entries WHERE seq = 3", ["entries_missing"]], ["a row that does not add up", "UPDATE entries SET available = available + 1 WHERE seq = 3", ["entry_uneven", "sum_available"]],
  ["two rows that cancel out", "UPDATE entries SET held = held + CASE ref WHEN 'a' THEN 1 ELSE -1 END, available = available - CASE ref WHEN 'a' THEN 1 ELSE -1 END WHERE effect IN ('hold:a/1', 'hold:b/1')", ["hold_entries"]],
  ["a changed limit counter", "UPDATE spend SET credits = 0 WHERE scope = 'project:p1'", ["cap_use"]], ["a changed charge", "UPDATE holds SET charged = 5 WHERE key = 'a'", ["holds_captured"]], ["a changed purchase", "UPDATE purchases SET refunded = 1", ["purchases"]]];
for (const [name, q, want] of drifts) {
  const { L, db } = newLedger(); pay(L, "a"); pay(L, "b"); L.reserve(ask("c")); const fine = clean(L); db.exec(q);
  const r = L.audit({ full: true });
  check(`${name} is found and named`, fine && !r.ok && want.every((w) => r.differences.includes(w)), r);
  check(`${name}: no new hold and no charge; an open hold can be released`, L.reserve(ask("d")).code === "ledger_stopped" && L.capture({ key: "c", attempt: 1, result: sha(2) }).code === "ledger_stopped" && L.release({ key: "c", attempt: 1 }).ok);
  check(`${name}: cannot be waved through`, L.clearStop({ reference: "#1882" }).code === "still_different");
}
{
  const { L, db } = newLedger(); db.exec("UPDATE account SET available = available + 1"); L.audit(); db.exec("UPDATE account SET available = available - 1");
  check("a stop stays after the repair until a person clears it with a reference", L.audit({ full: true }).stopped && L.reserve(ask("a")).code === "ledger_stopped" && L.clearStop({}).code === "reference_required" && L.clearStop({ reference: "#1882" }).ok && L.reserve(ask("a")).ok);
}
{
  const { L, db } = newLedger({ credits: 5000 });
  for (let i = 0; i < CHECKPOINT_EVERY; i++) pay(L, `k${i}`);
  const cps = db.prepare("SELECT * FROM checkpoints ORDER BY seq").all();
  check("a checkpoint every 500 rows, equal to the sum of the rows", cps.length === 2 && cps.every((c) => { const s = db.prepare("SELECT SUM(available) a, SUM(held) h, SUM(captured) c FROM entries WHERE seq <= ?").get(c.seq); return s.a === c.available && s.h === c.held && s.c === c.captured; }), cps);
  db.exec("UPDATE account SET captured = captured + 1, available = available - 1");
  for (let i = 0; i < CHECKPOINT_EVERY; i++) pay(L, `n${i}`);
  check("drift stops the ledger by itself at the next checkpoint, which is not written", L.account().stopped !== null && db.prepare("SELECT COUNT(*) n FROM checkpoints").get().n === 2, L.account());
}
{
  // A failure in the middle of a step leaves nothing behind.
  const { L, sql, db } = newLedger(); const before = bal(L), real = sql.exec; let broken = 0;
  for (let at = 1; at <= 12; at++) { let n = 0; sql.exec = (q, ...v) => { if (/^(INSERT|UPDATE)/.test(q.trim()) && ++n === at) { broken++; throw new Error("disk"); } return real(q, ...v); }; try { pay(L, `f${at}`); } catch { /* expected */ } sql.exec = real; if (L.status(`f${at}`).receipt?.state === "held") L.release({ key: `f${at}`, attempt: 1 }); else if (L.status(`f${at}`).ok) L.reverse({ key: `f${at}` }); }
  check("a write that fails at any point leaves the books whole", broken === 8 && clean(L) && bal(L) === before && db.isTransaction === false, { broken, b: bal(L) });
}
{
  const { L } = newLedger(); pay(L, "a"); const all = L.outbox();
  check("the export lists each movement with its own key", all.map((e) => e.effect).join() === "fund:pay_0,hold:a/1,capture:a/1");
  L.acknowledge(2);
  check("it continues after the last confirmed row, and repeats what was not confirmed", L.outbox().map((e) => e.seq).join() === "3" && L.acknowledge(1).exported === 2 && L.outbox().length === 1 && L.acknowledge(99).code === "invalid_position");
}
{
  // Random order of everything, with the balance kept a second time by hand.
  const { L, clock } = newLedger({ credits: 300, caps: { org: 250, p1: 250 } }); let s = 7, free = 300, used = 0; const open = new Map(), paid = new Set(), rnd = (n) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 16) % n; }; let wrong = 0;
  for (let i = 0; i < 3000; i++) {
    const k = `r${rnd(400)}`, a = open.get(k);
    switch (rnd(5)) {
      case 0: case 1: { const r = L.reserve(ask(k)); if (r.ok && !r.replay) { open.set(k, r.attempt); free--; } break; }
      case 2: { const r = L.capture({ key: k, attempt: a ?? 1, result: sha(2) }); if (r.ok && !r.replay) { if (!a) wrong++; open.delete(k); paid.add(k); used++; } break; }
      case 3: { const r = L.release({ key: k, attempt: a ?? 1 }); if (r.ok && !r.replay) { open.delete(k); free++; } break; }
      default: if (rnd(4) === 0) { const r = L.reverse({ key: k }); if (r.ok && !r.replay) { if (!paid.delete(k)) wrong++; used--; free++; } }
    }
    if (bal(L) !== `${free}/${open.size}/${used}/300` || used + open.size > 250) wrong++;
    clock.at += 1;
  }
  check("3,000 random steps: always equal to a hand-kept balance, never over the limit", wrong === 0 && used > 50 && clean(L), { wrong, b: bal(L) });
}

// ---- the paid path: rights, source, check, charge ----
const YES = Object.fromEntries(P.RIGHTS.map((r) => [r, "permitted"])), sign = { reviewer_role: "role:test-reviewer", reviewed_on: "2027-01-10", decision_ref: "#1882" };
const policy = (over = {}) => ({ schema: P.SCHEMA, issue: 1872, revision: "test", status: "approved", approval: { by: "role:test-owner", on: "2027-01-10", reference: "#1882" }, note: "synthetic", chains: ["ethereum"],
  sources: Object.fromEntries(["one", "two"].map((s) => [s, { class: "licensed_upstream", chains: ["ethereum"] }])),
  grants: ["one", "two"].map((source) => ({ grant_id: `${source}.service`, version: 1, covers_versions: [], source, component: "service", chain: "ethereum", environments: ["sandbox", "production"], methods: ["eth_getLogs"], data_types: ["log"], territories: ["CH"],
    state: "active", rights: YES, retention_s: { cache: 3600, raw_history: "term", derived_index: "term" }, after_end: "delete", effective: "2027-02-01", expires: "2027-12-31", ...sign })),
  release_requirements: P.RELEASE_REQUIREMENTS.map((rid) => ({ id: rid, state: "passed", expires: "2027-12-31", ...sign })), questions: [], ...over });
check("the synthetic policy is valid", P.policyProblems(policy()).length === 0, P.policyProblems(policy()));
function paidPath({ rec = policy(), read = {}, cached = false, ledger = {}, ...rest } = {}) {
  const t = newLedger({ credits: 100, ...rest }), state = { rec, calls: [], order: [] }, store = new Map();
  const real = Object.fromEntries(["reserve", "capture", "release", "reverse", "status"].map((op) => [op, async (a) => { state.order.push(op); return t.L[op](op === "status" ? a.key : a); }]));
  const run = createPaidRead({ ledger: { ...real, ...Object.fromEntries(Object.entries(ledger).map(([k, f]) => [k, (a) => f(real[k], a, state)])) }, policy: () => state.rec, now: () => t.clock.at, check: async (v) => { if (v === "crash") throw new Error("unreadable"); return Array.isArray(v?.logs); },
    cache: cached ? { get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); } } : null });
  const source = (id) => ({ id, live: true, parts: [{ source: id, method: "eth_getLogs", data_type: "log" }], read: async () => { state.calls.push(id); state.order.push(`source:${id}`); return read[id] ? read[id](state) : { logs: [1] }; } });
  return { ...t, state, store, go: (key, over = {}) => run({ key, project: "p1", method: "eth_getLogs", tariff_version: 1, cache_key: "q1", call: { from: 1, to: 9 }, candidates: [source("one"), source("two")],
    request: { environment: "sandbox", chain: "ethereum", tenant_use: "personal", territory: "CH", delivery: "response" }, ...over }) };
}
const fail = () => { throw new Error("down"); };
{
  const t = paidPath(), r = await t.go("a");
  check("hold, source, charge, in this order; one price", r.ok && r.usage.charged && t.state.order.join() === "reserve,source:one,capture" && bal(t.L) === "99/0/1/100", r);
  const again = await t.go("a");
  check("a lost response: the same key gets the answer again without a charge", again.ok && again.replay && JSON.stringify(again.receipt) === JSON.stringify(r.receipt) && bal(t.L) === "99/0/1/100");
  check("the same key with another question is refused before any source", (await t.go("a", { call: { from: 2, to: 9 } })).reason === "idempotency_conflict" && t.state.calls.length === 2);
}
for (const [name, rec] of [["no right", policy({ grants: [] })], ["an ended right", policy({ grants: policy().grants.map((g) => ({ ...g, expires: "2027-03-01" })) })], ["a broken policy", null]]) {
  const t = paidPath({ rec }), r = await t.go("a");
  check(`${name}: no hold, no source call, no charge; the ledger is only asked what it knows`, !r.ok && r.usage.charged === false && t.state.order.join() === "status" && t.L.account().seq === 1, { r, o: t.state.order });
}
for (const [name, opts, want] of [["no credits", { credits: 0 }, "insufficient_credits"], ["no limit set", { caps: {} }, "cap_not_set"], ["no tariff", { doc: null }, "no_tariff"]]) {
  const t = paidPath(opts), r = await t.go("a");
  check(`${name}: refused before any source, asked once`, r.reason === want && r.usage.charged === false && t.state.order.join() === "reserve,status", { r, o: t.state.order });
}
{
  const t = paidPath({ read: { one: fail } }), r = await t.go("a");
  check("the first source fails and the second answers: one price", r.ok && t.state.calls.join() === "one,two" && bal(t.L) === "99/0/1/100");
  for (const [name, read] of [["all sources fail", { one: fail, two: fail }], ["a gap instead of an answer", { one: () => null, two: () => ({ gap: true }) }]]) { const u = paidPath({ read }), x = await u.go("a"); check(`${name}: hold given back, nothing charged`, !x.ok && x.usage.charged === false && bal(u.L) === "100/0/0/100" && u.state.order.at(-1) === "release", { x, o: u.state.order }); }
  const late = paidPath({ read: { one: () => { late.clock.at += HOLD_TTL_MS; return { logs: [] }; } } }), x = await late.go("a");
  check("an answer after the hold's lifetime is not sent and not charged", x.reason === "hold_closed" && x.usage.charged === false && PUBLIC_CODE[x.reason] === "billing_unavailable" && late.L.account().captured === 0);
  const empty = paidPath({ read: { one: () => ({ logs: [] }) } });
  check("an empty list from a covered range is an answer", (await empty.go("a")).usage.charged === true);
}
{
  const t = paidPath({ read: { one: (s) => { s.rec = policy({ grants: [] }); return { logs: [1] }; } } }), r = await t.go("a");
  check("the right ends while the source answers: nothing sent, nothing charged", !r.ok && bal(t.L) === "100/0/0/100");
  const end = async (real, a, s) => { const c = await real(a); s.rec = policy({ grants: [] }); return c; };
  const u = paidPath({ ledger: { capture: end } }), x = await u.go("a");
  check("the right ends while the charge is booked: nothing sent, charge given back", !x.ok && x.usage.charged === false && u.state.order.at(-1) === "reverse" && x.receipt.state === "reversed" && bal(u.L) === "100/0/0/100", x);
  const v = paidPath({ ledger: { capture: end, reverse: fail } }), y = await v.go("a");
  check("and if that fails, it says so and never says 'not charged'", y.reversal_pending === true && y.usage.charged === true && y.value === undefined, y);
}
{
  const lost = async (real, a, s) => { const c = await real(a); if (!s.lost) { s.lost = true; throw new Error("reply lost"); } return c; };
  const t = paidPath({ ledger: { capture: lost } }), r = await t.go("a");
  check("the ledger's reply is lost after the charge: asked again, sent, charged once", r.ok && bal(t.L) === "99/0/1/100", r);
  let down = true;
  const u = paidPath({ ledger: { capture: async (real, a) => { const c = await real(a); if (down) throw new Error("reply lost"); return c; } } }), x = await u.go("a");
  check("lost twice: not sent, and it does not claim 'not charged'", x.reason === "charge_unconfirmed" && x.usage === null && x.retry_same_key && x.value === undefined, x);
  down = false; const y = await u.go("a");
  check("the same key then gets the answer, still charged once", y.ok && y.replay && bal(u.L) === "99/0/1/100", y);
  const gone = paidPath({ ledger: { reserve: fail } }), z = await gone.go("a");
  check("no ledger, no source call", z.reason === "ledger_unavailable" && gone.state.calls.length === 0);
  const changed = paidPath({ read: { one: (s) => ({ logs: [s.calls.length] }) } }); await changed.go("a"); const w = await changed.go("a");
  check("a paid answer that has changed is not sent as the same one; the receipt is shown", w.reason === "result_changed" && w.receipt.credits === 1 && bal(changed.L) === "99/0/1/100", w);
}
{
  // A repeat that fails, after an answer that was paid and sent.
  const paidThen = async (ledger, then, over) => { const t = paidPath({ ledger }); await t.go("a"); then?.(t); return { t, r: await t.go("a", over) }; };
  const told = ({ t, r }) => !r.ok && r.usage?.charged === true && r.receipt?.state === "captured" && r.receipt.credits === 1 && r.value === undefined && !t.state.order.includes("reverse") && bal(t.L) === "99/0/1/100";
  const second = (f) => (real, a, s) => ((s.n = (s.n ?? 0) + 1) > 1 ? f(real, a, s) : real(a));
  const noRight = (t) => { t.state.rec = policy({ grants: [] }); };
  for (const [name, x, reason] of [
    ["the right has ended", await paidThen({}, noRight), "grant_missing"],
    ["the right ends while the ledger answers", await paidThen({ reserve: second(async (real, a, s) => { const r = await real(a); s.rec = policy({ grants: [] }); return r; }) }), "rights_changed"],
    ["the ledger does not take the request", await paidThen({ reserve: second(fail) }), "ledger_unavailable"],
    ["another question", await paidThen({}, null, { call: { from: 2, to: 9 } }), "idempotency_conflict"],
  ]) check(`a repeat fails (${name}): it says what was paid, with the receipt, and nothing is given back`, x.r.reason === reason && told(x), x.r);
  const src = paidPath({ read: { one: (s) => (s.calls.length > 1 ? fail() : { logs: [1] }), two: fail } }); await src.go("a"); const s = { t: src, r: await src.go("a") };
  check("a repeat fails (all sources fail): the same, and the next one can still answer", s.r.reason === "source_failed" && told(s), s.r);
  // Right ends at the last look, after the charge step of the repeat.
  const late = paidPath(); await late.go("a"); let looks = 0; const rec = late.state.rec; Object.defineProperty(late.state, "rec", { get: () => (++looks > 4 ? policy({ grants: [] }) : rec) }); const l = { t: late, r: await late.go("a") };
  check("a repeat fails (the right ends at the last look): the first answer was sent, so its charge stays", l.r.reason === "grant_missing" && told(l) && looks === 5, { r: l.r, looks });
  const hit = paidPath({ cached: true, ledger: { reserve: second(async (real, a, s) => { const r = await real(a); s.rec = policy({ grants: [] }); return r; }) } }); await hit.go("a"); const c = { t: hit, r: await hit.go("a") };
  check("the same for a repeat from the cache, when the right ends while the ledger answers", c.r.reason === "grant_missing" && told(c), c.r);
  const used = paidPath(); for (let i = 0; i < 4; i++) await used.go("a"); const u = { t: used, r: await used.go("a") };
  check("no repeats left: the usage says what the receipt says", u.r.reason === "repeats_used" && told(u), u.r);
  const silent = await paidThen({ reserve: second(fail), status: fail });
  check("nobody can be asked: the usage is not known, never 'not charged'", silent.r.reason === "ledger_unavailable" && silent.r.usage === null && silent.r.receipt === undefined, silent.r);
  const deaf = paidPath({ ledger: { status: fail }, read: { one: (s) => (s.calls.length > 1 ? fail() : { logs: [1] }), two: fail } }), heard = []; await deaf.go("a"); for (let i = 0; i < 4; i++) heard.push({ t: deaf, r: await deaf.go("a") });
  check("what the ledger said in this call counts, also when it cannot be asked again", heard.every(told) && heard.map((x) => x.r.reason).join() === "source_failed,source_failed,source_failed,repeats_used", heard.map((x) => x.r));
  const dear = await paidPath().go("q", { tariff_version: 9 });
  check("a changed price reaches the caller with the new quote", dear.reason === "quote_changed" && dear.quote.max_credits === 1 && dear.usage.charged === false, dear);
  const other = await paidThen({}, null, { project: "p2" });
  check("the same key from another project: charged, but that receipt is not shown", other.r.reason === "idempotency_conflict" && other.r.usage.charged === true && other.r.receipt === undefined, other.r);
  const back = await paidThen({}, (t) => t.L.reverse({ key: "a" }));
  check("a key whose charge was given back says so", back.r.reason === "charge_reversed" && back.r.usage.charged === false && back.r.receipt.state === "reversed", back.r);
  const open = paidPath(); open.L.reserve(ask("a", { fingerprint: await digestOf({ method: "eth_getLogs", project: "p1", request: { environment: "sandbox", chain: "ethereum", tenant_use: "personal", territory: "CH", delivery: "response" }, call: { from: 1, to: 9 } }) })); const o = await open.go("a");
  check("another attempt is still open: not known, and when to come back", o.reason === "in_progress" && o.usage === null && o.retry_at === open.clock.at + HOLD_TTL_MS, o);
}
{
  // The reply of the ledger is lost before the charge: nothing was booked, and the release says so.
  const t = paidPath({ ledger: { capture: fail } }), r = await t.go("a");
  check("no charge was booked and the hold is confirmed back: 'not charged', and the key is free again", r.reason === "charge_failed" && r.usage.charged === false && bal(t.L) === "100/0/0/100" && t.L.status("a").receipt.state === "released", r);
  const u = paidPath({ ledger: { reserve: async (real, a) => { await real(a); throw new Error("reply lost"); } } }), x = await u.go("a");
  check("the reply to the hold is lost: not known, and the hold ends by itself after two minutes", x.reason === "ledger_unavailable" && x.usage === null && bal(u.L) === "99/1/0/100" && (u.clock.at += HOLD_TTL_MS, u.L.expireHolds().released === 1), x);
}
for (const [rule, want] of [["same_price", "98/0/2/100"], ["free", "99/0/1/100"]]) {
  const t = paidPath({ cached: true, doc: tariff({ cache_hits: rule }) }); await t.go("a"); const r = await t.go("b");
  check(`from the cache with rule '${rule}'`, r.ok && t.state.calls.length === 1 && bal(t.L) === want, { r, b: bal(t.L) });
  t.store.set("q1", { ...t.store.get("q1"), value: "broken" }); const held = t.L.account().captured, x = await t.go("c");
  check(`a damaged cache entry is a miss: the source answers, at one price, and replaces it ('${rule}')`, x.ok && x.receipt.credits === 1 && t.state.calls.length === 2 && t.L.account().captured === held + 1 && t.store.get("q1").value !== "broken", x);
  t.store.set("q1", { ...t.store.get("q1"), value: "crash" });
  check(`also when the check itself fails on it ('${rule}')`, (await t.go("d")).ok && t.state.calls.length === 3);
}
{
  const t = paidPath({ cached: true, read: { one: fail, two: fail } }); t.store.set("q1", { value: "broken", artifact: { store: "cache", environment: "sandbox", chain: "ethereum", parts: [{ source: "one", method: "eth_getLogs", data_type: "log" }], grants: P.historyDecision(policy(), { environment: "sandbox", chain: "ethereum", tenant_use: "personal", territory: "CH", delivery: "response", parts: [{ source: "one", method: "eth_getLogs", data_type: "log" }], store: "cache" }, t.clock.at).grants, stored_at: t.clock.at } });
  const r = await t.go("a");
  check("a damaged entry and no working source: nothing sent, nothing charged", !r.ok && r.usage.charged === false && t.state.calls.join() === "one,two" && bal(t.L) === "100/0/0/100", r);
  const u = paidPath(), out = []; for (let i = 0; i < 50; i++) { out.push(await u.go("a")); u.clock.at += 60_000; }
  check("one paid key sent 50 times: 4 source reads in all, then a refusal with the receipt", u.state.calls.length === 4 && out.filter((x) => x.ok).length === 4 && out[49].receipt.credits === 1 && ["repeats_used", "repeat_too_late"].includes(out[49].reason) && bal(u.L) === "99/0/1/100", { n: u.state.calls.length, last: out[49] });
  const w = paidPath({ read: { one: (s) => ({ logs: [s.calls.length] }) } }), ch = []; for (let i = 0; i < 9; i++) ch.push((await w.go("a")).reason);
  check("a changed answer uses up repeats too", w.state.calls.length === 4 && ch.slice(1).join() === "result_changed,result_changed,result_changed,repeats_used,repeats_used,repeats_used,repeats_used,repeats_used", ch);
}
{
  // The environment reaches the ledger too.
  const t = paidPath(), r = await t.go("a", { request: { environment: "production", chain: "ethereum", tenant_use: "personal", territory: "CH", delivery: "response" } });
  check("a production request with a test account: no source call, no answer", r.reason === "wrong_mode" && t.state.calls.length === 0 && r.usage.charged === false, r);
}
{
  // A batch of five with two credits: each member by itself.
  const t = paidPath({ credits: 2, read: { one: (s) => (s.calls.length === 1 ? fail() : { logs: [1] }), two: fail } });
  const batch = [0, 1, 2, 3, 4], out = []; for (const i of batch) out.push(await t.go(memberKey("batch", i), { call: { batch, i } }));
  check("a batch: one member fails, two are paid, two find no credits", out.map((r) => r.ok).join() === "false,true,true,false,false" && out.filter((r) => r.usage.charged).length === 2 && bal(t.L) === "0/0/2/2", out.map((r) => r.reason));
  const changed = await t.go(memberKey("batch", 1), { call: { batch: [0, 1], i: 1 } });
  check("the same key with a changed batch conflicts", changed.reason === "idempotency_conflict");
}
check("the fingerprint ignores key order and nothing else", (await digestOf({ a: 1, b: { c: 2, d: 3 } })) === (await digestOf({ b: { d: 3, c: 2 }, a: 1 })) && (await digestOf([1, 2])) !== (await digestOf([2, 1])) && (await digestOf({ a: 1 })) !== (await digestOf({ a: "1" })));
{
  // Every code that reserve, capture or the paid path can return, read from the code itself.
  const text = (f) => readFileSync(new URL(`../worker/lib/history/${f}`, import.meta.url), "utf8"), L = text("credit-ledger.js");
  const part = (from, to) => L.slice(L.indexOf(from), L.indexOf(to)), use = part("  reserve({", "  release({");
  const codes = new Set([...use.matchAll(/no\('(\w+)'|, '(over_\w+)'\]/g), ...text("paid-read.js").matchAll(/code: '(\w+)'|reason: '(\w+)'|Error\('(\w+)'\)/g), ...text("rights-gate.js").matchAll(/'(source_failed|charge_failed)'/g)].map((m) => m.slice(1).find(Boolean)));
  check("each refusal has a public code, and no code is listed that cannot happen", codes.size === 27 && [...codes].every((c) => typeof PUBLIC_CODE[c] === "string") && Object.keys(PUBLIC_CODE).every((c) => codes.has(c)), { n: codes.size, missing: [...codes].filter((c) => !PUBLIC_CODE[c]), extra: Object.keys(PUBLIC_CODE).filter((c) => !codes.has(c)) });
}
check("the ledger opens once, for one payer", (() => { const { L } = newLedger(); return L.open({ payer: "org_1", mode: "test" }).replay && L.open({ payer: "org_2", mode: "test" }).code === "account_conflict" && L.open({ payer: "org_1", mode: "live" }).code === "account_conflict"; })() && CreditLedger.length === 1);

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
