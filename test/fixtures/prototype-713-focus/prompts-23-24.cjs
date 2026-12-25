// Keyboard focus checks for E13. Usage: NODE_PATH=$(npm root -g) node E.focus.cjs <repository root>
"use strict";
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const ROOT = path.resolve(process.argv[2]);
const H = require(path.join(ROOT, "test/browser-harness.cjs"));
const { chromium } = require("playwright");
(async () => {
  const b = await chromium.launch(H.chromiumLaunchOptions());
  const cx = await b.newContext(); await cx.route(/^https?:/, (r) => r.abort());
  let fails = 0, page;
  const open = async (board, q, w = 1440) => { if (page) await page.close(); page = await cx.newPage(); page.setDefaultTimeout(3000); await page.setViewportSize({ width: w, height: w > 1000 ? 900 : 844 }); await page.goto(pathToFileURL(path.join(ROOT, "prototype/713/pass3", board + ".html")).href + (q ? "?" + q : ""), { waitUntil: "load" }); };
  const where = () => page.evaluate(() => { const a = document.activeElement, r = a.getBoundingClientRect(); return { tag: a.tagName, id: a.id, text: (a.getAttribute("aria-label") || a.innerText || "").replace(/\s+/g, " ").slice(0, 60), dialog: !!a.closest("[role=dialog]"), seen: r.bottom > 0 && r.top < innerHeight }; });
  const say = (n, ok, w) => { if (!ok) fails++; console.log(`  ${ok ? "PASS" : "FAIL"}  ${n} -> ${w.tag}${w.id ? "#" + w.id : ""} "${w.text}"${w.seen ? "" : " (off screen)"}`); };
  const btn = (n) => page.getByRole("button", { name: n, exact: typeof n === "string" }).first();
  const press = async (n) => { await btn(n).focus({ timeout: 3000 }); await page.keyboard.press("Enter"); await page.waitForTimeout(60); };
  const step = async (n, name, id) => { try { await press(name); const w = await where(); say(n, w.id === id && w.seen, w); } catch (e) { say(n + " (" + e.message.split("\n")[0] + ")", false, await where()); } };
  const loadCheck = async (n) => { const w = await where(); say(n + ": nothing takes focus on load", w.tag === "BODY", w); };

  await open("A23Phone", "scenario=answer", 390); await loadCheck("A23Phone");
  await step("phone evidence sheet opens", "Evidence EX-104", "evh");
  let inside = true; for (let i = 0; i < 7; i++) { await page.keyboard.press(i < 5 ? "Tab" : "Shift+Tab"); inside = inside && (await where()).dialog; }
  say("Tab and Shift+Tab stay in the evidence sheet", inside, await where());
  await page.keyboard.press("Escape"); await page.waitForTimeout(60);
  let w = await where(); say("Escape closes the evidence sheet and returns focus", w.text === "Evidence EX-104" && !(await page.locator("[role=dialog]").count()), w);
  await step("challenge sheet opens", "Challenge: Assumption", "chh");
  await press("Cancel"); w = await where(); say("Cancel returns focus to Challenge", w.text === "Challenge: Assumption", w);
  await press("Challenge: Assumption"); await press("It is out of date");
  inside = true; for (let i = 0; i < 9; i++) { await page.keyboard.press("Tab"); inside = inside && (await where()).dialog; }
  say("Tab stays in the challenge sheet", inside, await where());
  await step("Send challenge", "Send challenge", "stm");
  await press("Open evidence EX-104"); await press("Close"); w = await where(); say("Close returns focus to the primary button", w.text === "Open evidence EX-104", w);
  await step("Ask a person about this", "Ask a person about this", "ans");
  await step("Ask a person", "Ask a person", "stm");
  await step("Cancel request", "Cancel request", "ans");
  await open("A23Phone", "", 390);
  await step("Skip question", "Skip question", "qz"); await step("Answer a question", "−25%", "qz"); await step("Back", "Back", "qz");
  await step("Skip question again", "Skip question", "qz"); await step("Last question", "Every step", "qz"); await step("Review answers", "Review answers", "qz"); await step("Edit", "Edit focus", "qz");
  await step("Edited answer", "What changed today", "qz"); await step("Start research", "Start research", "ans");
  await open("A23Phone", "scenario=down", 390); await step("phone Retry explanation", "Retry explanation", "stm");
  await open("A23Phone", "scenario=stale", 390); await step("phone Check again", "Check again", "stm"); await step("phone Check again twice", "Check again", "stm");
  await open("A23Phone", "scenario=conflict", 390); await step("phone Show the reviewed correction", "Show the reviewed correction", "ans");

  await open("A23Phone", "scenario=loading", 390); await loadCheck("A23Phone loading"); await step("phone Stop", "Stop", "stm"); await step("phone Ask again", "Ask again", "ans"); await step("phone finished answer", "Show the finished answer (prototype)", "ans");
  await open("A23Phone", "scenario=offline", 390); await loadCheck("A23Phone offline"); await step("phone Reconnect", "Reconnect", "stm"); await step("phone Send the question", "Send the question", "ans");
  for (const [b, wd] of [["A23RoutePhone", 390], ["A23RouteDesk", 1440]]) { await open(b, "view=down", wd); await loadCheck(b); await step(b + " Check again", "Check again", "dnl"); await step(b + " Check again twice", "Check again", "dnl"); }

  await open("A23Desk", "question=q3"); await loadCheck("A23Desk"); await step("desk Retry explanation", "Retry explanation", "stm");
  await open("A23Desk", "question=q4"); await step("desk Show the reviewed correction", "Show the reviewed correction", "an");
  await open("A23Desk", "question=q5"); await step("desk Check again", "Check again", "stm");
  await open("A23Desk", ""); await press("It is out of date"); await step("desk Send challenge", "Send challenge to Reviewer 1", "chm");
  await step("desk Ask a person about this", "Ask a person about this", "an"); await step("desk Ask a person", "Ask a person", "ho");
  await press("Reviewer 1"); await step("desk Return with a note", "Return with a note", "ho"); await press("Analyst 2 · requester");
  await step("desk Send again", "Send again with the date added", "ho"); await step("desk Cancel request", "Cancel request", "ho"); await step("desk Open question 6", "Open question 6", "an");

  await open("O24Phone", "", 390); await loadCheck("O24Phone"); await press(/AL-2/); await step("Acknowledge AL-2", "Acknowledge AL-2", "ackd");
  await open("O24Phone", "scenario=offline", 390); await step("Retry connection", "Retry connection", "note");

  await open("O24Desk", ""); await loadCheck("O24Desk"); await step("Mark investigation reviewed", "Mark investigation reviewed", "rgm"); await step("Mark DL-01 reviewed", "Mark DL-01 reviewed", "dlm");
  await press(/^Blocked 24/); await press("Base"); await step("See Ethereum's gate record", "See Ethereum’s gate record", "dn");
  await page.getByLabel("Find a network").fill("zzz"); await step("Show all 27", "Show all 27", "find");

  await open("O24Incident", "progress=start"); await loadCheck("O24Incident"); await step("Open the incident", "Open SI-0412", "msg");
  await step("Request freeze", "Request: freeze publication", "msg"); await press("Reviewer 1"); await step("Approve freeze", "Approve: freeze publication", "msg");
  await press("Operator 2 · incident lead"); await step("Request replay", "Request: replay a bounded range", "msg"); await press("Reviewer 1");
  await step("Decline opens the reason", "Decline", "dcr"); await step("Decline again closes it", "Decline", "dcb"); await step("Decline opens it again", "Decline", "dcr");
  await page.keyboard.type("Split the range"); w = await where(); say("typing keeps focus in the reason", w.id === "dcr" && (await page.locator("#dcr").inputValue()) === "Split the range", w);
  await step("Send decline", "Send decline", "msg");
  await open("O24Incident", "progress=staged"); await press("Request: stage C · public"); await press("Reviewer 1"); await press("Approve: stage C · public"); await press("Operator 2 · incident lead");
  await step("Roll back to frozen", "Roll back to frozen", "msg");
  await open("O24Incident", "progress=restored"); await step("Close the incident", "Close SI-0412", "msg");
  await b.close(); console.log(fails ? fails + " failed" : "all passed"); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
