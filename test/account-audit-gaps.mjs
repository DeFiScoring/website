// Two small design gaps (#713): what a person reads when a wallet cannot be linked (U041),
// and the audit list by protocol (U021). Synthetic only; no network.
import fs from "node:fs";
import vm from "node:vm";
import { chromium } from "playwright";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

// ---- U041: the real auth.js, with a server that answers as asked
async function linkWith({ nonce = { success: true, nonce: "n1" }, link, unlink, sign = async () => "0x" + "ab".repeat(65) }) {
  const answers = { "/api/auth/me": { success: true, user: { id: "usr_a", primary_wallet: "0x" + "11".repeat(20) } }, "/api/wallets": { success: true, wallets: [] } };
  const w = { location: { href: "https://fixture.invalid/", origin: "https://fixture.invalid", host: "fixture.invalid" }, addEventListener() {}, console: { ...console, error() {}, warn() {} }, URL, setTimeout, clearTimeout };
  w.window = w; w.globalThis = w; w.document = { addEventListener() {}, visibilityState: "visible" };
  w.fetch = async (url, o = {}) => {
    const p = new URL(url, w.location.href).pathname;
    const body = p === "/api/auth/nonce" ? nonce : p === "/api/wallets/link" ? link : o.method === "DELETE" ? unlink : answers[p] ?? { success: false, error: "not_found" };
    return { ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  vm.runInNewContext(read("assets/js/auth.js"), w);
  await w.DefiAuth.init();
  const addr = "0x" + "22".repeat(20);
  try { await (unlink ? w.DefiAuth.unlinkWallet(addr) : w.DefiAuth.linkWallet(addr, sign)); return null; } catch (e) { return e; }
}
const owned = await linkWith({ link: { success: false, error: "wallet_owned_by_another_user" } });
check("a wallet of another account: says so and what to do next", /another account/.test(owned?.message) && /Sign in with that wallet/.test(owned.message) && /contact support/.test(owned.message), owned?.message);
check("the machine reason stays on the error, not in the text", owned?.code === "wallet_owned_by_another_user" && !/_/.test(owned.message), owned?.message);
const limit = await linkWith({ link: { success: false, error: "wallet_limit_reached", current_tier: "free" } });
check("the wallet limit keeps the detail the picker reads", limit?.detail?.error === "wallet_limit_reached" && limit.detail.current_tier === "free", limit?.detail);
const odd = await linkWith({ link: { success: false, error: "D1_ERROR: near \"x\"" } });
check("an unknown reason is not shown as it is", odd && !/D1_ERROR/.test(odd.message) && /Try again/.test(odd.message), odd?.message);
const proto = await linkWith({ link: { success: false, error: "constructor" } });
check("a reason named like a built-in is unknown too", /Try again/.test(proto?.message), proto?.message);
const none = await linkWith({ sign: async () => null, link: { success: true } });
check("no signature: nothing changed", none?.code === "user_rejected_signature" && /nothing changed/.test(none.message), none?.message);
const main = await linkWith({ unlink: { success: false, error: "cannot_unlink_primary_wallet" } });
check("unlinking the main wallet is explained", /main wallet/.test(main?.message), main?.message);
check("control: a good link does not fail", await linkWith({ link: { success: true, wallet: {} } }) === null, null);
for (const code of [...read("worker/handlers/wallets.js").matchAll(/error: "(wallet_owned_by_another_user|wallet_limit_reached|recent_signin_required|cannot_unlink_primary_wallet|last_signin_method)"/g)].map((m) => m[1]))
  check(`the server's ${code} has its own text`, read("assets/js/auth.js").includes(`    ${code}: "`), code);

// ---- U021: the real page body and script
const html = read("dashboard/audits.html").replace(/^---[\s\S]*?---/, "");
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {});
for (const width of [1440, 390, 320]) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await page.setContent(`<!doctype html><html lang="en"><body style="margin:0">${html}</body></html>`);
  await page.addScriptTag({ content: read("assets/js/audits-filter.js") }); // the page loads it by URL
  const at = (n) => `${width}: ${n}`;
  const state = () => page.evaluate(() => {
    const all = [...document.querySelectorAll(".recent-audits tbody tr")];
    return { all: all.length, shown: all.filter((r) => r.offsetParent).map((r) => r.cells[0].textContent.trim()), text: document.querySelector("[data-protocol-count]").textContent,
      options: [...document.querySelectorAll("#audit-protocol option")].map((o) => o.value), names: [...new Set(all.map((r) => r.cells[0].textContent.trim()))] };
  });
  const first = await state();
  check(at("every report is shown at first"), first.shown.length === first.all && first.text === `Showing ${first.all} of ${first.all} reports.`, first.text);
  check(at("the choices are exactly the protocols in the table"), first.options[0] === "" && JSON.stringify(first.options.slice(1)) === JSON.stringify([...first.names].sort()), first.options);
  const pick = page.getByLabel("Protocol", { exact: true });
  await pick.selectOption("Compound V3");
  const one = await state();
  check(at("one protocol shows only its own reports, and says how many"), one.shown.length > 0 && one.shown.every((p) => p === "Compound V3") && one.text === `Showing ${one.shown.length} of ${one.all} reports for Compound V3.`, one);
  await pick.selectOption("");
  check(at("all of them come back"), (await state()).shown.length === first.all, null);
  const box = await pick.boundingBox();
  check(at("the control is 44 px high and inside the page"), box.height >= 44 && box.x >= 0 && box.x + box.width <= width, box);
  await page.close();
}
const plain = await (await browser.newContext({ javaScriptEnabled: false })).newPage();
await plain.setContent(html);
check("without scripts every report is visible and the filter is not", await plain.locator("[data-protocol-filter]").isHidden() && await plain.locator(".recent-audits tbody tr").first().isVisible(), null);
await browser.close();
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
