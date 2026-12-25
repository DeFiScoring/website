// C14: after each action by keyboard, focus must land on the result, not on BODY.
//   NODE_PATH=$(npm root -g) node C1.focus.cjs <repository root>
"use strict";
const path = require("node:path"), { pathToFileURL } = require("node:url");
const root = path.resolve(process.argv[2] || ".");
const H = require(path.join(root, "test/browser-harness.cjs"));
const { chromium } = require("playwright");
const K = "K4DPortfolioPhone";
// [board, width, query, steps before (clicks; {set,to}), button pressed with Enter, id that must have focus]
const T = [
  ["F18Phone", 390, "scenario=unavail", [], "Retry the OF-3 price read", "bn"],
  ["F18Phone", 390, "scenario=empty", [], "Open Book North instead", "bn"],
  ["F18Desk", 1440, "scenario=unavail", [], "Retry the OF-3 price read", "bn"],
  ["F18Desk", 1440, "scenario=empty", [], "Open Book North instead", "bn"],
  ["F18Desk", 1440, "", [], "Submit IP-v4 for review", "subMsg"],
  ["F18Desk", 1440, "", [{ set: "sSTK-A price change, %", to: "-30" }], "Save as new version of SB-2", "saveMsg"],
  ["F18Import", 1440, "", [], "Check rows", "rvH"],
  ["F18Import", 1440, "", ["Check rows"], "Back to mapping", "mapH"],
  ["F18Import", 1440, "", ["Check rows"], "Import 3 rows", "impDone"],
  ["F18Import", 1440, "", ["Check rows", "Import 3 rows"], "Undo import IMP-1", "impDone"],
  ["F18Import", 1440, "", ["Check rows", "Import 3 rows", "Undo import IMP-1"], "Review the file again", "csvH"],
  ["F18Import", 1440, "", [], "Add to Book North", "mErr"],
  ["F18Import", 1440, "", [], "Watch address", "wMsg"],
  [K, 390, "", ["Map"], "Check rows", "rvH"],
  [K, 390, "", ["Map", "Check rows"], "Back", "fH"],
  [K, 390, "", ["Review"], "Back to mapping", "fH"],
  [K, 390, "", ["Map", "Check rows"], "Import 3 rows", "dH"],
  [K, 390, "", ["Map", "Check rows", "Import 3 rows"], "Undo import IMP-1", "dH"],
  [K, 390, "", ["Map", "Check rows", "Import 3 rows", "Undo import IMP-1"], "Review the file again", "rvH"],
  [K, 390, "", ["Map", "Check rows", "Import 3 rows", "Undo import IMP-1", "Map", { set: "Custodian · optional", to: "(not mapped)" }, "Result"], "Review the file again", "nrH"],
  [K, 390, "scenario=empty", ["Map"], "Choose another file", "fH"],
  [K, 390, "", [], "Add to Book North", "mMsg"],
];
(async () => {
  const b = await chromium.launch(H.chromiumLaunchOptions());
  const cx = await b.newContext(); await cx.route(/^https?:/, (r) => r.abort());
  let failed = 0;
  for (const [board, width, query, before, press, want] of T) {
    const p = await cx.newPage(); p.setDefaultTimeout(4000);
    let got = "", load = "";
    try {
      await p.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
      await p.goto(pathToFileURL(path.join(root, "prototype/713/pass3", board + ".html")).href + (query ? "?" + query : ""), { waitUntil: "load" });
      load = await p.evaluate(() => document.activeElement.tagName);
      const btn = (n) => p.getByRole("button", { name: n, exact: true }).first();
      for (const s of before) { if (s.set) { const f = p.getByLabel(s.set, { exact: true }).first(); if (await f.evaluate((e) => e.tagName === "SELECT")) await f.selectOption(s.to); else await f.fill(s.to); } else await btn(s).click(); }
      await btn(press).focus(); await p.keyboard.press("Enter"); await p.waitForTimeout(100);
      got = await p.evaluate(() => { const a = document.activeElement; return a.id || a.tagName; });
    } catch (e) { got = e.message.split("\n")[0]; }
    const ok = got === want && load === "BODY"; if (!ok) failed++;
    console.log((ok ? "PASS" : "FAIL") + "  " + board + ": " + press + " -> " + got + (ok ? "" : " (wanted " + want + ")"));
    await p.close();
  }
  await b.close(); console.log(T.length - failed + " of " + T.length + " passed"); process.exit(failed ? 1 : 0);
})();
