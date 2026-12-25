// Prompt 20 phone sign-in: a kept draft belongs to one account and one role,
// also after a reload. The refused text must be absent from the DOM.
//   NODE_PATH=$(npm root -g) node prompt-20-accounts.cjs <repository root>
"use strict";
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const ROOT = path.resolve(process.argv[2] || ".");
const H = require(path.join(ROOT, "test/browser-harness.cjs"));
const { chromium } = require("playwright");
const PRIVATE = /RV-21|Check P-02|Back where you were|Save to the team notes|last screen/;
const OWNER = "member-017@example.invalid", OTHER = "someone-else@example.invalid";

(async () => {
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const cx = await browser.newContext();
  await cx.route(/^https?:/, (r) => r.abort());
  let failed = 0;
  const say = (name, ok) => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); };
  const press = async (p, name) => {
    await p.getByRole("button", { name, exact: true }).first().focus();
    await p.keyboard.press("Enter");
    await p.waitForTimeout(50);
    if (await p.evaluate(() => document.activeElement === document.body)) say(`focus kept after ${name}`, false);
  };
  const open = async (before) => {
    const p = await cx.newPage();
    p.setDefaultTimeout(4000);
    await p.setViewportSize({ width: 390, height: 844 });
    await p.goto(pathToFileURL(path.join(ROOT, "prototype/713/pass3/I20Phone.html")).href);
    for (const s of before) await press(p, s);
    return p;
  };
  const has = async (p, re) => re.test(await p.evaluate(() => document.getElementById("dc-root").innerHTML));
  const signIn = async (p, email) => {
    await p.getByLabel("Email address", { exact: true }).fill(email);
    await press(p, "Send a sign-in code");
    await p.getByLabel("Sign-in code", { exact: true }).fill("246810");
    await press(p, "Continue");
  };

  for (const reload of [false, true]) {
    const p = await open(["Offline", "Try again"]);
    const n = reload ? " after a reload" : "";
    if (reload) await p.reload();
    await signIn(p, OTHER);
    say("another account sees no draft" + n, !(await has(p, PRIVATE)));
    await p.reload();
    await signIn(p, OWNER);
    say("the first account still gets the draft" + n, await has(p, /Back where you were/));
    await p.close();
  }
  for (const state of ["Offline", "Expired", "Returned"]) {
    const p = await open([state, "Role changed"]);
    await p.reload();
    say(`${state}, role changed, reload: no way back is promised`, !(await has(p, PRIVATE)));
    await signIn(p, OWNER);
    say(`${state}, role changed, sign in: refused, nothing shown`, (await has(p, /Your access changed/)) && !(await has(p, PRIVATE)));
    await p.close();
  }
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
