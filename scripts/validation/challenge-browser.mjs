// Browser check for the #752 prototype (prototype/challenge/journey.html).
// Not part of npm test: it needs Chromium. Opens the file directly (no server,
// no network) at 320, 390, 768 and 1440 px and checks:
//   gate off by default; no horizontal overflow (320 px also stands for 400% zoom of 1280);
//   keyboard-only path: Tab to "Challenge this figure", Enter, confirm, submit,
//   focus lands on the case status, a repeat submit reports the same case, return to the figure;
//   the cancel path returns focus to the button; the recipient view hides reviewer and approver panes;
//   the reviewer recusal control is disabled until a conflict is declared;
//   the approver cannot publish a disputed case;
//   print media hides the reviewer and approver panes and keeps the notice.
//
//   node scripts/validation/challenge-browser.mjs [--shots DIR]
//
// Screen-reader output is not run here (no screen reader in CI); the ARIA
// snapshot of the status region is recorded instead and labelled as such.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const page0 = pathToFileURL(path.join(root, "prototype/challenge/journey.html")).href;
const shotsAt = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
let pass = 0, fail = 0;
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + (detail === undefined ? "" : "  →  " + JSON.stringify(detail).slice(0, 300))); }
}

// The project pins its own Playwright; CHROMIUM_PATH (or the preinstalled /opt/pw-browsers/chromium) is used when its bundled browser is absent.
const exe = process.env.CHROMIUM_PATH || (fs.existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);
const browser = await chromium.launch(exe ? { executablePath: exe } : {});
const requests = [];
try {
  for (const width of [320, 390, 768, 1440]) {
    const height = width >= 1440 ? 900 : width >= 768 ? 1024 : width === 320 ? 568 : 844;
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: shotsAt ? 2 : 1 });
    const p = await ctx.newPage();
    p.on("request", (r) => { if (!r.url().startsWith("file:")) requests.push(r.url()); });

    await p.goto(page0);
    check(`${width}: gate is off without the preview parameter`, await p.locator("#app").isHidden() && await p.locator("#gate-off").isVisible());
    await p.goto(page0 + "?preview=challenge_journey");
    const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(`${width}: no horizontal overflow`, over <= 0, over);
    check(`${width}: reviewer and approver panes are hidden in the recipient view`,
      await p.locator('section[data-role="reviewer"]').isHidden() && await p.locator('section[data-role="approver"]').isHidden());
    if (shotsAt && (width === 390 || width === 1440)) { fs.mkdirSync(shotsAt, { recursive: true }); await p.screenshot({ path: path.join(shotsAt, `challenge-${width}-report.png`) }); }

    // keyboard-only: reach the first "Challenge this figure" with Tab
    let reached = false;
    for (let i = 0; i < 20 && !reached; i++) {
      await p.keyboard.press("Tab");
      reached = await p.evaluate(() => document.activeElement?.getAttribute("data-act") === "challenge");
    }
    check(`${width}: Tab reaches "Challenge this figure"`, reached);
    const target = await p.evaluate(() => document.activeElement.getAttribute("data-target"));
    await p.keyboard.press("Enter");
    check(`${width}: Enter opens the scope confirmation with focus on its heading`, await p.locator("#confirm").isVisible() && await p.evaluate(() => document.activeElement.id) === "h-confirm");
    check(`${width}: the confirmation names the figure and the version`, /in version/.test(await p.locator("#confirm").innerText()) && (await p.locator("#c-label").innerText()).length > 0);
    // cancel path, then the working path
    await p.locator("#c-cancel").focus(); await p.keyboard.press("Enter");
    check(`${width}: cancel returns focus to the challenged figure's button`, await p.evaluate(() => document.activeElement.getAttribute("data-target")) === target);
    await p.keyboard.press("Enter");
    await p.locator("#c-submit").focus(); await p.keyboard.press("Enter");
    check(`${width}: submit shows the case status with focus on it`, await p.locator("#status").isVisible() && await p.evaluate(() => document.activeElement.id) === "h-status");
    await p.waitForTimeout(60);
    check(`${width}: the status is announced in a live region`, /Challenge received/.test(await p.locator("#announce").textContent()));
    if (shotsAt && (width === 390 || width === 1440)) await p.screenshot({ path: path.join(shotsAt, `challenge-${width}-status.png`) });
    const statusText = await p.locator("#status").innerText();
    check(`${width}: case status shows no reviewer identity or private note`, !/rv_[abc]|Reviewer B|Private note/.test(statusText), statusText);
    await p.locator("#s-again").focus(); await p.keyboard.press("Enter");
    const caseId = await p.locator("#s-case").innerText();
    check(`${width}: the case id is the module's id for the challenged figure`, caseId === await p.locator(`[data-target="${target}"]`).getAttribute("data-case"), caseId);
    check(`${width}: a repeat submit reports the same case`, await p.locator("#s-dup").isVisible() && (await p.locator("#s-case").innerText()) === caseId);
    await p.locator("#s-back").focus(); await p.keyboard.press("Enter");
    check(`${width}: "Back to the figure" returns focus to the figure`, await p.evaluate(() => document.activeElement.getAttribute("data-target")) === target);

    // reviewer
    await p.locator('[data-role-btn="reviewer"]').click();
    check(`${width}: the reviewer view hides the recipient's case status`, await p.locator('section[data-role="recipient"]').isHidden());
    check(`${width}: recusal is disabled until a conflict is declared`, await p.locator("#r-recuse").isDisabled());
    await p.locator("#r-conflict").check();
    check(`${width}: declaring a conflict enables recusal`, await p.locator("#r-recuse").isEnabled());
    await p.locator("#r-seal").click();
    check(`${width}: sealing says neither reviewer can see the other's judgment`, /cannot see it/.test(await p.locator("#r-result").innerText()));
    // approver
    await p.locator('[data-role-btn="approver"]').click();
    await p.locator("#a-publish").click();
    check(`${width}: a disputed case cannot be published`, /Not published/.test(await p.locator("#a-result").innerText()));
    if (shotsAt && width === 1440) await p.screenshot({ path: path.join(shotsAt, `challenge-${width}-approver.png`), fullPage: false });
    const over2 = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(`${width}: no horizontal overflow in the reviewer and approver views`, over2 <= 0, over2);

    // print
    await p.locator('[data-role-btn="recipient"]').click();
    await p.emulateMedia({ media: "print" });
    check(`${width}: print keeps the notice and hides the other roles`, await p.locator("#notice").isVisible() && await p.locator('section[data-role="reviewer"]').isHidden() && await p.locator(".roles").isHidden());
    await p.emulateMedia({ media: "screen" });
    if (width === 390) {
      const aria = await p.locator("#status").ariaSnapshot();
      console.log("ARIA snapshot of the case status (not a screen-reader run):\n" + aria);
    }
    await ctx.close();
  }
  check("no network requests at any width", requests.length === 0, requests);
} finally {
  await browser.close();
}
console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
