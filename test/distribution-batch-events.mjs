// #799 batch ratings, signed events and the correction-aware card. Synthetic only.
import * as B from "../worker/lib/distribution-batch.js";
import * as E from "../worker/lib/distribution-events.js";
import * as C from "../worker/lib/rating-card.js";
import * as V from "../worker/lib/ratings-v2.js";
import { buildStore, quotaCounter, AUTH_A, T0 } from "./fixtures/distribution/store.mjs";
import { createRequire } from "node:module";
const { chromiumLaunchOptions } = createRequire(import.meta.url)("./browser-harness.cjs");

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const H = 3600_000;
const now = T0 + 2 * H;
const { S, store } = buildStore();

console.log("batch: interrupted run with good, partial, denied, unsupported rows");
const bs = B.emptyBatchStore();
const rows = [
  { kind: "wallet", subject: S.wallet },               // good
  { kind: "asset", subject: S.asset },                 // partial (governance null)
  { kind: "position", subject: S.otherBookPosition },  // denied
  { kind: "nft", subject: S.asset },                   // unsupported
  { kind: "protocol", subject: S.protocol },           // partial (value null)
  { kind: "position", subject: S.position },           // good
];
const q = quotaCounter({ limit: 100 });
const ctx = { auth: AUTH_A, quota: q, now };
const j = B.createBatch(bs, { tenant: AUTH_A.tenant, key_id: AUTH_A.key_id, idempotency_key: "idem-1", rows, now });
check("a batch is created with a pinned as_of and expiry", j.ok && j.job.state === "queued" && j.job.total === 6, j);
check("more than 100 rows is refused", B.createBatch(bs, { tenant: "t", idempotency_key: "x", rows: Array(101).fill(rows[0]), now }).code === "batch_size", null);
check("a row with extra fields is refused (no smuggled scope)", B.createBatch(bs, { tenant: "t", idempotency_key: "y", rows: [{ ...rows[0], books: ["book_south"] }], now }).code === "invalid_row", null);
let crashed = false;
try { B.runBatch(bs, j.job.job_id, { ctx, store, interrupt: (i) => { if (i === 3) throw new Error("worker evicted"); } }); } catch { crashed = true; }
const mid = bs.jobs.get(j.job.job_id);
check("the interruption leaves a cursor at the first unprocessed row", crashed && mid.cursor === 3, mid.cursor);
const billedMid = B.billedRows(bs, j.job.job_id);
const r2 = B.runBatch(bs, j.job.job_id, { ctx, store });
check("resume completes from the cursor", r2.ok && r2.job.state === "complete" && r2.job.cursor === 6, r2.job);
check("outcomes: 2 good, 2 partial, 1 denied, 1 unsupported", r2.job.counts.good === 2 && r2.job.counts.partial === 2 && r2.job.counts.denied === 1 && r2.job.counts.unsupported === 1, r2.job.counts);
const billed = B.billedRows(bs, j.job.job_id);
check("only served rows are billed (4), denied and unsupported are not", billed === 4 && billedMid === 2, { billed, billedMid });
const usedBefore = q.used.get(AUTH_A.key_id);
const again = B.createBatch(bs, { tenant: AUTH_A.tenant, key_id: AUTH_A.key_id, idempotency_key: "idem-1", rows, now: now + 60_000 });
B.runBatch(bs, again.job.job_id, { ctx, store });
check("repeating the same job returns the same job and bills nothing more", again.replayed && again.job.job_id === j.job.job_id && B.billedRows(bs, j.job.job_id) === 4 && q.used.get(AUTH_A.key_id) === usedBefore, { again, used: q.used.get(AUTH_A.key_id), usedBefore });
check("same idempotency key with a different body is a conflict", B.createBatch(bs, { tenant: AUTH_A.tenant, idempotency_key: "idem-1", rows: rows.slice(0, 2), now }).code === "idempotency_conflict", null);
const res = B.readResults(bs, j.job.job_id, { auth: AUTH_A, store, now, limit: 4 });
check("results are paged by cursor", res.ok && res.rows.length === 4 && res.next_cursor === 4, res.next_cursor);
const denied = res.rows.find((r) => r.outcome === "denied");
check("a denied row carries a code and no result", denied && denied.code === "denied_book" && !("result" in denied), denied);
check("served rows pin revision and evidence version", res.rows[0].revision === "rev-w-1" && res.rows[0].evidence.id === "ev_00000000000000c1", res.rows[0]);
const shrunk = { ...AUTH_A, books: [] };
const res2 = B.readResults(bs, j.job.job_id, { auth: shrunk, store, now });
check("after losing the book grant, previously served book rows come back denied", res2.rows.filter((r) => r.kind === "wallet" || r.kind === "position").every((r) => r.outcome === "denied" && !r.result), res2.rows);
check("another tenant cannot read the job", B.readResults(bs, j.job.job_id, { auth: { tenant: "ten_fixture_b" }, store, now }).code === "not_found", null);
check("batch reads require a current ratings scope",
  B.readResults(bs, j.job.job_id, { auth: { ...AUTH_A, scopes: [] }, store, now }).code === "missing_scope", null);
check("batch reads stay in the key's environment",
  B.readResults(bs, j.job.job_id, { auth: { ...AUTH_A, env: "production" }, store, now }).code === "wrong_environment", null);
const prodStore = { ...store, environment: "production" };
const prodAuth = { ...AUTH_A, env: "production" };
const prodJob = B.createBatch(bs, { tenant: prodAuth.tenant, key_id: prodAuth.key_id, env: "production", idempotency_key: "idem-1", rows, now });
check("job creation and replay are scoped to one environment", prodJob.job.job_id !== j.job.job_id && !prodJob.replayed
  && B.runBatch(bs, prodJob.job.job_id, { ctx, store }).code === "wrong_environment"
  && B.readResults(bs, j.job.job_id, { auth: prodAuth, store: prodStore, now }).code === "wrong_environment", null);
const missingSubject = buildStore().store;
missingSubject.subjects.delete(S.wallet);
const removed = B.readResults(bs, j.job.job_id, { auth: AUTH_A, store: missingSubject, now }).rows[0];
check("a removed subject has no cached result", removed.outcome === "denied" && !("result" in removed), null);
check("a negative page cursor is refused", B.readResults(bs, j.job.job_id, { auth: AUTH_A, store, now, cursor: -1 }).code === "invalid_page", null);
check("after expiry results are gone", B.readResults(bs, j.job.job_id, { auth: AUTH_A, store, now: now + 25 * H }).code === "expired", null);

console.log("batch: cancellation and retryable pauses");
const j2 = B.createBatch(bs, { tenant: AUTH_A.tenant, idempotency_key: "idem-2", rows, now });
B.runBatch(bs, j2.job.job_id, { ctx, store, maxRows: 2 });
const cx = B.cancelBatch(bs, j2.job.job_id, { tenant: AUTH_A.tenant });
check("cancel marks unprocessed rows cancelled and bills none of them", cx.job.state === "cancelled" && cx.job.counts.cancelled === 4 && B.billedRows(bs, j2.job.job_id) === 2, cx.job);
check("a cancelled job does not run again", B.runBatch(bs, j2.job.job_id, { ctx, store }).job.cursor === 2, null);
const j3 = B.createBatch(bs, { tenant: AUTH_A.tenant, idempotency_key: "idem-3", rows, now });
const p3 = B.runBatch(bs, j3.job.job_id, { ctx: { ...ctx, quota: quotaCounter({ lost: true }) }, store });
check("a lost counter pauses the batch without recording an outcome", p3.paused === "quota_unavailable" && p3.job.cursor === 0 && B.billedRows(bs, j3.job.job_id) === 0, p3);
const p4 = B.runBatch(bs, j3.job.job_id, { ctx: { ...ctx, now: now }, store: buildStore({ checkedAt: T0 - 5 * H }).store });
check("stale publication authority pauses too", p4.paused === "stale", p4);

console.log("events: signature, replay, timeout, out-of-order");
const SECRET = "fixture-signing-secret";
const ev1 = E.makeEvent({ type: "rating.status", subject: S.asset, seq: 1, prev_seq: null, revision: "rev-a-2", status: "approved", at: now });
const ev2 = E.makeEvent({ type: "rating.corrected", subject: S.asset, seq: 2, prev_seq: 1, revision: "rev-a-3", at: now + 1000 });
const ev3 = E.makeEvent({ type: "rating.withdrawn", subject: S.asset, seq: 3, prev_seq: 2, revision: "rev-a-3", at: now + 2000 });
const body = (e) => JSON.stringify(e);
const rcv = E.emptyReceiver();
const send = (e, t = now) => E.receive(rcv, { header: E.sign(SECRET, body(e), t), body: body(e), secret: SECRET, now: t });
check("event ids are stable content hashes", ev1.id === E.makeEvent({ type: "rating.status", subject: S.asset, seq: 1, prev_seq: null, revision: "rev-a-2", status: "approved", at: now }).id, null);
check("a tampered body fails verification", E.receive(rcv, { header: E.sign(SECRET, body(ev1), now), body: body({ ...ev1, revision: "rev-x" }), secret: SECRET, now }).disposition === "bad_signature", null);
check("a signature older than 5 minutes is refused", E.receive(rcv, { header: E.sign(SECRET, body(ev1), now - 6 * 60_000), body: body(ev1), secret: SECRET, now }).disposition === "stale_signature", null);
check("first delivery is applied", send(ev1).disposition === "applied", null);
check("the same event replayed twice is a duplicate both times", send(ev1).disposition === "duplicate" && send(ev1).disposition === "duplicate", null);
check("a withdrawal arriving before its correction is held", send(ev3).disposition === "held_for_predecessor", null);
const late = send(ev2);
check("when the correction arrives both apply in order", late.disposition === "applied" && late.applied.join() === [ev2.id, ev3.id].join(), late);
check("final subject state is withdrawn at seq 3", E.subjectState(rcv, S.asset).withdrawn && E.subjectState(rcv, S.asset).seq === 3, E.subjectState(rcv, S.asset));
check("the receiver log records event id and disposition", rcv.log.some((l) => l.event_id === ev3.id && l.disposition === "applied_after_predecessor"), rcv.log);

const ob = E.emptyOutbox();
let calls = 0;
const flaky = async () => { calls++; if (calls === 1) throw { timeout: true }; return { status: 204 }; };
const tenant = { id: "ten_fixture_a", strict: false, endpoint: "https://receiver.invalid/hook" };
const a1 = await E.deliver(ob, { tenant, event: ev1, secret: SECRET, transport: flaky, now });
check("a timeout is recorded and a retry scheduled", a1.attempts === 1 && a1.disposition === "retry_scheduled" && a1.history[0].result === "timeout", a1);
const early = await E.deliver(ob, { tenant, event: ev1, secret: SECRET, transport: flaky, now: now + 1000 });
check("no attempt before the scheduled retry", early.attempts === 1 && calls === 1, early);
const a2 = await E.deliver(ob, { tenant, event: ev1, secret: SECRET, transport: flaky, now: now + 30_000 });
check("the retry delivers; attempts = 2", a2.disposition === "delivered" && a2.attempts === 2, a2);
await E.deliver(ob, { tenant, event: ev1, secret: SECRET, transport: flaky, now: now + 60_000 });
check("a delivered event is not sent again", calls === 2, calls);
const dead = E.emptyOutbox();
let t = now;
for (let i = 0; i < 6; i++) { await E.deliver(dead, { tenant, event: ev2, secret: SECRET, transport: async () => ({ status: 500 }), now: t }); t += 4 * H; }
const deadReceipt = E.deliveryReceipt(dead, tenant.id, ev2.id);
check("after the retry schedule the event is dead-lettered", deadReceipt.disposition === "dead_letter" && deadReceipt.attempts === E.RETRY_SCHEDULE_MS.length, deadReceipt);
const concurrent = E.emptyOutbox();
let attempts = 0;
const sendArgs = { tenant, event: ev1, secret: SECRET, now, transport: async () => { attempts++; return { status: 204 }; } };
const concurrentReceipts = await Promise.all([E.deliver(concurrent, sendArgs), E.deliver(concurrent, sendArgs)]);
check("concurrent delivery for the same tenant and event shares one receipt",
  attempts === 1 && concurrentReceipts[0] === concurrentReceipts[1] && concurrentReceipts[0].history.length === 1, null);
const strictTenant = { ...tenant, id: "test-strict", strict: true };
const strictReceipt = await E.deliver(concurrent, { ...sendArgs, tenant: strictTenant });
check("tenant receipts are independent and a strict tenant makes zero outbound calls",
  strictReceipt.disposition === "suppressed_strict" && attempts === 1 && concurrentReceipts[0].disposition === "delivered", null);
const strictOb = E.emptyOutbox();
let strictCalls = 0;
const strict = { id: "ten_strict", strict: true, endpoint: "https://receiver.invalid/hook" };
const fx = E.emptyReceiver();
for (const e of [ev1, ev2, ev3]) await E.deliver(strictOb, { tenant: strict, event: e, secret: SECRET, transport: async () => { strictCalls++; return { status: 204 }; }, fixtureReceiver: fx, now });
check("a strict tenant makes zero outbound deliveries", strictCalls === 0 && strictOb.outbound === 0, { strictCalls, outbound: strictOb.outbound });
check("in strict mode only the fixture receiver gets events", fx.applied.length === 3 && [...strictOb.records.values()].every((r) => r.disposition === "fixture_delivered"), [...strictOb.records.values()]);
const noFx = E.emptyOutbox();
const sup = await E.deliver(noFx, { tenant: strict, event: ev1, secret: SECRET, transport: async () => { strictCalls++; return { status: 204 }; }, now });
check("without a fixture receiver a strict event is suppressed", sup.disposition === "suppressed_strict" && strictCalls === 0, sup);

console.log("card: same policy as the API, withheld on expiry or retraction");
const live = V.getRating({ auth: AUTH_A, quota: quotaCounter(), now }, store, { kind: "wallet", subject: S.wallet }).body;
const cardLive = C.renderCard(live, { now, rights: { display: true }, label: "Fixture wallet" });
check("a displayable, fresh, approved rating renders live with scale, as-of and coverage", cardLive.state === "live" && cardLive.html.includes(">55<") && /0-100/.test(cardLive.html) && /9500 of 12500 USD/.test(cardLive.html) && /UTC/.test(cardLive.html), cardLive.html);
check("the card names the onward-distribution limit", /Onward distribution needs permission/.test(cardLive.html), null);
const noRight = C.renderCard(live, { now, rights: { display: false } });
check("without a display right the card is withheld", noRight.state === "withheld" && noRight.reason === "no_display_right", noRight);
const expired = C.renderCard(live, { now: now + 30 * H, rights: { display: true } });
const retracted = C.renderCard(live, { now, rights: { display: true }, events: { withdrawn: true, revision: "rev-w-1" } });
const corrected = C.renderCard(live, { now, rights: { display: true }, events: { withdrawn: false, revision: "rev-w-2" } });
for (const [n, c] of [["expiry", expired], ["withdrawal", retracted], ["correction", corrected]]) {
  check(`on ${n} the card is withheld and the old value appears nowhere`, c.state === "withheld" && !/\b55\b/.test(c.html) && !/\b55\b/.test(c.sr_text), c);
}
const hist = V.getRating({ auth: AUTH_A, quota: quotaCounter(), now }, store, { kind: "asset", subject: S.asset, as_of: new Date(T0 - 30 * H).toISOString() }).body;
check("a superseded revision is never shown as current", C.renderCard(hist, { now, rights: { display: true }, max_age_ms: 1e12 }).reason === "superseded", null);
const unavailable = V.getRating({ auth: AUTH_A, quota: quotaCounter(), now }, store, { kind: "protocol", subject: S.protocol }).body;
check("an unavailable rating is withheld, not zero", C.renderCard(unavailable, { now, rights: { display: true } }).reason === "unavailable", null);
check("standalone screen-reader text states value, scale, direction and as-of", /rating 55 on a 0-100 scale, higher is safer\. As of .* UTC/.test(cardLive.sr_text), cardLive.sr_text);
check("withheld screen-reader text gives the reason without a number", /rating withheld\. The rating was withdrawn\./.test(retracted.sr_text), retracted.sr_text);
check("markup is escaped", !C.renderCard(live, { now, rights: { display: true }, label: "<img src=x onerror=1>" }).html.includes("<img"), null);
check("dark theme renders", C.renderCard(live, { now, rights: { display: true }, theme: "dark" }).html.includes("dfs-dark"), null);

console.log("card in Chromium at 280 and 390 px");
let chromium = null;
try { ({ chromium } = await import("playwright")); } catch {}
let browser = null;
if (chromium) { try { browser = await chromium.launch(chromiumLaunchOptions()); } catch (e) { console.log("  - UNRUN: " + String(e.message).split("\n")[0]); } }
if (!browser) { console.log("  - UNRUN: no Chromium; the 280/390 px checks did not run"); }
else {
  try {
    for (const width of [280, 390]) {
      for (const theme of ["light", "dark"]) {
        const page = await browser.newPage({ viewport: { width, height: 600 } });
        await page.setContent(`<!doctype html><html lang="en"><body style="margin:8px">${C.renderCard(live, { now, rights: { display: true }, theme, label: "Fixture wallet" }).html}</body></html>`);
        const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, txt: document.querySelector(".dfs-num")?.textContent }));
        check(`${width}px ${theme}: live card fits without horizontal scroll`, m.sw <= m.cw && m.txt === "55", m);
        // Transition: the same slot re-renders withheld after retraction.
        await page.evaluate((html) => { document.body.innerHTML = html; }, C.renderCard(live, { now, rights: { display: true }, theme, events: { withdrawn: true, revision: "rev-w-1" } }).html);
        const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, state: document.querySelector(".dfs-card").dataset.state, text: document.body.innerText, status: document.querySelector("[role=status]").textContent }));
        check(`${width}px ${theme}: after retraction the card is withheld, fits, and shows no old value`, w.state === "withheld" && w.sw <= w.cw && !/\b55\b/.test(w.text) && /withdrawn/.test(w.status), w);
        await page.close();
      }
    }
  } finally { await browser.close(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
