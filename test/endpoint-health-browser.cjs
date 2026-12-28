#!/usr/bin/env node
// Stored endpoint health on /admin/nodes/ (#209) in a real Chromium at 1280px
// and 390px, against the real Worker over the node:sqlite D1 shim: a current,
// an unhealthy, an old and an unmeasured endpoint, then no table at all.
//
// Not part of `npm test` (needs a built site and a browser). Locally:
// npm run build && node test/endpoint-health-browser.cjs
"use strict";
const { chromium } = require("playwright");
const fs = require("node:fs");
const H = require("./browser-harness.cjs");
H.requireBuilt("admin/nodes/index.html");
const c = H.counter(), ok = c.check;
const AXE = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const FACTS = ["Last verified", "Lag", "Reorg depth", "p95 latency", "Errors", "Source divergence", "Fallback"];

(async () => {
  const [{ consoleWorld }, { sample }, { createD1HealthStore, HEALTH_TABLE }] = await Promise.all([import("./lib/console-world.mjs"), import("./lib/health-samples.mjs"), import("../worker/lib/chain/health-store-d1.js")]);
  const w = consoleWorld(), store = createD1HealthStore(w.db), OLD = "ep_fx_old", NONE = "ep_fx_none";
  for (const id of [OLD, NONE]) w.run("INSERT INTO provider_endpoints (id, provider_id, chain_id, enrollment_state, traffic_bps, created_at, updated_at) SELECT ?, provider_id, ?, 'registered', 0, created_at, updated_at FROM provider_endpoints WHERE id = 'ep_fx_eth'", id, id === OLD ? "arbitrum" : "optimism");
  // Refreshed before each page, so a slow run never ages the current rows.
  const measure = async () => {
    const now = Date.now();
    await store.recordSnapshot([sample("ep_fx_eth", now), sample("ep_fx_base", now, { health: "unhealthy", reasons: ["head_lag", "probe_failed:timeout"], head_lag_blocks: 40, probe_ok: false, fallback: { state: "failed_over_from", last_switch_at: now } })], now);
    await store.recordSnapshot([sample(OLD, now - 3600_000)], now - 3600_000);
  };
  const sent = [];
  const api = async (u, route) => {
    sent.push(route.request().method());
    const r = await w.call("infra_operator", u.pathname + u.search, { method: route.request().method() });
    return route.fulfill({ status: r.status, contentType: "application/json", body: r.text });
  };
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const open = async (width, query = "") => {
    const x = await H.newPage(browser, base, { width, height: 844, api });
    await x.page.goto(`${base}/admin/nodes/${query}`);
    await x.page.waitForFunction(() => !/^\s*Loading/.test(document.querySelector("main").textContent));
    return x;
  };
  const basics = async (n, { page, errors }) => {
    ok(`${n}: no control, no page error, no sideways scroll of the page`, !(await page.$("main button, main form, main input, main select, main textarea")) && !errors.length && await H.horizontalOverflow(page) <= 0, [errors, await H.horizontalOverflow(page)]);
    await page.evaluate(AXE);
    const v = await page.evaluate(async () => (await window.axe.run("main", { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] })).violations.map((x) => [x.id, x.nodes.length, x.nodes[0].html.slice(0, 160)]));
    ok(`${n}: axe finds no WCAG A or AA violation in the section`, !v.length, v);
  };
  try {
    H.runIdentity(browser);
    for (const vp of [1280, 390]) {
      await measure();
      let x = await open(vp), n = `${vp}px list`;
      const row = (id) => x.page.$eval(`tr[data-health-endpoint="${id}"]`, (r) => r.innerText.toLowerCase());   // the pills are upper-cased by CSS
      const heads = await x.page.$$eval(".ds-nodes__health thead th", (t) => t.map((h) => h.textContent));
      ok(`${n}: a column for each of the seven metric groups`, FACTS.every((f) => heads.includes(f)), heads);
      const good = await row("ep_fx_eth"), bad = await row("ep_fx_base"), old = await row(OLD), none = await row(NONE);
      ok(`${n}: the current endpoint shows its measurements`, ["healthy", "Block 1200", "Head: 0 blocks", "Highest: 3 blocks", "State 88 ms", "3 of 60 calls (5%)", "1 found", "serving"].every((t) => good.includes(t.toLowerCase())), good);
      ok(`${n}: the unhealthy one shows its lag and failover`, ["unhealthy", "Head: 40 blocks", "failed over from"].every((t) => bad.includes(t.toLowerCase())), bad);
      ok(`${n}: an hour-old measurement reads Unknown, with the dated block only`, old.includes("unknown") && old.includes("block 1200") && !/\bhealthy|0 blocks|serving/.test(old), old);
      ok(`${n}: an unmeasured endpoint reads Unknown`, none.includes("unknown") && !/\bhealthy/.test(none), none);
      const fleet = await x.page.$eval(`tr[data-endpoint="ep_fx_base"]`, (r) => r.innerText);
      ok(`${n}: the main table gives the reasons in words`, /Behind the chain head/.test(fleet) && /Last health probe failed \(timeout\)/.test(fleet), fleet);
      const region = x.page.locator('[aria-label="Health measurements, scrollable"]');
      await region.focus();
      const wide = await region.evaluate((r) => r.scrollWidth > r.clientWidth + 1);
      await x.page.keyboard.press("ArrowRight"); await x.page.waitForTimeout(250);
      // A table that fits is no stop for the Tab key (assets/js/data-table.js).
      ok(`${n}: ${wide ? "the table takes focus and scrolls with the arrow keys" : "the table fits, so it is no keyboard stop"}`,
        await region.evaluate((r, w) => w ? document.activeElement === r && r.scrollLeft > 0 : !r.hasAttribute("tabindex"), wide));
      await basics(n, x);
      await x.ctx.close();

      await measure();
      x = await open(vp, "?id=ep_fx_eth"); n = `${vp}px detail`;
      const facts = await x.page.$$eval('[data-facts="health"] > div', (d) => d.map((r) => r.innerText));
      ok(`${n}: the seven groups, each under its name`, facts.length === 7 && FACTS.every((f, i) => facts[i].startsWith(f)) && /Block 1200/.test(facts[0]), facts);
      ok(`${n}: the history is still there`, /lag over budget/.test(await x.page.textContent("main")));
      await basics(n, x); await x.ctx.close();
      x = await open(vp, "?id=" + OLD);
      ok(`${vp}px detail, old measurement: Unknown, never healthy`, /Not probed recently/.test(await x.page.textContent("main")) && !(await x.page.$("main .pill--healthy, main .pill--connected")));
      await x.ctx.close();
    }
    w.db.db.exec(`DROP TABLE ${HEALTH_TABLE}`);
    for (const vp of [1280, 390]) for (const q of ["", "?id=ep_fx_eth"]) {
      const x = await open(vp, q), n = `${vp}px ${q ? "detail" : "list"}, no table (production today)`;
      ok(`${n}: the page works and says health could not be read`, !!(await x.page.$('[data-health="unavailable"]')) && /ep_fx_eth/.test(await x.page.textContent("main")) && !(await x.page.$("main .pill--healthy, main [data-gate]")));
      await basics(n, x); await x.ctx.close();
    }
    ok("only reads were sent", sent.length > 0 && sent.every((m) => m === "GET"));
  } finally { await browser.close(); server.close(); }
  console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
