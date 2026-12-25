// node B.focus.cjs <repository root>: each action by keyboard, then where focus landed.
"use strict";
const path = require("node:path"), { pathToFileURL } = require("node:url");
const root = path.resolve(process.argv[2]);
const H = require(path.join(root, "test/browser-harness.cjs"));
const { chromium } = require("playwright");
const A = [
  ["W14Phone", "scenario=failed", 390, [], "Retry the read", "bn"],
  ["W14Desk", "scenario=failed", 1440, [], "Retry the read", "bn"],
  ["W14Desk", "scenario=recovered", 1440, [], "Open the first observed transaction", "evH"],
  ["C16Phone", "scenario=depth", 390, [], "Retry the depth read", "bn"],
  ["C16Phone", "scenario=depth", 390, ["Shocks"], "Retry the depth read", "bn"],
  ["C16Desk", "scenario=depth", 1440, [], "Retry the DX-2 read", "bn"],
  ["C16Depeg", "scenario=failed", 1440, [], "Retry the DX-6 read", "bn"],
  ["S17Phone", "scenario=unavail", 390, [], "Retry the CU-2 read", "bn"],
  ["S17Phone", "scenario=empty", 390, [], "Open RWA-TB1 instead", "bn"],
  ["S17Dossier", "scenario=unavail", 1440, [], "Retry the CU-2 read", "bn"],
  ["S17Nft", "", 1440, ["Source unavailable"], "Retry the MS-1 listings read", "bn"],
];
(async () => {
  const b = await chromium.launch(H.chromiumLaunchOptions()), ctx = await b.newContext();
  await ctx.route(/^https?:/, (r) => r.abort());
  let bad = 0;
  const say = (ok, s) => { if (!ok) bad++; console.log((ok ? "PASS" : "FAIL") + "  " + s); };
  const url = (p, q) => pathToFileURL(path.join(root, "prototype/713/pass3", p + ".html")).href + (q ? "?" + q : "");
  const press = async (pg, name) => { const x = pg.getByRole("button", { name, exact: true }).first(); await x.focus({ timeout: 4000 }); await pg.keyboard.press("Enter"); await pg.waitForTimeout(60); };
  for (const [p, q, w, pre, act, want] of A) {
    const pg = await ctx.newPage();
    try {
      await pg.setViewportSize({ width: w, height: 900 });
      await pg.goto(url(p, q));
      const load = await pg.evaluate(() => document.activeElement.localName);
      for (const s of pre) await press(pg, s);
      await press(pg, act);
      const at = await pg.evaluate(() => { const e = document.activeElement; return { id: e.id, tag: e.localName, t: e.textContent.trim().slice(0, 50) }; });
      say(at.id === want && load === "body", `${p} ${q}: ${act} -> ${at.tag}#${at.id} "${at.t}"`);
    } catch (e) { say(false, `${p} ${q}: ${act} -> ${e.message.split("\n")[0]}`); }
    await pg.close();
  }
  // B11 needs real links, which the case format cannot follow.
  for (const [from, via] of [["", "S17Nft"], ["", "S17Phone"], ["scenario=denied", "S17Nft"]]) {
    const pg = await ctx.newPage();
    try {
      pg.setDefaultTimeout(4000);
      await pg.setViewportSize({ width: 1440, height: 900 });
      await pg.goto(url("S17Dossier", from));
      await pg.selectOption("#cl", "C-022"); await pg.selectOption("#pe", "nov");
      await pg.locator("nav[aria-label=Destinations] button").first().click();
      const follow = async (sel) => { await pg.locator(sel).first().focus(); await Promise.all([pg.waitForNavigation(), pg.keyboard.press("Enter")]); return pg.evaluate(() => document.getElementById("dc-root").innerText); };
      const mid = await follow(`a[href^="${via}"]`);
      const back = await follow('a[href^="S17Dossier"]');
      const role = !from || (back.includes("Member view") && !/998,500|1,002,000/.test(back));
      say(/C-022[^\n]*1–30 Nov 2026/.test(mid) && back.includes("Back from here returns to Book South · C-022 · 1–30 Nov 2026 · selection RWA asset risk") && role, `S17Dossier ${from} -> ${via} -> back keeps client, period, destination and role`);
      await pg.goBack(); await pg.goBack();
      const hist = await pg.evaluate(() => document.getElementById("dc-root").innerText);
      say(hist.includes("returns to Book South · C-022 · 1–30 Nov 2026 · selection RWA asset risk"), `S17Dossier ${from} -> ${via}: browser Back keeps them too`);
    } catch (e) { say(false, `S17Dossier ${from} -> ${via}: ${e.message.split("\n")[0]}`); }
    await pg.close();
  }
  // B12: the filter field must name the filter that is applied, also after a state change.
  {
    const pg = await ctx.newPage();
    await pg.goto(url("W14Phone", "scenario=partial"));
    await pg.selectOption("#flt", "liq"); await pg.waitForTimeout(60);
    const a = await pg.inputValue("#flt");
    await press(pg, "Next state");
    const c = await pg.inputValue("#flt");
    await press(pg, "My Score"); await press(pg, "History");
    const d = await pg.inputValue("#flt");
    say(a === "liq" && c === "liq" && d === "all", `W14Phone filter field shows the applied filter: ${a}, ${c} after a state change, ${d} after changing tab`);
    await pg.close();
  }
  await b.close();
  process.exit(bad ? 1 : 0);
})();
