#!/usr/bin/env node
// Trust page (#820) in a real Chromium at 320, 390, 768 and 1280px and at a
// 200% zoom viewport: what it says when the health check answers, is refused,
// is malformed, is cut or never answers, and that a keyboard user can retry.
// Emulated evidence only: no device, no screen reader.
//
// Needs a built site: npm run build && node test/trust-a11y.cjs
"use strict";
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const T = H.counter(), ok = T.check;
const VPS = [["320px", 320, 640], ["390px", 390, 844], ["768px", 768, 1024], ["1280px", 1280, 900], ["200% zoom", 640, 400]];
const GOOD = { status: 200, contentType: "application/json", body: '{"ok":true}' };

async function open(browser, base, [, width, height], reply) {
  const o = await H.newPage(browser, base, { width, height });
  await o.ctx.route("**/health", (route) => { const r = reply(); return r === "cut" ? route.abort("connectionreset") : r === "hang" ? undefined : route.fulfill(r); });
  await o.page.goto(base + "/trust/");
  return o;
}
const checked = (page) => page.waitForFunction(() => /^Checked\./.test(document.getElementById("tc-checked").textContent), null, { timeout: 12000 });
const row = (page, name) => page.$$eval("#tc-rows tr", (trs, n) => (trs.find((t) => t.innerText.startsWith(n)) || {}).innerText || "", name);

(async () => {
  H.requireBuilt("trust/index.html");
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    await Promise.all(VPS.map(async (vp) => {
      const n = vp[0];
      let o = await open(browser, base, vp, () => GOOD), p = o.page;
      await checked(p);
      ok(`${n} healthy: the website is operational, everything without evidence is unknown`, /Operational/.test(await row(p, "Website")) &&
        (await p.$$eval("#tc-rows .st--unknown", (e) => e.length)) === 5);
      const text = await p.innerText("main");
      ok(`${n} healthy: nothing is called paused, and the page says it cannot tell`, !/paused/i.test(text) && /cannot say whether current scores are up to date/.test(text));
      ok(`${n}: incident history is stated as not published, not as none`, /No incident history is published yet/.test(text));
      ok(`${n}: no sideways scroll, no script error`, await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth) && !o.errors.length, o.errors);
      // Linking to it from the site is the owner's decision (#541): not before the text is approved.
      ok(`${n}: no other page chrome links here before the owner publishes it`, !(await p.$('footer a[href$="/trust/"], header a[href$="/trust/"]')));
      const bad = await p.$$eval("main a", (as) => as.map((a) => a.getAttribute("href")));
      const codes = await Promise.all([...new Set(bad)].map(async (h) => [h, (await p.request.get(base + h)).status()]));
      ok(`${n}: every link on the page opens`, codes.every(([, c]) => c === 200), codes.filter(([, c]) => c !== 200));
      await o.ctx.close();

      for (const [what, reply] of [["denied", () => ({ status: 403, contentType: "application/json", body: "{}" })], ["malformed", () => ({ status: 200, contentType: "text/html", body: "<html>" })], ["not ok", () => ({ ...GOOD, body: '{"ok":false}' })]]) {
        o = await open(browser, base, vp, reply);
        await checked(o.page);
        ok(`${n} ${what}: the website is unknown, never operational`, /Unknown/.test(await row(o.page, "Website")) && !(await o.page.$(".st--operational")));
        await o.ctx.close();
      }

      let cut = true;
      o = await open(browser, base, vp, () => cut ? "cut" : GOOD); p = o.page;
      await checked(p);
      ok(`${n} connection cut: unknown, and the page says the check did not answer`, /Unknown/.test(await row(p, "Website")) && /did not answer/.test(await p.innerText("#tc-checked")));
      cut = false;
      let on = "";
      for (let i = 0; i < 80 && on !== "tc-retry"; i++) { await p.keyboard.press("Tab"); on = await p.evaluate(() => document.activeElement.id); }
      ok(`${n} keyboard: Tab reaches "Check again"`, on === "tc-retry", on);
      // The site scrolls smoothly: measure once the page has stopped moving.
      await p.evaluate(() => new Promise((done) => { let y = -1, same = 0; const t = setInterval(() => { same = scrollY === y ? same + 1 : 0; y = scrollY; if (same >= 3) { clearInterval(t); done(); } }, 60); }));
      const seen = await p.evaluate(() => { const r = document.activeElement.getBoundingClientRect(), s = getComputedStyle(document.activeElement); return { out: s.outlineStyle, w: parseFloat(s.outlineWidth), inView: r.top >= 0 && r.bottom <= innerHeight, h: r.height }; });
      ok(`${n} keyboard: focus is visible, on screen, and the target is 44px high`, seen.out !== "none" && seen.w >= 2 && seen.inView && seen.h >= 44, seen);
      await p.keyboard.press("Enter");
      await p.waitForFunction(() => document.querySelector(".st--operational"), null, { timeout: 5000 }).catch(() => {});
      ok(`${n} keyboard: Enter checks again, recovers and keeps focus on the button`, /Operational/.test(await row(p, "Website")) && await p.evaluate(() => document.activeElement.id === "tc-retry"));
      await o.ctx.close();

      if (n === "390px") {
        o = await open(browser, base, vp, () => "hang");
        await checked(o.page).catch(() => {});
        ok(`${n} no answer at all: gives up after 8 seconds and says unknown`, /Unknown/.test(await row(o.page, "Website")));
        await o.ctx.close();
      }
    }));
  } finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
