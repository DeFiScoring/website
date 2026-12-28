#!/usr/bin/env node
// Keyboard and focus behaviour of the first-run onboarding dialog (#defi-ob,
// assets/js/onboarding.js) and the mobile sidebar drawer, in a real Chromium.
//
// These are the #94 focus assertions. #139's matrix extends them and must not
// weaken them: do not remove, relax or skip a check here to make another
// suite pass; fix the page instead.
//
// Not part of `npm test`: that suite runs on a CI job with no browser, and
// this one needs a built site and Playwright's Chromium. CI runs it in the
// site build job of .github/workflows/tests.yml, right after the build.
// Locally:
//
//   npm run build
//   node test/onboarding-a11y.cjs
//
// Browser binary: CHROMIUM_PATH if set (it must exist); otherwise
// /opt/pw-browsers/chromium when present; otherwise Playwright's own download
// (`npx playwright install chromium`), which is what CI uses.
//
// The page is served from the built site (test/lib/site-dir.cjs) by a tiny static server. Every /api/* call is
// answered here (signed-out by default, signed-in for the step-walk case) and
// every third-party host is aborted, so nothing leaves the machine.
//
// The dialog opens or stays shut according to localStorage
// `defi_onboarding_state`, so each case writes that key explicitly before any
// page script runs rather than relying on a fresh profile.
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");

// SITE_DIR: serve another build, such as the flag-on rehearsal copy (#597).
// Unset: dist/ (npm run build), or _site/ when only that is built.
const { siteDir, BUILD_HINT } = require("./lib/site-dir.cjs");
const SITE = siteDir();
function chromiumLaunchOptions() {
  const explicit = process.env.CHROMIUM_PATH;
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`CHROMIUM_PATH does not exist: ${explicit}`);
    return { executablePath: explicit };
  }
  const sandboxed = "/opt/pw-browsers/chromium";
  return fs.existsSync(sandboxed) ? { executablePath: sandboxed } : {};
}
// 200% zoom on a 1280×800 window lays out as 640×400 CSS px (#139). Every
// dialog check runs at each size; the drawer checks run at every size where
// the sidebar is an off-canvas drawer (max-width: 720px in dashboard.css).
const VIEWPORTS = [
  { name: "390px", width: 390, height: 844 },
  { name: "1280px", width: 1280, height: 800 },
  { name: "200% zoom", width: 640, height: 400 },
];
const DRAWER_MAX_WIDTH = 720;
const WALLET = "0x1111111111111111111111111111111111111111";

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `  (${detail})` : ""}`); }
}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css",
  ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json",
};
function serve() {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = path.join(SITE, p);
    if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    else if (!fs.existsSync(file) && fs.existsSync(file + ".html")) file += ".html";
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const PARTIAL_SCORE = { success: true, scored: true, status: "partial", score: 640, score_band: "fair" };
function apiStub(signedIn, score = PARTIAL_SCORE) {
  return (route) => {
    const u = new URL(route.request().url());
    const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (u.pathname === "/api/auth/me") {
      return signedIn
        ? json(200, { success: true, user: { id: 1, primary_wallet: WALLET }, subscription: { tier: "free" } })
        : json(401, { success: false, error: "unauthorized" });
    }
    if (u.pathname === "/api/wallets") return json(200, { success: true, wallets: [{ wallet_address: WALLET, is_primary: 1 }] });
    if (u.pathname === "/api/wallet-score" && route.request().method() === "GET" && u.searchParams.get("wallet") === WALLET) return json(200, score);
    return json(200, { success: false, error: "stubbed" });
  };
}

/* The sign-in could not be checked, so this may be a member: no tour. */
async function caseSignInUnknown(browser, base, vp) {
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "new", step: 1 } });
  await page.route("**/api/auth/me", (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"success":false}' }));
  await page.goto(base + "/dashboard/");
  await page.waitForFunction(() => window.DefiAuth && window.DefiAuth.snapshot().error);
  await page.waitForTimeout(500);
  check(`${vp.name}: the tour does not open when the sign-in could not be checked`, !(await page.evaluate(() => { const d = document.getElementById("defi-ob"); return !!d && d.getClientRects().length > 0; })));
  await ctx.close();
}

async function newPage(browser, base, vp, { obState, signedIn = false, score, reducedMotion }) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, reducedMotion });
  await ctx.addInitScript((st) => {
    // Only on the first load of this context: a reload must see what the
    // page itself wrote (e.g. "skipped" after Escape), not the seed again.
    if (!sessionStorage.getItem("__seeded")) {
      localStorage.clear();
      localStorage.setItem("defi_onboarding_state", JSON.stringify(st));
      sessionStorage.setItem("__seeded", "1");
    }
  }, obState);
  await ctx.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== base) return route.abort();
    if (u.pathname.startsWith("/api/") && route.request().resourceType() !== "document") return apiStub(signedIn, score)(route);
    return route.continue();
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`    [pageerror] ${e.message}`));
  return { ctx, page };
}

// Describes where focus is, relative to the dialog, without trusting any
// single attribute: the active element must be a descendant of #defi-ob.
const focusInfo = (page) => page.evaluate(() => {
  const a = document.activeElement;
  const dlg = document.getElementById("defi-ob");
  return {
    inside: !!(dlg && a && dlg.contains(a)),
    tag: a ? a.tagName + (a.id ? "#" + a.id : "") : "null",
  };
});

const isOpen = (page) => page.evaluate(() => {
  const bd = document.getElementById("defi-ob-backdrop");
  return !!(bd && bd.classList.contains("is-open"));
});

async function waitOpen(page) {
  await page.waitForFunction(() => {
    const bd = document.getElementById("defi-ob-backdrop");
    return bd && bd.classList.contains("is-open");
  }, null, { timeout: 10000 });
}

// The number of tabbable controls currently inside the dialog. Guarded so a
// later "Tab never leaves" loop cannot pass vacuously on an empty dialog.
const tabbableCount = (page) => page.evaluate(() => {
  const dlg = document.getElementById("defi-ob");
  return Array.from(dlg.querySelectorAll("a[href],button,input,select,textarea,[tabindex]"))
    .filter((el) => el.tabIndex >= 0 && !el.disabled && el.getClientRects().length).length;
});

async function cycle(page, key, label, vp) {
  const n = await tabbableCount(page);
  check(`${vp}: dialog has tabbable controls (${label})`, n >= 2, `found ${n}`);
  const seen = new Set();
  let escaped = null;
  for (let i = 0; i < n * 2 + 2; i++) {
    await page.keyboard.press(key);
    const f = await focusInfo(page);
    seen.add(f.tag);
    if (!f.inside) { escaped = f.tag; break; }
  }
  check(`${vp}: ${label} stays inside the dialog`, escaped === null, `focus reached ${escaped}`);
  // Wrapping is only proven if the loop visited more than one control: a
  // single focused element that Tab never moves would also "stay inside".
  check(`${vp}: ${label} moves between controls`, seen.size >= 2, `visited ${[...seen].join(", ")}`);
}

async function caseAutoOpen(browser, base, vp) {
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "new", step: 1 } });
  // #809: the permitted route keeps its query and fragment through dismissal.
  const route = "/dashboard/?chain=base#defi-home-grid";
  await page.goto(base + route);
  await waitOpen(page);
  // Focus is moved synchronously on open in the fixed code; poll briefly so a
  // rAF-deferred implementation would also pass, but BODY never does.
  await page.waitForFunction(() => {
    const d = document.getElementById("defi-ob");
    return d && d.contains(document.activeElement);
  }, null, { timeout: 2000 }).catch(() => {});
  const f = await focusInfo(page);
  check(`${vp.name}: focus is inside the dialog when it opens`, f.inside, `activeElement=${f.tag}`);

  const aria = await page.evaluate(() => {
    const d = document.getElementById("defi-ob");
    const id = d.getAttribute("aria-labelledby");
    const label = id && document.getElementById(id);
    return {
      role: d.getAttribute("role"), modal: d.getAttribute("aria-modal"),
      labelText: label && d.contains(label) ? label.textContent.trim() : null,
    };
  });
  check(`${vp.name}: role=dialog aria-modal=true`, aria.role === "dialog" && aria.modal === "true", JSON.stringify(aria));
  check(`${vp.name}: aria-labelledby names a heading inside the dialog`, !!aria.labelText, JSON.stringify(aria));

  await cycle(page, "Tab", "Tab", vp.name);
  await cycle(page, "Shift+Tab", "Shift+Tab", vp.name);

  await page.keyboard.press("Escape");
  check(`${vp.name}: Escape closes the dialog`, !(await isOpen(page)));
  const here = await page.evaluate(() => location.pathname + location.search + location.hash);
  check(`${vp.name}: dismissing onboarding keeps the route, its filters and fragment`, here === route, here);

  // A closed dialog must leave the tab order. It is faded out with opacity,
  // so without visibility:hidden its buttons stay tabbable while invisible.
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  let landed = null;
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press("Tab");
    const f2 = await focusInfo(page);
    if (f2.inside) { landed = f2.tag; break; }
  }
  check(`${vp.name}: closed dialog is not reachable with Tab`, landed === null, `focus reached ${landed}`);

  // Escape is recorded as a dismissal: a reload must not reopen it.
  await page.reload();
  await page.waitForTimeout(500);
  check(`${vp.name}: dismissed dialog stays closed on reload`, !(await isOpen(page)));
  const after = await page.evaluate(() => location.pathname + location.search + location.hash);
  check(`${vp.name}: the reloaded page is still the original route`, after === route, after);
  await ctx.close();
}

// Public reading pages (#108): the audit directory and an article never greet a
// first-time visitor with the wallet dialog; the dashboard after them still does,
// and a visitor part way through the steps still resumes.
async function casePublicAudits(browser, base, vp) {
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "new", step: 1 } });
  for (const route of ["/audits/", "/audits/aave-v3-openzeppelin/", "/dashboard/report-issue/"]) {
    await page.goto(base + route);
    await page.waitForFunction(() => !!window.DefiOnboarding);
    await page.waitForTimeout(400); // auto-open follows DefiAuth.init()
    check(`${vp.name}: ${route} opens with no wallet dialog on a first visit`, !(await isOpen(page)));
  }
  await page.goto(base + "/dashboard/");
  await waitOpen(page);
  check(`${vp.name}: the dashboard after it still opens the dialog`, await isOpen(page));
  await ctx.close();
  const mid = await newPage(browser, base, vp, { obState: { status: "in_progress", step: 1 } });
  await mid.page.goto(base + "/audits/");
  await waitOpen(mid.page);
  check(`${vp.name}: a visitor part way through resumes on /audits/`, await isOpen(mid.page));
  await mid.ctx.close();
}

async function caseOpenerRestore(browser, base, vp) {
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "skipped", step: 1 } });
  await page.goto(base + "/dashboard/");
  await page.waitForFunction(() => !!window.DefiOnboarding);
  await page.evaluate(() => {
    const b = document.createElement("button");
    b.id = "test-opener"; b.type = "button"; b.textContent = "Show welcome";
    b.style.cssText = "position:fixed;top:4px;left:4px;z-index:1";
    b.addEventListener("click", () => window.DefiOnboarding.open());
    document.body.appendChild(b);
  });

  for (const how of ["Escape", "close button"]) {
    await page.focus("#test-opener");
    await page.keyboard.press("Enter");
    await waitOpen(page);
    const f = await focusInfo(page);
    check(`${vp.name}: focus moves into the dialog opened from a button (${how})`, f.inside, `activeElement=${f.tag}`);
    if (how === "Escape") await page.keyboard.press("Escape");
    else await page.click("#defi-ob-close");
    await page.waitForFunction(() => !document.getElementById("defi-ob-backdrop").classList.contains("is-open"));
    const back = await page.evaluate(() => document.activeElement && document.activeElement.id);
    // Only meaningful if focus actually left the opener: otherwise "focus is
    // on the opener" holds trivially because it never moved.
    check(`${vp.name}: focus returns to the opener after ${how}`, f.inside && back === "test-opener",
      `entered=${f.inside} activeElement#${back}`);
  }
  await ctx.close();
}

// Each step replaces the dialog body, destroying the focused button. Focus
// must land in the new step, and aria-labelledby must still resolve.
async function caseStepChange(browser, base, vp) {
  // Signed in, a tour that is under way opens. One that never started is offered (caseOffered).
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "in_progress", step: 1 }, signedIn: true });
  await page.goto(base + "/dashboard/");
  await waitOpen(page);
  await page.waitForSelector("#ob-signin");
  await page.focus("#ob-signin");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#ob-next2:not([disabled])", { timeout: 5000 });
  const f = await focusInfo(page);
  check(`${vp.name}: focus stays in the dialog after advancing to step 2`, f.inside, `activeElement=${f.tag}`);
  const label = await page.evaluate(() => {
    const d = document.getElementById("defi-ob");
    const el = document.getElementById(d.getAttribute("aria-labelledby"));
    return el && d.contains(el) ? el.textContent.trim() : null;
  });
  const shown = await page.locator("#ob-score-area").innerText();
  check(`${vp.name}: step 2 shows the score from GET /api/wallet-score, its shared band name, and that it is incomplete`, /640/.test(shown) && /\bFair\b/.test(shown) && /this score is incomplete/.test(shown), shown);
  check(`${vp.name}: step 2 is still labelled by its heading`, label && /score/i.test(label), `label=${label}`);
  await ctx.close();
}

const ringAround = (page) => page.evaluate(() => getComputedStyle(document.getElementById("ob-score-area"), "::before").animationName);

// A withheld score: the dialog passes on the answer's own explanation, which
// names chains that were not read. It is text: markup in it is not run.
async function caseWithheldScore(browser, base, vp) {
  const explanation = "No on-chain footprint was found for this wallet. Its transaction history on <b>Base</b> was not read.";
  const score = { success: true, scored: false, score: null, reason: "no_onchain_history", explanation };
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "in_progress", step: 2 }, signedIn: true, score });
  await page.goto(base + "/dashboard/");
  await waitOpen(page);
  await page.waitForSelector("#ob-next2:not([disabled])", { timeout: 5000 });
  const shown = await page.locator("#ob-score-area").textContent();
  check(`${vp.name}: a withheld score shows the answer's own explanation, as text`, shown === explanation + " You can still continue.", shown);
  check(`${vp.name}: ...and the loading ring beside it is gone`, await ringAround(page) === "none", await ringAround(page));
  await ctx.close();
  // The same for an answer without a score or a reason.
  const failed = await newPage(browser, base, vp, { obState: { status: "in_progress", step: 2 }, signedIn: true, score: { success: false, error: "stubbed" } });
  await failed.page.goto(base + "/dashboard/");
  await waitOpen(failed.page);
  await failed.page.waitForSelector("#ob-next2:not([disabled])", { timeout: 5000 });
  check(`${vp.name}: no score at all: the loading ring is gone as well`, await ringAround(failed.page) === "none", await ringAround(failed.page));
  await failed.ctx.close();
}

// #537: step 1 is the first thing a new visitor reads, so it opens without
// waiting for the page's later scripts. Those scripts are held back here:
// controls that need them must wait, and closing the dialog cancels the wait.
async function caseSlowScripts(browser, base, vp) {
  const held = async (obState, signedIn, route = "/dashboard/") => {
    const { ctx, page } = await newPage(browser, base, vp, { obState, signedIn });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    let release; const gate = new Promise((r) => { release = r; });
    await ctx.route("**/assets/js/score-bands.js*", async (route) => { await gate; await route.continue(); });
    await page.goto(base + route, { waitUntil: "commit" });
    return { ctx, page, errors, release };
  };
  const loading = (page) => page.evaluate(() => document.querySelector("#ob-signin").getAttribute("aria-busy") === "true");

  // The browser applies a #fragment as loading finishes, after the dialog has
  // opened, and clears focus when the target cannot take it.
  let h = await held({ status: "new", step: 1 }, false, "/dashboard/#defi-home-grid");
  await waitOpen(h.page).catch(() => {});
  const before = (await focusInfo(h.page)).inside && await h.page.evaluate(() => document.readyState !== "complete");
  h.release();
  await h.page.waitForFunction(() => document.readyState === "complete", null, { timeout: 10000 }).catch(() => {});
  await h.page.waitForTimeout(300);
  const after = await focusInfo(h.page);
  check(`${vp.name}: focus stays in the dialog when a #fragment is applied after it opens`, before && after.inside,
    `before=${before} activeElement=${after.tag}`);
  await h.ctx.close();

  let t = await held({ status: "in_progress", step: 1 }, true);
  await waitOpen(t.page).catch(() => {});
  check(`${vp.name}: step 1 opens while later scripts are still loading`,
    (await isOpen(t.page)) && !(await t.page.evaluate(() => !!window.DefiBands)));
  await t.page.focus("#ob-signin");
  await t.page.keyboard.press("Enter");
  check(`${vp.name}: Continue waits for the later scripts and keeps focus`,
    (await loading(t.page)) && (await focusInfo(t.page)).tag === "BUTTON#ob-signin" && !(await t.page.$("#ob-next2")));
  t.release();
  await t.page.waitForSelector("#ob-next2:not([disabled])", { timeout: 5000 }).catch(() => {});
  check(`${vp.name}: Continue reaches step 2 once they have run`, !!(await t.page.$("#ob-next2:not([disabled])")) && !t.errors.length, t.errors.join("; "));
  await t.ctx.close();

  t = await held({ status: "in_progress", step: 1 }, true);
  await waitOpen(t.page);
  await t.page.click("#ob-signin");
  await t.page.keyboard.press("Escape");
  t.release();
  await t.page.waitForLoadState("load");
  await t.page.waitForTimeout(200);
  check(`${vp.name}: closing the dialog while it waits cancels the step`, !(await isOpen(t.page)) && !(await t.page.$("#ob-next2")) && !t.errors.length, t.errors.join("; "));
  await t.ctx.close();

  t = await held({ status: "in_progress", step: 2 }, true);
  await t.page.waitForFunction(() => !!window.DefiOnboarding);
  await t.page.waitForTimeout(300);
  const early = await isOpen(t.page);
  t.release();
  await waitOpen(t.page).catch(() => {});
  check(`${vp.name}: resuming at step 2 waits for the scripts it reads`, !early && (await isOpen(t.page)) && !t.errors.length, `early=${early} ${t.errors.join("; ")}`);
  await t.ctx.close();
}

// Step 2 without a number: "nothing to score" is only said when every source
// answered, and while scores are paused no number is shown here either.
async function caseNoNumber(browser, base, vp) {
  for (const [name, score, want] of [
    ["reads failed", { scored: false, score: null, reason: "no_onchain_history", inputs_failed: [{ input: "portfolio", chain: "ethereum", source: "native" }] },
      "Some of our data sources did not answer, and the others found no activity, so no score was computed."],
    ["scores are paused", { scored: true, status: "observed", score: 819, score_band: "excellent", current_score_hold: { reason: "price_feed_stopped" } },
      "Current scores are paused because a price feed has stopped. This is not about your wallet."],
  ]) {
    const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "in_progress", step: 2 }, signedIn: true, score: { success: true, ...score } });
    await page.goto(base + "/dashboard/");
    await waitOpen(page);
    await page.waitForSelector("#ob-next2:not([disabled])", { timeout: 5000 });
    const shown = await page.locator("#ob-score-area").innerText(), cheers = await page.locator(".defi-ob-confetti").count();
    check(`${vp.name}: step 2, ${name}: says so, with no number and no confetti`, shown.trim() === want + " You can still continue." && cheers === 0, `${shown} (${cheers})`);
    await ctx.close();
  }
}

// The tour opens by itself only on the dashboard and for someone signed out.
// Everywhere else, and for a member who never took it, one line offers it.
async function caseOffered(browser, base, vp) {
  const line = "#defi-tour-line", state = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("defi_onboarding_state")).status);
  for (const [who, signedIn, route] of [["signed out", false, "/dashboard/scanner/"], ["signed in", true, "/dashboard/"]]) {
    const name = `${vp.name}: ${who} on ${route}`;
    const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "new", step: 1 }, signedIn });
    await page.goto(base + route);
    await page.waitForSelector(line);
    await page.waitForTimeout(400);
    check(`${name}: the tour is offered in one line and does not open`, !(await isOpen(page)) && (await page.locator(line).innerText()).replace(/\s+/g, " ").includes("New here? Take the 1-minute tour"));
    const box = await page.$$eval(line + " button", (bs) => bs.map((b) => b.getBoundingClientRect().height));
    check(`${name}: both of its buttons are 44px high`, box.length === 2 && box.every((h) => h >= 44), box.join());
    await page.focus(line + " .defi-nudge__open");
    await page.keyboard.press("Enter");
    await waitOpen(page);
    check(`${name}: it opens the tour, with the focus in it, and goes`, (await focusInfo(page)).inside && !(await page.$(line)));
    await page.keyboard.press("Escape");
    check(`${name}: closing the tour leaves the focus on the page's main part`, (await focusInfo(page)).tag === "MAIN#defi-main", (await focusInfo(page)).tag);
    await page.reload();
    await page.waitForTimeout(500);
    check(`${name}: neither comes back`, !(await isOpen(page)) && !(await page.$(line)) && await state(page) === "skipped");
    await ctx.close();
  }
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "new", step: 1 } });
  await page.goto(base + "/dashboard/scanner/");
  await page.waitForSelector(line);
  await page.click(line + " .defi-nudge__close");
  check(`${vp.name}: dismissing the line keeps the focus on the page and is remembered`, !(await page.$(line)) && (await focusInfo(page)).tag === "MAIN#defi-main" && await state(page) === "skipped");
  await page.goto(base + "/dashboard/settings/");
  await page.focus("#ds-tour-btn");
  await page.keyboard.press("Enter");
  await waitOpen(page);
  check(`${vp.name}: Settings starts the tour again`, (await page.locator("#defi-ob-title").innerText()) === "Welcome to DeFi Scoring");
  await page.keyboard.press("Escape");
  check(`${vp.name}: and has the focus back afterwards`, (await focusInfo(page)).tag === "BUTTON#ds-tour-btn");
  await ctx.close();
}

// Someone on Free can walk every step, and the dialog's own parts do not collide.
async function caseFreeWalk(browser, base, vp) {
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "in_progress", step: 3 }, signedIn: true });
  await page.goto(base + "/dashboard/");
  await waitOpen(page);
  await page.waitForTimeout(300); // the dialog has stopped moving
  const look = await page.evaluate(() => {
    const x = document.getElementById("defi-ob-close").getBoundingClientRect(), bar = document.getElementById("defi-ob-progress").getBoundingClientRect(), h = getComputedStyle(document.getElementById("defi-ob-title"));
    return { clear: bar.right <= x.left, close: Math.min(x.width, x.height), ring: h.outlineStyle, focused: document.activeElement.id };
  });
  check(`${vp.name}: the close button is clear of the progress bar and 44px, and the heading has the focus without a box`, look.clear && look.close >= 44 && look.ring === "none" && look.focused === "defi-ob-title", JSON.stringify(look));
  const buttons = await page.$$eval("#defi-ob-body .defi-ob__actions .defi-btn", (bs) => bs.map((b) => [b.textContent, b.classList.contains("defi-btn--primary")]));
  check(`${vp.name}: step 3 on Free: Next is the main button and See plans the second`, JSON.stringify(buttons) === '[["See plans",false],["Next →",true]]', JSON.stringify(buttons));
  await page.focus("#ob-next3");
  await page.keyboard.press("Enter");
  check(`${vp.name}: step 4 is reached on Free`, (await page.locator("#defi-ob-body").innerText()).toLowerCase().includes("step 4 of 4") && (await focusInfo(page)).inside);
  await ctx.close();
}

// A high score is celebrated, except for someone who asked for less motion.
async function caseConfetti(browser, base, vp) {
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "in_progress", step: 2 }, signedIn: true, reducedMotion, score: { success: true, scored: true, status: "observed", score: 819 } });
    await page.goto(base + "/dashboard/");
    await waitOpen(page);
    await page.waitForSelector("#ob-next2:not([disabled])");
    const canvases = await page.locator(".defi-ob-confetti").count();
    check(`${vp.name}: confetti with motion "${reducedMotion}"`, canvases === (reducedMotion === "reduce" ? 0 : 1), canvases);
    await ctx.close();
  }
}

// A sign-in that fails is said in the dialog, never in a browser box or in code.
async function caseSignInFails(browser, base, vp) {
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "new", step: 1 } });
  const boxes = [];
  page.on("dialog", (d) => { boxes.push(d.message()); d.dismiss(); });
  await page.goto(base + "/dashboard/");
  await waitOpen(page);
  await page.waitForLoadState("load");
  for (const [how, thrown, want] of [
    ["declined", 'Object.assign(new Error("wallet_declined"), { code: "wallet_declined" })', /^Your wallet did not sign the request, so you are not signed in\./],
    ["on another network", 'new Error("nonce_failed:unsupported_chain")', /^Switch to Ethereum or Base in your wallet/],
    ["refused by us", 'new Error("verify_failed:nonce_expired")', /^The signature was not accepted, so you are not signed in\./],
    ["no answer", 'new TypeError("Failed to fetch")', /^No answer from DeFi Scoring, so you are not signed in\./],
    ["anything else", 'new Error("nonce_failed:internal_error")', /^The sign-in did not finish, so you are not signed in\./],
  ]) {
    await page.evaluate(([w, code]) => {
      window.DefiWallet.connect = async () => w;
      window.DefiWallet.signingContext = async () => ({ chainId: 1, signMessage: async () => "0x" });
      window.DefiAuth.signIn = async () => { throw (0, eval)("(" + code + ")"); };
    }, [WALLET, thrown]);
    await page.focus("#ob-signin");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("ob-signin-error").textContent);
    const said = await page.locator("#ob-signin-error").innerText();
    check(`${vp.name}: sign-in ${how}: said in the tour, and the button works again`, want.test(said) && !/_|fetch/.test(said) && !boxes.length && (await focusInfo(page)).tag === "BUTTON#ob-signin", said + boxes);
  }
  await ctx.close();
}

// The phone-width sidebar is an off-canvas drawer opened by the hamburger.
async function caseDrawer(browser, base, vp) {
  const { ctx, page } = await newPage(browser, base, vp, { obState: { status: "skipped", step: 1 } });
  await page.goto(base + "/dashboard/");
  await page.waitForTimeout(300);
  const inSidebar = () => page.evaluate(() => {
    const s = document.getElementById("defi-sidebar");
    return s.contains(document.activeElement);
  });

  // Closed: the drawer is translated off-screen; its links must not take focus.
  let landed = false;
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("Tab");
    if (await inSidebar()) { landed = true; break; }
  }
  check(`${vp.name}: closed drawer is not reachable with Tab`, !landed);

  await page.focus("[data-defi-sidebar-open]");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  check(`${vp.name}: opening the drawer moves focus into it`, await inSidebar());

  let escaped = false;
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press("Tab");
    if (!(await inSidebar())) { escaped = true; break; }
  }
  check(`${vp.name}: Tab stays inside the open drawer`, !escaped);
  escaped = !(await inSidebar());
  for (let i = 0; i < 80 && !escaped; i++) {
    await page.keyboard.press("Shift+Tab");
    if (!(await inSidebar())) escaped = true;
  }
  check(`${vp.name}: Shift+Tab stays inside the open drawer`, !escaped);

  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const back = await page.evaluate(() => document.activeElement && document.activeElement.hasAttribute("data-defi-sidebar-open"));
  check(`${vp.name}: Escape closes the drawer and returns focus to the menu button`, back);

  // Rotation: open the drawer in portrait, then turn the phone to landscape
  // (wider than the 720px drawer breakpoint). The sidebar is now the static
  // desktop nav, so the drawer must be closed and Tab must leave it again.
  // Only a size whose landscape is wider than the breakpoint rotates out of
  // the drawer layout (390×844 does; 640×400 turns into 400×640, still a drawer).
  if (vp.height <= DRAWER_MAX_WIDTH) { await ctx.close(); return; }
  await page.focus("[data-defi-sidebar-open]");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  check(`${vp.name}: drawer reopens before rotation`, await inSidebar());
  await page.setViewportSize({ width: vp.height, height: vp.width });
  await page.waitForTimeout(300);
  const state = await page.evaluate(() => ({
    open: document.body.classList.contains("defi-sidebar-open"),
    expanded: document.querySelector("[data-defi-sidebar-open]").getAttribute("aria-expanded"),
  }));
  check(`landscape ${vp.height}px: rotating out of the drawer layout closes the drawer`,
    !state.open && state.expanded === "false", JSON.stringify(state));
  if (!(await inSidebar())) await page.focus("#defi-sidebar a[href]");
  let left = false;
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press("Tab");
    if (!(await inSidebar())) { left = true; break; }
  }
  check(`landscape ${vp.height}px: Tab can leave the sidebar after rotation`, left);
  await ctx.close();
}

(async () => {
  if (!fs.existsSync(path.join(SITE, "dashboard", "index.html"))) {
    console.error(`No ${path.join(SITE, "dashboard", "index.html")} — build the site first: ${BUILD_HINT}.`);
    process.exit(1);
  }
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(chromiumLaunchOptions());
  // Which build and browser this run tested (#597); the harness is not loaded
  // by this suite, so only the identity helper is borrowed from it.
  require("./browser-harness.cjs").runIdentity(browser);
  try {
    for (const vp of VIEWPORTS) {
      console.log(`\n${vp.name}`);
      await caseAutoOpen(browser, base, vp);
      await casePublicAudits(browser, base, vp);
      await caseSignInUnknown(browser, base, vp);
      await caseOpenerRestore(browser, base, vp);
      await caseStepChange(browser, base, vp);
      await caseSlowScripts(browser, base, vp);
      await caseOffered(browser, base, vp);
      await caseFreeWalk(browser, base, vp);
      await caseSignInFails(browser, base, vp);
    }
    await caseWithheldScore(browser, base, VIEWPORTS[1]);
    await require("./account-login-ui.cjs")(browser, base);
    await require("./wallet-switch-ui.cjs")(browser, base);
    await caseNoNumber(browser, base, VIEWPORTS[1]);
    await caseConfetti(browser, base, VIEWPORTS[1]);
    for (const vp of VIEWPORTS.filter((v) => v.width <= DRAWER_MAX_WIDTH)) {
      console.log(`\nmobile drawer @${vp.name}`);
      await caseDrawer(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
