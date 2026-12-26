// The Privacy page's telemetry switch and the code that sends telemetry agree
// about what the person chose. Runs both scripts on one invented browser store.
// Standalone: node test/telemetry-consent.mjs
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const pageJs = read("account/privacy.html").split("<script>")[1].split("</script>")[0], logger = read("assets/js/market-data-logger.js");
const KEY = "defi:intel:consent", results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail))); };

async function visit(stored) {
  const store = new Map(stored == null ? [] : [[KEY, stored]]), els = {}, sent = [], on = {}, disk = { full: false };
  const el = (id) => (els[id] ||= { dataset: {}, parentNode: {}, textContent: "", addEventListener(t, f) { this[t] = f; } });
  const localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { if (disk.full) throw new Error("full"); store.set(k, v); }, removeItem: (k) => store.delete(k) };
  const window = { DefiWallet: { address: "0x" + "a".repeat(40) }, dispatchEvent() {}, addEventListener(t, f) { on[t] = f; }, crypto: webcrypto };
  const ctx = vm.createContext({ window, localStorage, document: { getElementById: el, addEventListener(t, f) { if (t === "DOMContentLoaded") f(); } }, crypto: webcrypto, TextEncoder, Uint8Array, CustomEvent: class {}, setTimeout() {}, console, navigator: {}, fetch: async (...a) => { sent.push(a); return { ok: true }; } });
  vm.runInContext(logger, ctx); vm.runInContext(pageJs, ctx);
  const sends = async (type) => { const n = sent.length; await window.DefiIntel.log(type, {}); await new Promise((r) => setTimeout(r, 5)); return sent.length > n; };
  return { shown: () => el("pref-usage").checked, turn: (on) => { el("pref-usage").checked = on; el("pref-usage").change(); }, sends, choose: (v) => window.DefiIntel.setConsent(v), fire: (t) => on[t]?.({}), disk, saved: () => /^Saved/.test(el("pref-usage-note").textContent) };
}
for (const stored of [null, "on", "off", "granted", "denied"]) {
  const v = await visit(stored), sends = await v.sends("a");
  check(`stored ${stored}: the switch shows what happens (${sends ? "sent" : "nothing sent"})`, v.shown() === sends && sends === (stored === "on"), [v.shown(), sends]);
}
const v = await visit(null);
v.turn(true); check("turned on: telemetry is sent", await v.sends("b"));
v.turn(false); check("turned off: nothing is sent", !(await v.sends("c")));
v.choose("on"); check("agreed in the dashboard banner: sent, until the switch is turned off", await v.sends("d") && (v.turn(false), !(await v.sends("e"))));
v.choose("on"); v.fire("storage"); check("agreed in another tab: an open Privacy page follows", v.shown() && await v.sends("f"));
v.choose("off"); v.fire("pageshow"); check("an old copy of the page is brought up to date", !v.shown());
{ const w = await visit("on"); w.disk.full = true; w.turn(false); check("storage full: turning off still stops it", !w.shown() && !(await w.sends("g"))); }
{ const w = await visit("off"); w.disk.full = true; w.turn(true); check("storage full: turning on is not called saved", !w.shown() && !w.saved() && !(await w.sends("h"))); }
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
