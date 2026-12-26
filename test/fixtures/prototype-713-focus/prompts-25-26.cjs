#!/usr/bin/env node
// Keyboard focus after each action (F14), plus the link targets of F11 and F13.
//   NODE_PATH=$(npm root -g) node F.focus.cjs <repository root>
// Every step focuses a control and presses Enter. The last step is the one tested.
"use strict";
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const ROOT = path.resolve(process.argv[2] || ".");
const H = require(path.join(ROOT, "test/browser-harness.cjs"));
const { chromium } = require("playwright");
const DUE = { fill: "What happened? (required)", to: "abc problem" };
// [page, width, query, steps, start of the text (or label) of the element that must hold focus]
const T = [
  ["K4AWatchPhone", 390, "", ["Dismiss welcome. Reopen it from Getting started"], "Getting started"],
  ["K4AWatchPhone", 390, "", ["Dismiss welcome. Reopen it from Getting started", "Getting started"], "Welcome · inline variant"],
  ["K4AWatchPhone", 390, "", ["Watch a public address"], "Watch a public address"],
  ["K4AWatchPhone", 390, "", ["Offline", "Retry connection"], "Reconnected at 12:03:40"],
  ["K4AWatchPhone", 390, "", ["Offline", "Retry connection", "Add watch"], "Add watch"],
  ["K4AWatchPhone", 390, "", ["Escalate", "Acknowledge INC-7"], "Acknowledged. Escalation stops"],
  ["K4AWatchPhone", 390, "", ["Escalate", "Advance clock to 12:10:00", "Advance clock to 12:20:00", "Advance clock to 12:35:00"], "Escalation stopped"],
  ["K4AWatchPhone", 390, "", ["Delivery", { check: "Use quiet hours" }, "Save"], "Saved in this prototype"],
  ["K4AWatchPhone", 390, "", ["Terms", { fill: "Find a term", to: "zzz" }, "Clear search"], "#pq"],
  ["K4AWatchDesk", 1440, "", ["Dismiss"], "Getting started"],
  ["K4AWatchDesk", 1440, "", ["Dismiss", "Getting started"], "Welcome · inline variant"],
  ["K4AWatchDesk", 1440, "", ["Acknowledge INC-7"], "Acknowledged. Escalation stops"],
  ["K4AWatchDesk", 1440, "", ["Acknowledge INC-7", "Restart at 12:05:00"], "Restart at 12:05:00"],
  ["K4AWatchDesk", 1440, "", ["Advance clock to 12:10:00", "Advance clock to 12:20:00", "Advance clock to 12:35:00"], "Escalation stopped"],
  ["K4AWatchDesk", 1440, "", [{ check: "Use quiet hours" }, "Discard changes"], "No unsaved changes"],
  ["K4AStressDesk", 1440, "", ["Add comparison to report draft"], "Added to the report draft"],
  ["K4AStressDesk", 1440, "", ["12:02:00 UTC", "Show dated comparison from 12:00:00 UTC"], "Hide dated view"],
  ["K4AStressDesk", 1440, "", ["12:02:00 UTC", "Show dated comparison from 12:00:00 UTC", "Hide dated view"], "Show dated comparison"],
  ["M25Phone", 390, "", ["Users Masked"], "Users"],
  ["M25Phone", 390, "", ["Users Masked", "All views"], "Users"],
  ["M25Phone", 390, "", ["Failure", "Users Masked", "Try again"], "Users"],
  ["M25Phone", 390, "", ["Stale", "Users Masked", "Reload this view"], "Loaded again at 12:02:00"],
  ["M25Phone", 390, "", ["Denied, then grant", "Request a 30-minute grant"], "Subscriptions"],
  ["M25Review", 390, "", ["Give second approval"], "PR-14 approved by Publisher 2"],
  ["M25Review", 390, "scenario=stale", ["Refresh now"], "Refreshed at 12:02:15"],
  ["M25Review", 390, "scenario=error", ["Try again"], "Registry loaded at 12:02:15"],
  ["M25Review", 390, "scenario=rollback", ["Propose rollback to hf-demo.1"], "Approve RB-3"],
  ["M25Registry", 1440, "", ["Publisher 2", "Give second approval"], "PR-14 approved by Publisher 2"],
  ["M25Registry", 1440, "", ["Publisher 2", "Give second approval", "Propose rollback to hf-demo.1"], "Approve RB-3"],
  ["M25Registry", 1440, "", ["Registry unavailable", "Try again"], "Versions"],
  ["M25Admin", 1440, "", ["Unavailable", "Try again"], "Users"],
  ["T26Phone", 390, "scenario=report", [DUE, "Send report"], "Report SUP-231 received"],
  ["T26Phone", 390, "scenario=report", ["Send report"], "#pds"],
  ["T26Phone", 390, "scenario=report", ["Simulate: offline when sending", DUE, "Send report"], "Not sent"],
  ["T26Phone", 390, "scenario=report", ["Simulate: offline when sending", DUE, "Send report", "Try sending again"], "Report SUP-231 received"],
  ["T26Phone", 390, "scenario=report", [DUE, "Send report", "Report another issue"], "Report an issue"],
  ["T26Phone", 390, "", ["Report an issue on this phone"], "Report an issue"],
  ["T26Phone", 390, "", ["Privacy, terms, accessibility and contact"], "Policies and contact"],
  ["T26Phone", 390, "", ["Try again", "Try again"], "Back online"],
  ["T26Help", 1440, "", [DUE, "Send report"], "Report SUP-231 received"],
  ["T26Help", 1440, "", ["Sending fails (offline)", DUE, "Send report"], "Not sent"],
  ["T26Help", 1440, "", ["Sending fails (offline)", DUE, "Send report", "Try sending again"], "Report SUP-231 received"],
  ["T26Help", 1440, "", [{ fill: "Search help", to: "zzz" }, "Clear search and topic"], "#q"],
  ["T26Methods", 390, "", ["#mh-wallet"], "Wallet score"],
  ["T26Methods", 390, "", ["#mh-wallet", "‹ All models"], "#mh-wallet"],
  ["T26Methods", 390, "scenario=retired", ["Open the replacement: Real-world assets"], "Real-world assets"],
  ["T26Methods", 390, "scenario=missing", ["Open the model index"], "Models and versions"],
  ["T26Methods", 390, "scenario=error", ["Try again", "Try again"], "Models and versions"],
  ["T26Status", 1440, "scenario=fail", ["Try again"], "Status data loaded"],
];
const LINKS = [
  ["M25Phone", 390, "", ["Publisher", "Model registry Full"], "Open model review on this phone", "M25Review.html?role=pub2"],
  ["M25Phone", 390, "", ["Auditor", "Model registry Read-only"], "Open model review on this phone", "M25Review.html?role=auditor"],
  ["M25Phone", 390, "", ["Risk research", "Usage and cost Usage, no cost"], "Open the usage console (desktop)", "M25Usage.html?role=research"],
  ["M25Phone", 390, "", ["Auditor", "Usage and cost Read-only"], "Open the usage console (desktop)", "M25Usage.html?role=auditor"],
  ["M25Admin", 1440, "", [], "Usage and cost console", "M25Usage.html?role=support"],
  ["M25Admin", 1440, "", ["Risk research"], "Usage and cost console", "M25Usage.html?role=research"],
  ["M25Registry", 1440, "", [], "Usage and cost", "M25Usage.html?role=publisher"],
  ["M25Registry", 1440, "", ["Risk research"], "Usage and cost", "M25Usage.html?role=research"],
  ["T26Help", 1440, "", ["I see “You do not have access” Account"], "See the 403 screen", "T26Phone.html?scenario=forbidden"],
  ["T26Help", 1440, "", ["Using DeFi Scoring offline Account"], "See the offline screen", "T26Phone.html?scenario=offline"],
  ["T26Help", 1440, "", [], "Model methodology", "T26Methods.html"],
  ["T26Status", 1440, "", [], "Read the model cards", "T26Methods.html"],
  ["T26Phone", 390, "", [], "Model methodology and versions", "T26Methods.html"],
  ["T26Methods", 390, "", [], "Service status and versions under review", "T26Status.html"],
];
(async () => {
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const context = await browser.newContext();
  await context.route(/^https?:/, (r) => r.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  let failed = 0;
  const say = (ok, name, got) => { if (!ok) failed++; console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}  →  ${got}`); };
  async function walk([board, width, query, steps]) {
    await page.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
    await page.goto(pathToFileURL(path.join(ROOT, "prototype/713/pass3", board + ".html")).href + (query ? "?" + query : ""));
    if (await page.evaluate(() => document.activeElement !== document.body)) throw new Error("focus moved on load");
    for (const s of steps) {
      if (s.fill) { await page.getByLabel(s.fill, { exact: true }).first().fill(s.to); continue; }
      if (s.check) { await page.getByLabel(s.check, { exact: true }).first().click(); continue; }
      const b = s[0] === "#" ? page.locator(s) : page.getByRole("button", { name: s, exact: true }).first();
      await b.focus();
      await page.keyboard.press("Enter");
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
  }
  const label = (t) => `${t[0]} ${t[2]} ${t[3].map((s) => s.fill || s.check || s).join(" > ")}`;
  for (const t of T) {
    try {
      await walk(t);
      const got = await page.evaluate(() => { const a = document.activeElement; return { id: a.id, tag: a.tagName, seen: !!a.offsetParent, text: (a.innerText || "").replace(/\s+/g, " ").trim() }; });
      const ok = got.tag !== "BODY" && got.seen && (t[4][0] === "#" ? "#" + got.id === t[4] : got.text.startsWith(t[4]));
      say(ok, label(t), got.tag + (got.id ? "#" + got.id : "") + " " + (got.tag === "BODY" ? "" : got.text.slice(0, 60)));
    } catch (e) { say(false, label(t), e.message.split("\n")[0]); }
  }
  for (const t of LINKS) {
    try {
      await walk(t);
      const href = await page.getByRole("link", { name: t[4], exact: true }).first().getAttribute("href");
      say(href === t[5], label(t) + " · link " + t[4], href);
    } catch (e) { say(false, label(t) + " · link " + t[4], e.message.split("\n")[0]); }
  }
  await browser.close();
  console.log(`\n${T.length + LINKS.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
