#!/usr/bin/env node
// Phone boards for #735 (P20, pass3/I20Settings) and #740 (P25, pass3/M25Review).
// A tests.yml browser step (not in `npm test`, like the other *-a11y.cjs
// checks): it needs Chromium. It serves the repo root and opens the built
// prototype pages, so prototype/713/ must be current (test/prototype-713.mjs).
//
//   node scripts/build-prototype-713.mjs && node test/prototype-713-p20-p25.cjs [--shots]
//
// Checks, for every declared ?scenario= of both boards:
//   - no script error; the research-prototype label is on the board;
//   - 390×844, 320×568 and 1440×900 (and 1440 at 200% zoom = 720 CSS px):
//     no document overflow and nothing drawn outside the board. At 320 the
//     phone-frame reflow rule from PR #905 is injected (the board is 390 wide
//     until that rule ships), so this checks the board content's own reflow;
//   - every button and link has a name; Tab reaches each control with a
//     visible 2px focus outline.
// Then it walks the acceptance journeys of #735 and #740 at 390×844.
// --shots writes screenshots to docs/design/issue-713/qa/s16/.
// This is emulation in headless Chromium: not a device, zoom or screen-reader test.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
process.env.SITE_DIR = path.resolve(__dirname, "..");
const H = require("./browser-harness.cjs");
const { chromium } = require("playwright");

const SHOTS = process.argv.includes("--shots");
const SHOT_DIR = path.resolve(__dirname, "../docs/design/issue-713/qa/s16");
const REFLOW_905 = ".p713-fixed{max-width:100%}.p713-fixed>*{max-width:100%}";
const BOARDS = {
  I20Settings: ["list", "loading", "error", "offline", "fx", "seats", "invite-expired", "invite-seats", "consent", "export", "delete", "viewer"],
  M25Review: ["review", "self", "blocked", "backtests", "cohorts", "exceptions", "rollback", "rollback-self", "empty", "loading", "stale", "offline", "error", "denied"],
};
const VIEWS = [
  { id: "390", width: 390, height: 844, dsf: SHOTS ? 2 : 1 },
  { id: "320", width: 320, height: 568, reflow: true },
  // CI has no Inter, so it draws a wider fallback font; force a wide one here
  // so a local run catches what CI would (PR #990's first CI run).
  { id: "320 wide font", width: 320, height: 568, reflow: true, wideFont: true },
  { id: "1440", width: 1440, height: 900 },
  { id: "1440@200%", width: 720, height: 450, dsf: 2 },
];

(async () => {
  const results = [];
  const ok = (n, c, d) => { results.push(!!c); console.log(`  ${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  " + JSON.stringify(d)}`); };
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  if (SHOTS) fs.mkdirSync(SHOT_DIR, { recursive: true });

  async function open(board, scenario, v = VIEWS[0]) {
    const r = await H.newPage(browser, base, { width: v.width, height: v.height, deviceScaleFactor: v.dsf || 1 });
    const consoleErrors = [];
    const failedReqs = [];
    r.page.on("requestfailed", (q) => failedReqs.push(q.url()));
    r.page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    await r.page.goto(`${base}/prototype/713/pass3/${board}.html${scenario ? "?scenario=" + scenario : ""}`, { waitUntil: "load" });
    if (v.reflow) await r.page.addStyleTag({ content: REFLOW_905 });
    if (v.wideFont) await r.page.addStyleTag({ content: '#dc-root *{font-family:"DejaVu Sans Mono",monospace!important}' });
    await r.page.waitForSelector("#dc-root > *");
    // The harness blocks every other origin (no network). The boards' only
    // outside request is the Inter stylesheet; its blocked load is expected.
    const fontOnly = failedReqs.every((u) => u.startsWith("https://fonts.googleapis.com/"));
    r.consoleErrors = fontOnly ? consoleErrors.filter((e) => !/^Failed to load resource/.test(e)) : consoleErrors.concat(failedReqs);
    r.text = () => r.page.locator("#dc-root").innerText();
    r.btn = (name) => r.page.locator("#dc-root").getByRole("button", { name, exact: false }).first();
    // aria-disabled buttons stay focusable and explain a refusal when pressed
    r.press = (name) => r.btn(name).click({ force: true });
    return r;
  }
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOT_DIR, name + ".png") }); };

  // ---------------------------------------------------------------- sweep
  for (const [board, scens] of Object.entries(BOARDS)) {
    console.log(`\n${board}: ${scens.length} scenarios × ${VIEWS.length} views`);
    for (const v of VIEWS) {
      const bad = [];
      for (const sc of scens) {
        const r = await open(board, sc, v);
        const m = await r.page.evaluate(() => {
          const root = document.getElementById("dc-root");
          const rb = root.firstElementChild.getBoundingClientRect();
          let outside = 0;
          for (const el of root.querySelectorAll("*")) {
            const b = el.getBoundingClientRect();
            if (!b.width || getComputedStyle(el).visibility === "hidden") continue;
            if (b.right > rb.right + 1 || b.left < rb.left - 1) outside++;
          }
          const unnamed = [...root.querySelectorAll("button,a[href],input,select,textarea")].filter((el) => {
            const n = (el.getAttribute("aria-label") || el.innerText || el.labels?.[0]?.innerText || "").trim();
            return !n;
          }).length;
          return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, outside, unnamed, label: /Research prototype · simulated data/.test(root.innerText) };
        });
        // the 390-wide board is wider than a 320 viewport until #905's rule; at 1440@200% it fits.
        if (m.overflow > 0) bad.push([sc, "document overflow " + m.overflow]);
        if (m.outside) bad.push([sc, m.outside + " elements outside the board"]);
        if (m.unnamed) bad.push([sc, m.unnamed + " unnamed controls"]);
        if (!m.label) bad.push([sc, "no research-prototype label"]);
        if (r.errors.length || r.consoleErrors.length) bad.push([sc, r.errors.concat(r.consoleErrors)]);
        if (v.id === "390" && SHOTS && ["list", "review"].includes(sc)) await shot(r.page, `${board}-${sc}-390`);
        if (v.id === "320" && SHOTS && ["list", "review"].includes(sc)) await shot(r.page, `${board}-${sc}-320`);
        if (v.id === "1440" && SHOTS && ["list", "review"].includes(sc)) await shot(r.page, `${board}-${sc}-1440`);
        await r.ctx.close();
      }
      ok(`${board} @ ${v.id}${v.reflow ? " (with #905 reflow rule)" : ""}: every scenario renders, fits, names its controls, no errors`, bad.length === 0, bad.slice(0, 6));
    }

    // keyboard: Tab through the default state; every stop inside the board has a visible outline
    const r = await open(board, null);
    const stops = [];
    for (let i = 0; i < 80; i++) {
      await r.page.keyboard.press("Tab");
      const f = await r.page.evaluate(() => {
        const el = document.activeElement;
        if (!el || !document.getElementById("dc-root").contains(el)) return null;
        const cs = getComputedStyle(el);
        const b = el.getBoundingClientRect();
        return { tag: el.tagName, name: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 40), outline: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2, h: Math.round(b.height) };
      });
      if (f) stops.push(f);
    }
    const noRing = stops.filter((s) => !s.outline);
    ok(`${board}: Tab reaches ${stops.length} controls, each with a 2px focus outline`, stops.length > 10 && noRing.length === 0, noRing.slice(0, 5));
    const small = stops.filter((s) => s.h < 44 && s.tag !== "INPUT");
    ok(`${board}: every focusable button and link is at least 44 px high`, small.length === 0, small.slice(0, 5));
    await r.ctx.close();
  }

  // ------------------------------------------------------- #735 journeys
  console.log("\n#735 journeys (I20Settings, 390×844)");
  {
    let r = await open("I20Settings", "invite-expired");
    ok("expired invitation: says so, shows nothing from the book", /expired on 10 Dec 2026/.test(await r.text()) && !/Analyst 2|0x5a1c|0c0017|0b0003/.test(await r.text()));
    await r.btn("Ask the Owner for a new invitation").click();
    ok("expired invitation: asking the Owner is confirmed, button settles", /Request sent to the Owner/.test(await r.text()) && await r.btn("Request sent").isDisabled());
    await shot(r.page, "I20Settings-invite-expired-390");
    await r.ctx.close();

    r = await open("I20Settings", "invite-seats");
    ok("seat exhaustion: not added, nothing from the book shown", /No seat is free/.test(await r.text()) && /You were not added/.test(await r.text()));
    await r.btn("Seat freed").click();
    ok("after a seat frees: role rechecked and the interrupted screen is offered", /Role checked at/.test(await r.text()) && await r.page.getByRole("link", { name: "Continue to Review queue · RV-21" }).count() === 1);
    await r.ctx.close();

    r = await open("I20Settings", "seats");
    ok("owner at 5 of 5: resend is disabled with the reason", /5 of 5 seats/.test(await r.text()) && await r.btn("Send a new invitation").isDisabled() && /No seat is free: 5 of 5/.test(await r.text()));
    await shot(r.page, "I20Settings-seats-390");
    await r.btn("Revoke membership of Analyst 4").click();
    ok("revoke asks for confirmation first", await r.page.getByRole("alertdialog").count() === 1);
    await r.btn("Revoke Analyst 4").click();
    ok("revoke frees a seat: 4 of 5", /4 of 5 seats/.test(await r.text()));
    await r.btn("Send a new invitation").click();
    ok("new invitation INV-34 sent, count back to 5 of 5, INV-31 stays expired", /INV-34 sent/.test(await r.text()) && /5 of 5 seats/.test(await r.text()));
    await r.ctx.close();

    r = await open("I20Settings", "fx");
    let t = await r.text();
    ok("missing GBP rate: amounts stay USD and labelled USD", /Not converted/.test(t) && (t.match(/USD 12,500\.00/g) || []).length === 2 && (t.match(/USD 8,000\.00/g) || []).length === 2);
    ok("no GBP-labelled amount appears anywhere", !/GBP [0-9]/.test(t));
    await shot(r.page, "I20Settings-fx-gbp-390");
    await r.page.selectOption("#fx20", "EUR");
    t = await r.text();
    ok("EUR at the dated rate: 11,875.00 and 7,600.00, HF not converted", /EUR 11,875\.00/.test(t) && /EUR 7,600\.00/.test(t) && /1\.25 · not a currency/.test(t) && /as of 12:00:00 UTC/.test(t));
    await r.page.selectOption("#fx20", "CHF");
    ok("CHF unavailable: back to USD with the reason", /No CHF rate is available/.test(await r.text()) && !/CHF [0-9]/.test(await r.text()));
    await r.ctx.close();

    r = await open("I20Settings", "offline");
    await r.page.getByLabel("Product analytics").check();
    await r.page.getByLabel("Show full addresses on this device").check();
    await r.page.locator("#dc-root button", { hasText: "queued on this device" }).first().click();
    t = await r.text();
    ok("offline changes list: queued and device-only kept apart", /Queued offline · not sent/.test(t) && /This device only · by design/.test(t));
    ok("offline: sync is disabled with the reason", await r.btn("Sync queued changes").isDisabled() && /Sync needs a connection/.test(t));
    await shot(r.page, "I20Settings-offline-changes-390");
    await r.btn("Offline").click();
    await r.btn("Sync queued changes").click();
    t = await r.text();
    ok("back online: queued becomes synced; the device-only setting never syncs", /1 change synced/.test(t) && /This device only · by design/.test(t) && !/Queued offline · not sent/.test(t));
    await r.ctx.close();

    r = await open("I20Settings", "consent");
    await r.btn("Withdraw consent").nth(0).click();
    t = await r.text();
    ok("withdrawal creates a dated receipt at the top", /CR-211 · Withdrawal of CR-201/.test(t) && /Access stopped at 12:33:20 UTC/.test(t));
    await r.btn("Save receipt to this device").click();
    ok("the receipt can be saved to the device", /Saved to this device/.test(await r.text()));
    await shot(r.page, "I20Settings-consent-receipt-390");
    await r.ctx.close();

    r = await open("I20Settings", "offline");
    await r.page.getByLabel("Assisted analysis of my book").uncheck();
    await r.page.locator("#dc-root button", { hasText: "Settings" }).first().click();
    await r.btn("Consent receipts").click();
    ok("offline withdrawal is labelled not in effect yet", /Not in effect yet/.test(await r.text()) && /Withdrawal queued/.test(await r.text()));
    await r.ctx.close();

    r = await open("I20Settings", "export");
    await r.btn("Build my export").click();
    await r.page.waitForFunction(() => /EXP-9 built/.test(document.getElementById("dc-root").innerText));
    ok("export: built and saved to this device only, queued changes excluded", /saved to this device only/.test(await r.text()) && /queued changes are not in it/.test(await r.text()));
    await r.ctx.close();

    r = await open("I20Settings", "delete");
    ok("deletion is disabled until the retention notice is acknowledged", await r.btn("Request account deletion").isDisabled());
    await r.page.getByLabel("I understand some records are kept").check();
    await r.btn("Request account deletion").click();
    t = await r.text();
    ok("deletion: DR-07 received, not immediate, kept records named", /DR-07 received/.test(t) && /it is not immediate/.test(t) && /\[RETENTION END\]/.test(t));
    await shot(r.page, "I20Settings-deletion-390");
    await r.btn("Offline").click();
    await r.page.locator("#dc-root textarea").fill("My display name is wrong");
    await r.btn("Send correction request").click();
    ok("offline correction is queued as CQ-12", /Queued offline as CQ-12/.test(await r.text()));
    await r.ctx.close();

    r = await open("I20Settings", "viewer");
    await r.btn("Wallets, billing and API").click();
    t = await r.text();
    ok("client viewer: member-only section denied with no metadata", /Not available to client viewers/.test(t) && !/0x5a1c|0x7b3d|0c0017|0b0003|Base|W1/.test(t));
    await shot(r.page, "I20Settings-viewer-denied-390");
    await r.ctx.close();

    r = await open("I20Settings", "loading");
    ok("loading shows no values", !/12,500|seats in use|CR-20/.test(await r.text()));
    await r.ctx.close();
    r = await open("I20Settings", "error");
    await r.btn("Try again").click();
    ok("error → retry → settings list", /Loaded at 12:33:20 UTC/.test(await r.text()) && /Consent receipts/.test(await r.text()));
    await r.ctx.close();
  }

  // ------------------------------------------------------- #740 journeys
  console.log("\n#740 journeys (M25Review, 390×844)");
  {
    let r = await open("M25Review", "self");
    await r.press("Give second approval");
    let t = await r.text();
    ok("self-promotion is refused and logged; nothing changes", /Refused at 12:02:15 UTC: the proposer cannot approve their own release/.test(t) && /AUD-5532/.test(t) && /Active: hf-demo\.1/.test(t));
    await shot(r.page, "M25Review-self-refused-390");
    await r.ctx.close();

    r = await open("M25Review", "review");
    t = await r.text();
    ok("candidate vs approved side by side, with the one changed outcome flagged", /hf-demo\.1 · approved/.test(t) && /hf-demo\.2 · Proposed/.test(t) && /stale 30 s sooner/.test(t));
    await r.btn("Give second approval").click();
    t = await r.text();
    ok("a different publisher approves: hf-demo.2 active, hf-demo.1 kept", /Active: hf-demo\.2/.test(t) && /hf-demo\.1 is retired and kept/.test(t) && /No candidate is waiting/.test(t));
    await r.ctx.close();

    r = await open("M25Review", "review");
    await r.btn("Risk research").click();
    await r.press("Give second approval");
    ok("risk research cannot approve", /Risk research can propose and validate, not approve/.test(await r.text()) && /Active: hf-demo\.1/.test(await r.text()));
    await r.ctx.close();

    r = await open("M25Review", "blocked");
    t = await r.text();
    ok("blocked candidate: missing price would become a number, no approve button", /0 of 240 · fails ME-1/.test(t) && /not allowed/.test(t) && await r.page.getByRole("button", { name: "Give second approval" }).count() === 0);
    await r.ctx.close();

    r = await open("M25Review", "backtests");
    t = await r.text();
    ok("backtests and calibration: 228 computed, 15 fell below, 6.6%; abstentions outside the bands", /Total computed\s+228\s+15\s+6\.6%/.test(t) && /12 abstentions are not in any band/.test(t));
    await shot(r.page, "M25Review-backtests-390");
    await r.ctx.close();

    r = await open("M25Review", "cohorts");
    ok("cohorts: abstentions counted, exclusion listed separately", /VC-1 · Ethereum \/ Aave V3 Core\s+240\s+228\s+12/.test(await r.text()) && /never dropped from a total/.test(await r.text()));
    await r.ctx.close();
    r = await open("M25Review", "exceptions");
    ok("exceptions: ME-1 to ME-4 enforced, OV-4 expired and still listed", /ME-4/.test(await r.text()) && /OV-4\s*Expired 11 Dec 2026/.test(await r.text()));
    await r.ctx.close();

    r = await open("M25Review", "rollback");
    t = await r.text();
    ok("rollback comparison: what changes and that past evidence is not rewritten", /stays live 30 s longer/.test(t) && /not rewritten/.test(t));
    await r.btn("Propose rollback to hf-demo.1").click();
    await r.press("Approve RB-3");
    t = await r.text();
    ok("the proposer cannot approve their own rollback", /Refused at .* UTC: the proposer cannot approve their own rollback/.test(t) && /AUD-5534/.test(t));
    await shot(r.page, "M25Review-rollback-refused-390");
    await r.btn("Publisher 2").click();
    await r.btn("Approve RB-3").click();
    ok("the other publisher approves RB-3: hf-demo.1 active again", /RB-3 approved/.test(await r.text()) && /Active: hf-demo\.1/.test(await r.text()));
    await r.ctx.close();

    for (const [sc, re] of [["stale", /Approval is off on a stale copy/], ["offline", /Approval needs a connection\. Nothing is queued/]]) {
      r = await open("M25Review", sc);
      ok(`${sc}: approval off with the reason, copy dated 11:58:00 UTC`, re.test(await r.text()) && /11:58:00 UTC/.test(await r.text()));
      await r.ctx.close();
    }
    r = await open("M25Review", "denied");
    t = await r.text();
    ok("support is denied with no registry content", /Support cannot open the model registry/.test(t) && !/PR-14|hf-demo|BT-/.test(t));
    await shot(r.page, "M25Review-denied-390");
    await r.ctx.close();
    r = await open("M25Review", "error");
    await r.btn("Try again").click();
    ok("error → retry → registry", /Registry loaded at/.test(await r.text()) && /Active: hf-demo\.1/.test(await r.text()));
    await r.ctx.close();

    console.log("\n#740 masked support case, denied view and time-limited grant (M25Phone)");
    {
      r = await open("M25Phone");
      const go = async (name) => { await r.page.getByRole("button", { name }).first().click(); return r.text(); };
      t = await r.text();
      ok("support is offered its own views, masked, and no access to billing or models", /Users\s+Masked/.test(t) && /Subscriptions\s+No access/.test(t) && /Model registry\s+No access/.test(t), t.slice(0, 600));
      t = await go(/^Users/);
      ok("the support case is masked: account and contact are references, and the full contact is never shown", /Member 58 · acct_••••a310/.test(t) && /SUP-208/.test(t) && /contact ref CT-••••19/.test(t) && /Full contact values are never shown/.test(t) && !/[\w.]+@[\w.]+/.test(t));
      await go("All views"); t = await go(/^Subscriptions/);
      ok("a view outside the role is refused, logged, and loads nothing", /403 · No access to Subscriptions/.test(t) && /logged as AUD-5521/.test(t) && !/Member 58|Book North workspace/.test(t));
      t = await go("Request a 30-minute grant");
      ok("a request shows nothing until a second person approves", /waiting for a second person/.test(t) && /you cannot approve your own request/.test(t) && !/Past due/.test(t));
      t = await go("Withdraw request");
      ok("a withdrawn request leaves the view refused", /403 · No access/.test(t) && !/Past due/.test(t));
      await go("Request a 30-minute grant"); t = await go("Simulate: Reviewer 1 approves");
      const [, from, until] = /approved by Reviewer 1 at ([\d:]+) · read-only until ([\d:]+) UTC/.exec(t) || [];
      const sec = (x) => String(x).split(":").reduce((n, v) => n * 60 + Number(v), 0);
      ok("the grant is read-only, lasts 30 minutes and names its approver", sec(until) - sec(from) === 1800 && /every view is logged/.test(t), [from, until]);
      ok("it opens one record only", /Member 58 · Pro/.test(t) && !/Book North workspace/.test(t));
      t = await go(/^Simulate: clock passes/);
      ok("when it expires the record is gone", /expired at/.test(t) && !/Member 58 · Pro|Past due/.test(t));
      await go("Auditor"); t = await go(/^Audit log/);
      const steps = ["requested TG-31", "withdrew request TG-31", "requested TG-32", "approved TG-32", "opened Subscriptions", "TG-32 expired"];
      const at = steps.map((x) => t.indexOf(x)), refs = t.match(/AUD-555\d/g) || [];
      ok("the auditor sees every step, newest first, each with its own reference", at.every((n) => n >= 0) && at.every((n, i) => !i || n < at[i - 1]) && refs.length === steps.length && new Set(refs).size === refs.length && /Entries cannot be edited/.test(t), { at, refs });
      await go("All views"); await go("Financial admin"); t = await r.text();
      ok("the grant belongs to Support: another role gains nothing from it", /Audit log\s+No access/.test(t) && !/TG-32/.test(t));
      await r.ctx.close();
    }

    console.log("\n#740 queue growth and unquoted cost (M25Usage)");
    r = await open("M25Usage");
    t = await r.text();
    ok("queue growth: depth and change per reading", /13 Dec 24:00\s+55\s+\+15/.test(t) && /15 Dec 12:02\s+2,640\s+\+1,460/.test(t), t.slice(t.indexOf("Queue growth"), t.indexOf("Queue growth") + 300));
    ok("a missing reading makes both neighbouring changes unknown, never zero", /14 Dec 12:00\s+No reading\s+Unknown/.test(t) && /14 Dec 24:00\s+1,180\s+Unknown/.test(t));
    ok("an unquoted line is unavailable and the day total is not stated", /S-ORC-2 \(oracle\)\s+12,400 calls\s+Not quoted\s+Unavailable · not quoted/.test(t) && /Cannot be stated until S-ORC-2 and S-ARCH-1 are quoted/.test(t));
    ok("no overflow at 390", await r.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await r.btn("Support", true).click();
    t = await r.text();
    ok("support sees no queue or cost data", !/Queue growth/.test(t) && /Refusal logged as AUD-5527/.test(t));
    await r.ctx.close();
  }

  await browser.close();
  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed${failed ? `, ${failed} failed` : ""} · emulation in headless Chromium`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
