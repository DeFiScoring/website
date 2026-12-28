// Alerts honesty: webhook delivery (signed, SSRF-guarded, audited) and refusal
// of rule kinds whose evaluators have no real inputs yet.
//
// Same D1-shim pattern as the other suites: the real worker, the real
// migrations, the real cron scanner — only outbound HTTP is stubbed, so the
// webhook assertions are made against the bytes we would actually have sent.
import { createHmac } from "node:crypto";
import { D1, KV } from "./d1.mjs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { eip191Digest } from "../worker/lib/auth.js";
import { validateWebhookUrl, signPayload } from "../worker/lib/webhook.js";
import { scanAlertRules } from "../worker/handlers/cron.js";
import worker from "../worker/index.js";
import { MAIL_SETTINGS, mailFetch } from "./lib/mailbox.mjs";
import { evaluateRule, formatAlertTelegram } from "../worker/lib/alerts.js";

const ORIGIN = "https://defiscoring.com";
const HOOK = "https://hooks.example.com/defiscoring";

// A new channel is sent a code (test/alert-channels.mjs). Sections that look at
// outgoing requests replace this fetch with one of their own.
const inbox = [], hookPosts = [];
globalThis.fetch = mailFetch(inbox, async (url, init) => {
  if (String(url) !== HOOK) throw new Error("no network in this test: " + url);
  hookPosts.push({ headers: init.headers, json: JSON.parse(init.body) });
  return new Response("ok");
});

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

/* ---------- SIWE helpers (mirrors test/flow2.mjs) ---------- */

function keyFor(n) { return new Uint8Array(32).fill(n); }
function addrFor(n) {
  const pub = secp256k1.getPublicKey(keyFor(n), false);
  return "0x" + Buffer.from(keccak_256(pub.slice(1))).toString("hex").slice(-40);
}
function personalSign(msg, n) {
  const sig = secp256k1.sign(eip191Digest(msg), keyFor(n));
  return "0x" + Buffer.from(sig.toCompactRawBytes()).toString("hex") +
    (27 + sig.recovery).toString(16).padStart(2, "0");
}
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
function siwe({ address, nonce }) {
  return [
    "defiscoring.com wants you to sign in with your Ethereum account:",
    address, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/",
    "Version: 1", "Chain ID: 1",
    "Nonce: " + nonce,
    "Issued At: " + iso(Date.now()),
  ].join("\n");
}

function makeEnv() {
  return {
    HEALTH_DB: new D1("./migrations"),
    DEFI_CACHE: new KV(),
    SESSION_HMAC_KEY: "test-hmac-key",
    ALLOWED_ORIGINS: ORIGIN,
    ...MAIL_SETTINGS,
  };
}

function makeCall(env) {
  let cookie = null;
  return async function call(method, path, body) {
    const h = { origin: ORIGIN };
    if (body) h["content-type"] = "application/json";
    if (cookie) h.cookie = cookie;
    const res = await worker.fetch(
      new Request(ORIGIN + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }),
      env, { waitUntil() {} },
    );
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { __raw: text.slice(0, 160) }; }
    return { status: res.status, json };
  };
}

async function signIn(env, call, n) {
  const addr = addrFor(n);
  const nonce = await call("GET", "/api/auth/nonce?address=" + addr);
  const msg = siwe({ address: nonce.json.address_checksum, nonce: nonce.json.nonce });
  await call("POST", "/api/auth/verify", { message: msg, signature: personalSign(msg, n) });
  return addr;
}

const setTier = (env, addr, tier) => env.HEALTH_DB.prepare(
  "UPDATE subscriptions SET tier=? WHERE user_id=(SELECT id FROM users WHERE primary_wallet=?)"
).bind(tier, addr).run();
// What the Alerts page shows as the last value of a rule.
const reading = async (env, id) => JSON.parse((await env.HEALTH_DB.prepare("SELECT last_value FROM alert_rules WHERE id = ?").bind(id).first()).last_value);

(async () => {
  // =========================================================================
  // 1. SSRF guard — pure-function coverage of the URL allowlist
  // =========================================================================
  const rejected = {
    "http scheme":        "http://hooks.example.com/x",
    "loopback literal":   "https://127.0.0.1/x",
    "RFC1918 literal":    "https://192.168.1.10/x",
    "link-local metadata": "https://169.254.169.254/latest/meta-data/",
    "IPv6 loopback":      "https://[::1]/x",
    "integer-form IP":    "https://2130706433/x",
    "embedded creds":     "https://user:pass@hooks.example.com/x",
    "non-443 port":       "https://hooks.example.com:8080/x",
    "single-label host":  "https://localhost/x",
    "reserved suffix":    "https://printer.local/x",
    "cloud .internal":    "https://metadata.google.internal/x",
    "single label, with a dot at the end": "https://localhost./x",
    "reserved suffix, with a dot at the end": "https://printer.local./x",
    "not a url":          "notaurl",
  };
  for (const [label, url] of Object.entries(rejected)) {
    const r = validateWebhookUrl(url);
    check(`webhook URL rejected: ${label}`, r.ok === false, { url, r });
  }
  check("webhook URL accepted: plain https", validateWebhookUrl(HOOK).ok === true, validateWebhookUrl(HOOK));
  check("webhook URL accepted: explicit :443",
    validateWebhookUrl("https://hooks.example.com:443/x").ok === true, null);
  check("webhook URL: spellings that ask for the same thing are stored as one",
    ["https://hooks.example.com/x#1", "https://hooks.example.com./x", "https://HOOKS.example.com/x?", "https://hooks.example.com/x?#"].every((u) => validateWebhookUrl(u).url === "https://hooks.example.com/x"),
    validateWebhookUrl("https://hooks.example.com./x?#1"));
  check("private-IP rejection is distinguishable from generic IP rejection",
    validateWebhookUrl("https://10.0.0.1/x").error === "private_ip_not_allowed",
    validateWebhookUrl("https://10.0.0.1/x"));

  // =========================================================================
  // 2. price and approval_change now have live evaluator inputs, so creation
  //    accepts them — but a price rule whose params the evaluator can't read
  //    would be the same silent limbo the old refusal prevented, so those
  //    are validated instead.
  // =========================================================================
  const env = makeEnv();
  const call = makeCall(env);
  const wallet = await signIn(env, call, 21);
  await setTier(env, wallet, "pro");
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

  const badPrice = await call("POST", "/api/alerts/rules", {
    wallet_address: wallet, kind: "price", params: {}, channels: ["email"],
  });
  check("price rule without params refused as invalid_price_params",
    badPrice.status === 400 && badPrice.json.error === "invalid_price_params", badPrice.json);
  check("price refusal names the params the evaluator reads",
    /params\.token/.test(badPrice.json.message || ""), badPrice.json.message);

  const badChain = await call("POST", "/api/alerts/rules", {
    wallet_address: wallet, kind: "price",
    params: { token: USDC, threshold: 1.1, chain: "notachain" }, channels: ["email"],
  });
  check("price rule on an unsupported chain refused",
    badChain.status === 400 && badChain.json.error === "invalid_price_params", badChain.json);

  // Created inactive so the delivery sections below stay single-rule.
  const goodPrice = await call("POST", "/api/alerts/rules", {
    wallet_address: wallet, kind: "price",
    params: { token: USDC, threshold: 1.1 }, channels: ["email"], is_active: false,
  });
  check("price rule with valid params is accepted", goodPrice.json.success === true, goodPrice.json);

  const goodAppr = await call("POST", "/api/alerts/rules", {
    wallet_address: wallet, kind: "approval_change", params: {}, channels: ["email"], is_active: false,
  });
  check("approval_change rule is accepted", goodAppr.json.success === true, goodAppr.json);

  // A limit that is no number, or not above 0, never fires or fires on every
  // change, so the person would wait for an alert that cannot come. One that is
  // left out gets the default.
  const limits = [];
  for (const [kind, params, status] of [
    ["health_factor", { threshold: 0 }, 400], ["health_factor", { threshold: null }, 400], ["liquidation_risk", { threshold: "-1" }, 400],
    ["score_change", { delta: -30 }, 400], ["score_change", { drop: "abc" }, 400],
    ["health_factor", { threshold: 1.3 }, 200], ["score_change", { delta: "30" }, 200], ["liquidation_risk", {}, 200],
  ]) {
    const r = await call("POST", "/api/alerts/rules", { wallet_address: wallet, kind, params, channels: ["email"], is_active: false });
    limits.push([kind, params, r.status, r.json.error, r.status === status && (status === 200 || r.json.error === "invalid_params")]);
  }
  check("the limit of a rule is a number above 0, or left out", limits.every((l) => l[4]), limits.filter((l) => !l[4]));

  const bogus = await call("POST", "/api/alerts/rules", {
    wallet_address: wallet, kind: "nonsense", params: {}, channels: ["email"],
  });
  check("an unknown kind is still invalid_kind",
    bogus.status === 400 && bogus.json.error === "invalid_kind", bogus.json);

  // #227: no form option may offer a kind that cannot fire. The scan loop has no
  // protocol-event feed, so the kind is refused at creation and absent from the form.
  const pev = await call("POST", "/api/alerts/rules", {
    wallet_address: wallet, kind: "protocol_event", params: { protocol: "aave-v3" }, channels: ["email"],
  });
  check("protocol_event is refused at creation while the scan has no protocol-event feed",
    pev.status === 400 && pev.json.error === "kind_not_yet_supported" && !pev.json.supported_kinds.includes("protocol_event"), pev.json);
  {
    const fs = await import("node:fs");
    const cron = fs.readFileSync(new URL("../worker/handlers/cron.js", import.meta.url), "utf8");
    const form = fs.readFileSync(new URL("../dashboard/alerts.html", import.meta.url), "utf8");
    const fed = !/protocol_events:\s*\[\]/.test(cron) || /protocolEventsForAlerts\s*\(/.test(cron);
    check("the alerts form offers protocol_event only once the scan feeds it", fed || !/<option value="protocol_event"/.test(form));
    const shown = (html) => html.split("<!--").map((part, i) => (i ? part.split("-->").slice(1).join("-->") : part)).join("");
    const promised = ["api.md", "pricing/index.html", "dashboard/alerts.html", "assets/js/onboarding-rule.js"]
      .filter((f) => /protocol[- ]events?\b/i.test(shown(fs.readFileSync(new URL("../" + f, import.meta.url), "utf8"))));
    check("and no page or document for readers promises it before that", fed || !promised.length, promised);
  }

  const ok = await call("POST", "/api/alerts/rules", {
    wallet_address: wallet, kind: "health_factor",
    params: { threshold: 1.5, direction: "below" }, channels: ["email"],
  });
  check("a supported kind still creates normally", ok.json.success === true, ok.json);

  // =========================================================================
  // 3. Webhook channels: tier-gated, URL-validated, secret shown once
  // =========================================================================
  const proAttempt = await call("POST", "/api/alerts/channels", { kind: "webhook", destination: HOOK });
  check("webhook channel needs Plus (Pro gets 402)",
    proAttempt.status === 402 && proAttempt.json.required_tier === "plus", proAttempt.json);

  // The Alerts page says these answers in words: a full plan, a channel that
  // is not confirmed, and a row that another tab has removed already.
  const pair = [];
  for (const n of [1, 2]) pair.push((await call("POST", "/api/alerts/channels", { kind: "email", destination: `ops${n}@example.test` })).json.id);
  const third = await call("POST", "/api/alerts/channels", { kind: "email", destination: "ops3@example.test" });
  check("a third channel on Pro is refused with the plan, its limit and the count",
    third.status === 402 && third.json.error === "channel_limit_reached" && third.json.current_tier === "pro" && third.json.limit === 2 && third.json.current === 2, third.json);
  const fresh = (await call("GET", "/api/alerts/channels")).json.channels;
  check("a new channel is not confirmed, and each was sent one code", fresh.length === 2 && fresh.every((c) => c.is_verified === 0) && inbox.length === 2, fresh);
  for (const id of pair) await call("DELETE", "/api/alerts/channels/" + id);
  const gone = [await call("DELETE", "/api/alerts/channels/" + pair[0]), await call("DELETE", "/api/alerts/rules/none"), await call("PUT", "/api/alerts/rules/none", { is_active: true })];
  check("a channel or rule that is gone already is named as such",
    gone.map((r) => r.status + " " + r.json.error).join() === "404 channel_not_found,404 rule_not_found,404 rule_not_found", gone.map((r) => r.json));

  await setTier(env, wallet, "plus");

  const badUrl = await call("POST", "/api/alerts/channels", {
    kind: "webhook", destination: "http://169.254.169.254/",
  });
  check("webhook channel rejects an SSRF-shaped URL at creation",
    badUrl.status === 400 && badUrl.json.error === "invalid_webhook_url", badUrl.json);

  const created = await call("POST", "/api/alerts/channels", { kind: "webhook", destination: HOOK, label: "ops" });
  check("Plus can create a webhook channel", created.json.success === true, created.json);
  const secret = created.json.secret;
  check("creation returns a signing secret", typeof secret === "string" && secret.startsWith("whsec_"), created.json);
  check("creation says the secret is shown once", /only once/i.test(created.json.secret_notice || ""),
    created.json.secret_notice);

  const list = await call("GET", "/api/alerts/channels");
  const listed = (list.json.channels || []).find((c) => c.id === created.json.id);
  check("channel list never echoes the secret back",
    !!listed && !("secret" in listed) && !JSON.stringify(list.json).includes(secret), listed);

  check("creation sends the endpoint a test event of its own type, signed with that secret",
    hookPosts.length === 1 && hookPosts[0].headers["x-defiscoring-event"] === "channel.confirmation" && /^\d{8}$/.test(hookPosts[0].json.code)
      && !JSON.stringify(created.json).includes(hookPosts[0].json.code), hookPosts);
  const ver = await call("POST", `/api/alerts/channels/${created.json.id}/verify`, { code: hookPosts[0].json.code });
  check("the code from that event confirms the webhook channel", ver.status === 200 && ver.json.success === true && ver.json.confirmed === true, ver.json);

  // =========================================================================
  // 4. End-to-end: the cron scanner actually POSTs, signs, and audits
  // =========================================================================
  const rule = await call("POST", "/api/alerts/rules", {
    wallet_address: wallet, kind: "health_factor",
    params: { threshold: 1.5, direction: "below" },
    channels: ["webhook"], cooldown_secs: 60,
  });
  check("webhook-delivered rule creates", rule.json.success === true, rule.json);

  // Give the scanner something to fire on: a persisted score whose snapshot
  // carries a health factor under the rule's threshold.
  await env.HEALTH_DB.prepare(
    "INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)"
  ).bind(wallet.toLowerCase(), 690, JSON.stringify({ health_factor: 1.05 }), Date.now()).run();

  const posts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    posts.push({
      url: String(input?.url || input),
      method: init?.method,
      redirect: init?.redirect,
      headers: init?.headers || {},
      body: init?.body,
    });
    return new Response("ok", { status: 200 });
  };

  const scan = await scanAlertRules(env, { waitUntil() {} });
  globalThis.fetch = realFetch;

  check("scan fired the rule", scan.ok && scan.fired >= 1, scan);
  check("exactly one webhook POST went out", posts.length === 1, posts.map((p) => p.url));

  const post = posts[0] || {};
  check("POSTed to the stored destination", post.url === HOOK + "" || post.url === HOOK, post.url);
  check("used POST", post.method === "POST", post.method);
  check("redirects are not followed", post.redirect === "manual", post.redirect);

  const sigHeader = post.headers?.["x-defiscoring-signature"] || "";
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sigHeader);
  check("signature header is well-formed", !!m, sigHeader);
  if (m) {
    const expected = createHmac("sha256", secret).update(`${m[1]}.${post.body}`).digest("hex");
    check("HMAC verifies against the secret shown at creation", expected === m[2],
      { expected: expected.slice(0, 16), got: m[2].slice(0, 16) });
    const wrong = createHmac("sha256", secret + "x").update(`${m[1]}.${post.body}`).digest("hex");
    check("HMAC does not verify under a different secret", wrong !== m[2], null);
    // The library helper and the delivery path must agree byte-for-byte, or
    // documented verification examples would be wrong.
    check("signPayload() reproduces the delivered signature",
      (await signPayload(secret, post.body, Number(m[1]))) === sigHeader, sigHeader);
  }

  let payload = {};
  try { payload = JSON.parse(post.body); } catch { /* asserted below */ }
  check("payload names the event and the rule",
    payload.event === "alert.fired" && payload.rule?.kind === "health_factor" &&
    payload.rule?.wallet_address === wallet.toLowerCase(), payload);
  check("payload carries the triggering snapshot", payload.snapshot?.hf === 1.05, payload.snapshot);
  check("delivery id header matches a real row", !!post.headers?.["x-defiscoring-delivery"],
    post.headers?.["x-defiscoring-delivery"]);

  // ---- audit trail. This also pins the regression where startDelivery wrote
  // status='pending', which the alert_deliveries CHECK constraint rejects —
  // the INSERT threw, was swallowed, and no row was ever recorded for a
  // successful send.
  // Look the row up by the id we put in the header — the same scan also
  // writes a suppressed row for the email rule from section 2, so "newest
  // row" would be ambiguous.
  const del = await env.HEALTH_DB.prepare(
    "SELECT id, channel_id, status, error_message, delivered_at FROM alert_deliveries WHERE id = ?"
  ).bind(post.headers?.["x-defiscoring-delivery"] || "").first();
  check("the delivery named in the header exists in alert_deliveries", !!del, del);
  check("delivery recorded as sent", del?.status === "sent" && !del?.error_message, del);
  check("delivery stamped with a delivered_at", !!del?.delivered_at, del);
  check("delivery attributed to the webhook channel", del?.channel_id === created.json.id,
    { row: del?.channel_id, channel: created.json.id });

  const audit = await call("GET", "/api/alerts/deliveries");
  check("delivery surfaces in the user-facing audit log",
    audit.json.success && (audit.json.deliveries || []).some((d) => d.status === "sent" && /^[A-Z][^{}]+$/.test(d.summary)),
    audit.json.deliveries);

  // =========================================================================
  // 5. A receiver that fails is recorded as failed, not silently dropped
  // =========================================================================
  // A later logical event: the cooldown from section 4 has elapsed. (#757:
  // resetting the anchor to NULL would replay section 4's event, whose claim
  // is already done, and correctly send nothing.)
  await env.HEALTH_DB.prepare("UPDATE alert_rules SET last_fired_at = 1, last_value = NULL WHERE id = ?")
    .bind(rule.json.id).run();
  globalThis.fetch = async () => new Response("nope", { status: 500 });
  await scanAlertRules(env, { waitUntil() {} });
  globalThis.fetch = realFetch;

  const failed = await env.HEALTH_DB.prepare(
    "SELECT status, error_message FROM alert_deliveries WHERE status = 'failed' ORDER BY fired_at DESC LIMIT 1"
  ).first();
  check("a 500 from the receiver is logged as failed with the status code",
    failed?.status === "failed" && /http_500/.test(failed?.error_message || ""), failed);

  // =========================================================================
  // 6. "Fired, but you had no confirmed channel" is recorded, not swallowed
  // =========================================================================
  // The email rule from section 2 has no confirmed email channel. Its
  // suppression row used to bind channel_id='none', which the FK rejected —
  // the rule fired, nothing was delivered, and nothing said so.
  const suppressed = await env.HEALTH_DB.prepare(
    "SELECT channel_id, status, error_message FROM alert_deliveries WHERE status = 'suppressed' LIMIT 1"
  ).first();
  check("a rule with no confirmed channel records a suppressed delivery", !!suppressed, suppressed);
  check("suppressed row carries a NULL channel_id, not a sentinel",
    suppressed?.channel_id === null, suppressed);
  check("suppressed row says why", suppressed?.error_message === "no_verified_channel", suppressed);

  // Deleting a channel must not erase the deliveries made through it.
  const before = (await env.HEALTH_DB.prepare("SELECT COUNT(*) c FROM alert_deliveries").first()).c;
  await call("DELETE", "/api/alerts/channels/" + created.json.id);
  const after = (await env.HEALTH_DB.prepare("SELECT COUNT(*) c FROM alert_deliveries").first()).c;
  check("deleting a channel preserves its delivery history", after === before, { before, after });

  // =========================================================================
  // 7. Live health factors beat stale snapshots
  // =========================================================================
  // The old cron read HF from the last persisted scan — nothing ever wrote
  // it there, and even if it had, a decaying position between manual scans
  // was invisible. Here the snapshot says SAFE (2.5) and the chain says
  // LIQUIDATABLE-adjacent (0.95): the alert must fire.
  {
    const env7 = makeEnv();
    env7.ETHERSCAN_API_KEY = "stub";
    const call7 = makeCall(env7);
    const w = await signIn(env7, call7, 31);
    await setTier(env7, w, "pro");
    await env7.HEALTH_DB.prepare(
      "INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)"
    ).bind(w.toLowerCase(), 700, JSON.stringify({ health_factor: 2.5 }), Date.now()).run();
    const rule7 = await call7("POST", "/api/alerts/rules", {
      wallet_address: w, kind: "health_factor",
      params: { threshold: 1.5, direction: "below" }, channels: ["email"],
    });
    check("live-HF test rule created", rule7.json.success === true, rule7.json);

    const word = (v) => BigInt(v).toString(16).padStart(64, "0");
    let ethCalls = 0, aave7 = "loan";
    const realFetch7 = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const u = String(input?.url || input);
      const J = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
      if (u.startsWith("https://api.etherscan.io/v2/api")) {
        const q = new URL(u).searchParams;
        if (q.get("action") === "eth_call") {
          ethCalls++;
          const data = (q.get("data") || "").toLowerCase();
          // Aave position with HF 0.95 on Ethereum only; every other read
          // (other chains, Comet) answers cleanly with zeros.
          if (aave7 === "down" && data.startsWith("0xbf92857c")) return J({ status: "0", message: "NOTOK", result: "busy" });
          if (data.startsWith("0xbf92857c") && q.get("chainid") === "1") {
            if (aave7 === "repaid") return J({ jsonrpc: "2.0", id: 1, result: "0x" + [1000000n * 10n ** 8n, 0n, 0n, 8000n, 7500n, (1n << 256n) - 1n].map(word).join("") });
            const words = [
              1000000n * 10n ** 8n,        // collateral
              400000n * 10n ** 8n,         // debt
              0n, 8000n, 7500n,
              950000000000000000n,          // healthFactor 0.95e18
            ];
            return J({ jsonrpc: "2.0", id: 1, result: "0x" + words.map(word).join("") });
          }
          // Six words, as an Aave pool answers; the others read the first.
          return J({ jsonrpc: "2.0", id: 1, result: "0x" + word(0n).repeat(6) });
        }
        return J({ status: "0", message: "No records found", result: [] });
      }
      return J({});
    };

    const from7 = Date.now();
    const scan1 = await scanAlertRules(env7, { waitUntil() {} });
    check("fires on live HF 0.95 despite a persisted snapshot saying 2.5",
      scan1.ok && scan1.fired === 1, scan1);
    const live = await reading(env7, rule7.json.id);
    check("a live reading is stored with the time it was taken", live.hf === 0.95 && live.at >= from7 && live.at <= Date.now(), live);

    const pos = await env7.DEFI_CACHE.get("hfpos:v1:" + w.toLowerCase(), "json");
    check("discovery sweep cached where the position lives",
      Array.isArray(pos?.positions) && pos.positions.length === 1 &&
      pos.positions[0].chain === "ethereum" && pos.positions[0].protocol === "aave-v3", pos);

    const callsAfterSweep = ethCalls;
    const scan2 = await scanAlertRules(env7, { waitUntil() {} });
    check("second tick does not re-fire while still on the wrong side",
      scan2.ok && scan2.fired === 0, scan2);
    check("second tick reads only the cached position (1 eth_call, not a 15-call sweep)",
      ethCalls - callsAfterSweep === 1, { sweep: callsAfterSweep, tick2: ethCalls - callsAfterSweep });
    // The debt is repaid and later there is a new loan under the threshold.
    const last7 = async () => JSON.parse((await env7.HEALTH_DB.prepare("SELECT last_value FROM alert_rules WHERE id = ?").bind(rule7.json.id).first()).last_value);
    const tick7 = async (how) => { aave7 = how; await env7.HEALTH_DB.prepare("UPDATE alert_rules SET last_fired_at = NULL WHERE id = ?").bind(rule7.json.id).run(); return scanAlertRules(env7, { waitUntil() {} }); };
    await env7.HEALTH_DB.prepare("UPDATE health_scores SET source_json = '{}' WHERE wallet = ?").bind(w.toLowerCase()).run();
    const outage = await tick7("down"), held = await last7(), back = await tick7("loan");
    check("a failed read between two readings is not a recovery: no second alert", outage.fired === 0 && held.hf === 0.95 && back.fired === 0, { outage, held, back });
    const repaid = await tick7("repaid"), cleared = await last7(), again = await tick7("loan");
    check("debt repaid ends the alert, and a new loan under the threshold fires again", repaid.fired === 0 && cleared.hf === null && cleared.no_debt === true && again.fired === 1, { repaid, cleared, again });

    // The explorer refuses every contract read. Its text decodes to "no debt anywhere", which would
    // keep a liquidation alert quiet.
    const aave = "0x" + [1000000n * 10n ** 8n, 400000n * 10n ** 8n, 0n, 8000n, 7500n, 950000000000000000n].map(word).join("");
    globalThis.fetch = async (input, init) => {
      const u = new URL(String(input?.url || input));
      if (u.hostname === "api.etherscan.io") return Response.json({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
      if (u.hostname === "node.test.invalid") return Response.json({ jsonrpc: "2.0", id: 1, result: JSON.parse(init.body).params[0].data.startsWith("0xbf92857c") ? aave : "0x" + word(0n) });
      return Response.json({});
    };
    for (const [name, snapshot, node] of [["without a node the last stored factor (1.05) is used", 1.05, undefined],
      ["the operator's node gives the live factor (0.95), not the stored 2.5", 2.5, "https://node.test.invalid"]]) {
      await env7.DEFI_CACHE.delete("hfpos:v1:" + w.toLowerCase());
      await env7.HEALTH_DB.prepare("UPDATE health_scores SET source_json = ? WHERE wallet = ?").bind(JSON.stringify({ health_factor: snapshot }), w.toLowerCase()).run();
      await env7.HEALTH_DB.prepare("UPDATE alert_rules SET last_fired_at = NULL, last_value = NULL WHERE id = ?").bind(rule7.json.id).run();
      const scan = await scanAlertRules({ ...env7, ETH_RPC_URL: node }, { waitUntil() {} });
      check(`while the explorer refuses, a health-factor rule still fires: ${name}`, scan.ok && scan.fired === 1, scan);
    }

    // Aave answers everywhere and Compound does not, or only in part. That row says "no position", or a
    // debt without a factor. Neither is a reason to stay quiet, or to keep a list without it.
    const SAFE_AAVE = "0x" + [1000000n * 10n ** 8n, 400000n * 10n ** 8n, 0n, 8000n, 7500n, 2n * 10n ** 18n].map(word).join("");
    const COMET_BORROWER = { "0xdc4abafd": BigInt.asUintN(256, -(10n ** 9n)), "0x374c49b4": 10n ** 9n };   // userBasic, borrowBalanceOf
    let aaveSays, cometSays;
    globalThis.fetch = async (input) => {
      const u = new URL(String(input?.url || input)), q = u.searchParams, data = q.get("data") || "", sel = data.slice(0, 10);
      const word1 = (hex) => Response.json({ jsonrpc: "2.0", id: 1, result: hex });
      if (u.hostname !== "api.etherscan.io") return Response.json({});
      if (sel === "0xbf92857c") return word1(q.get("chainid") === "1" && aaveSays ? aaveSays : "0x" + word(0n).repeat(6));
      if (cometSays === "borrower" && q.get("chainid") === "1" && sel in COMET_BORROWER) return word1("0x" + word(COMET_BORROWER[sel]));
      if (cometSays === "empty") return word1("0x" + word(0n));
      return Response.json({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
    };
    const health = async (snapshot, kept) => {
      await env7.DEFI_CACHE.delete("hfpos:v1:" + w.toLowerCase());
      if (kept) await env7.DEFI_CACHE.put("hfpos:v1:" + w.toLowerCase(), JSON.stringify({ positions: [{ chain: "ethereum", protocol: "compound-v3" }] }));
      await env7.HEALTH_DB.prepare("UPDATE health_scores SET source_json = ? WHERE wallet = ?").bind(JSON.stringify({ health_factor: snapshot }), w.toLowerCase()).run();
      await env7.HEALTH_DB.prepare("UPDATE alert_rules SET last_fired_at = NULL, last_value = NULL WHERE id = ?").bind(rule7.json.id).run();
      const scan = await scanAlertRules(env7, { waitUntil() {} });
      return { scan, list: await env7.DEFI_CACHE.get("hfpos:v1:" + w.toLowerCase(), "json") };
    };
    for (const [name, aave, comet, kept] of [["Compound refused, no position elsewhere", null, "refused", false],
      ["Compound refused, a safe position at Aave (2.0)", SAFE_AAVE, "refused", false],
      ["a Compound debt whose price and collateral were refused", null, "borrower", false],
      ["a known Compound position, its read refused", null, "refused", true]]) {
      aaveSays = aave; cometSays = comet;
      const r = await health(1.05, kept);
      check(`${name}: the stored factor (1.05) counts, and the incomplete list is not kept`,
        r.scan.ok && r.scan.fired === 1 && (kept ? r.list?.positions.length === 1 : r.list === null), r);
    }
    aaveSays = aave; cometSays = "refused";
    check("a live factor below the stored one counts, although another read failed", (await health(2.5)).scan.fired === 1);
    aaveSays = "0x" + word(0n); cometSays = "empty";
    const short = await health(1.05);
    check("an Aave answer too short to hold the account's six numbers is not 'no debt': the stored factor counts",
      short.scan.ok && short.scan.fired === 1 && short.list === null, short);
    aaveSays = null; cometSays = "empty";
    const clear = await health(1.05);
    check("everything answered and nothing is at risk: the stored factor is out of date, and the list is kept",
      clear.scan.ok && clear.scan.fired === 0 && clear.list?.positions.length === 0, clear);
    globalThis.fetch = realFetch7;
  }

  // =========================================================================
  // 8. Price alerts: real feed, edge-triggered
  // =========================================================================
  {
    const env8 = makeEnv();
    const call8 = makeCall(env8);
    const w = await signIn(env8, call8, 32);
    await setTier(env8, w, "pro");
    const TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const rule8 = await call8("POST", "/api/alerts/rules", {
      wallet_address: w, kind: "price",
      params: { token: TOKEN, threshold: 1.10, direction: "below" }, channels: ["email"],
    });
    check("price rule created", rule8.json.success === true, rule8.json);

    let price = 1.05;
    const from8 = Date.now();
    const realFetch8 = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const u = String(input?.url || input);
      const J = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
      if (u.includes("llama.fi")) {
        const keys = decodeURIComponent(u.split("/current/")[1] || "").split(",");
        const coins = {};
        for (const k of keys) if (k.endsWith(TOKEN)) coins[k] = { price };
        return J({ coins });
      }
      return J({});
    };
    const resetFired = () => env8.HEALTH_DB.prepare(
      "UPDATE alert_rules SET last_fired_at = NULL WHERE id = ?").bind(rule8.json.id).run();

    const s1 = await scanAlertRules(env8, { waitUntil() {} });
    check("price below threshold fires", s1.ok && s1.fired === 1, s1);
    const first8 = await reading(env8, rule8.json.id);
    check("a price is stored with the time it was read", first8.price === 1.05 && first8.at >= from8 && first8.at <= Date.now(), first8);

    await resetFired();
    const s2 = await scanAlertRules(env8, { waitUntil() {} });
    check("same price does not re-fire (edge-trigger, not level-trigger)",
      s2.fired === 0, s2);

    price = 1.20;
    await resetFired();
    const s3 = await scanAlertRules(env8, { waitUntil() {} });
    check("price back above threshold does not fire", s3.fired === 0, s3);

    price = 1.05;
    await resetFired();
    const s4 = await scanAlertRules(env8, { waitUntil() {} });
    check("crossing back below fires again", s4.fired === 1, s4);

    const last8 = await reading(env8, rule8.json.id);
    price = undefined; // the feed no longer knows it
    await new Promise((r) => setTimeout(r, 5));
    await scanAlertRules(env8, { waitUntil() {} });
    check("a price that could not be read again keeps the time of its last reading",
      JSON.stringify(await reading(env8, rule8.json.id)) === JSON.stringify(last8), { last8, now: await reading(env8, rule8.json.id) });
    globalThis.fetch = realFetch8;
  }

  // =========================================================================
  // 9. Approval alerts: bootstrap silently, then fire on new risky grants
  // =========================================================================
  {
    const env9 = makeEnv();
    env9.ETHERSCAN_API_KEY = "stub";
    const call9 = makeCall(env9);
    const w = await signIn(env9, call9, 33);
    await setTier(env9, w, "pro");
    const rule9 = await call9("POST", "/api/alerts/rules", {
      wallet_address: w, kind: "approval_change", params: {}, channels: ["email"],
    });
    check("approval rule created", rule9.json.success === true, rule9.json);

    const TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
    const pad = (a) => "0x" + "0".repeat(24) + a.toLowerCase().slice(2);
    const TOKEN9 = "0x" + "aa".repeat(20);
    const SPENDER = "0x" + "bb".repeat(20);
    let tip = 0x100000;
    let logs = [];
    let logsFail = false;
    const realFetch9 = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const u = String(input?.url || input);
      const J = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
      if (u.startsWith("https://api.etherscan.io/v2/api")) {
        const q = new URL(u).searchParams;
        if (q.get("action") === "eth_blockNumber") {
          return J({ jsonrpc: "2.0", id: 1, result: "0x" + tip.toString(16) });
        }
        if (q.get("module") === "logs") {
          if (logsFail) return J({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
          // The position lives on Ethereum only — a chain-agnostic stub here
          // would (correctly) produce five grants, one per scanned chain.
          const chainLogs = q.get("chainid") === "1" ? logs : [];
          return J({ status: "1", message: "OK", result: chainLogs });
        }
        if (q.get("action") === "eth_call") {
          return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) });
        }
        return J({ status: "0", message: "No records found", result: [] });
      }
      return J({});
    };

    const t1 = await scanAlertRules(env9, { waitUntil() {} });
    check("first tick bootstraps without firing on approval history",
      t1.ok && t1.fired === 0, t1);
    const cur = await env9.DEFI_CACHE.get("apprcur:v1:ethereum:" + w.toLowerCase());
    check("bootstrap recorded the chain tip as the cursor", cur === String(tip), cur);

    tip += 16;
    logs = [
      { address: TOKEN9, topics: [TOPIC, pad(w), pad(SPENDER)], data: "0x" + "f".repeat(64), blockNumber: "0x100005" },
      // A revocation in the same range must not alert — it is good news.
      { address: TOKEN9, topics: [TOPIC, pad(w), pad("0x" + "dd".repeat(20))], data: "0x" + "0".repeat(64), blockNumber: "0x100006" },
      // Nor must an approval that is gone again by the end of the range…
      { address: TOKEN9, topics: [TOPIC, pad(w), pad("0x" + "ee".repeat(20))], data: "0x" + "f".repeat(64), blockNumber: "0x100007" },
      { address: TOKEN9, topics: [TOPIC, pad(w), pad("0x" + "ee".repeat(20))], data: "0x" + "0".repeat(64), blockNumber: "0x100008" },
      // …and one that is given again counts once, as it stands at the end.
      { address: TOKEN9, topics: [TOPIC, pad(w), pad(SPENDER)], data: "0x" + "0".repeat(63) + "5", blockNumber: "0x100009" },
    ];
    const t2 = await scanAlertRules(env9, { waitUntil() {} });
    check("new unlimited approval fires", t2.fired === 1, t2);
    const lv = await env9.HEALTH_DB.prepare(
      "SELECT last_value FROM alert_rules WHERE id = ?").bind(rule9.json.id).first();
    const snap = JSON.parse(lv?.last_value || "{}");
    check("snapshot carries exactly the one risky grant (revocation filtered)",
      Array.isArray(snap?.new) && snap.new.length === 1 && snap.new[0].spender === SPENDER, snap);
    check("an approval given twice is reported once, with its last amount",
      snap.new?.[0].blockNumber === 0x100009 && snap.new[0].unlimited === false && snap.new[0].risk === "medium", snap);

    tip += 16;
    logs = [];
    await env9.HEALTH_DB.prepare(
      "UPDATE alert_rules SET last_fired_at = NULL WHERE id = ?").bind(rule9.json.id).run();
    const t3 = await scanAlertRules(env9, { waitUntil() {} });
    check("a quiet range does not re-fire", t3.fired === 0, t3);
    const quiet = await reading(env9, rule9.json.id);

    // A failed scan must keep its cursor so the range is retried — advancing
    // past a range we never read would silently drop the events in it.
    const curBefore = await env9.DEFI_CACHE.get("apprcur:v1:ethereum:" + w.toLowerCase());
    tip += 16;
    logs = [
      { address: TOKEN9, topics: [TOPIC, pad(w), pad("0x" + "cc".repeat(20))],
        data: "0x" + "f".repeat(64), blockNumber: "0x" + (tip - 4).toString(16) },
    ];
    logsFail = true;
    const t4 = await scanAlertRules(env9, { waitUntil() {} });
    check("a failed log scan does not fire", t4.fired === 0, t4);
    const failed9 = await reading(env9, rule9.json.id);
    check("no chain could be read: the last reading and its time stay", quiet.at > 0 && JSON.stringify(failed9) === JSON.stringify(quiet), { quiet, failed9 });
    const forget = () => env9.HEALTH_DB.prepare("UPDATE alert_rules SET last_value = NULL WHERE id = ?").bind(rule9.json.id).run();
    const raw = async () => (await env9.HEALTH_DB.prepare("SELECT last_value FROM alert_rules WHERE id = ?").bind(rule9.json.id).first()).last_value;
    await forget();
    await scanAlertRules(env9, { waitUntil() {} });
    check("no chain could be read and there is no earlier reading: nothing is stored, not zero approvals", await raw() === null, await raw());
    // What was found in the cooldown is still sent when it ends, and is not lost with an unread run.
    const held9 = { approvals: ["ethereum:a:b"], waiting: [{ chain: "ethereum", token: TOKEN9, spender: SPENDER, blockNumber: 7 }], told: ["ethereum:c:d:1"], at: 5 };
    const rule = { kind: "approval_change", params: {}, last_value: JSON.stringify(held9) };
    const late = evaluateRule(rule, { approvals: null, revoked: [] });
    check("no chain could be read: a waiting approval is still sent, with the approvals of the last reading",
      late.fire && late.snapshot.new.length === 1 && late.snapshot.approvals[0] === held9.approvals[0] && late.snapshot.told[0] === held9.told[0], late);
    const again = evaluateRule({ ...rule, last_value: JSON.stringify(late.snapshot) }, { approvals: null, revoked: [] });
    check("and is not sent a second time by the next unread run", !again.fire && again.held === true, again);
    check("an empty answer from a chain is still a reading of none", evaluateRule({ ...rule, last_value: null }, { approvals: [], revoked: [] }).snapshot.approvals.length === 0);
    const curAfterFail = await env9.DEFI_CACHE.get("apprcur:v1:ethereum:" + w.toLowerCase());
    check("a failed log scan keeps its cursor for retry", curAfterFail === curBefore,
      { before: curBefore, after: curAfterFail });

    logsFail = false;
    const t5 = await scanAlertRules(env9, { waitUntil() {} });
    check("the retried range delivers the grant the failure straddled",
      t5.fired === 1, t5);
    globalThis.fetch = realFetch9;
  }

  // =========================================================================
  // 10. Budget exhaustion degrades to the snapshot, never to a false alert
  // =========================================================================
  {
    const env10 = makeEnv();
    env10.ETHERSCAN_API_KEY = "stub";
    env10.ALERT_LIVE_BUDGET = "0";
    const call10 = makeCall(env10);
    const w = await signIn(env10, call10, 34);
    await setTier(env10, w, "pro");
    await env10.HEALTH_DB.prepare(
      "INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)"
    ).bind(w.toLowerCase(), 700, JSON.stringify({ health_factor: 2.5 }), Date.now() - 3600000).run();
    const rule10 = await call10("POST", "/api/alerts/rules", {
      wallet_address: w, kind: "health_factor",
      params: { threshold: 1.5, direction: "below" }, channels: ["email"],
    });
    let fetches = 0;
    const realFetch10 = globalThis.fetch;
    globalThis.fetch = async () => { fetches++; return new Response("{}", { status: 200 }); };
    const s10 = await scanAlertRules(env10, { waitUntil() {} });
    globalThis.fetch = realFetch10;
    check("budget 0: scan completes on the snapshot without firing",
      s10.ok && s10.fired === 0, s10);
    check("budget 0: no live fetches attempted", fetches === 0, fetches);
    const row10 = await env10.HEALTH_DB.prepare("SELECT computed_at FROM health_scores").first();
    const kept = await reading(env10, rule10.json.id);
    check("budget 0: the reading has the time of the snapshot, not of this pass", kept.hf === 2.5 && kept.at === row10.computed_at, kept);
  }

  // =========================================================================
  // 11. An edited rule passes the checks of a new one
  // =========================================================================
  {
    const env11 = makeEnv(), call11 = makeCall(env11);
    const w = await signIn(env11, call11, 35);
    await setTier(env11, w, "pro");
    const price = { token: USDC, threshold: 0.98, direction: "below" };
    const mk = await call11("POST", "/api/alerts/rules", { wallet_address: w, kind: "price", params: price, channels: ["email"] });
    const at = "/api/alerts/rules/" + mk.json.id;
    const row = () => env11.HEALTH_DB.prepare("SELECT params_json, channels_json, is_active FROM alert_rules WHERE id = ?").bind(mk.json.id).first();
    const before = JSON.stringify(await row());
    for (const [label, body, error] of [
      ["a price rule without a usable threshold", { params: { ...price, threshold: "abc" } }, "invalid_price_params"],
      ["a price rule on an unknown chain", { params: { ...price, chain: "nochain" } }, "invalid_price_params"],
      ["parameters that are not an object", { params: "x" }, "invalid_params"],
      ["no channel", { channels: [] }, "invalid_channels"],
      ["channels that are not a list", { channels: "email" }, "invalid_channels"],
    ]) {
      const r = await call11("PUT", at, body);
      check(`edit refused: ${label}`, r.status === 400 && r.json.error === error, r);
    }
    for (const [kind, params, field] of [["health_factor", { threshold: "1.5x" }, "threshold"], ["health_factor", { threshold: null }, "threshold"],
      ["health_factor", { threshold: 1.5, direction: "up" }, "direction"], ["liquidation_risk", { threshold: 0 }, "threshold"], ["score_change", { delta: "x" }, "delta"]]) {
      const r = await call11("POST", "/api/alerts/rules", { wallet_address: w, kind, params, channels: ["email"] });
      check(`refused: a ${kind} rule that could never fire (${JSON.stringify(params)})`, r.status === 400 && r.json.error === "invalid_params" && r.json.field === field, r);
    }
    const grants = Array.from({ length: 60 }, (_, i) => ({ chain: "ethereum", token: "0x" + String(i).padStart(40, "1"), spender: "0x" + String(i).padStart(40, "2"), unlimited: true, risk: "high", blockNumber: i }));
    const many = formatAlertTelegram({ kind: "approval_change", wallet_address: w }, evaluateRule({ kind: "approval_change", params: {} }, { approvals: grants }));
    check("60 approvals at once still fit in one Telegram message, with the number", many.length <= 4096 && /60/.test(many) && many.endsWith("</a>"), many.length);
    check("a refused edit changes nothing", JSON.stringify(await row()) === before);
    const good = await call11("PUT", at, { params: { ...price, threshold: 0.97 }, channels: ["email", "telegram"], is_active: false });
    check("a valid edit is stored", good.status === 200 && JSON.parse((await row()).params_json).threshold === 0.97 && (await row()).is_active === 0, good);
    check("a rule can be switched on again while its wallet is linked", (await call11("PUT", at, { is_active: true })).status === 200);

    // The state unlinking leaves (handlers/wallets.js): a stopped rule on a wallet the account no longer has.
    await env11.HEALTH_DB.prepare("UPDATE alert_rules SET is_active = 0, wallet_address = ?").bind("0x" + "9".repeat(40)).run();
    const back = await call11("PUT", at, { is_active: true });
    check("a rule on a wallet that was unlinked cannot be switched on again", back.status === 403 && back.json.error === "wallet_not_linked_to_user" && (await row()).is_active === 0, back);
  }

  // =========================================================================
  // 12. A suspended account's rules are not checked and nothing is sent
  // =========================================================================
  {
    const env12 = makeEnv(), call12 = makeCall(env12);
    env12.TELEGRAM_BOT_TOKEN = "synthetic-bot-token";
    const w = await signIn(env12, call12, 36);
    await setTier(env12, w, "pro");
    await env12.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
      .bind(w.toLowerCase(), 690, JSON.stringify({ health_factor: 1.05 }), Date.now()).run();
    await env12.HEALTH_DB.prepare(`INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at)
      SELECT 'ch_12', id, 'telegram', '424242', 1, 1 FROM users`).run();
    await call12("POST", "/api/alerts/rules", { wallet_address: w, kind: "health_factor", params: { threshold: 1.5, direction: "below" }, channels: ["telegram"] });
    let sent = 0;
    const realFetch12 = globalThis.fetch;
    globalThis.fetch = async (u) => {
      if (new URL(String(u?.url || u)).hostname !== "api.telegram.org") throw new Error("no network in this test");
      sent++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    try {
      await env12.HEALTH_DB.prepare("UPDATE users SET suspended_at = 5").run();
      const off = await scanAlertRules(env12, { waitUntil() {} });
      const rows = await env12.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM alert_deliveries").first();
      check("suspended: no rule is checked, nothing is sent or recorded", off.ok && off.processed === 0 && sent === 0 && rows.n === 0, off);
      check("suspended: its rules are not reported as waiting", off.waiting.not_evaluated_this_tick === 0, off.waiting);
      await env12.HEALTH_DB.prepare("UPDATE users SET suspended_at = NULL").run();
      let hit = false;
      const db12 = env12.HEALTH_DB;      // suspended after the rule was read, before its channels are
      const env12b = { ...env12, HEALTH_DB: new Proxy(db12, { get(t, k) {
        if (k === "prepare") return (sql) => { if (/FROM health_scores/.test(sql)) { hit = true; t.db.exec("UPDATE users SET suspended_at = 5"); } return t.prepare(sql); };
        return typeof t[k] === "function" ? t[k].bind(t) : t[k];
      } }) };
      const mid = await scanAlertRules(env12b, { waitUntil() {} });
      check("suspended while its rule is being checked: nothing is sent", hit && mid.fired === 1 && sent === 0, { mid, hit });
      await env12.HEALTH_DB.prepare("UPDATE users SET suspended_at = NULL").run();
      await env12.HEALTH_DB.prepare("UPDATE alert_rules SET last_fired_at = NULL, last_value = NULL").run();
      const on = await scanAlertRules(env12, { waitUntil() {} });
      check("after the suspension the rule is checked and sent again", on.fired === 1 && sent === 1, on);
    } finally { globalThis.fetch = realFetch12; }
  }

  const summary = results.filter((r) => !r.ok);
  console.log(`\n${results.length - summary.length}/${results.length} passed`);
  if (summary.length) process.exitCode = 1;
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
