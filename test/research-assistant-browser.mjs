// /dashboard/research-assistant/ (#806) in headless Chromium at 1440, 390 and
// 320 px, with the real handler behind /api/v1 (test/lib/stress-lab-world.mjs).
//   printf 'research_assistant: true\n' > /tmp/flag.yml
//   SITE_CONFIG=_config.yml,/tmp/flag.yml SITE_OUT=/tmp/site-ra node scripts/build-site.mjs
//   SITE_DIR=/tmp/site-ra node test/research-assistant-browser.mjs [--shots <dir>]
// Emulated widths and scripted accessibility checks, not a phone or a screen reader.
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { world, A, PF, BARE, THEIRS } from "./lib/stress-lab-world.mjs";
import { ON, reviewWorld } from "./lib/answer-review-world.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const axe = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
H.requireBuilt("dashboard/research-assistant/index.html");
H.requireBuilt("admin/answer-reviews/index.html");
const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const c = H.counter();
// The Back check needs the back/forward cache, as people have it. Playwright turns it off, and
// its default headless shell does not have one, so this suite runs in full Chromium.
const launch = H.chromiumLaunchOptions();
const browser = await chromium.launch({ ...(launch.executablePath ? launch : { channel: "chromium" }), ignoreDefaultArgs: ["--disable-back-forward-cache"] });
const server = await H.serve();
const base = `http://127.0.0.1:${server.address().port}`;

// --width 390 runs one width, so the three can run side by side.
const only = process.argv.includes("--width") ? Number(process.argv[process.argv.indexOf("--width") + 1]) : null;
for (const [width, height] of [[1440, 900], [390, 844], [320, 640]].filter(([w]) => !only || w === only)) {
  const open = async (query, w, { auth = {}, fake, hold } = {}) => {
    const calls = [];
    const r = await H.newPage(browser, base, { width, height, deviceScaleFactor: SHOTS ? 2 : 1, api: async (u, route) => {
      if (/^\/api\/auth\/(me|logout)$/.test(u.pathname) && auth.user) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ success: true, user: auth.user }) });
      if (!/^\/api\/v1\/(portfolios|scenarios|answer-challenges)/.test(u.pathname)) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      const req = route.request();
      calls.push(`${req.method()} ${u.pathname}`);
      const a = fake?.(u, req) || await w.api(req.method(), u.pathname + u.search, req.postData(), auth);
      if (a === "drop") return route.abort();
      if (hold) await hold(u);
      return route.fulfill({ status: a.status, contentType: "application/json", body: JSON.stringify(a.body) }).catch(() => { /* the page stopped waiting */ });
    } });
    await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch { /* storage off */ } });
    await r.ctx.addInitScript(() => { addEventListener("pageshow", (e) => { window.__shown = e.persisted; }); });
    await r.page.goto(base + "/dashboard/research-assistant/" + query);
    await r.page.waitForFunction(() => !document.getElementById("ra-answer").hasAttribute("aria-busy"));
    return { ...r, calls };
  };
  const P = `?portfolio=${PF}`, at = (n) => `${width}px ${n}`;
  const out = (p) => p.locator("#ra-answer").innerText();
  const focus = (p) => p.evaluate(() => document.activeElement.id);
  const idle = (p) => p.waitForFunction(() => !document.getElementById("ra-answer").hasAttribute("aria-busy"));
  const allow = async (p) => { await p.locator("#ra-allow").click(); await idle(p); };
  const ask = async (p) => { await p.locator("#ra-ask").click(); await idle(p); };
  const audit = async (p, name) => {
    await p.addScriptTag({ content: axe });
    const v = (await p.evaluate(() => window.axe.run("#ra-root", { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] }))).violations;
    c.check(at(`${name}: no accessibility violation, no sideways scroll`), !v.length && (await H.horizontalOverflow(p)) <= 0, v.map((x) => [x.id, x.nodes[0].target]));
    const small = await p.locator("#ra-root button:visible, #ra-root summary:visible, #ra-root select:visible, #ra-root .ra-opt:visible").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.textContent.slice(0, 30)));
    c.check(at(`${name}: controls are at least 44 px high`), !small.length, small);
  };
  const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`), fullPage: true }); };
  const w = await world();

  { // no portfolio: the labelled sample, nothing requested
    const { page, ctx, errors, calls } = await open("", w, { auth: { sid: null } });
    c.check(at("no portfolio: a labelled sample, no request, no permission asked"), /SAMPLE ANSWER/i.test(await out(page)) && !calls.length && await page.locator("#ra-consent").isHidden() && !errors.length, [calls, errors]);
    await audit(page, "sample"); await shot(page, "sample"); await ctx.close();
  }
  { // permission first, then a question by keyboard, then withdrawal
    const { page, ctx, errors, calls } = await open(P, w);
    c.check(at("before permission: nothing is read and no figure is shown"), !calls.length && !/\d/.test(await out(page)) && await page.locator("#ra-form").isHidden(), calls);
    await audit(page, "permission"); await shot(page, "permission");
    await page.locator("#ra-allow").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#ra-form:not([hidden])");
    c.check(at("after permission: one read, questions shown, focus on them, still no answer"), calls.length === 1 && /lookthrough/.test(calls[0]) && await focus(page) === "ra-form-h" && !/\$/.test(await out(page)), [calls, await focus(page)]);
    await audit(page, "questions"); await shot(page, "questions");
    await page.locator('input[name="fall"][value="0.15"]').focus();
    await page.keyboard.press("ArrowDown"); // 20%
    await page.locator('input[name="detail"][value="steps"]').check();
    await page.locator("#ra-ask").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#ra-answer [data-answer]");
    const t = await out(page);
    c.check(at("answer: 1,540 × 20% = −308.00, with its steps, gap and label"), /−\$308\.00/.test(t) && /\$1,232\.00/.test(t) && /Every step/.test(t) && /left out/.test(t) && /No AI wrote this/.test(t) && !errors.length, t.slice(0, 700));
    c.check(at("answer: focus moves to it"), await focus(page) === "ra-answer-h");
    await page.locator('[data-claim="value_change"] summary').focus();
    await page.keyboard.press("Enter");
    c.check(at("evidence opens by keyboard with the figure on record"), /-308 USD/.test(await page.locator('[data-claim="value_change"]').innerText()));
    c.check(at("a token name is text, not markup"), await page.locator("#ra-root b").count() === 0);
    await audit(page, "answer"); await shot(page, "answer");
    c.check(at("every amount is on one line with its minus sign"), await page.locator(".ra-n").evaluateAll((els) => els.length > 4 && els.every((e) => { const g = document.createRange(); g.selectNodeContents(e); return new Set([...g.getClientRects()].map((x) => Math.round(x.top))).size === 1; })));
    await page.locator("[data-challenge] summary").focus();
    await page.keyboard.press("Enter");
    await page.selectOption("#ra-dispute", "c_value_change"); await page.fill("#ra-note", "Looks too large");
    await audit(page, "copy to check"); await shot(page, "challenge");
    const sent = calls.length;
    const [file] = await Promise.all([page.waitForEvent("download"), page.locator("[data-act=copy]").press("Enter")]);
    const saved = fs.readFileSync(await file.path(), "utf8");
    c.check(at("copy to check: saves the answer with its evidence and the note, and sends nothing"), /^defiscoring-answer-to-check-\d{4}-\d\d-\d\d\.txt$/.test(file.suggestedFilename()) && /−\$308\.00/.test(saved) && /-308 USD/.test(saved) && /Looks wrong to the asker: statement 1\n/.test(saved) && /Looks too large/.test(saved)
      && calls.length === sent && /Nothing was sent/.test(await page.locator("#ra-copy-status").innerText()), [file.suggestedFilename(), saved.slice(0, 600), calls.slice(sent)]);
    await page.evaluate(() => { URL.createObjectURL = () => { throw new Error("blocked"); }; });
    await page.locator("[data-act=copy]").click();
    c.check(at("copy to check: a blocked download says so and keeps the answer"), /did not start/.test(await page.locator("#ra-copy-status").innerText()) && /−\$308\.00/.test(await out(page)));
    // The page sizes text in px, so every computed size is doubled, not only the root's.
    await page.evaluate(() => { const all = [...document.querySelectorAll("#ra-root *")]; const sizes = all.map((e) => parseFloat(getComputedStyle(e).fontSize)); all.forEach((e, i) => { e.style.fontSize = sizes[i] * 2 + "px"; }); });
    const wide = await page.locator('[data-claim="value_change"] dd').first().evaluate((e) => e.getBoundingClientRect().width);
    c.check(at("200% text: no sideways scroll, and evidence keeps a readable width"), (await H.horizontalOverflow(page)) <= 0 && wide >= 150, wide);
    await page.evaluate(() => document.querySelectorAll("#ra-root *").forEach((e) => { e.style.fontSize = ""; }));
    await page.locator("#ra-withdraw").click();
    const left = await page.locator("#ra-root").innerText();
    c.check(at("withdrawal: answer, questions and names are gone, and it says what stays stored"), !/\$|Stable One|Dark/.test(left) && /withdrawn/i.test(left) && /stored stay in your account/.test(left) && await focus(page) === "ra-status" && await page.locator("#ra-form").isHidden(), left);
    const n = calls.length;
    await page.reload(); await idle(page);
    c.check(at("a reload asks for permission again"), calls.length === n && await page.locator("#ra-allow").isVisible());
    c.check(at("nothing about the portfolio is kept in browser storage"), !(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes("prt_"));
    await ctx.close();
  }
  { // skip, edit, repeat
    const { page, ctx } = await open(P, w);
    await allow(page);
    await page.locator('input[name="fall"][value="0.25"]').check();
    await page.locator("#ra-skip").click(); await page.waitForSelector("#ra-answer [data-answer]");
    c.check(at("skip: uses 15% on everything and shows that choice in the form"), /−\$231\.00/.test(await out(page)) && await page.locator('input[name="fall"][value="0.15"]').isChecked());
    await page.selectOption("#ra-asset", A.GOV);
    await ask(page);
    c.check(at("edit: a new question replaces the answer"), /−\$4\.50/.test(await out(page)) && !/−\$231/.test(await out(page)), await out(page));
    const n = w.runs();
    await ask(page);
    c.check(at("the same question again: no second run, and it says so"), w.runs() === n && /did not use your daily limit/.test(await out(page)));
    await ctx.close();
  }
  { // leaving, signing out
    const { page, ctx } = await open(P, w);
    await allow(page); await ask(page);
    await page.goto(base + "/dashboard/stress-lab/");
    await page.goBack({ waitUntil: "commit" });
    await page.waitForFunction(() => window.__shown != null && document.getElementById("ra-answer"));
    c.check(at("Back came from the browser's cache, so this check means something"), await page.evaluate(() => window.__shown) === true);
    const back = await page.evaluate(() => ({ text: document.getElementById("ra-root").innerText, form: document.getElementById("ra-form").hidden }));
    c.check(at("Back does not bring the answer or the permission back"), !/\$|Stable One/.test(back.text) && back.form && await page.locator("#ra-allow").isVisible(), back);
    await ctx.close();
  }
  for (const change of ["sign-out", "expired"]) {
    const auth = { sid: "ses_a", user: { id: "usr_a", primary_wallet: "0x" + "1".repeat(40) } };
    const { page, ctx } = await open(P, w, { auth });
    await allow(page); await ask(page);
    if (change === "expired") { auth.sid = null; await ask(page); }
    else await page.evaluate(() => window.DefiAuth.signOut());
    const t = await page.locator("#ra-root").innerText();
    c.check(at(`${change}: the portfolio, questions and answer are cleared`), !/\$|Stable One/.test(t) && await page.locator("#ra-form").isHidden() && (change === "expired" ? /Sign in to ask/ : /page was cleared/).test(t), t);
    await ctx.close();
  }
  for (const change of ["another account signs in, seen by the page", "another account signs in from another tab"]) {
    const auth = { sid: "ses_a", user: { id: "usr_a", primary_wallet: "0x" + "1".repeat(40) } };
    const { page, ctx, calls } = await open(P, w, { auth });
    await allow(page); await ask(page);
    Object.assign(auth, { sid: "ses_b", user: { id: "usr_b", primary_wallet: "0x" + "2".repeat(40) } });
    if (/seen/.test(change)) await page.evaluate(() => window.DefiAuth.refresh()); else await ask(page);
    const t = await page.locator("#ra-root").innerText(), n = calls.length;
    c.check(at(`${change}: the first person's holdings and answer are gone`), !/\$|Stable One|Dark/.test(t) && await page.locator("#ra-form").isHidden() && await page.locator("#ra-asset").count() === 0, t);
    await allow(page);
    c.check(at(`${change}: allowing again does not open the first person's portfolio`), calls.length > n && /not found/i.test(await out(page)) && !/\$|Stable One/.test(await page.locator("#ra-root").innerText()), await out(page));
    await ctx.close();
  }
  for (const change of ["a free account signs in from another tab", "the run is not found while the service check is refused"]) {
    const auth = { sid: "ses_a", user: { id: "usr_a", primary_wallet: "0x" + "1".repeat(40) } };
    const { page, ctx } = await open(P, w, { auth });
    await allow(page); await ask(page);
    if (/free/.test(change)) Object.assign(auth, { sid: "ses_f", user: { id: "usr_f", primary_wallet: "0x" + "3".repeat(40) } });
    else {
      await page.route("**/api/v1/scenarios/run", (r) => r.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
      await page.route("**/api/v1/scenarios/templates", (r) => r.fulfill({ status: 429, contentType: "application/json", body: "{}" }));
    }
    await ask(page);
    const t = await page.locator("#ra-root").innerText();
    c.check(at(`${change}: the first person's holdings and answer are gone`), !/\$|Stable One|Dark/.test(t) && await page.locator("#ra-form").isHidden() && await page.locator("#ra-asset").count() === 0, t);
    await ctx.close();
  }
  if (width <= 720) { // the menu on a phone
    const { page, ctx } = await open(P, w);
    await allow(page); await ask(page);
    const menu = page.locator("[data-defi-sidebar-open]"), link = page.locator('#defi-sidebar a[href="/dashboard/research-assistant/"]');
    await menu.click();
    await page.waitForFunction(() => document.getElementById("defi-sidebar").getBoundingClientRect().left >= 0); // it slides in
    const box = await link.evaluate((e) => { for (let d = e.closest("details"); d; d = d.parentElement.closest("details")) d.open = true; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { h: r.height, left: r.left, right: r.right }; });
    // Menu links are 35 px high and mark the current page by colour alone on every dashboard page: a site-wide matter, not checked here.
    c.check(at("menu: lists this page once, as the active one, inside the screen"), await link.count() === 1 && await link.isVisible() && await link.evaluate((e) => e.classList.contains("is-active")) && box.left >= 0 && box.right <= width, box);
    await page.keyboard.press("Escape");
    c.check(at("menu: Escape closes it, returns focus, and keeps the answer"), await menu.getAttribute("aria-expanded") === "false" && await menu.evaluate((e) => e === document.activeElement) && /−\$231\.00/.test(await out(page)));
    await ctx.close();
  }
  { // slow answers: loading, stop, a withdrawal while waiting
    let release; const gate = () => new Promise((ok) => { release = ok; });
    const { page, ctx } = await open(P, w, { hold: async (u) => { if (u.pathname.endsWith("/run")) await gate(); } });
    await allow(page);
    await page.locator("#ra-ask").click();
    await page.waitForSelector("#ra-answer [data-state=loading]");
    c.check(at("loading: skip is marked unavailable too"), await page.locator("#ra-skip").getAttribute("aria-disabled") === "true");
    c.check(at("loading: busy, no figure, can be stopped"), await page.locator("#ra-answer").getAttribute("aria-busy") === "true" && !/\d/.test(await out(page)) && await page.locator("#ra-stop").isVisible());
    await shot(page, "loading");
    await page.locator("#ra-stop").click();
    release?.();
    await page.waitForTimeout(150);
    c.check(at("stop: no late answer appears"), /Stopped/.test(await out(page)) && !/\$/.test(await out(page)) && await focus(page) === "ra-answer-h", await out(page));
    await page.locator("[data-act=ask]").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#ra-answer [data-state=loading]");
    c.check(at("asking again by keyboard keeps focus on the page"), await focus(page) === "ra-answer-h", await focus(page));
    await page.locator("#ra-withdraw").click();
    release?.();
    await page.waitForTimeout(150);
    c.check(at("withdrawal while waiting: no late answer appears"), !/\$/.test(await out(page)) && await page.locator("#ra-form").isHidden(), await out(page));
    await ctx.close();
  }
  { // refusals: a reason, a way on, and never a figure
    const say = async (name, query, w2, opts, re, press) => {
      const { page, ctx } = await open(query, w2, opts);
      await allow(page);
      if (press) await ask(page);
      const t = await out(page);
      c.check(at(name), re.test(t) && !/\$/.test(t), t.slice(0, 300));
      if (/offline/.test(name)) { await audit(page, name); await shot(page, "offline"); }
      await ctx.close();
    };
    const onRun = (a) => ({ fake: (u) => u.pathname.endsWith("/run") && a });
    await say("signed out: sign-in link", P, w, { auth: { sid: null } }, /Sign in/);
    await say("another person's portfolio: not found", `?portfolio=${THEIRS}`, w, {}, /not found/i);
    await say("no stored values: says so", `?portfolio=${BARE}`, w, {}, /Not enough evidence/);
    await say("API switched off", P, w, { auth: { env: {} } }, /not available right now/);
    await say("free plan: offers the plans", `?portfolio=${w.FREE}`, w, { auth: { sid: "ses_f" } }, /Pro or higher/, true);
    await say("offline: says so and offers another try", P, w, onRun("drop"), /could not reach[\s\S]*Try again/, true);
    await say("server error: offers another try", P, w, onRun({ status: 500, body: {} }), /No answer could be made[\s\S]*Try again/, true);
    const real = (await w.api("POST", "/api/v1/scenarios/run", JSON.stringify({ template_id: "price_shock", template_version: 1, subject: { type: "portfolio", id: PF }, parameters: { direction: "down", magnitude: "0.1", asset_ids: [A.GOV] } }))).body;
    await say("an answer to another question is refused", P, w, onRun({ status: 200, body: real }), /does not match the question/, true);
    await say("newer portfolio data than was read: refused", P, w, onRun({ status: 200, body: { ...real, input_run: { ...real.input_run, run_id: "lkr_other" } } }), /was updated/, true);
    const asked = (await w.api("POST", "/api/v1/scenarios/run", JSON.stringify({ template_id: "price_shock", template_version: 1, subject: { type: "portfolio", id: PF }, parameters: { direction: "down", magnitude: "0.15", asset_ids: [A.STB, A.GOV, A.DARK] } }))).body;
    const wrong = structuredClone(asked); wrong.run.results.find((m) => m.metric === "total_exposure_after").value = "99999";
    await say("a stored run whose total does not add up: refused", P, w, onRun({ status: 200, body: wrong }), /did not pass the check/, true);
    await say("an unreadable reply: not blamed on the portfolio", P, w, onRun({ status: 200, body: null }), /could not be read[\s\S]*Try again/, true);
    await say("too many assets: asks for one holding", P, w, onRun({ status: 413, body: { error: "payload_too_large" } }), /Choose one holding/, true);
    await say("switched off after permission", P, w, { fake: (u) => (u.pathname.endsWith("/run") || u.pathname.endsWith("/templates")) && { status: 404, body: {} } }, /not available right now/, true);
    await say("holdings added after an empty reading: not called empty", P, w, { fake: (u) => u.pathname.endsWith("/lookthrough") && { status: 200, body: { status: "empty", data: { run: { positions_changed_since: true } } } } }, /holdings changed/);
    const full = await world();
    full.useQuota(1e6);
    await say("daily limit reached", P, full, {}, /Daily limit reached/, true);
  }
  { // a check by a person, from the member's page to the reviewer's and back
    const v = await reviewWorld();
    const member = { sid: "ses_a", env: ON }, S = "/api/admin/answer-reviews", reviewsBox = "#ra-reviews";
    const { page, ctx, errors, calls } = await open(P, v, { auth: member });
    await allow(page); await ask(page);
    await page.locator("[data-challenge] summary").focus(); await page.keyboard.press("Enter");
    await page.selectOption("#ra-dispute", "c_value_change"); await page.fill("#ra-note", "Looks too large");
    const n = calls.length;
    await page.locator("[data-act=send]").press("Enter");
    c.check(at("send for a check: nothing leaves without the box ticked, and focus goes to it"), calls.length === n && /Tick the box/.test(await page.locator("#ra-send-status").innerText()) && await focus(page) === "ra-share");
    await page.keyboard.press("Space");
    await page.locator("[data-act=send]").press("Enter");
    await page.waitForSelector(`${reviewsBox} [data-review=received]`);
    c.check(at("send for a check: sent once, listed as waiting"), /Sent\./.test(await page.locator("#ra-send-status").innerText()) && /Statement 1/.test(await page.locator(reviewsBox).innerText()) && calls.filter((x) => x === "POST /api/v1/answer-challenges").length === 1, calls);
    await audit(page, "sent for a check"); await shot(page, "sent");
    await page.locator("[data-act=take-back]").press("Enter");
    await page.waitForSelector(`${reviewsBox} [data-review=withdrawn]`);
    c.check(at("taken back: it says the copy was erased, and focus stays in the form"), /erased/.test(await page.locator("#ra-send-status").innerText()) && await focus(page) === "ra-dispute" && !v.get("SELECT 1 AS x FROM answer_challenges WHERE content_json IS NOT NULL"));
    await page.check("#ra-share"); await page.selectOption("#ra-dispute", "c_value_change"); await page.locator("[data-act=send]").click();
    await page.waitForSelector(`${reviewsBox} [data-review=received]`);

    let who = "plain";
    const s = await H.newPage(browser, base, { width, height, deviceScaleFactor: SHOTS ? 2 : 1, api: async (u, route) => {
      const q = route.request(), r = await v.staff(who, q.method(), u.pathname + u.search, q.postDataJSON());
      return route.fulfill({ status: r.status, contentType: "application/json", body: JSON.stringify(r.body) });
    } });
    const staff = s.page, text = () => staff.locator("#ar-root").innerText();
    const visit = async (name) => { who = name; await staff.goto(base + "/admin/answer-reviews/"); await staff.waitForFunction(() => !/Loading/.test(document.getElementById("ar-root").textContent)); };
    const check = async (name) => {
      await staff.addScriptTag({ content: axe });
      const bad = (await staff.evaluate(() => window.axe.run("main", { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] }))).violations;
      const small = await staff.locator("main button:visible, main select:visible, main summary:visible, main textarea:visible").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height < 44).length);
      c.check(at(`${name}: no accessibility violation, no sideways scroll, controls at least 44 px`), !bad.length && (await H.horizontalOverflow(staff)) <= 0 && !small, [bad.map((x) => [x.id, x.nodes[0].target]), small]);
    };
    await visit("plain");
    c.check(at("staff page: an ordinary member is told there is nothing here"), /Not found/.test(await text()) && !/ach_/.test(await text()), await text());
    await visit("reviewer");
    c.check(at("staff queue: one waiting, with no figure or holding"), /Nobody has taken it/.test(await text()) && !/\$|Stable One|231/.test(await text()), await text());
    await check("staff queue");
    await staff.locator("[data-act=take]").focus(); await staff.keyboard.press("Enter");
    await staff.waitForSelector("#ar-form");
    c.check(at("taken by keyboard: the answer opens with its evidence, focus on its question"), /−\$231\.00/.test(await text()) && /-231 USD/.test(await text()) && /statement 1/.test(await staff.locator("[data-doubt]").innerText()) && await staff.evaluate(() => document.activeElement.id) === "ar-item", await text());
    await check("staff review"); if (SHOTS) await staff.screenshot({ path: path.join(SHOTS, `staff-review-${width}.png`), fullPage: true });
    await staff.selectOption("#ar-outcome", "not_supported");
    await staff.fill("#ar-explanation", "The change should be −$999.00.");
    await staff.locator("#ar-form button").click();
    await staff.waitForFunction(() => /not in the answer/.test(document.getElementById("ar-status").textContent));
    c.check(at("staff: a number that is not in the answer is refused by field, and the text is kept"), await staff.evaluate(() => document.activeElement.id) === "ar-explanation" && /999/.test(await staff.inputValue("#ar-explanation")));
    await staff.fill("#ar-explanation", "The holdings on record are incomplete.");
    await staff.locator("#ar-form button").click();
    await staff.waitForFunction(() => /decision was recorded/.test(document.getElementById("ar-status").textContent));
    c.check(at("staff: after the decision the answer is gone from the page"), !/\$|231/.test(await text()) && /Nothing is waiting/.test(await text()), await text());
    c.check(at("staff: nothing kept in the browser, no page error"), await staff.evaluate(() => localStorage.length + sessionStorage.length) === 0 && !s.errors.length, s.errors);
    await s.ctx.close();

    await ask(page);
    c.check(at("the member asks again: the answer is withheld with the reviewer's reason and no figure"), /Withheld after a check by a person/.test(await out(page)) && /incomplete/.test(await out(page)) && !/\$/.test(await out(page)) && !errors.length, await out(page));
    await audit(page, "withheld"); await shot(page, "withheld");
    await page.locator('input[name="fall"][value="0.20"]').check(); await ask(page);
    c.check(at("another question is not affected"), /−\$308\.00/.test(await out(page)), await out(page));
    await ctx.close();

    // The owner turns reviews off again. What was decided still counts, and what waits can be taken back.
    const pending = (await v.member("POST", "/api/v1/answer-challenges", { run_id: v.get("SELECT id FROM scenario_runs ORDER BY created_at DESC, rowid DESC LIMIT 1").id, share: true }));
    const later = await open(P, v, { auth: { sid: "ses_a", env: { ...ON, ANSWER_REVIEW_ENABLED: undefined } } });
    await allow(later.page); await ask(later.page);
    c.check(at("reviews switched off: the withdrawn answer stays withheld"), /Withheld after a check by a person/.test(await out(later.page)) && !/\$/.test(await out(later.page)), await out(later.page));
    await later.page.locator('input[name="fall"][value="0.20"]').check(); await ask(later.page);
    c.check(at("reviews switched off: the waiting request is listed, and nothing new can be sent"), pending.status === 201 && await later.page.locator("[data-act=take-back]").count() === 1 && await later.page.locator("[data-act=send]").count() === 0, pending);
    await later.page.locator("[data-challenge] summary").click();
    await later.page.locator("[data-act=take-back]").press("Enter");
    await later.page.waitForSelector(`${reviewsBox} [data-review=withdrawn]`);
    c.check(at("reviews switched off: it can still be taken back, and the page says so"), /erased/.test(await later.page.locator("#ra-copy-status").innerText()) && await focus(later.page) === "ra-dispute" && !later.errors.length, later.errors);
    await audit(later.page, "switched off again"); await later.ctx.close();
  }
  { // the review service fails: an answer that may have been withdrawn is not shown
    const v = await reviewWorld();
    const { page, ctx } = await open(P, v, { auth: { sid: "ses_a", env: ON }, fake: (u) => u.pathname.endsWith("/answer-challenges") && { status: 503, body: {} } });
    await allow(page); await ask(page);
    c.check(at("reviews cannot be read: no figure, and a way to try again"), /could not check whether a reviewer/.test(await out(page)) && !/\$/.test(await out(page)) && await page.locator("[data-act=ask]").isVisible(), await out(page));
    await ctx.close();
  }
  { // out-of-date holdings
    w.addHolding();
    const { page, ctx } = await open(P, w);
    await allow(page); await ask(page);
    c.check(at("holdings changed: labelled as past values"), await page.locator("[data-stale]").isVisible(), await out(page));
    await ctx.close();
  }
  { // the way in from a portfolio
    const r = await H.newPage(browser, base, { width, height, api: (u, route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }) });
    await r.page.goto(`${base}/research/portfolio/?id=${PF}`);
    c.check(at("the portfolio exposure page links here with its portfolio"), await r.page.locator(`#pf-assistant:not([hidden]) a[href="/dashboard/research-assistant/?portfolio=${PF}"]`).count() === 1);
    await r.ctx.close();
  }
  { // the pages it will replace
    for (const p of ["risk-chatbot", "risk-profiler"]) {
      const r = await H.newPage(browser, base, { width, height, api: (u, route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }) });
      await r.page.goto(`${base}/dashboard/${p}/`);
      c.check(at(`${p}: links to the assistant`), await r.page.locator('main a[href="/dashboard/research-assistant/"], .defi-card a[href="/dashboard/research-assistant/"]').count() === 1);
      await r.ctx.close();
    }
  }
}
await browser.close();
server.close();

{ // the default build: the flag is off
  const off = fs.mkdtempSync(path.join(os.tmpdir(), "ra-off-"));
  const built = spawnSync(process.execPath, ["scripts/build-site.mjs"], { cwd: new URL("..", import.meta.url), env: { ...process.env, SITE_OUT: off, SITE_CONFIG: "_config.yml" }, encoding: "utf8" });
  const html = (p) => fs.readFileSync(path.join(off, p, "index.html"), "utf8");
  const page = built.status === 0 ? html("dashboard/research-assistant") : "";
  c.check("flag off: the page says it is not available, with no form, sample or script", /not available yet/.test(page) && !/ra-root|ra-allow|research-assistant-app/.test(page), built.stderr);
  c.check("flag off: no page links to it", built.status === 0 && ["dashboard", "dashboard/risk-chatbot", "dashboard/risk-profiler", "dashboard/research-assistant", "research/portfolio"].every((p) => !/href="[^"]*\/dashboard\/research-assistant\//.test(html(p).replace(/<link [^>]*>/g, ""))));
  fs.rmSync(off, { recursive: true, force: true });
}
console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
process.exit(c.failed ? 1 : 0);
