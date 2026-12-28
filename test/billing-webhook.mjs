// Stripe webhook — retry and concurrency semantics.
//
// Stripe delivers each event at least once and retries any non-2xx for days.
// What has to hold: a delivery that fails leaves nothing behind that makes the
// retry look already-processed; a duplicate that arrives while the first copy
// is still in flight is told to retry rather than acked; a replay after success
// is a no-op; and the subscriptions row reflects Stripe's canonical state. When
// one person has had several subscriptions, the row stays with the paid one.
//
// The last part asks for a checkout on top of the rows the webhook wrote: an
// account with a live subscription must not get a second one.
import { D1, KV } from "./d1.mjs";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import worker from "../worker/index.js";
import { createIdentityCookie } from "../worker/handlers/account-session.js";
import { getSubscription, requireTier, tierLimit } from "../worker/lib/tiers.js";

const ORIGIN = "https://defiscoring.com";
const SECRET = "whsec_test_secret";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// Signs exactly as worker/lib/stripe.js verifyWebhook checks: HMAC-SHA256 of
// "<t>.<rawBody>" keyed with the webhook secret, hex-encoded as v1.
function sign(raw, secret = SECRET, t = Math.floor(Date.now() / 1000)) {
  const mac = hmac(sha256, new TextEncoder().encode(secret), new TextEncoder().encode(`${t}.${raw}`));
  return `t=${t},v1=${Buffer.from(mac).toString("hex")}`;
}

// Stripe API stub. Each test sets `stripe.next` to decide how the next
// /v1/subscriptions/<id> GET answers: a canonical subscription object, an
// HTTP error status, or a promise the test resolves later (in flight).
// `stripe.byId` answers for one subscription instead, whatever was asked last.
// Checkout sessions are recorded with the form fields they were asked for.
const stripe = { calls: 0, next: null, byId: {}, sessions: [], portals: [] };
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  if (url === "https://api.stripe.com/v1/checkout/sessions") {
    stripe.sessions.push(Object.fromEntries(new URLSearchParams(init.body)));
    return Response.json({ id: "cs_2", url: "https://checkout.example.test/cs_2" });
  }
  if (url === "https://api.stripe.com/v1/billing_portal/sessions") {
    stripe.portals.push(Object.fromEntries(new URLSearchParams(init.body)));
    return Response.json({ url: "https://portal.example.test/ps_1" });
  }
  const m = url.match(/^https:\/\/api\.stripe\.com\/v1\/subscriptions\/([^/?]+)/);
  if (!m) throw new Error("unexpected fetch " + url);
  stripe.calls++;
  let r = stripe.byId[m[1]] || stripe.next;
  if (r && typeof r.then === "function") r = await r;
  if (typeof r === "number") {
    return new Response(JSON.stringify({ error: { message: "stub_" + r } }), { status: r });
  }
  return new Response(JSON.stringify(r), { status: 200, headers: { "content-type": "application/json" } });
};

function canonicalSub({ id = "sub_1", status = "active", price = "price_pro", userId = "u1" } = {}) {
  return {
    id, object: "subscription", customer: "cus_1", status,
    current_period_end: 1900000000, cancel_at_period_end: false,
    metadata: { user_id: userId },
    items: { data: [{ price: { id: price } }] },
  };
}
function checkoutEvent(id, userId = "u1") {
  return {
    id, type: "checkout.session.completed",
    data: { object: { id: "cs_1", customer: "cus_1", subscription: "sub_1", metadata: { user_id: userId } } },
  };
}
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const env = {
    HEALTH_DB: new D1("./migrations"),
    DEFI_CACHE: new KV(),
    SESSION_HMAC_KEY: "k",
    ALLOWED_ORIGINS: ORIGIN,
    STRIPE_SECRET_KEY: "sk_test_stub",
    STRIPE_WEBHOOK_SECRET: SECRET,
    STRIPE_PRICE_ID_PRO: "price_pro",
    STRIPE_PRICE_ID_PLUS: "price_plus",
  };
  const now = Date.now();
  await env.HEALTH_DB.prepare(
    "INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)"
  ).bind("u1", "0x" + "11".repeat(20), now, now).run();

  const deliver = async (event, sigOverride) => {
    const raw = JSON.stringify(event);
    const res = await worker.fetch(new Request(ORIGIN + "/api/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": sigOverride ?? sign(raw) },
      body: raw,
    }), env, { waitUntil() {} });
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, json };
  };
  const subRow = () => env.HEALTH_DB.prepare(
    "SELECT tier, status, updated_at FROM subscriptions WHERE user_id = 'u1'"
  ).first();
  const reset = () => env.HEALTH_DB.prepare("DELETE FROM subscriptions WHERE user_id = 'u1'").run();

  // --- signature ------------------------------------------------------------
  {
    const ev = checkoutEvent("evt_badsig");
    stripe.next = canonicalSub();
    const before = stripe.calls;
    const r = await deliver(ev, sign(JSON.stringify(ev), "whsec_wrong"));
    check("a forged signature is rejected with 400", r.status === 400 && r.json?.error === "invalid_signature", r);
    check("a forged event never reaches the Stripe API", stripe.calls === before, stripe.calls - before);
    check("a forged event writes no subscription", (await subRow()) === null, await subRow());
    const r2 = await deliver(ev, "garbage");
    check("a malformed signature header is rejected with 400", r2.status === 400, r2);
  }

  // --- failed first delivery (Stripe API down), then a successful retry -----
  {
    await reset();
    const ev = checkoutEvent("evt_fail_then_ok");
    stripe.next = 500;
    const r1 = await deliver(ev);
    check("first delivery fails when the Stripe API is down (non-2xx so Stripe retries)",
      r1.status >= 500, r1);
    check("the failed delivery wrote no subscription row", (await subRow()) === null, await subRow());

    stripe.next = canonicalSub({ status: "active", price: "price_pro" });
    const r2 = await deliver(ev);
    check("Stripe's retry is processed, not acked as a duplicate",
      r2.status === 200 && r2.json?.success === true && !r2.json?.idempotent, r2);
    const row = await subRow();
    check("the retry applied the entitlement (tier pro, status active)",
      row?.tier === "pro" && row?.status === "active", row);
  }

  // --- failed subscription write, then a successful retry -------------------
  {
    await reset();
    // Stripe answers, but the database refuses the write.
    stripe.next = canonicalSub();
    const prepare = env.HEALTH_DB.prepare;
    env.HEALTH_DB.prepare = function (sql) { if (/INSERT INTO subscriptions/.test(sql)) throw new Error("D1_ERROR: fixture"); return prepare.call(this, sql); };
    const r1 = await deliver(checkoutEvent("evt_write_fail"));
    env.HEALTH_DB.prepare = prepare;
    check("a failing subscription write returns non-2xx", r1.status >= 500 && (await subRow()) === null, r1);
    // Same event id redelivered once the write can succeed: the earlier
    // failure must not have left a done marker behind.
    stripe.next = canonicalSub();
    const r2 = await deliver(checkoutEvent("evt_write_fail"));
    check("after a failed write the same event id is processed on retry",
      r2.status === 200 && !r2.json?.idempotent, r2);
    check("the retried write landed", (await subRow())?.tier === "pro", await subRow());
  }

  // --- an account that was deleted ------------------------------------------
  // Stripe goes on reporting on a subscription after its account is gone. There
  // is nobody to give the plan to, and an error would be sent again for days.
  for (const foreignKeys of ["ON", "OFF"]) {
    env.HEALTH_DB.db.exec("PRAGMA foreign_keys = " + foreignKeys);
    const gone = { userId: "deleted-account", status: "canceled" };
    const answers = [];
    for (const [n, event] of [
      checkoutEvent("evt_gone_checkout_" + foreignKeys, "deleted-account"),
      ...["updated", "deleted"].map((kind) => ({ id: `evt_gone_${kind}_${foreignKeys}`, type: "customer.subscription." + kind, data: { object: canonicalSub(gone) } })),
      { id: "evt_gone_invoice_" + foreignKeys, type: "invoice.payment_failed", data: { object: { customer: "cus_1", subscription: "sub_1" } } },
    ].entries()) {
      stripe.next = canonicalSub({ ...gone, status: n ? "canceled" : "active" });
      const r = await deliver(event);
      const again = await deliver(event);
      answers.push([r.status, r.json?.success, again.status, again.json?.idempotent].join());
    }
    const stored = await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = 'deleted-account'").first();
    check(`a report about a deleted account is answered 200 once and stores nothing (foreign keys ${foreignKeys})`,
      answers.every((a) => a === "200,true,200,true") && stored.n === 0, { answers, stored });
  }
  env.HEALTH_DB.db.exec("PRAGMA foreign_keys = ON");
  {
    // Deleted between the check and the write.
    stripe.next = canonicalSub({ userId: "leaving" });
    await env.HEALTH_DB.prepare("INSERT INTO users (id, created_at, last_login_at) VALUES ('leaving', 1, 1)").run();
    const prepare = env.HEALTH_DB.prepare;
    env.HEALTH_DB.prepare = function (sql) { if (/INSERT INTO subscriptions/.test(sql)) this.db.exec("DELETE FROM users WHERE id = 'leaving'"); return prepare.call(this, sql); };
    const r = await deliver(checkoutEvent("evt_leaving", "leaving"));
    env.HEALTH_DB.prepare = prepare;
    check("an account deleted while its report is handled: also 200", r.status === 200 && r.json?.success, r);
  }

  // --- concurrent duplicate deliveries --------------------------------------
  {
    await reset();
    const ev = checkoutEvent("evt_concurrent");
    let release;
    stripe.next = new Promise((res) => { release = res; });
    const callsBefore = stripe.calls;
    const first = deliver(ev);          // in flight, parked on the Stripe fetch
    await tick(20);
    check("the first delivery is parked on the Stripe API", stripe.calls === callsBefore + 1, stripe.calls - callsBefore);

    const dup = await deliver(ev);
    check("a duplicate while the first is in flight is not acked as processed",
      dup.status !== 200 && !dup.json?.idempotent, dup);
    check("the in-flight duplicate asks Stripe to retry (409)", dup.status === 409, dup);
    check("the duplicate did not call the Stripe API itself", stripe.calls === callsBefore + 1, stripe.calls - callsBefore);
    check("no subscription row exists while the first is unresolved", (await subRow()) === null, await subRow());

    release(canonicalSub({ status: "active", price: "price_plus" }));
    const r1 = await first;
    check("the first delivery completes", r1.status === 200 && r1.json?.success === true, r1);
    const row = await subRow();
    check("exactly one transition: tier plus, status active", row?.tier === "plus" && row?.status === "active", row);

    const calls = stripe.calls;
    const updatedAt = row?.updated_at;
    await tick(5);
    const replay = await deliver(ev);
    check("a replay after success is acked as idempotent",
      replay.status === 200 && replay.json?.idempotent === true, replay);
    check("the replay did not refetch from Stripe", stripe.calls === calls, stripe.calls - calls);
    check("the replay did not rewrite the row", updatedAt != null && (await subRow())?.updated_at === updatedAt, await subRow());
  }

  // --- concurrent duplicate where the first copy then fails -----------------
  {
    await reset();
    const ev = checkoutEvent("evt_concurrent_fail");
    let release;
    stripe.next = new Promise((res) => { release = res; });
    const first = deliver(ev);
    await tick(20);
    const dup = await deliver(ev);
    check("the duplicate of an unresolved delivery is not acked", dup.status === 409, dup);
    release(503);
    const r1 = await first;
    check("the in-flight delivery then fails", r1.status >= 500, r1);
    stripe.next = canonicalSub();
    const r2 = await deliver(ev);
    check("Stripe's later retry applies the event", r2.status === 200 && !r2.json?.idempotent, r2);
    check("the entitlement is present after that retry", (await subRow())?.tier === "pro", await subRow());
  }

  // --- a crashed worker's claim does not block the event forever ------------
  {
    await reset();
    let seeded = true;
    try {
      // A worker claimed this event an hour ago and died before releasing it.
      await env.HEALTH_DB.prepare(
        "INSERT INTO stripe_events (event_id, state, claim_token, claimed_at) VALUES (?, 'processing', 'dead', ?)"
      ).bind("evt_stale_claim", Date.now() - 60 * 60 * 1000).run();
    } catch (e) { seeded = false; check("stale claim can be seeded in stripe_events", false, e.message); }
    if (seeded) {
      stripe.next = canonicalSub();
      const r = await deliver(checkoutEvent("evt_stale_claim"));
      check("a stale in-flight claim is taken over and the event applied",
        r.status === 200 && !r.json?.idempotent && (await subRow())?.tier === "pro", { r, row: await subRow() });
    }
    // A fresh claim held by a live worker is still respected.
    await env.HEALTH_DB.prepare(
      "INSERT INTO stripe_events (event_id, state, claim_token, claimed_at) VALUES (?, 'processing', 'live', ?)"
    ).bind("evt_fresh_claim", Date.now()).run().catch(() => {});
    const r2 = await deliver(checkoutEvent("evt_fresh_claim"));
    check("a fresh in-flight claim is not taken over", r2.status === 409, r2);
  }

  // --- subscription events apply Stripe's canonical state -------------------
  {
    await reset();
    await env.HEALTH_DB.prepare(
      `INSERT INTO subscriptions (user_id, tier, stripe_customer_id, stripe_subscription_id, status, created_at, updated_at)
       VALUES ('u1', 'free', 'cus_1', 'sub_1', 'canceled', ?, ?)`
    ).bind(Date.now(), Date.now()).run();
    // A delayed (or now-retried) "updated: active" payload that arrives after
    // the subscription was cancelled must not resurrect the entitlement.
    const stalePayload = canonicalSub({ status: "active", price: "price_pro" });
    stripe.next = canonicalSub({ status: "canceled", price: "price_pro" });
    const r = await deliver({ id: "evt_out_of_order", type: "customer.subscription.updated", data: { object: stalePayload } });
    const row = await subRow();
    check("an out-of-order subscription.updated applies the canonical (canceled) state",
      r.status === 200 && row?.status === "canceled", { r, row });
  }

  // Seeds u1 as a paying pro subscriber on cus_1 / sub_1.
  const seedActive = async () => {
    await reset();
    await env.HEALTH_DB.prepare(
      `INSERT INTO subscriptions (user_id, tier, stripe_customer_id, stripe_subscription_id, status, created_at, updated_at)
       VALUES ('u1', 'pro', 'cus_1', 'sub_1', 'active', ?, ?)`
    ).bind(Date.now(), Date.now()).run();
  };
  const invoiceFailed = (id) => ({
    id, type: "invoice.payment_failed",
    data: { object: { id: "in_1", object: "invoice", customer: "cus_1", subscription: "sub_1" } },
  });
  // Makes the next write to the subscriptions table throw, as a D1 outage would.
  const failNextSubscriptionWrite = () => {
    const db = env.HEALTH_DB;
    const orig = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (!/^\s*(UPDATE|INSERT INTO)\s+subscriptions\b/i.test(sql)) return orig(sql);
      db.prepare = orig;
      const boom = { bind: () => boom, run: async () => { throw new Error("D1_ERROR: injected write failure"); } };
      return boom;
    };
  };

  // --- invoice.payment_failed: a failed write is retried, not acked ---------
  {
    await seedActive();
    stripe.next = canonicalSub({ status: "past_due" });
    failNextSubscriptionWrite();
    const r1 = await deliver(invoiceFailed("evt_pd_write_fail"));
    check("a failed past_due write returns non-2xx so Stripe retries", r1.status >= 500, r1);
    check("the failed past_due write left the row unchanged", (await subRow())?.status === "active", await subRow());
    stripe.next = canonicalSub({ status: "past_due" });
    const r2 = await deliver(invoiceFailed("evt_pd_write_fail"));
    check("the retried payment_failed is processed, not acked as a duplicate",
      r2.status === 200 && !r2.json?.idempotent, r2);
    check("the retried payment_failed applied past_due", (await subRow())?.status === "past_due", await subRow());
  }

  // --- invoice.payment_failed arriving after the subscription recovered -----
  {
    await seedActive();
    // The payment was retried and succeeded; Stripe now has the subscription
    // active again. The late payment_failed must not demote the user.
    stripe.next = canonicalSub({ status: "active", price: "price_pro" });
    const r = await deliver(invoiceFailed("evt_pd_late"));
    const row = await subRow();
    check("a late payment_failed after recovery leaves the row active (canonical state)",
      r.status === 200 && row?.status === "active" && row?.tier === "pro", { r, row });
  }

  // --- customer.subscription.deleted ----------------------------------------
  {
    await seedActive();
    const payload = canonicalSub({ status: "canceled" });
    stripe.next = canonicalSub({ status: "canceled" });
    const r = await deliver({ id: "evt_sub_deleted", type: "customer.subscription.deleted", data: { object: payload } });
    const row = await subRow();
    check("customer.subscription.deleted marks the subscription canceled",
      r.status === 200 && row?.status === "canceled", { r, row });
  }

  // --- STRIPE_SECRET_KEY unset: payload-only fallback -----------------------
  {
    const savedKey = env.STRIPE_SECRET_KEY;
    delete env.STRIPE_SECRET_KEY;
    try {
      await seedActive();
      const calls = stripe.calls;
      stripe.next = 500; // any Stripe call would fail the delivery
      const r = await deliver({
        id: "evt_nokey_sub", type: "customer.subscription.updated",
        data: { object: canonicalSub({ status: "active", price: "price_plus" }) },
      });
      check("without STRIPE_SECRET_KEY subscription.updated applies the payload",
        r.status === 200 && (await subRow())?.tier === "plus", { r, row: await subRow() });
      check("without STRIPE_SECRET_KEY subscription.updated makes no Stripe call", stripe.calls === calls, stripe.calls - calls);

      const other = invoiceFailed("evt_nokey_other");
      other.data.object.subscription = "sub_older";
      await deliver(other);
      check("without STRIPE_SECRET_KEY payment_failed about another subscription leaves the row alone", (await subRow())?.status === "active", await subRow());

      const r2 = await deliver(invoiceFailed("evt_nokey_pd"));
      check("without STRIPE_SECRET_KEY payment_failed marks the row past_due from the invoice",
        r2.status === 200 && (await subRow())?.status === "past_due", { r2, row: await subRow() });
      check("without STRIPE_SECRET_KEY payment_failed makes no Stripe call", stripe.calls === calls, stripe.calls - calls);
    } finally {
      env.STRIPE_SECRET_KEY = savedKey;
    }
  }

  // --- the daily cleanup prunes the event ledger -----------------------------
  {
    const DAY = 24 * 60 * 60 * 1000;
    const t = Date.now();
    const ins = (id, state, claimedAt, completedAt) => env.HEALTH_DB.prepare(
      "INSERT INTO stripe_events (event_id, state, claim_token, claimed_at, completed_at) VALUES (?, ?, 'x', ?, ?)"
    ).bind(id, state, claimedAt, completedAt).run();
    await ins("evt_prune_old_done", "done", t - 120 * DAY, t - 120 * DAY);
    await ins("evt_prune_recent_done", "done", t - 10 * DAY, t - 10 * DAY);
    await ins("evt_prune_old_processing", "processing", t - 120 * DAY, null);
    const pending = [];
    await worker.scheduled({ cron: "17 3 * * *" }, env, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    const has = async (id) => !!(await env.HEALTH_DB.prepare(
      "SELECT 1 AS x FROM stripe_events WHERE event_id = ?"
    ).bind(id).first());
    check("the daily cleanup prunes 'done' ledger rows older than 90 days", !(await has("evt_prune_old_done")));
    check("the daily cleanup keeps recent 'done' ledger rows", await has("evt_prune_recent_done"));
    check("the daily cleanup leaves 'processing' claims alone", await has("evt_prune_old_processing"));
  }

  // --- entitlement edges (#83): what the webhook wrote, as tiers.js reads it --
  // Each case delivers a real webhook (canonical state from the Stripe stub),
  // then asks the entitlement module the question a paid route asks.
  {
    const DAY_S = 86_400;
    const nowS = Math.floor(Date.now() / 1000);
    const sub = (o) => ({ ...canonicalSub(o), ...(o.periodEnd != null ? { current_period_end: o.periodEnd } : {}), cancel_at_period_end: !!o.cancelAtEnd });
    const apply = async (id, o) => {
      stripe.next = sub(o);
      return deliver({ id, type: "customer.subscription.updated", data: { object: sub(o) } });
    };
    const gate = async (minTier) => {
      const r = await requireTier("u1", minTier, env);
      return r instanceof Response ? { status: r.status, body: await r.json() } : { status: 200, tier: r.tier };
    };

    await reset();
    let r = await apply("evt_ent_cancel_end", { status: "active", price: "price_pro", periodEnd: nowS + 10 * DAY_S, cancelAtEnd: true });
    let ent = await getSubscription(env, "u1");
    let g = await gate("pro");
    check("entitlement: cancel_at_period_end with the period still running keeps Pro (a Pro route is allowed)",
      r.status === 200 && ent.tier === "pro" && ent.cancel_at_period_end === 1 && g.status === 200, { r, ent, g });
    check("entitlement: …and keeps Pro's limits (alerts.rules 10, history 30 days)",
      tierLimit(ent.tier, "alerts.rules") === 10 && tierLimit(ent.tier, "history.days") === 30);

    // Missed deleted webhook: the row still says active + cancel_at_period_end, but the period is over.
    r = await apply("evt_ent_cancel_end_passed", { status: "active", price: "price_pro", periodEnd: nowS - 60, cancelAtEnd: true });
    ent = await getSubscription(env, "u1");
    g = await gate("pro");
    check("entitlement: active + cancel_at_period_end after the period end is free even without a deleted event (402)",
      r.status === 200 && ent.tier === "free" && ent.status === "active" && g.status === 402 && g.body.current_tier === "free", { r, ent, g });

    stripe.next = sub({ status: "canceled", price: "price_pro", periodEnd: nowS - 60, cancelAtEnd: true });
    r = await deliver({ id: "evt_ent_cancel_deleted", type: "customer.subscription.deleted",
      data: { object: sub({ status: "canceled", price: "price_pro", periodEnd: nowS - 60, cancelAtEnd: true }) } });
    ent = await getSubscription(env, "u1");
    g = await gate("pro");
    check("entitlement: at period end Stripe's deleted event drops it to free (402 upgrade_required, current_tier free)",
      r.status === 200 && ent.tier === "free" && g.status === 402 && g.body.error === "upgrade_required" && g.body.current_tier === "free", { r, ent, g });

    await reset();
    r = await apply("evt_ent_pastdue_inside", { status: "past_due", price: "price_pro", periodEnd: nowS + 3 * DAY_S });
    ent = await getSubscription(env, "u1");
    g = await gate("pro");
    check("entitlement: past_due inside the paid period keeps Pro (dunning grace; current_period_end stored in ms)",
      r.status === 200 && ent.tier === "pro" && ent.status === "past_due" && ent.current_period_end > Date.now() && g.status === 200, { ent, g });
    r = await apply("evt_ent_pastdue_after", { status: "past_due", price: "price_pro", periodEnd: nowS - DAY_S });
    ent = await getSubscription(env, "u1");
    g = await gate("pro");
    check("entitlement: past_due after the period end is free (402)",
      r.status === 200 && ent.tier === "free" && ent.status === "past_due" && g.status === 402, { ent, g });

    await reset();
    stripe.next = sub({ status: "active", price: "price_pro", periodEnd: nowS + 30 * DAY_S });
    r = await deliver(checkoutEvent("evt_ent_checkout"));
    const proGate = await gate("pro"), plusBefore = await gate("plus");
    r = await apply("evt_ent_upgrade", { status: "active", price: "price_plus", periodEnd: nowS + 30 * DAY_S });
    const plusAfter = await gate("plus");
    ent = await getSubscription(env, "u1");
    check("entitlement: checkout to Pro unlocks Pro routes but not Plus ones",
      proGate.status === 200 && plusBefore.status === 402 && plusBefore.body.current_tier === "pro" && plusBefore.body.required_tier === "plus", { proGate, plusBefore });
    check("entitlement: an upgrade to Plus takes effect on the next request (Plus limits)",
      r.status === 200 && plusAfter.status === 200 && ent.tier === "plus" && tierLimit(ent.tier, "alerts.rules") === 100, { r, plusAfter, ent });
    r = await apply("evt_ent_downgrade", { status: "active", price: "price_pro", periodEnd: nowS + 30 * DAY_S });
    g = await gate("plus");
    check("entitlement: a downgrade back to Pro removes Plus on the next request",
      r.status === 200 && g.status === 402 && g.body.current_tier === "pro", g);
  }

  // --- checkout on top of what the webhook recorded --------------------------
  {
    const aenv = { ...env, ACCOUNT_API_ORIGIN: ORIGIN, ACCOUNT_APP_ORIGIN: ORIGIN };
    const cookie = (await createIdentityCookie(aenv, new Request(ORIGIN), "google", "billing-checkout-guard")).split(";")[0];
    const call = async (path, body) => {
      const r = await worker.fetch(new Request(ORIGIN + path, {
        method: body ? "POST" : "GET", headers: { origin: ORIGIN, cookie, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }), aenv);
      return { status: r.status, json: await r.json() };
    };
    const id = (await call("/api/auth/me")).json.user.id;
    const nowS = Math.floor(Date.now() / 1000), DAY_S = 86400;
    // Stripe's status, as its webhook records it, then a request for a checkout.
    const checkoutAfter = async (event, o, tier = "plus") => {
      const s = { ...canonicalSub({ userId: id, ...o }), current_period_end: nowS + (o.days ?? 20) * DAY_S, cancel_at_period_end: !!o.cancelAtEnd };
      stripe.next = s;
      const hook = await deliver({ id: "evt_guard_" + event, type: "customer.subscription.updated", data: { object: s } });
      if (hook.status !== 200) throw new Error("webhook not applied: " + JSON.stringify(hook));
      const before = stripe.sessions.length;
      const r = await call("/api/billing/checkout", { tier });
      return { ...r, asked: stripe.sessions.length - before };
    };
    const refused = (r) => r.status === 409 && r.json.success === false && r.json.error === "already_subscribed" && r.asked === 0;
    const opened = (r) => r.status === 200 && r.json.url === "https://checkout.example.test/cs_2" && r.asked === 1;

    let r = await call("/api/billing/checkout", { tier: "pro" });
    check("checkout: a new account on the Free plan can start one", r.status === 200 && r.json.success && stripe.sessions.length === 1 &&
      stripe.sessions[0]["metadata[user_id]"] === id && !stripe.sessions[0].customer, { r, sessions: stripe.sessions });

    for (const status of ["active", "trialing", "past_due", "unpaid", "paused"]) {
      r = await checkoutAfter(status, { status, price: "price_pro" });
      check(`checkout: refused with 409 while Stripe says ${status}, and Stripe is not asked for a session`, refused(r), r);
    }
    check("checkout: the refusal says in words that nothing was charged and where to change the plan",
      /nothing was charged/.test(r.json.message) && /billing portal/.test(r.json.message) && r.json.portal_endpoint === "/api/billing/portal", r.json);
    r = await checkoutAfter("same_plan", { status: "active", price: "price_pro" }, "pro");
    check("checkout: refused for the plan the account already has", refused(r), r);
    r = await checkoutAfter("unknown_price", { status: "active", price: "price_not_ours" });
    check("checkout: refused for a live subscription to a price we no longer list", refused(r), r);
    r = await checkoutAfter("ending", { status: "active", price: "price_pro", cancelAtEnd: true });
    check("checkout: refused while a cancelled plan still runs", refused(r), r);

    r = await checkoutAfter("ended_unreported", { status: "active", price: "price_pro", cancelAtEnd: true, days: -1 });
    check("checkout: allowed once a cancelled plan has run out, even without the deleted event", opened(r), r);
    for (const status of ["canceled", "incomplete", "incomplete_expired"]) {
      r = await checkoutAfter(status, { status, price: "price_pro" });
      check(`checkout: allowed again when Stripe says ${status}, for the same Stripe customer`, opened(r) && stripe.sessions.at(-1).customer === "cus_1", { r, session: stripe.sessions.at(-1) });
    }
    // The portal leads back to a page of this site that the caller names by a
    // word. An address in the request is never used.
    const backTo = [];
    for (const body of [{ return_to: "settings" }, { return_to: "pricing" }, {}, { return_to: "https://external.example/" }, { return_to: "constructor" }, { return_to: ["pricing"] }, { return_url: "https://external.example/" }]) {
      r = await call("/api/billing/portal", body);
      backTo.push(r.json.url === "https://portal.example.test/ps_1" ? stripe.portals.at(-1).return_url : r);
    }
    check("the billing portal returns to Settings or Pricing when asked by name, and otherwise to the dashboard",
      JSON.stringify(backTo) === JSON.stringify(["/dashboard/settings/", "/pricing/", ...Array(5).fill("/dashboard/")].map((p) => ORIGIN + p)), backTo);

    await aenv.HEALTH_DB.prepare("UPDATE subscriptions SET tier = 'pro', status = 'active', stripe_customer_id = NULL, stripe_subscription_id = NULL, metadata = ? WHERE user_id = ?")
      .bind(JSON.stringify({ manual_override: true }), id).run();
    const before = stripe.sessions.length;
    r = await call("/api/billing/checkout", { tier: "plus" });
    check("checkout: allowed for a plan set by hand, which has no Stripe subscription", r.status === 200 && stripe.sessions.length === before + 1, r);
    await aenv.HEALTH_DB.prepare("UPDATE subscriptions SET status = 'incomplete', stripe_subscription_id = 'sub_1', metadata = 'not json' WHERE user_id = ?").bind(id).run();
    r = await call("/api/billing/checkout", { tier: "plus" });
    check("checkout: unreadable metadata does not break the request", r.status === 200 && stripe.sessions.length === before + 2, r);

    // The guard reads D1. If it cannot, no session may be created on a guess.
    const noRead = { ...aenv, HEALTH_DB: { prepare: (sql) => {
      if (/stripe_subscription_id/.test(sql)) throw new Error("D1_ERROR: unavailable");
      return aenv.HEALTH_DB.prepare(sql);
    } } };
    const err = console.error; console.error = () => {};
    const res = await worker.fetch(new Request(ORIGIN + "/api/billing/checkout", {
      method: "POST", headers: { origin: ORIGIN, cookie, "content-type": "application/json" }, body: JSON.stringify({ tier: "plus" }),
    }), noRead);
    console.error = err;
    check("checkout: an unreadable subscription row fails instead of starting a checkout", res.status === 500 && stripe.sessions.length === before + 2, res.status);

    // --- several subscriptions of one person, reported in any order ----------
    // The older one is Pro and the one paid for now is Plus, so that a mix-up
    // shows in the plan as well. Stripe answers with what is true at the time.
    let n = 0;
    const own = (sid, tier, status, o = {}) => (stripe.byId[sid] = { ...canonicalSub({ id: sid, status, price: "price_" + tier, userId: id }), customer: "cus_2", metadata: { user_id: id, tier }, current_period_end: nowS + 20 * DAY_S, ...o });
    const report = async (type, sid) => {
      const object = type === "payment_failed" ? { id: "in_2", customer: "cus_2", subscription: sid } : stripe.byId[sid];
      const res = await deliver({ id: `evt_order_${++n}`, type: type === "payment_failed" ? "invoice.payment_failed" : "customer.subscription." + type, data: { object } });
      if (res.status !== 200) throw new Error("webhook not applied: " + JSON.stringify(res));
    };
    const held = async () => { const x = await env.HEALTH_DB.prepare("SELECT tier, status, stripe_subscription_id AS sub FROM subscriptions WHERE user_id = ?").bind(id).first(); return x ? `${x.tier}/${x.status} ${x.sub}` : "none"; };
    const forget = () => env.HEALTH_DB.prepare("DELETE FROM subscriptions WHERE user_id = ?").bind(id).run();
    const orders = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));
    const over = { cancel_at_period_end: true, current_period_end: nowS - 60 };
    const PAID = "plus/active sub_new", paid = ["created", "plus", "active"];
    const stories = {
      "a first try that was never paid and expired": [["created", "pro", "incomplete"], paid, ["updated", "pro", "incomplete_expired"]],
      "a failed payment of the first try": [["created", "pro", "incomplete"], paid, ["payment_failed", "pro", "incomplete"]],
      "an older plan that was cancelled and ended": [["updated", "pro", "active", over], paid, ["deleted", "pro", "canceled", over]],
      "an older plan that is overdue and then ends": [["updated", "pro", "past_due"], paid, ["payment_failed", "pro", "past_due"], ["deleted", "pro", "canceled"]],
      "an older plan that stays unpaid or is paused": [["updated", "pro", "unpaid"], paid, ["payment_failed", "pro", "unpaid"], ["updated", "pro", "paused"]],
    };
    for (const [story, steps] of Object.entries(stories)) {
      const sidOf = (step) => (step === paid ? "sub_new" : "sub_old"), wrong = [];
      await forget();
      let seen = false;
      for (const step of steps) { // as it happens
        own(sidOf(step), step[1], step[2], step[3]);
        await report(step[0], sidOf(step));
        seen ||= step === paid;
        if (seen && await held() !== PAID) wrong.push(["as it happened, after " + step.slice(0, 3).join(" "), await held()]);
      }
      const again = await call("/api/billing/checkout", { tier: "plus" });
      if (again.status !== 409) wrong.push(["another checkout", again.status]);
      for (const order of orders(steps)) { // late, all of them, in every order
        await forget();
        seen = false;
        for (const step of order) {
          await report(step[0], sidOf(step));
          seen ||= step === paid;
          if (seen && await held() !== PAID) wrong.push([order.map((x) => x[0] + " " + x[2]).join(", ") + ": after " + step[0], await held()]);
        }
      }
      check(`several subscriptions: ${story} never replaces the paid one, in any order`, wrong.length === 0, wrong.slice(0, 3));
    }

    // Both reports read the row before either has written it.
    own("sub_old", "pro", "incomplete_expired"); own("sub_new", "plus", "active");
    const together = [];
    for (const [slow, quick] of [["sub_old", "sub_new"], ["sub_new", "sub_old"]]) {
      await forget();
      const prepare = env.HEALTH_DB.prepare;
      env.HEALTH_DB.prepare = (sql) => {
        const statement = prepare.call(env.HEALTH_DB, sql);
        if (!/^\s*INSERT INTO subscriptions\b/.test(sql)) return statement;
        env.HEALTH_DB.prepare = prepare;
        return { bind: (...values) => ({ run: async () => { await report("updated", quick); return statement.bind(...values).run(); } }) };
      };
      await report("updated", slow);
      together.push(await held());
    }
    check("several subscriptions: nor when both reports are handled at the same moment, whichever is written first", together.every((x) => x === PAID), together);

    own("sub_old", "pro", "active"); await report("updated", "sub_old");
    check("several subscriptions: one that is paid does take the row", await held() === "pro/active sub_old", await held());
    own("sub_old", "pro", "canceled"); await report("deleted", "sub_old");
    own("sub_new", "plus", "incomplete"); await report("created", "sub_new");
    check("several subscriptions: a row whose plan has ended is free for the next one", await held() === "plus/incomplete sub_new", await held());

    // --- two reports about one subscription, handled at the same moment -------
    // The first asks Stripe while the plan is still active; Stripe's answer is
    // on its way when the person cancels, and the report of that is handled
    // first. What the first one was told is then out of date.
    {
      await reset();
      const report = (id, type) => ({ id, type, data: { object: canonicalSub() } });
      stripe.byId = {}; stripe.next = canonicalSub();
      await deliver(report("evt_same_0", "customer.subscription.created"));
      let answer; stripe.next = new Promise((r) => { answer = r; });
      const asked = stripe.calls, slow = deliver(report("evt_same_1", "customer.subscription.updated"));
      while (stripe.calls === asked) await tick(1);
      stripe.next = canonicalSub({ status: "canceled" });
      const fast = await deliver(report("evt_same_2", "customer.subscription.deleted"));
      answer(canonicalSub());
      const late = await slow, row = await subRow();
      check("an answer from Stripe that is older than the stored one does not bring a cancelled plan back",
        fast.status === 200 && late.status === 200 && row.status === "canceled", { fast, late, row });
    }

    // The same, with all three writes in one millisecond: the time of a write
    // is what tells the first answer that the row is no longer the one it read.
    {
      await reset();
      const report = (id) => ({ id, type: "customer.subscription.updated", data: { object: canonicalSub() } });
      stripe.byId = {}; stripe.next = canonicalSub();
      const clock = Date.now, frozen = clock();
      Date.now = () => frozen;
      try {
        await deliver(report("evt_tie_0"));
        let answer; stripe.next = new Promise((r) => { answer = r; });
        const asked = stripe.calls, slow = deliver(report("evt_tie_1"));
        while (stripe.calls === asked) await tick(1);
        stripe.next = canonicalSub({ price: "price_plus" });
        await deliver(report("evt_tie_2"));
        answer(canonicalSub());
        await slow;
      } finally { Date.now = clock; }
      const row = await subRow();
      check("two reports in the same millisecond: the older answer does not replace the newer plan", row.tier === "plus", row);
    }

    // The billing portal opens for the customer of the subscription that is stored.
    {
      await reset();
      stripe.next = { ...canonicalSub(), customer: "cus_of_subscription" };
      await deliver(checkoutEvent("evt_customer"));
      const row = await env.HEALTH_DB.prepare("SELECT stripe_customer_id FROM subscriptions WHERE user_id = 'u1'").first();
      check("the stored customer is the subscription's own, not the one named in the report", row?.stripe_customer_id === "cus_of_subscription", row);
    }

    // --- the owner sets a new price for a plan --------------------------------
    // Subscriptions keep the price they started with, and so their plan.
    const renewedAt = async (tier, price, setup) => {
      const names = { pro: "STRIPE_PRICE_ID_PRO", plus: "STRIPE_PRICE_ID_PLUS" }, was = env[names[tier]];
      await forget();
      await setup();
      env[names[tier]] = price;
      await report("updated", "sub_new");
      env[names[tier]] = was;
      return held();
    };
    const wantPro = await renewedAt("pro", "price_pro_2", async () => { own("sub_new", "pro", "active"); await report("created", "sub_new"); });
    check("a new price for Pro: a customer at the old one stays on Pro", wantPro === "pro/active sub_new", wantPro);
    // Changed in the billing portal: the note from the checkout still says Pro.
    const moved = { items: { data: [{ price: { id: "price_plus" } }] } };
    let upgraded;
    const wantPlus = await renewedAt("plus", "price_plus_2", async () => {
      own("sub_new", "pro", "active"); await report("created", "sub_new");
      own("sub_new", "pro", "active", moved); await report("updated", "sub_new");
      upgraded = await held();
    });
    check("an upgrade in the same subscription counts, although its first note says Pro", upgraded === PAID, upgraded);
    check("a new price for Plus: somebody who moved up from Pro stays on Plus", wantPlus === PAID, wantPlus);
    const unseen = await renewedAt("plus", "price_plus_2", async () => { own("sub_new", "plus", "active"); });
    check("a new price: a subscription we have no row for is what its checkout says", unseen === PAID, unseen);
    stripe.byId = {};
  }

  // --- the ledger is unavailable: 503, nothing applied -----------------------
  {
    await reset();
    await env.HEALTH_DB.exec("DROP TABLE stripe_events");
    const calls = stripe.calls;
    stripe.next = canonicalSub();
    const r = await deliver(checkoutEvent("evt_no_ledger"));
    check("without the event ledger the webhook answers 503 webhook_dedupe_unavailable",
      r.status === 503 && r.json?.error === "webhook_dedupe_unavailable", r);
    check("without the event ledger the event is not processed", stripe.calls === calls && (await subRow()) === null,
      { calls: stripe.calls - calls, row: await subRow() });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
