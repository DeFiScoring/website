// The one answer to "which wallet does this page describe": the real auth.js
// and wallet-connect.js, with the session and the linked wallets answered by a
// stub. A failing or silent service is not "signed out", and an account without
// a wallet is not an account that could not be read.
import fs from "node:fs";
import vm from "node:vm";
import { suiteResult } from "./lib/suite-result.mjs";

const read = (f) => fs.readFileSync(new URL("../assets/js/" + f, import.meta.url), "utf8");
const AUTH_SRC = read("auth.js"), WALLET_SRC = read("wallet-connect.js");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), C = "0x" + "c3".repeat(20);
const me = (primary) => ({ success: true, user: { id: "u", primary_wallet: primary, is_admin: false }, subscription: { tier: "free" } });
const linked = (...list) => ({ success: true, wallets: list.map((a, i) => ({ wallet_address: a, is_primary: i ? 0 : 1 })) });
const tick = () => new Promise((r) => setImmediate(r));

/**
 * answers: { me, wallets }, each a body, { status, body }, an Error (no answer
 * at all) or a promise of one. Listeners on window that capture run before the
 * ones on document, as in a browser.
 */
function load({ answers, stored = null, ethereum }) {
  const store = new Map(stored ? [["defi.wallet", stored]] : []);
  const on = { win: [], winCapture: [], doc: [] };
  const sent = [], timers = [];
  const call = (list, e) => list.filter((l) => l.type === e.type).forEach((l) => l.fn(e));
  const document = {
    visibilityState: "visible",
    addEventListener: (type, fn) => on.doc.push({ type, fn }),
    dispatchEvent(e) { sent.push(e.type); call(on.winCapture, e); call(on.doc, e); return true; },
  };
  const window = {
    document, ethereum,
    location: { href: "https://site.test/dashboard/", origin: "https://site.test", host: "site.test" },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    addEventListener: (type, fn, capture) => (capture ? on.winCapture : on.win).push({ type, fn }),
    dispatchEvent(e) { call(on.win, e); return true; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    fetch: async (url) => {
      const a = await answers[String(url).endsWith("/api/auth/me") ? "me" : "wallets"];
      if (a instanceof Error) throw a;
      const { status, body } = a && "status" in a ? a : { status: 200, body: a };
      return new Response(JSON.stringify(body || { success: false, error: "stubbed" }), { status });
    },
    console: { warn() {}, error() {}, log() {} },
    CustomEvent, Event, URL, Response,
  };
  window.window = window;
  if (stored) window.DefiState = { wallet: stored };   // what state.js reads back
  vm.createContext(window);
  vm.runInContext(AUTH_SRC, window);
  vm.runInContext(WALLET_SRC, window);
  return { window, document, sent, timers, wallet: window.DefiWallet, auth: window.DefiAuth,
    now: () => JSON.parse(JSON.stringify(window.DefiWallet.pageWallet())) };
}
const is = (got, status, wallet, signedIn) => got.status === status && got.wallet === wallet && got.signedIn === signedIn;

// ---- what each answer of the session means ----------------------------------
for (const [name, answers, stored, want] of [
  ["signed in: the account's wallet", { me: me(A), wallets: linked(A, B) }, null, ["wallet", A, true]],
  ["signed in: an address of an earlier visit that is not linked is not used", { me: me(A), wallets: linked(A) }, C, ["wallet", A, true]],
  ["signed in without a primary wallet: the first linked one", { me: me(null), wallets: linked(B) }, null, ["wallet", B, true]],
  ["signed in, no wallet linked: said as that", { me: me(null), wallets: linked() }, null, ["none-linked", null, true]],
  ["signed in, linked wallets not read, none known: not \"none linked\"", { me: me(null), wallets: { status: 500 } }, null, ["unreadable", null, true]],
  ["signed in, linked wallets not read: the account's own wallet still counts", { me: me(A), wallets: { status: 500 } }, null, ["wallet", A, true]],
  ["signed out", { me: { status: 401 } }, null, ["signed-out", null, false]],
  ["the session service failed: not \"signed out\"", { me: { status: 503 } }, null, ["unreadable", null, false]],
  ["the session service cannot be reached: not \"signed out\"", { me: new Error("offline") }, null, ["unreadable", null, false]],
]) {
  const S = load({ answers, stored });
  const before = S.now();
  await S.auth.init();
  check(name, is(before, "checking", null, false) && is(S.now(), ...want), { before, after: S.now() });
}

// ---- a service that does not answer, and one that recovers ------------------
{
  let answer;
  const S = load({ answers: { me: new Promise((r) => (answer = r)), wallets: linked(A) } });
  const seen = [];
  S.wallet.onPageWallet((p) => seen.push(p.status));
  await tick();
  check("no answer yet: still checking", S.now().status === "checking" && seen.join() === "checking", seen);
  const wait = S.timers.find((t) => t.ms >= 5000);
  check("there is an end to the waiting", !!wait && wait.ms <= 15000, S.timers.map((t) => t.ms));
  wait.fn();
  check("no answer in time: not readable, and the page hears it", S.now().status === "unreadable" && seen.join() === "checking,unreadable", seen);
  answer(me(A));
  await S.auth.init();
  check("a late answer still counts", is(S.now(), "wallet", A, true) && seen.join() === "checking,unreadable,wallet", seen);
}
{
  const answers = { me: { status: 503 }, wallets: linked(A) };
  const S = load({ answers });
  await S.auth.init();
  const failing = [S.now().status, S.auth.snapshot().error];
  answers.me = me(A);
  await S.auth.refresh();
  check("asked again after a failure: the wallet, and no error left", failing[0] === "unreadable" && !!failing[1] && is(S.now(), "wallet", A, true) && S.auth.snapshot().error === null, { failing, now: S.now() });
  answers.me = { status: 401 };
  await S.auth.refresh();
  check("then signed out: no error either", is(S.now(), "signed-out", null, false) && S.auth.snapshot().error === null, S.now());
}

{
  const answers = { me: new Promise(() => {}), wallets: linked(A) };   // the first check never gets its answer
  const S = load({ answers });
  S.auth.init();
  await tick();
  answers.me = me(A);
  await S.auth.refresh();
  check("asked again while the first check still waits: the new answer counts", is(S.now(), "wallet", A, true), S.now());
}

{
  // Answers that overtake each other. `open[i](body)` answers the i-th check.
  const overtaken = async (late, { later = me(B) } = {}) => {
    // The page's first check starts with the script.
    const open = [], waiting = () => new Promise((r) => open.push(r));
    const answers = { me: waiting(), wallets: linked(B) }, S = load({ answers }), seen = [];
    S.auth.subscribe((s) => seen.push([s.isSignedIn, s.wallets.length, s.walletsError]));
    const first = S.auth.init();
    await tick();
    answers.me = waiting();
    const second = S.auth.refresh().catch(() => {});
    await tick();
    open[1](later);
    await second;
    const told = S.now();
    open[0](late);
    await first;
    return { S, told, seen, now: S.now(), snap: S.auth.snapshot() };
  };
  const out = await overtaken({ status: 401 });
  check("an answer older than the last one changes nothing: signed out, then signed in", is(out.told, "wallet", B, true) && is(out.now, "wallet", B, true) && out.snap.wallets.length === 1, out.now);
  const gone = await overtaken(me(A), { later: { status: 401 } });
  check("an answer older than the last one changes nothing: signed in, then signed out", is(gone.now, "signed-out", null, false) && gone.snap.wallets.length === 0, gone.now);
  const dead = await overtaken(new Error("offline"));
  check("a check that fails after a later one was answered leaves no error", dead.snap.error === null && is(dead.now, "wallet", B, true), dead.snap);
  check("an older answer is not told to the page either", out.seen.every((x) => x.join() === "true,1,"), out.seen);
  const kept = await overtaken(me(A), { later: new Error("offline") });
  check("a later check without an answer does not take the place of an earlier one that gets it", is(kept.now, "wallet", A, true), kept.now);
}
{
  const answers = { me: me(A), wallets: linked(A) }, S = load({ answers });
  await S.auth.init();
  let open;
  answers.me = new Promise((r) => (open = r));
  const asked = S.auth.refresh();
  await tick();
  answers.wallets = { status: 200, body: { success: true } };   // the answer to signing out
  await S.auth.signOut();
  open(me(A));
  await asked;
  check("signed out while a check was under way: its answer does not sign in again", is(S.now(), "signed-out", null, false), S.now());
}

// ---- the account bar's choice -----------------------------------------------
{
  const S = load({ answers: { me: me(A), wallets: linked(A, B) }, stored: C });
  await S.auth.init();
  const seen = [], changes = [], early = [];
  S.wallet.onPageWallet((p) => seen.push(p.wallet));
  S.wallet.on("change", (a) => changes.push(a));
  S.document.addEventListener("defi:wallet-changed", () => early.push(S.wallet.address));
  const pick = (w) => { S.window.DefiState = { wallet: w }; S.document.dispatchEvent(new CustomEvent("defi:wallet-changed", { detail: { wallet: w } })); };
  pick(A);
  pick(B);
  check("DefiWallet.address follows the account bar", S.wallet.address === B && S.window.userWallet === B && changes.join() === [A, B].join(), { address: S.wallet.address, changes });
  check("the page's own listeners already read the new address", early.join() === [A, B].join(), early);
  check("the event is followed, not sent a second time", S.sent.filter((t) => t === "defi:wallet-changed").length === 2, S.sent);
  check("a page hears each change once", seen.join() === [A, B].join(), seen);
  pick(B.toUpperCase().replace("0X", "0x"));
  check("the same address in other letters is no change", seen.length === 2 && changes.length === 2, { seen, changes });
  S.document.dispatchEvent(new CustomEvent("defi:wallet-changed", { detail: { wallet: null } }));
  check("a cleared choice leaves no address behind", S.wallet.address === null && S.window.userWallet === null, S.wallet.address);
}

// ---- a browser wallet -------------------------------------------------------
{
  const ethereum = { on() {}, request: async () => [C] };
  const S = load({ answers: { me: { status: 401 } }, ethereum });
  await S.auth.init();
  const seen = [];
  S.wallet.onPageWallet((p) => seen.push(p.status + ":" + p.wallet));
  await S.wallet.connectWith(ethereum);
  check("signed out, a wallet connected in this visit: that one, said once", is(S.now(), "wallet", C, false) && seen.join() === `signed-out:null,wallet:${C}`, seen);
  check("the provider to read with", S.wallet.provider === ethereum && load({ answers: { me: { status: 401 } } }).wallet.provider === null, null);
}

console.log(`\n${checked - failed}/${checked} passed`);
suiteResult(checked - failed, failed);
