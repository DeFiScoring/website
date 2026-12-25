// Focus after a click that removes, disables or replaces its own control (A14), by keyboard.
//   NODE_PATH=$(npm root -g) node A2.focus.cjs <repository root>
"use strict";
const path = require("node:path"), { pathToFileURL } = require("node:url");
const root = path.resolve(process.argv[2]);
const H = require(path.join(root, "test/browser-harness.cjs"));
const { chromium } = require("playwright");
// [board, query, steps before (clicked), action (focus + Enter), id focus must land on]
const T = [
  ["R13Phone", "scenario=compare", [], "Back to index · filters kept", "cnt13"],
  ["R13Phone", "scenario=delisted", [], "Back to index", "cnt13"],
  ["R13Phone", "", [], "Compare 2 peers", "cmp13"],
  ["R13Phone", "", [], "Open the dated record for sGOV-K", "gone13"],
  ["R13Phone", "scenario=failed", [], "Retry", "bn13"],
  ["R13Phone", "scenario=stale", [], "Open dated 12:00:00 snapshot", "bn13"],
  ["R13Phone", "scenario=offline", [], "Try to reconnect", "bn13"],
  ["R13Phone", "scenario=partial", [], "Read the missing supply again", "bn13"],
  ["R13Phone", "scenario=loading", [], "Finish loading (simulated)", "cnt13"],
  ["R13Phone", "scenario=empty", [], "Clear search and filters", "cnt13"],
  ["R13Phone", "", ["Chain: All"], "Base", "g-chain"],
  ["R13Phone", "scenario=compare", [], "Remove sUSD-C from comparison", "tray13"],
  ["R13Desk", "scenario=failed", [], "Retry the index read", "bn13"],
  ["R13Desk", "scenario=stale", ["Open dated 12:00:00 snapshot"], "Check again for newer data", "bn13"],
  ["R13Desk", "scenario=offline", [], "Try to reconnect", "bn13"],
  ["R13Desk", "scenario=partial", [], "Read the missing supply again", "bn13"],
  ["R13Desk", "scenario=loading", [], "Finish loading (simulated)", "co13"],
  ["R13Desk", "scenario=empty", [], "Clear search and filters", "co13"],
  ["R13Desk", "scenario=denied", [], "Open the public index", "idx13"],
  ["R13Desk", "", [], "Remove sUSD-B from comparison", "cm13"],
  ["K4DResearchDesk", "scenario=unav", [], "Try again", "bn"],
  ["K4DResearchDesk", "", [], "Save the open index comparison", "selH"],
  ["K4DResearchDesk", "scenario=empty", [], "Save the open index comparison", "selH"],
  ["K4DResearchDesk", "", [], "Delete SC-1", "undoB"],
  ["K4DResearchDesk", "", ["Delete SC-1"], "Undo delete", "selH"],
  ["K4DResearchDesk", "", ["Are the reserves enough to cover the supply?"], "Hand off to Reviewer 1", "handMsg"],
  ["K4DResearchDesk", "", ["#ck-CS-14", "#ck-LO-1", "#ck-SUP", { fill: "#nx", to: "2026-12-22" }], "Submit for sign-off", "rMsg"],
  ["K4DResearchDesk", "", ["#ck-CS-14", "#ck-LO-1", "#ck-SUP", { fill: "#nx", to: "2026-12-22" }, "Submit for sign-off", "Reviewer 1 · sign-off"], "Sign off with open dispute PoR-11", "rMsg"],
  ["K4DResearchDesk", "", ["#ck-CS-14", "#ck-LO-1", "#ck-SUP", { fill: "#nx", to: "2026-12-22" }, "Submit for sign-off", "Reviewer 1 · sign-off", "Sign off with open dispute PoR-11"], "Reset the prototype review", "rMsg"],
  ["K4DResearchDesk", "", ["#ck-CS-14", "#ck-LO-1", "#ck-SUP", { fill: "#nx", to: "2026-12-22" }, "Submit for sign-off", "Reviewer 1 · sign-off", { fill: "#cm", to: "Check the date." }], "Return with comment", "rMsg"],
  ["K4DResearchDesk", "", [{ fill: "#cm", to: "A note." }], "Add comment", "cm"],
];
(async () => {
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  let failed = 0;
  for (const [b, q, pre, act, want] of T) {
    const page = await browser.newPage({ viewport: { width: b === "R13Phone" ? 390 : 1440, height: b === "R13Phone" ? 844 : 900 } });
    page.setDefaultTimeout(3000);
    await page.route(/^https?:/, (r) => r.abort());
    let got = "";
    try {
      await page.goto(pathToFileURL(path.join(root, "prototype/713/pass3", b + ".html")).href + (q ? "?" + q : ""));
      if (await page.evaluate(() => document.activeElement !== document.body)) got = "focus moved on load; ";
      const btn = (n) => page.getByRole("button", { name: n, exact: true }).first();
      for (const s of pre) { if (s.fill) await page.locator(s.fill).fill(s.to); else await (s[0] === "#" ? page.locator(s) : btn(s)).click(); }
      await btn(act).focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(60);
      got += await page.evaluate(() => { const e = document.activeElement; return e.id || (e === document.body ? "BODY" : e.localName + " " + e.textContent.trim().slice(0, 40)); });
    } catch (e) { got += e.message.split("\n")[0]; }
    const ok = got === want; if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${b}${q ? "?" + q : ""}: "${act}" -> ${got}${ok ? "" : " (want " + want + ")"}`);
    await page.close();
  }
  await browser.close();
  console.log(`${T.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
