// Admin console session contract (#125).
//
// `is_admin` crosses the wire as a JSON boolean on /api/auth/verify and
// /api/auth/me. The admin page used to compare it to the number 1, so every
// real administrator was shown "Admin access only" while the server would
// have served them. This suite pins the wire type on both endpoints, then
// drives the unmodified page script (assets/js/admin.js) under node:vm with a
// small DOM shim, feeding it the real responses the real router produces for
// each session state:
//
//   administrator · ordinary user · flag revoked mid-session ·
//   session expired · signed out · malformed /api/auth/me · legacy numeric 1
//
// and checks the page gate, one read and one mutating /api/admin/* endpoint
// (200 / 403 / 401), and that no denied response carries admin data.
//
// Every key and address is synthetic (fixed test private keys 0x9191…/0x9292…
// generated in this file); outputs describe no real account.
//
// To see the original defect: ADMIN_JS=/path/to/old/admin.js node test/admin-session.mjs
import fs from "node:fs";
import vm from "node:vm";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import worker from "../worker/index.js";

const ORIGIN = "https://defiscoring.com";
const ADMIN_JS = process.env.ADMIN_JS || new URL("../assets/js/admin.js", import.meta.url);

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// ---- synthetic SIWE principals ---------------------------------------------
const keyFor = (n) => new Uint8Array(32).fill(n);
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
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1",
    "Nonce: " + nonce, "Issued At: " + iso(Date.now()),
  ].join("\n");
}

const env = {
  HEALTH_DB: new D1("./migrations"),
  DEFI_CACHE: new KV(),
  SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN,
};
const ctx = { waitUntil() {} };

async function call(path, { cookie, method = "GET", body } = {}) {
  const headers = { origin: ORIGIN };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, headers: res.headers };
}

async function signIn(n) {
  const address = addrFor(n);
  const nonce = (await call("/api/auth/nonce?address=" + address)).json;
  const msg = siwe({ address: nonce.address_checksum, nonce: nonce.nonce });
  const res = await worker.fetch(new Request(ORIGIN + "/api/auth/verify", {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ message: msg, signature: personalSign(msg, n) }),
  }), env, ctx);
  const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
  const json = await res.json();
  return { address, cookie, verify: json, status: res.status };
}
const db = (sql, ...b) => env.HEALTH_DB.prepare(sql).bind(...b).run();
const setAdmin = (addr, v) => db("UPDATE users SET is_admin = ? WHERE primary_wallet = ?", v, addr);

// ---- DOM shim: just enough of the admin page for admin.js -------------------
function makeDom() {
  const els = new Map();
  const listeners = new Map();
  function el(key) {
    if (els.has(key)) return els.get(key);
    const e = {
      key, hidden: false, textContent: "", innerHTML: "", value: "", href: "",
      dataset: {}, style: {},
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
        toggle(c, on) { (on === undefined ? !this._s.has(c) : on) ? this._s.add(c) : this._s.delete(c); },
        contains(c) { return this._s.has(c); },
      },
      addEventListener(type, fn) { listeners.set(key + ":" + type, fn); },
      open: false, focus() {}, showModal() { this.open = true; }, close() { this.open = false; }, removeAttribute() {}, setAttribute() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    els.set(key, e);
    return e;
  }
  // The admin gate and the links to the read-only pages start hidden in admin/index.html.
  el("#admin-gate").hidden = true;
  el("#admin-pages").hidden = true;
  const PANELS = ["users", "subscriptions", "alerts", "leads", "retention", "audit", "health"];
  const panels = PANELS.map((p) => { const e = el("panel:" + p); e.dataset.panel = p; return e; });
  panels[0].classList.add("is-active");
  const TABLES = ["users", "subs", "alerts", "leads", "audit"];
  const tbodies = TABLES.map((t) => el(`#${t}-table tbody`));
  const document = {
    readyState: "complete",
    querySelector: (sel) => el(sel),
    querySelectorAll: (sel) =>
      sel === ".ds-admin__panel" ? panels :
      sel === ".ds-admin__panel tbody" ? tbodies : [],
    getElementById: (id) => el("#" + id),
    addEventListener() {},
  };
  return {
    document, el, listeners, panels, tbodies,
    gateShown: () => el("#admin-gate").hidden === false,
    gateTitle: () => el("#admin-gate").hidden === false ? el("#admin-gate-title").textContent : null,
    renderedText: () => [...els.values()].map((e) => e.innerHTML + " " + e.textContent).join(" "),
  };
}

// Runs admin.js against a fetch that answers through the real router with
// the given cookie (or a canned /api/auth/me body). Returns the DOM and the
// admin request log once the page has settled.
async function bootPage({ cookie, meOverride, fail } = {}) {
  const dom = makeDom();
  const requests = [];
  const fetchImpl = async (path, opts = {}) => {
    requests.push({ path, method: opts.method || "GET" });
    if (path === fail) throw new TypeError("no answer");
    if (path === "/api/auth/me" && meOverride) {
      return new Response(meOverride.text, { status: meOverride.status, headers: { "content-type": "application/json" } });
    }
    const r = await call(path, { cookie: page.cookie, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(r.text, { status: r.status, headers: { "content-type": "application/json" } });
  };
  const page = { dom, requests, cookie, answer: null };
  const sandbox = {
    document: dom.document, window: { prompt: () => page.answer }, fetch: fetchImpl, console,
    setTimeout, clearTimeout, Response, URLSearchParams, encodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(ADMIN_JS, "utf8"), sandbox, { filename: "admin.js" });
  await settle();
  page.clickTab = async (tab) => {
    const fn = dom.listeners.get("#admin-tabs:click");
    if (!fn) return false;
    fn({ target: { closest: () => ({ dataset: { tab } }) } });
    await settle();
    return true;
  };
  return page;
}
const settle = () => new Promise((r) => setTimeout(r, 30));

// Fields only an administrator may see. A denied body must contain none.
const PROTECTED = ["users", "primary_wallet", "before", "after", "notes", "wallets", "entries", "deliveries"];
const leaks = (json) => !json ? [] : PROTECTED.filter((k) => JSON.stringify(json).includes(`"${k}"`));

(async () => {
  // ---- principals ----------------------------------------------------------
  const admin   = await signIn(0x91);
  const regular = await signIn(0x92);
  const revoked = await signIn(0x93);
  const expired = await signIn(0x94);
  await setAdmin(admin.address, 1);
  await setAdmin(revoked.address, 1);
  await setAdmin(expired.address, 1);
  const regularId = (await env.HEALTH_DB.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(regular.address).first()).id;

  // ---- wire contract: one type on both endpoints ---------------------------
  check("verify: is_admin is a JSON boolean",
    typeof admin.verify.user?.is_admin === "boolean", admin.verify.user);
  const reAdmin = await signIn(0x91);   // flag is now set; verify must still say boolean
  check("verify: an administrator's is_admin is boolean true",
    reAdmin.verify.user?.is_admin === true, reAdmin.verify.user);
  const meAdmin = await call("/api/auth/me", { cookie: admin.cookie });
  check("me: an administrator's is_admin is boolean true",
    meAdmin.status === 200 && meAdmin.json.user.is_admin === true, meAdmin.json);
  const meRegular = await call("/api/auth/me", { cookie: regular.cookie });
  check("me: an ordinary user's is_admin is boolean false",
    meRegular.status === 200 && meRegular.json.user.is_admin === false, meRegular.json);
  check("verify: an ordinary user's is_admin is boolean false",
    regular.verify.user?.is_admin === false, regular.verify.user);

  // ---- server matrix: read + mutation per session state --------------------
  // Revoke and expire before probing those principals.
  await setAdmin(revoked.address, 0);
  await db("UPDATE sessions SET expires_at = ? WHERE wallet_address = ?", Date.now() - 1000, expired.address.toLowerCase());
  await db("UPDATE sessions SET expires_at = ? WHERE wallet_address = ?", Date.now() - 1000, expired.address);

  const CASES = [
    ["administrator", admin.cookie,   200],
    ["ordinary user", regular.cookie, 403],
    ["flag revoked",  revoked.cookie, 403],
    ["session expired", expired.cookie, 401],
    ["signed out",    undefined,      401],
    ["tampered cookie", (admin.cookie || "").replace(/.$/, (c) => (c === "a" ? "b" : "a")), 401],
  ];
  for (const [label, cookie, want] of CASES) {
    const read = await call("/api/admin/users?limit=5", { cookie });
    check(`GET /api/admin/users · ${label} → ${want}`, read.status === want, read.status);
    const mut = await call(`/api/admin/users/${regularId}`, { cookie, method: "PATCH", body: { note: "fixture note" } });
    check(`PATCH /api/admin/users/{id} · ${label} → ${want}`, mut.status === want, mut.status);
    if (want !== 200) {
      check(`${label}: denied bodies carry no admin data`,
        leaks(read.json).length === 0 && leaks(mut.json).length === 0, [leaks(read.json), leaks(mut.json)]);
    }
  }
  const notes = await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM admin_notes WHERE user_id = ?").bind(regularId).first();
  check("only the administrator's mutation was applied (one note)", notes.n === 1, notes);

  // ---- page gate, driven by the real responses ------------------------------
  await setAdmin(revoked.address, 1);   // restore so it can boot, then revoke mid-session

  const pAdmin = await bootPage({ cookie: admin.cookie });
  check("page: administrator sees the console, not the gate",
    !pAdmin.dom.gateShown(), pAdmin.dom.gateTitle());
  check("page: administrator's users table is loaded from /api/admin/users",
    pAdmin.requests.some((r) => r.path.startsWith("/api/admin/users")) &&
    pAdmin.dom.el("#users-table tbody").innerHTML.includes("data-user-id") && /admin/.test(pAdmin.dom.el("#admin-me").innerHTML) && !/@|email/i.test(pAdmin.dom.el("#admin-me").innerHTML),
    pAdmin.requests);

  // The four read-only pages are behind a server switch, off by default: a link
  // to them may not appear before the server says that it serves them.
  {
    const probes = (p) => p.requests.filter((r) => r.path === "/api/admin/nodes").length;
    check("page: switched off, no link to the read-only pages; asked once", pAdmin.dom.el("#admin-pages").hidden === true && probes(pAdmin) === 1 && !pAdmin.dom.gateShown(), pAdmin.requests);
    env.ADMIN_CONSOLE_READS_ENABLED = "true";
    const pOn = await bootPage({ cookie: admin.cookie });
    check("page: switched on, the links are there; asked once", pOn.dom.el("#admin-pages").hidden === false && probes(pOn) === 1, pOn.requests);
    delete env.ADMIN_CONSOLE_READS_ENABLED;
    const lost = await bootPage({ cookie: admin.cookie, fail: "/api/admin/nodes" });
    check("page: no answer about them, no link, and the console stays open", lost.dom.el("#admin-pages").hidden === true && !lost.dom.gateShown());
  }

  // #757: the buttons for a send with no known outcome reach the real route.
  {
    await db("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, is_active, created_at, updated_at) VALUES ('r_s', ?, '0x1', 'health_factor', '{}', 1, 1, 1)", regularId);
    await db("INSERT INTO alert_deliveries (id, rule_id, user_id, fired_at, status, payload_json) VALUES ('d_s', 'r_s', ?, 1000, 'sending', '{}')", regularId);
    const pAlerts = await bootPage({ cookie: admin.cookie });
    await pAlerts.clickTab("alerts");
    const html = pAlerts.dom.el("#alerts-table tbody").innerHTML;
    check("page: an unconfirmed send offers its two outcomes and no replay", html.includes('data-act="delivered"') && html.includes('data-act="not_delivered"') && !html.includes('data-act="replay"'), html);
    const click = async (act) => {
      const btn = { dataset: { act }, disabled: false };
      pAlerts.dom.listeners.get("#alerts-table tbody:click")({ target: { closest: (s) => (s.startsWith("tr") ? { dataset: { id: "d_s" } } : btn) } });
      await settle();
    };
    const row = () => env.HEALTH_DB.prepare("SELECT status, reason FROM alert_deliveries WHERE id = 'd_s'").first();
    await click("not_delivered");
    check("page: cancelling the reason records nothing", (await row()).status === "sending", await row());
    pAlerts.answer = "fixture: receiver has no record";
    await click("not_delivered");
    check("page: with a reason the outcome is recorded", (await row()).reason === "confirmed_not_delivered" && (await row()).status === "failed", await row());
  }

  const pRegular = await bootPage({ cookie: regular.cookie });
  check("page: ordinary user gets 'Admin access only'",
    pRegular.dom.gateTitle() === "Admin access only", pRegular.dom.gateTitle());
  check("page: ordinary user's header says signed in without admin access, not 'Not signed in' (#1032)",
    pRegular.dom.el("#admin-me").innerHTML.includes("Signed in · no admin access"), pRegular.dom.el("#admin-me").innerHTML);
  check("page: ordinary user triggers no /api/admin/* request",
    !pRegular.requests.some((r) => r.path.startsWith("/api/admin/")), pRegular.requests);

  const pOut = await bootPage({});
  check("page: signed out gets 'Sign in required'",
    pOut.dom.gateTitle() === "Sign in required", pOut.dom.gateTitle());

  check("page: signed out: the way to sign in leads back to the console",
    pOut.dom.el("#admin-gate-cta").href === "/account/?next=%2Fadmin%2F" && pOut.dom.el("#admin-gate-cta").textContent === "Sign in", pOut.dom.el("#admin-gate-cta").href);
  check("page: signed-out header says 'Not signed in'",
    pOut.dom.el("#admin-me").innerHTML.includes("Not signed in"), pOut.dom.el("#admin-me").innerHTML);

  // The gate is toggled only through the hidden attribute, so its CSS must
  // not outrank [hidden] (#1032: display:grid kept it on screen for admins).
  {
    const css = (await import("node:fs")).readFileSync(new URL("../assets/css/admin.css", import.meta.url), "utf8");
    check("css: .ds-admin__gate[hidden] is display:none",
      /\.ds-admin__gate\[hidden\]\s*\{\s*display:\s*none/.test(css));
  }

  const pExpired = await bootPage({ cookie: expired.cookie });
  check("page: expired session gets 'Sign in required'",
    pExpired.dom.gateTitle() === "Sign in required", pExpired.dom.gateTitle());

  const meAdminBody = JSON.parse(meAdmin.text);
  const variants = [
    ["numeric 1 (the legacy assumption)", { ...meAdminBody, user: { ...meAdminBody.user, is_admin: 1 } }],
    ["string \"true\"", { ...meAdminBody, user: { ...meAdminBody.user, is_admin: "true" } }],
    ["field missing", { ...meAdminBody, user: { ...meAdminBody.user, is_admin: undefined } }],
    ["success:false with is_admin true", { ...meAdminBody, success: false }],
  ];
  for (const [label, body] of variants) {
    const p = await bootPage({ cookie: admin.cookie, meOverride: { status: 200, text: JSON.stringify(body) } });
    check(`page: /api/auth/me with is_admin ${label} is not admin`,
      p.dom.gateShown() && !p.requests.some((r) => r.path.startsWith("/api/admin/")), p.dom.gateTitle());
  }
  const pMalformed = await bootPage({ cookie: admin.cookie, meOverride: { status: 200, text: "<html>oops" } });
  check("page: malformed /api/auth/me never opens the console",
    pMalformed.dom.gateShown() && !pMalformed.requests.some((r) => r.path.startsWith("/api/admin/")), pMalformed.dom.gateTitle());
  const pDown = await bootPage({ cookie: admin.cookie, meOverride: { status: 503, text: "{}" } });
  check("page: unreachable /api/auth/me shows the sign-in gate",
    pDown.dom.gateTitle() === "Sign in required", pDown.dom.gateTitle());
  check("page: unreachable /api/auth/me does not claim that the session has ended",
    /could not check whether you are signed in/.test(pDown.dom.el("#admin-gate-msg").textContent), pDown.dom.el("#admin-gate-msg").textContent);

  // Revoked mid-session: the console opened, then the flag was cleared.
  const pRevoked = await bootPage({ cookie: revoked.cookie });
  check("page: revoked-later administrator first sees the console", !pRevoked.dom.gateShown(), pRevoked.dom.gateTitle());
  const hadRows = pRevoked.dom.el("#users-table tbody").innerHTML.includes("data-user-id");
  await setAdmin(revoked.address, 0);
  await pRevoked.clickTab("audit");
  check("page: next admin call after revocation (403) returns to the gate",
    pRevoked.dom.gateTitle() === "Admin access only", pRevoked.dom.gateTitle());
  check("page: no stale admin rows remain after revocation",
    hadRows && !pRevoked.dom.tbodies.some((t) => t.innerHTML.includes("data-user-id") || t.innerHTML.includes("0x")),
    pRevoked.dom.tbodies.map((t) => t.innerHTML.slice(0, 80)));

  // Expired mid-session: the session row lapses while the page is open.
  const late = await signIn(0x95);
  await setAdmin(late.address, 1);
  const pLate = await bootPage({ cookie: late.cookie });
  check("page: administrator with a live session sees the console", !pLate.dom.gateShown(), pLate.dom.gateTitle());
  await db("UPDATE sessions SET expires_at = ? WHERE wallet_address = ?", Date.now() - 1000, late.address);
  await db("UPDATE sessions SET expires_at = ? WHERE wallet_address = ?", Date.now() - 1000, late.address.toLowerCase());
  await pLate.clickTab("health");
  check("page: next admin call after expiry (401) returns to the sign-in gate",
    pLate.dom.gateTitle() === "Sign in required", pLate.dom.gateTitle());
  check("page: no stale admin rows remain after expiry",
    !pLate.dom.tbodies.some((t) => t.innerHTML.includes("data-user-id")) &&
    pLate.dom.el("#health-body").innerHTML === "",
    pLate.dom.tbodies.map((t) => t.innerHTML.slice(0, 80)));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
