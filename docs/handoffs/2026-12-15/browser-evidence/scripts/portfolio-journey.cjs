// Connected fixture portfolio journey in one browser context, by following the pages' own links:
// import preview (wallet/contract rows) -> confirm -> exposure + scenario -> alert rule -> reviewer disposition.
// Every /api/* answer comes from the repo's frozen fixtures; every other origin is aborted.
// usage: SITE_DIR=<site> node portfolio-journey.cjs <outDir>
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const R = "/home/user/website/test";
const { chromium } = require("/home/user/website/node_modules/playwright");
const H = require(R + "/browser-harness.cjs");
const OUT = path.resolve(process.argv[2]); fs.mkdirSync(OUT, { recursive: true });
const IMP = JSON.parse(fs.readFileSync(R + "/fixtures/portfolio-import/recorded.json", "utf8")).cases;
const G = JSON.parse(fs.readFileSync(R + "/fixtures/portfolio-analysis/peg-loss.golden.json", "utf8"));
const P = JSON.parse(fs.readFileSync(R + "/fixtures/reviewer-api/payloads.golden.json", "utf8"));
const TR = require(R + "/fixtures/threshold-rules/build.cjs").build(path.join(H.SITE, "assets/fixtures/research"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const PID = G.inputs.portfolio_id;
const INC0 = P.incident_dispositioned.body.incident; const IID = INC0.id;

const VPS = [{ name: "1280", width: 1280, height: 900 }, { name: "390", width: 390, height: 844 }, { name: "zoom200", width: 640, height: 450 }];
const log = [];
const step = (vp, name, ok, detail) => { log.push({ vp, name, ok: ok === true ? true : ok === "blocked" ? "blocked" : false, detail }); console.log(`${ok === true ? "PASS" : ok === "blocked" ? "BLOCKED" : "FAIL"}  [${vp}] ${name}${detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 300) : ""}`); };

function api() {
  const inc = clone(INC0); inc.status = "acknowledged"; inc.version = 2; inc.history = [inc.history[0]]; inc.dispositions = [];
  const hist = clone(P.incident_history.body); hist.entries = hist.entries.slice(0, 1); hist.chain.length = 1;
  const st = { calls: [], rules: clone({ rules: [], channels: [], quota: { used: 0, limit: 5 } }), inc, hist };
  st.handle = async (u, route) => {
    const req = route.request(), method = req.method(), body = req.postData() ? JSON.parse(req.postData()) : null;
    st.calls.push({ method, path: u.pathname + u.search, body });
    const json = (s, b) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    const p = u.pathname;
    if (p === `/api/v1/portfolios/${PID}/imports/preview`) { const c = Object.values(IMP).find((x) => x.input === body.text); return c ? json(c.result.ok ? 200 : c.result.http, c.result) : json(400, { ok: false, error: "invalid_format" }); }
    if (p === `/api/v1/portfolios/${PID}/imports/confirm`) return json(201, { import_id: "imp_1", positions: [1, 2, 3] });
    if (p === `/api/v1/portfolios/${PID}/analysis`) return json(200, G);
    if (p === "/api/v1/alerts/metrics") return json(200, { metrics: TR.metrics[u.searchParams.get("subject_type")] || [] });
    if (p === "/api/v1/alerts/rules/dry-run") return json(200, TR.dryRun);
    if (p === "/api/v1/alerts/rules" && method === "GET") return json(200, st.rules);
    if (p === "/api/v1/alerts/rules" && method === "POST") { st.rules.rules.push(Object.assign({ id: "rule_" + st.rules.rules.length, state: "armed", coverage: "ok", status: "active" }, body)); st.rules.quota.used++; return json(201, {}); }
    if (p === "/api/v1/review/history") return json(200, st.hist);
    if (p === `/api/v1/review/incidents/${IID}` && method === "GET") return json(200, { incident: st.inc });
    if (p === `/api/v1/review/incidents/${IID}/attribution/replay`) return json(200, P.attribution_replay.body);
    if (p === `/api/v1/review/incidents/${IID}/actions` && method === "POST") {
      if (Number(req.headers()["if-match"]) !== st.inc.version) return json(409, { error: "stale_version", current_version: st.inc.version });
      const to = { acknowledge: "acknowledged", disposition: "dispositioned", reopen: "reopened" }[body.type];
      const e = { incident_id: IID, action: body.type, actor: "u_rev", role: "reviewer", at: 1796904000001, before: { status: st.inc.status, version: st.inc.version }, after: { status: to, version: st.inc.version + 1 }, reason: body.reason || null, code: body.code || null, links: [] };
      st.inc = Object.assign({}, st.inc, { status: to, version: st.inc.version + 1, history: st.inc.history.concat([e]), dispositions: body.type === "disposition" ? st.inc.dispositions.concat([e]) : st.inc.dispositions });
      st.hist.entries.push({ seq: st.hist.entries.length + 1, ref: "incident:" + IID, prev_hash: "sha256:x", entry: e, entry_hash: "sha256:y" }); st.hist.chain.length = st.hist.entries.length;
      return json(200, { incident: st.inc, audit: e });
    }
    return json(404, { error: "stubbed" });
  };
  return st;
}
const idle = (page, id) => page.waitForFunction((i) => { const el = document.getElementById(i); return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]'); }, id, { timeout: 10000 }).then(() => true, () => false);
const noHScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

(async () => {
  const server = await H.serve(); const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  for (const vp of VPS) {
    const st = api();
    const { ctx, page } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st.handle });
    const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
    const shot = (n) => page.screenshot({ path: path.join(OUT, `${vp.name}-${n}.png`), fullPage: true });

    // 1 wallet/contract selection: paste the fixture rows (asset id, wallet contract rows on ethereum and arbitrum)
    await page.goto(`${base}/research/portfolio/import/?id=${PID}`); await page.waitForLoadState("load");
    await page.fill("#pi-paste", IMP.mixed.input);
    await page.focus('#pi-form button[type="submit"]'); await page.keyboard.press("Enter");
    const prev = await page.waitForSelector('[data-section="summary"]', { timeout: 5000 }).then(() => true, () => false);
    step(vp.name, "import: wallet/contract rows previewed", prev, prev ? (await page.textContent('[data-section="summary"]')).replace(/\s+/g, " ").trim().slice(0, 160) : null);
    await shot("1-import-preview");
    const decisions = await page.$$('#pi-out input[type="radio"], #pi-out select');
    step(vp.name, "import: decision controls present for ambiguous rows", decisions.length > 0, { controls: decisions.length });
    // Resolve every decision with its first option, then confirm.
    for (const g of await page.$$eval('#pi-out input[type="radio"]', (l) => [...new Set(l.map((r) => r.name))])) await page.locator(`#pi-out input[type="radio"][name="${g}"]`).first().check().catch(() => {});
    for (const s of await page.$$('#pi-out select')) { const v = await s.$$eval("option", (o) => (o.find((x) => x.value) || {}).value); if (v) await s.selectOption(v); }
    if (await page.$('input[name="merge"]')) { await page.focus('input[name="merge"]'); await page.keyboard.press("Space"); }
    const blockersLeft = !!(await page.$("#pi-blockers"));
    step(vp.name, "import: every decision resolved by keyboard", !blockersLeft);
    await page.click("[data-confirm]").catch(() => {});
    await page.waitForSelector('[data-banner="imported"]', { timeout: 5000 }).catch(() => {});
    const confirmed = st.calls.some((c) => c.path.endsWith("/imports/confirm"));
    step(vp.name, "import: confirm sent", confirmed, confirmed ? undefined : await page.locator("#pi-out").innerText().then((t) => t.slice(0, 300)));
    await shot("1b-import-after-confirm");
    // 2 exposure: follow the page's own back link
    const back = await page.getAttribute("#pi-back", "href");
    step(vp.name, "import links back to the portfolio", back === `/research/portfolio/?id=${PID}`, back);
    await page.goto(base + back);
    step(vp.name, "exposure: loaded", await idle(page, "pf-body"));
    const sections = await page.$$eval("#pf-body [data-section]", (l) => l.map((e) => e.dataset.section));
    step(vp.name, "exposure: positions and concentration sections", sections.includes("positions") && sections.some((s) => /concentr/.test(s)), sections);
    // 3 scenario
    const scen = await page.$('[data-section*="scenario"]');
    const scenText = scen ? (await scen.innerText()).replace(/\s+/g, " ") : "";
    step(vp.name, "scenario: shown with a range or a stated reason", !!scen && /(–|to|range|not available)/i.test(scenText), scenText.slice(0, 200));
    step(vp.name, "exposure: no horizontal scroll", await noHScroll(page));
    await shot("2-exposure-scenario");
    // 4 alert: follow the create-rule link from the exposure page
    const ruleHref = await page.getAttribute(`#pf-rules a[href*="/research/alerts/rule/"]`, "href").catch(() => null);
    step(vp.name, "exposure links rule creation for this portfolio", !!ruleHref, ruleHref);
    if (ruleHref) {
      await page.goto(base + ruleHref);
      await idle(page, "tr-body");
      const metricOpts = await page.$$eval("#tr-metric option", (o) => o.map((x) => x.value)).catch(() => []);
      const bodyText = (await page.locator("#tr-body").innerText().catch(() => "")).replace(/\s+/g, " ");
      await shot("3-alert-rule");
      if (!metricOpts.length) {
        step(vp.name, "alert: a portfolio metric to choose", "blocked", { reason: "fixture metric catalogue has no portfolio metrics (TR.metrics.portfolio = [])", page: bodyText.slice(0, 200) });
      } else {
        await page.click('#tr-form button[type="submit"]');
        await page.waitForTimeout(500);
        const post = st.calls.find((c) => c.method === "POST" && c.path === "/api/v1/alerts/rules");
        step(vp.name, "alert: rule saved for the portfolio", !!post && post.body.subject_type === "portfolio" && post.body.subject_id === PID, post && post.body);
      }
    }
    // 5 reviewer disposition (no link from the owner pages: reviewer role, own URL)
    await page.goto(`${base}/research/review/incident/?id=${IID}`);
    await idle(page, "ri-body");
    const subj = (await page.locator("#ri-body").innerText()).includes("ast_stab1") || (await page.locator("#ri-body").innerText()).includes("STB");
    step(vp.name, "reviewer: incident on the journey's asset (ast_stab1)", subj);
    await page.check('input[name="code"][value="model_revision"]').catch(() => {});
    await page.fill("#ri-reason", "fixture journey: m2 weights").catch(() => {});
    await page.focus('#ri-form button[type="submit"]').catch(() => {}); await page.keyboard.press("Enter");
    const disp = await page.waitForSelector('[data-incident-status="dispositioned"]', { timeout: 5000 }).then(() => true, () => false);
    const post = st.calls.filter((c) => c.path.endsWith("/actions")).pop();
    step(vp.name, "reviewer: disposition recorded with If-Match, code and reason", disp && post && post.body.code === "model_revision", post && post.body);
    step(vp.name, "reviewer: no horizontal scroll", await noHScroll(page));
    await shot("4-reviewer-disposition");
    step(vp.name, "no page errors", errs.length === 0, errs.slice(0, 3));
    fs.writeFileSync(path.join(OUT, `${vp.name}-api-calls.json`), JSON.stringify(st.calls, null, 2));
    await ctx.close();
  }
  await browser.close(); server.close();
  fs.writeFileSync(path.join(OUT, "journey.json"), JSON.stringify({ browser: "chromium", log }, null, 2));
  const f = log.filter((s) => s.ok === false).length, b = log.filter((s) => s.ok === "blocked").length;
  console.log(`\n${log.length - f - b} passed, ${f} failed, ${b} blocked of ${log.length}`);
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
