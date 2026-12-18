// Wallet watchlist states in Chromium: no-scan-yet, scored, held-back row, list outage.
const fs = require("node:fs"); const path = require("node:path");
const { chromium } = require("/home/user/website/node_modules/playwright");
const H = require("/home/user/website/test/browser-harness.cjs");
const OUT = path.resolve(process.argv[2]); fs.mkdirSync(OUT, { recursive: true });
const W1 = "0x1111111111111111111111111111111111111111", W2 = "0x2222222222222222222222222222222222222222";
const cases = {
  "no-scan-yet": { status: 200, body: { success: true, count: 1, entries: [{ id: 1, wallet: W1, label: "never scanned", score: null, score_band: null, coverage: null, scored_at: null }] } },
  "scored": { status: 200, body: { success: true, count: 1, entries: [{ id: 2, wallet: W2, label: "scored", score: 712, score_band: "good", coverage: 0.8, scored_at: "2026-12-14T00:00:00Z" }] } },
  "list-500": { status: 500, body: { success: false, error: "internal_error" } },
  "list-503-unavailable": { status: 503, body: { success: false, error: "unavailable" } },
};
(async () => {
  const server = await H.serve(); const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const res = {};
  for (const [name, c] of Object.entries(cases)) {
    const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900, api: (u, route) => {
      if (u.pathname === "/api/watched-wallets") return route.fulfill({ status: c.status, contentType: "application/json", body: JSON.stringify(c.body) });
      if (u.pathname === "/api/auth/me") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ user: { id: "u1" } }) });
      return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    } });
    const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(base + "/dashboard/watchlist/"); await page.waitForLoadState("networkidle"); await page.waitForTimeout(300);
    const vis = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && getComputedStyle(e).display !== "none" && e.offsetParent !== null; }, sel);
    res[name] = { emptyShown: await vis("#wl-empty"), emptyText: (await page.textContent("#wl-empty").catch(() => "")).trim().replace(/\s+/g, " ").slice(0, 120),
      table: (await page.textContent("#wl-table").catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200),
      errorShown: await page.evaluate(() => /could not|unavailable|failed|error|try again/i.test((document.querySelector("#wl-main") || document.body).innerText)), pageErrors: errs };
    await page.screenshot({ path: path.join(OUT, `watchlist-${name}.png`), fullPage: true });
    await ctx.close();
  }
  await browser.close(); server.close();
  fs.writeFileSync(path.join(OUT, "watchlist-states.json"), JSON.stringify(res, null, 2));
  console.log(JSON.stringify(res, null, 1));
})();
