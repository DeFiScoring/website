/* Batch ratings, signed event receipts and embeds (#799) on synthetic fixtures.
 * Standalone: `node test/ratings-distribution.mjs`. The browser section uses
 * CHROMIUM_PATH, else /opt/pw-browsers/chromium, else Playwright's own; no network.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createBatch, runBatch, cancelBatch, batchResults, makeEvent, signEvent, fixtureReceiver, deliver, embedModel, embedText, renderEmbed, BATCH_LIMITS } from "../worker/lib/ratings-distribution.js";
import { getRating, KINDS } from "../worker/lib/ratings-v2.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/ratings-v2/publications.json"), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}
const NOW = Date.parse("2026-12-02T00:00:00Z");
function store() {
  return {
    async subject(id) { return FX.subjects.find((s) => s.id === id) || null; },
    async revisions(id) { return FX.revisions[id] || []; },
    async evidence(id) { return FX.evidence.find((e) => e.id === id) || null; },
    async report() { return null; },
  };
}
function tenant(over = {}) {
  let left = over.quota ?? 1000;
  const t = { tenant_id: "tn_test", kinds: [...KINDS], books: ["bk_ex104"], strict: false, ...over };
  t.quota = { take: async () => (left-- > 0 ? { ok: true } : { ok: false, retry_after_s: 30 }) };
  return t;
}
const SUBJECTS = [
  { kind: "wallet", id: "sub_wallet0001" },      // good
  { kind: "asset", id: "sub_asset00001" },       // partial (component unavailable)
  { kind: "wallet", id: "sub_wallet0002" },      // denied (other book)
  { kind: "vault", id: "sub_asset00001" },       // unsupported
  { kind: "protocol", id: "sub_protocol01" },    // good
  { kind: "asset", id: "sub_asset00002" },       // partial (null rating)
];

// ── batch ────────────────────────────────────────────────────────────────
{
  const reg = new Map(), billing = new Map(), t = tenant(), st = store();
  const c = createBatch(reg, { tenant: t, key: "job-key-0001", subjects: SUBJECTS, nowMs: NOW });
  check("batch created with one pending row per subject", c.ok && c.batch.rows.length === 6 && c.batch.rows.every((r) => r.outcome === "pending"));
  let threw = false;
  try { await runBatch(c.batch, { tenant: t, store: st, billing, nowMs: NOW, interruptAfter: 2 }); } catch { threw = true; }
  check("interrupted mid-step: two rows settled, cursor at 2, the rest pending", threw && c.batch.cursor === 2 && c.batch.rows.slice(2).every((r) => r.outcome === "pending"), c.batch.rows.map((r) => r.outcome));
  const settledBefore = JSON.stringify(c.batch.rows.slice(0, 2));
  const replay = createBatch(reg, { tenant: t, key: "job-key-0001", subjects: SUBJECTS, nowMs: NOW + 1000 });
  check("same key and request → the same batch (replay)", replay.ok && replay.replay && replay.batch === c.batch);
  await runBatch(replay.batch, { tenant: t, store: st, billing, nowMs: NOW + 2000 });
  const outcomes = c.batch.rows.map((r) => r.outcome).join();
  check("resumed to completion: good, partial, denied, unsupported, good, partial", outcomes === "good,partial,denied,unsupported,good,partial" && c.batch.state === "complete", outcomes);
  check("settled rows are immutable across the resume (same revision and digest)", JSON.stringify(c.batch.rows.slice(0, 2)) === settledBefore);
  check("billing: one charge per answered row (4), none for denied or unsupported", billing.size === 4, [...billing.keys()]);
  await runBatch(c.batch, { tenant: t, store: st, billing, nowMs: NOW + 3000 });
  createBatch(reg, { tenant: t, key: "job-key-0001", subjects: SUBJECTS, nowMs: NOW + 4000 });
  check("repeating the same job never duplicates billing", billing.size === 4);
  const conflict = createBatch(reg, { tenant: t, key: "job-key-0001", subjects: SUBJECTS.slice(0, 2), nowMs: NOW });
  check("same key with another request → idempotency_conflict", !conflict.ok && conflict.error === "idempotency_conflict");
  const page = await batchResults(c.batch, { tenant: t, store: st, cursor: 0, limit: 4, nowMs: NOW + 5000 });
  check("results page: denied and unsupported rows carry no value; cursor to the next page",
    page.ok && page.body.rows[2].rating === null && page.body.rows[3].rating === null && page.body.rows[0].rating.rating.value === "72.5" && page.body.next_cursor === 4);
  const revoked = tenant({ books: [] });
  const after = await batchResults(c.batch, { tenant: revoked, store: st, nowMs: NOW + 5000 });
  check("a grant revoked after the run: the wallet row is returned denied, with no value", after.ok && after.body.rows[0].outcome === "denied" && after.body.rows[0].rating === null && after.body.rows[4].rating != null);
  const other = await batchResults(c.batch, { tenant: tenant({ tenant_id: "tn_other" }), store: st, nowMs: NOW });
  check("another tenant cannot read the batch", !other.ok && other.error === "not_authenticated");
  const late = await batchResults(c.batch, { tenant: t, store: st, nowMs: Date.parse(c.batch.expires_at) + 1 });
  check("after expiry no values are served", late.body.rows.every((r) => r.rating === null));
}
{
  const reg = new Map(), billing = new Map(), t = tenant({ quota: 2 }), st = store();
  const c = createBatch(reg, { tenant: t, key: "job-key-quota", subjects: SUBJECTS, nowMs: NOW });
  const r = await runBatch(c.batch, { tenant: t, store: st, billing, nowMs: NOW });
  // Denied and unsupported rows are refused before quota is taken; rows 4 and 5 meet the empty quota.
  check("quota-limited: the batch pauses on quota with retry-after, unanswered rows left pending", r.paused === "quota_exhausted" && r.retry_after_s === 30 && c.batch.rows.map((x) => x.outcome).join() === "good,partial,denied,unsupported,pending,pending", c.batch.rows.map((x) => x.outcome));
  const x = cancelBatch(c.batch, { tenant: t });
  check("cancel: pending rows become cancelled, settled rows keep their answers", x.ok && c.batch.state === "cancelled" && c.batch.rows.filter((r) => r.outcome === "cancelled").length === 2 && c.batch.rows[0].outcome === "good");
  await runBatch(c.batch, { tenant: tenant(), store: st, billing, nowMs: NOW });
  check("a cancelled batch does not run again or charge again", billing.size === 2);
  const e = createBatch(new Map(), { tenant: t, key: "job-key-expir", subjects: SUBJECTS, nowMs: NOW });
  await runBatch(e.batch, { tenant: tenant(), store: st, billing: new Map(), nowMs: NOW + BATCH_LIMITS.ttl_ms + 1 });
  check("expiry: an expired batch does not run; pending rows are expired", e.batch.state === "expired" && e.batch.rows.every((r) => r.outcome === "expired"));
  check("bounded: more than 100 subjects refused", !createBatch(new Map(), { tenant: t, key: "job-key-big0", subjects: Array.from({ length: 101 }, () => SUBJECTS[0]), nowMs: NOW }).ok);
}

// ── signed events ───────────────────────────────────────────────────────
{
  let clock = NOW;
  const secret = "fixture-secret";
  const rx = fixtureReceiver({ secret, now: () => clock });
  const e1 = makeEvent({ type: "status", subject: "sub_protocol01", revision: "rv_p1_1", occurred_at: "2026-11-20T00:00:00Z", status: "current" });
  const e2 = makeEvent({ type: "correction", subject: "sub_protocol01", revision: "rv_p1_2", predecessor: "rv_p1_1", occurred_at: "2026-12-01T00:00:00Z" });
  // The correction arrives before its predecessor.
  await rx.receive(await signEvent(secret, e2, clock), 1);
  check("a correction arriving before its predecessor is held, not applied", rx.held.length === 1 && !rx.current.has("sub_protocol01") && rx.log.at(-1).disposition === "held_for_predecessor");
  await rx.receive(await signEvent(secret, e1, clock), 1);
  check("…the predecessor applies, then the held correction applies after it", rx.current.get("sub_protocol01").revision === "rv_p1_2" && rx.held.length === 0
    && rx.log.map((l) => l.disposition).join() === "held_for_predecessor,applied,applied_after_predecessor");
  await rx.receive(await signEvent(secret, e2, clock), 2);
  await rx.receive(await signEvent(secret, e2, clock), 3);
  check("replaying an event twice: recorded as duplicate with its attempt number, applied once", rx.log.filter((l) => l.event_id === e2.id && l.disposition === "duplicate").map((l) => l.attempt).join() === "2,3"
    && [...rx.history.get("sub_protocol01")].join() === "rv_p1_1,rv_p1_2");
  const bad = await signEvent("wrong-secret", e1, clock);
  check("a wrong signature is rejected", (await rx.receive(bad)).status === 400 && rx.log.at(-1).disposition === "rejected_signature");
  const old = await signEvent(secret, e1, clock - 10 * 60 * 1000);
  check("a stale timestamp is rejected", (await rx.receive(old)).status === 400 && rx.log.at(-1).disposition === "rejected_stale_timestamp");
  const w = makeEvent({ type: "withdrawal", subject: "sub_protocol01", revision: "rv_p1_3", predecessor: "rv_p1_2", occurred_at: "2026-12-02T00:00:00Z" });
  await rx.receive(await signEvent(secret, w, clock));
  check("a withdrawal marks the subject withdrawn and keeps the history", rx.current.get("sub_protocol01").status === "withdrawn" && rx.history.get("sub_protocol01").size === 3);
  check("every log entry records event id, attempt and disposition", rx.log.every((l) => "event_id" in l && "attempt" in l && typeof l.disposition === "string"));
}
{
  const secret = "fixture-secret";
  let outbound = 0;
  const transport = async () => { outbound++; return { status: 200 }; };
  const rx = fixtureReceiver({ secret, now: () => NOW });
  const evs = [makeEvent({ type: "status", subject: "sub_asset00001", revision: "rv_a1_1", occurred_at: "2026-12-01T00:00:00Z", status: "current" })];
  const strict = await deliver(evs, { tenant: tenant({ strict: true }), secret, receiver: rx, transport, now: () => NOW });
  check("strict tenant: zero outbound deliveries; the in-process fixture receiver gets it", outbound === 0 && strict[0].disposition === "delivered_in_process" && strict[0].outbound === false && rx.current.has("sub_asset00001"));
  let calls = 0;
  const slow = async (_s, attempt) => { calls++; return attempt < 3 ? new Promise(() => {}) : { status: 200 }; };
  const r = await deliver(evs, { tenant: tenant(), secret, receiver: rx, transport: slow, now: () => NOW, timeoutMs: 20, maxAttempts: 3 });
  check("a timeout is retried and recorded: 3 attempts, delivered on the third", r[0].attempts === 3 && r[0].disposition === "delivered" && calls === 3);
  const dead = await deliver(evs, { tenant: tenant(), secret, receiver: rx, transport: () => new Promise(() => {}), now: () => NOW, timeoutMs: 10, maxAttempts: 2 });
  check("a receiver that never answers ends as timeout after the attempt cap", dead[0].attempts === 2 && dead[0].disposition === "timeout");
  const rej = await deliver(evs, { tenant: tenant(), secret, receiver: rx, transport: async () => ({ status: 410 }), now: () => NOW });
  check("a 4xx is not retried", rej[0].attempts === 1 && rej[0].disposition === "rejected");
}

// ── embeds ──────────────────────────────────────────────────────────────
const t = tenant(), st = store();
const live = await getRating({ tenant: t, store: st, kind: "protocol", subjectId: "sub_protocol01", nowMs: NOW });
const mCur = embedModel(live, { nowMs: NOW, expires_at: "2026-12-03T00:00:00Z" });
{
  check("embed: permitted fields only (value, scale, direction, observed date, revision, correction flag, methodology)",
    JSON.stringify(Object.keys(mCur).sort()) === JSON.stringify(["corrected", "direction", "methodology_url", "observed_on", "revision", "scale", "schema", "state", "subject", "superseded", "value"]));
  check("embed: dated scale and direction, marked corrected", mCur.value === "61.5" && mCur.scale.max === "100" && mCur.observed_on === "2026-11-30" && mCur.corrected === true);
  const mExp = embedModel(live, { nowMs: Date.parse("2026-12-03T00:00:00Z"), expires_at: "2026-12-03T00:00:00Z" });
  check("embed: on expiry the previously current card is withheld, with no value", mExp.state === "withheld" && mExp.reason === "expired" && mExp.value === null && !renderEmbed(mExp).includes("61.5"));
  const mRet = embedModel({ ok: true, body: { ...live.body, status: "withdrawn" } }, { nowMs: NOW });
  check("embed: on retraction the card is withheld, with no value", mRet.state === "withheld" && mRet.reason === "retracted" && !renderEmbed(mRet).includes("61.5"));
  const mStale = embedModel(await getRating({ tenant: t, store: st, kind: "protocol", subjectId: "sub_protocol02", nowMs: NOW }), { nowMs: NOW });
  check("embed: the API's stale refusal withholds the card (same response policy)", mStale.state === "withheld" && mStale.reason === "stale" && mStale.value === null && !/>\s*70/.test(renderEmbed(mStale)) && !embedText(mStale).includes("70"));
  check("embed: standalone screen-reader text states value, scale, direction and date", /^Risk rating 61\.5 on a 0 to 100 scale \(higher is safer\), observed 2026-11-30, corrected\./.test(embedText(mCur)));
  check("embed: withheld screen-reader text says no current value is shown", /Rating withheld \(expired\)\. No current value is shown\./.test(embedText(mExp)));
  const html = renderEmbed(mCur, { theme: "dark" }) + renderEmbed(mCur);
  check("embed: self-contained (no remote font, script or image)", !/<script|<img|@import|https?:\/\/(?!x)/.test(html));
}
// Browser: 280 and 390 px, light and dark, current → withheld.
{
  let chromium = null;
  try { chromium = createRequire(import.meta.url)("playwright").chromium; } catch { /* reported below */ }
  let browser = null;
  if (!chromium) check("browser: playwright is available (NOT RUN otherwise)", false, "playwright missing");
  else {
    // Same rule as test/browser-harness.cjs. The worker job has Playwright and
    // no browser binary; a missing executable is not a failed rating check.
    const harness = createRequire(import.meta.url)("./browser-harness.cjs");
    try { browser = await chromium.launch(harness.chromiumLaunchOptions()); }
    catch (e) { console.log("  - UNRUN: " + String(e.message).split("\n")[0]); }
  }
  if (!browser) console.log("  - UNRUN: no Chromium; the 280/390 px checks did not run");
  else {
    const mExp = embedModel(live, { nowMs: Date.parse("2026-12-03T00:00:00Z"), expires_at: "2026-12-03T00:00:00Z" });
    for (const width of [280, 390]) for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width, height: 400 } });
      let requests = 0;
      page.on("request", (r) => { if (!r.url().startsWith("data:") && !r.url().startsWith("about:")) requests++; });
      await page.setContent(renderEmbed(mCur, { theme }));
      const a = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > window.innerWidth, text: document.body.innerText, sr: document.querySelector(".sr").textContent, state: document.querySelector(".card").dataset.state }));
      await page.setContent(renderEmbed(mExp, { theme }));
      const b = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > window.innerWidth, text: document.body.innerText, state: document.querySelector(".card").dataset.state }));
      check(`browser ${width}px ${theme}: current card fits, shows 61.5; after expiry withheld, no 61.5 anywhere, no overflow, no request`,
        !a.overflow && a.state === "current" && a.text.includes("61.5") && a.sr.includes("61.5") && !b.overflow && b.state === "withheld" && !b.text.includes("61.5") && requests === 0, { a, b, requests });
      await page.close();
    }
    await browser.close();
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
