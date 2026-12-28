#!/usr/bin/env node
// Phone and desktop frames of seven built screens, with the run that made them:
// #757 #809 #810 #812 #814 #815 #816. Synthetic data, emulated Chromium.
//
//   printf 'pro_shell: true\npro_reports: true\n' > /tmp/pro-flags.yml
//   node scripts/build-site.mjs --target worker --config _config.yml,/tmp/pro-flags.yml --out /tmp/site-pro
//   SITE_DIR=/tmp/site-pro node scripts/validation/product-frames.cjs [--write] [issue,...]
//
// For each screen: the working path, an incomplete or refused case, a walk with
// Tab alone, seven widths, 320 px at 200% text, and Back. --write renews the
// pictures and results.json in docs/design/issue-713/product-screens/.
"use strict";
const fs = require("node:fs"), path = require("node:path");
const { chromium } = require("playwright");
const H = require("../../test/browser-harness.cjs");

const OUT = path.resolve(__dirname, "../../docs/design/issue-713/product-screens/evidence");
const WRITE = process.argv.includes("--write");
const ONLY = (process.argv.slice(2).find((a) => /^[\d,]+$/.test(a)) || "").split(",").filter(Boolean);
const PHONE = [390, 844], SMALL = [320, 568], DESK = [1440, 900], WIDTHS = [320, 360, 375, 390, 430, 768, 1440];
const W1 = "0x" + "11".repeat(20), NOW = Date.parse("2026-12-10T12:00:00Z"), MIN = 60000;
const results = [];
let issue = "";
const ok = (kind, name, pass, detail) => {
  results.push({ issue: "#" + issue, kind, name, pass: !!pass });
  console.log(`  ${pass ? "PASS" : "FAIL"}  #${issue} ${kind}: ${name}${pass ? "" : "  " + JSON.stringify(detail ?? null).slice(0, 700)}`);
};

(async () => {
  const caps = await import("../../assets/js/pro/capabilities.js");
  const { consoleWorld } = await import("../../test/lib/console-world.mjs");
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const member = (plan) => (u, route) => json(route,
    u.pathname === "/api/v2/reports/capabilities" ? caps.resolveCapabilities({ account: { id: "u1", plan }, flags: { pro_reports: true } })
      : u.pathname === "/api/auth/me" ? { success: true, user: { id: "u1", primary_wallet: W1 }, subscription: { tier: plan, status: "active" } }
      : u.pathname === "/api/wallets" ? { success: true, wallets: [{ wallet_address: W1, is_primary: 1, label: "Main wallet" }] } : { success: true });
  const pro = member("pro"), signedOut = (u, route) => json(route, { success: false, error: "not_authenticated" }, 401);

  async function open(url, [width, height], api = pro) {
    const r = await H.newPage(browser, base, { width, height, api });
    await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch { /* no storage */ } });
    await r.page.goto(base + url);
    await r.page.waitForLoadState("networkidle").catch(() => {});
    return r;
  }
  // The frame shows the screen as it is read: from the top, or from `at`.
  async function shot(page, name, at) {
    if (at) await page.locator(at).first().evaluate((e) => window.scrollTo(0, e.getBoundingClientRect().top + scrollY - 90));
    if (WRITE) await page.screenshot({ path: path.join(OUT, name + ".png") });
  }
  // Reached with Tab alone, and marked when it is.
  async function tabTo(page, selector, from) {
    if (from) await page.locator(from).first().focus();
    for (let i = 0; i < 150; i++) {
      const at = await page.evaluate((s) => { const e = document.activeElement; if (!e || !e.matches(s)) return null; const c = getComputedStyle(e), b = e.getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
        return { marked: (c.outlineStyle !== "none" && parseFloat(c.outlineWidth) > 0) || c.boxShadow !== "none", seen: b.top >= 0 && b.bottom <= innerHeight + 1 && !!top && (e === top || e.contains(top) || top.contains(e)) }; }, selector);
      if (at) return at;
      await page.keyboard.press("Tab");
    }
    return null;
  }
  async function reflow(url, ready, api) {
    const wide = [];
    for (const w of WIDTHS) {
      const r = await open(url, [w, 800], api);
      await ready(r.page);
      const over = await H.horizontalOverflow(r.page);
      if (over > 0) wide.push([w, over]);
      await r.ctx.close();
    }
    ok("reflow", `no sideways scroll of the page at ${WIDTHS.join(", ")} px`, !wide.length, wide);
    const r = await open(url, SMALL, api);
    await ready(r.page);
    await r.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    await r.page.waitForTimeout(150);
    const over = await H.horizontalOverflow(r.page);
    ok("reflow", "320 px at 200% text", over <= 0, over);
    return r;
  }
  const text = (page, s) => page.locator(s).first().innerText();
  // The words of the report that would be printed.
  const reportDoc = async (page) => {
    await page.waitForSelector("#pr-comp-h");
    if (!await page.locator("#pr-doc").count()) await page.locator("#pr-preview-btn").click();
    await page.waitForSelector("#pr-doc");
    return page.locator("#pr-doc").evaluate((frame) => {
      const doc = new DOMParser().parseFromString(frame.getAttribute("srcdoc"), "text/html"), words = [];
      const walk = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) if (!walk.currentNode.parentElement.closest("style, script")) words.push(walk.currentNode.data);
      return words.join(" ").replace(/\s+/g, " ");
    });
  };

  const screens = {
    async 757() {
      // The member's side: one event on two channels, and every other outcome.
      const row = (id, status, reason, channel, mins, error) => ({ id, rule_id: "r1", channel_id: channel, fired_at: NOW - mins * MIN, status, reason, error_message: error || null, payload: { kind: "score_change" }, summary: "Score fell from 712 to 655" });
      const deliveries = [row("d1", "sent", null, "c1", 5), row("d2", "sending", "outcome_unknown", "c2", 5), row("d3", "deferred", "quiet_period", "c1", 90), row("d4", "failed", "max_attempts", "c2", 200, "http_500"), row("d5", "sent", "confirmed_delivered", "c2", 400)];
      const api = (u, route) => u.pathname.startsWith("/api/alerts/") ? json(route, { success: true, deliveries,
        rules: [{ id: "r1", wallet_address: W1, kind: "score_change", params: { delta: 50, direction: "either" }, channels: ["c1", "c2"], is_active: 1, created_at: NOW }],
        channels: [{ id: "c1", kind: "email", destination: "member@example.test", is_verified: 1, created_at: NOW }, { id: "c2", kind: "webhook", destination: "https://hooks.example.test/x", is_verified: 1, created_at: NOW }] }) : member("plus")(u, route);
      const ready = (p) => p.waitForSelector("#deliveries-list .defi-alert-item");
      for (const [name, size] of [["757-member-390", PHONE], ["757-member-1440", DESK]]) {
        const r = await open("/dashboard/alerts/", size, api); await ready(r.page);
        const t = await text(r.page, "#deliveries-list");
        ok("working path", `${size[0]} px: sent, not confirmed, held back, failed and confirmed by staff each have their own words`, /Sent/.test(t) && /Not confirmed · it may have arrived; not resent/.test(t) && /quiet hours/.test(t) && /Failed/.test(t) && /confirmed by our support team/.test(t), t);
        await shot(r.page, name, "#deliveries-list"); await r.ctx.close();
      }
      const small = await reflow("/dashboard/alerts/", ready, api); await shot(small.page, "757-member-320-200pct", "#deliveries-list"); await small.ctx.close();
      const lost = await open("/dashboard/alerts/", PHONE, (u, route) => u.pathname === "/api/alerts/deliveries" ? json(route, { success: false, error: "unavailable" }, 503) : api(u, route));
      await lost.page.waitForFunction(() => /could not be loaded/.test(document.querySelector("#defi-main").innerText));
      ok("refused", "a history that cannot be read is not an empty one", !/No alerts yet/.test(await text(lost.page, "#defi-main")));
      await lost.ctx.close();

      // The staff's side, through the real Worker on a local database.
      const w = consoleWorld(), old = Date.now() - 60 * MIN;
      w.run("UPDATE users SET is_admin = 1 WHERE id IN ('support', 'analyst')");
      w.run("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('c1', 'plain', 'email', 'member@example.test', 1, 1), ('c2', 'plain', 'webhook', 'https://hooks.example.test/secret-token', 1, 1)");
      w.run("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at) VALUES ('r1', 'plain', ?, 'score_change', '{}', '[]', 1, 1)", W1);
      for (const [id, ch, status, reason, at] of [["d1", "c1", "sent", null, old], ["d2", "c2", "sending", "outcome_unknown", old], ["d3", "c1", "deferred", "quiet_period", old - 90 * MIN], ["d4", "c2", "failed", "max_attempts", old - 200 * MIN]]) {
        w.run("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, event_id, reason, error_message) VALUES (?, 'r1', ?, 'plain', ?, ?, '{}', 'r1:0', ?, ?)", id, ch, at, status, reason, id === "d4" ? "http_500" : null);
      }
      let who = "support";
      const staff = async (u, route) => { const q = route.request(), a = await w.call(who, u.pathname + u.search, { method: q.method(), body: q.postData() || undefined, headers: { "content-type": "application/json" } }); return route.fulfill({ status: a.status, contentType: "application/json", body: a.text }); };
      const console_ = async (size) => { const r = await open("/admin/", size, staff); await r.page.locator('[data-tab="alerts"]').click(); await r.page.waitForSelector('#alerts-table tr[data-id="d2"]'); return r; };
      for (const [name, size] of [["757-staff-1440", DESK], ["757-staff-390", PHONE]]) {
        const r = await console_(size), t = await text(r.page, "#alerts-table");
        ok("working path", `staff ${size[0]} px: the unconfirmed send is called that, and can be settled but not sent again`, /outcome unknown/i.test(await text(r.page, 'tr[data-id="d2"]')) && !await r.page.locator('tr[data-id="d2"] [data-act="replay"]').count() && await r.page.locator('tr[data-id="d2"] [data-act="delivered"]').count() === 1, t);
        ok("working path", `staff ${size[0]} px: destinations are shortened`, !/secret-token|member@/.test(t), t);
        ok("reflow", `staff ${size[0]} px: no sideways scroll of the page`, await H.horizontalOverflow(r.page) <= 0, await H.horizontalOverflow(r.page));
        const off = await r.page.locator("#alerts-table [data-act]").evaluateAll((bs) => bs.filter((b) => b.getBoundingClientRect().right > innerWidth).length);
        ok("reflow", `staff ${size[0]} px: every action is on the screen without scrolling sideways`, off === 0, off);
        await shot(r.page, name, '[data-panel="alerts"]'); await r.ctx.close();
      }
      who = "analyst";
      const reader = await console_(DESK);
      ok("refused", "staff who may only read see the same list and no action", !await reader.page.locator("#alerts-table [data-act]").count() && /outcome unknown/i.test(await text(reader.page, 'tr[data-id="d2"]')));
      await shot(reader.page, "757-staff-read-only-1440", '[data-panel="alerts"]'); await reader.ctx.close();
      who = "support";
      const r = await console_(DESK);
      r.page.on("dialog", (d) => d.accept("The receiver's log shows it"));
      const at = await tabTo(r.page, 'tr[data-id="d2"] [data-act="delivered"]', "#alerts-refresh");
      ok("keyboard", "Tab reaches “It arrived” with a visible mark", at && at.marked && at.seen, at);
      await r.page.keyboard.press("Enter");
      await r.page.waitForFunction(() => /Staff confirmed that it arrived/.test(document.querySelector('tr[data-id="d2"]')?.innerText || ""));
      const log = w.db.db.prepare("SELECT actor_id, reason, after_json FROM admin_audit_log WHERE action = 'alert.reconcile'").get();
      ok("recovery", "settling it records who, why and the original event", log && log.actor_id === "support" && /log shows it/.test(log.reason) && JSON.parse(log.after_json).event_id === "r1:0", log);
      await shot(r.page, "757-staff-settled-1440", '[data-panel="alerts"]'); await r.ctx.close();
    },

    async 809() {
      const ready = (p) => p.waitForSelector("#pp-sample li");
      for (const [name, size] of [["809-overview-390", PHONE], ["809-overview-1440", DESK], ["809-overview-320", SMALL]]) {
        const r = await open("/dashboard/", size, signedOut); await ready(r.page);
        const t = await text(r.page, ".pp");
        ok("working path", `${size[0]} px signed out: a sample portfolio marked simulated, with its coverage and date`, /simulated data, not a real wallet/.test(t) && /1 of 3 assessed, as of/.test(t), t);
        if (size === SMALL) ok("working path", "320×568: a first action is on the first screen", await r.page.evaluate(() => [...document.querySelectorAll("#defi-main a, #defi-main button")].some((e) => { const b = e.getBoundingClientRect(); return b.height && b.top >= 0 && b.bottom <= innerHeight; })));
        await shot(r.page, name); await r.ctx.close();
      }
      const p = await open("/dashboard/portfolio/?chain=base", PHONE);
      const at = await tabTo(p.page, '.pro-shell a[href$="/dashboard/reports/"]', ".pro-shell a");
      ok("keyboard", "Tab reaches Reports in the phone bar with a visible mark", at && at.marked && at.seen, at);
      await p.page.keyboard.press("Enter"); await p.page.waitForURL(/\/dashboard\/reports\/$/); await p.page.waitForSelector("#pro-library h2");
      ok("working path", "390×844: Reports opens in one action", (await text(p.page, '.pro-shell a[aria-current="page"]')).includes("Reports"));
      await shot(p.page, "809-reports-390");
      await p.page.goBack(); await p.page.waitForURL(/portfolio/);
      ok("recovery", "Back returns to the page with its filter", /\/dashboard\/portfolio\/\?chain=base$/.test(p.page.url()), p.page.url());
      await p.ctx.close();
      const free = await open("/dashboard/reports/", PHONE, member("free")); await free.page.waitForSelector("#pro-library h2");
      const t = await text(free.page, "#defi-main");
      ok("refused", "on the Free plan the page says what a report needs and offers no export", /Pro/.test(t) && !await free.page.locator("[data-export]:not([disabled])").count(), t);
      await shot(free.page, "809-reports-free-390"); await free.ctx.close();
      const small = await reflow("/dashboard/", ready, signedOut); await small.ctx.close();
    },

    async 810() {
      const ready = (p) => p.waitForSelector("#pi-rows [data-open]");
      for (const [name, size] of [["810-inbox-390", PHONE], ["810-inbox-1440", DESK]]) {
        const r = await open("/dashboard/inbox/", size); await ready(r.page);
        const t = await text(r.page, "#pi-summary") + await text(r.page, "#pi-rows");
        ok("working path", `${size[0]} px: the count of assessed loans says it is not the whole book, and no debt is not infinity`, /not a complete book/.test(t) && /No debt/.test(t) && !/Infinity|∞/.test(t), t);
        await shot(r.page, name);
        await r.page.locator("[data-open]").first().click();
        ok("working path", `${size[0]} px: −15% gives a health factor of 1.0625 and a buffer of 500`, /1\.0625/.test(await text(r.page, "#pi-result")) && /500\.00/.test(await text(r.page, "#pi-result")), await text(r.page, "#pi-result"));
        await shot(r.page, name.replace("inbox", "loan"), "#pi-detail"); await r.ctx.close();
      }
      const k = await open("/dashboard/inbox/", PHONE); await ready(k.page);
      let at = await tabTo(k.page, "[data-open]", "#tab-risk"); ok("keyboard", "Tab reaches the first loan with a visible mark", at && at.marked && at.seen, at);
      await k.page.keyboard.press("Enter");
      at = await tabTo(k.page, '[data-shock="-0.20"]'); await k.page.keyboard.press("Enter");
      ok("keyboard", "−20% is reached and pressed: the threshold", at && at.marked && /1\.0000/.test(await text(k.page, "#pi-result")), at);
      await k.page.fill("#pi-custom", "abc"); await k.page.locator("#pi-custom").dispatchEvent("change");
      ok("refused", "a change that is not a number is explained and not applied", (await text(k.page, "#pi-custom-err")).length > 0 && /1\.0000/.test(await text(k.page, "#pi-result")));
      await shot(k.page, "810-loan-refused-390", "#pi-custom");
      await k.page.locator('[data-shock="-0.15"]').click();
      await k.page.locator("#pi-to-report").click();
      const doc = await reportDoc(k.page);
      ok("working path", "the report holds the scenario that was on screen", /1\.0625/.test(doc), doc.slice(0, 300));
      await shot(k.page, "810-report-390", "#pro-preview");
      await k.page.goBack(); await k.page.waitForURL(/inbox/); await ready(k.page);
      ok("recovery", "Back returns to the inbox", /\/dashboard\/inbox\//.test(k.page.url()), k.page.url());
      await k.ctx.close();
      const small = await reflow("/dashboard/inbox/", ready); await shot(small.page, "810-inbox-320-200pct"); await small.ctx.close();
    },

    async 812() {
      const url = "/dashboard/inbox/#coverage", ready = (p) => p.waitForFunction(() => /known active/.test(document.querySelector("#panel-coverage")?.innerText || ""));
      for (const [name, size] of [["812-coverage-390", PHONE], ["812-coverage-1440", DESK]]) {
        const r = await open(url, size); await ready(r.page);
        const t = await text(r.page, "#panel-coverage");
        ok("working path", `${size[0]} px: one liquidity position known, nineteen unknown`, /1 known active/.test(t) && /19 unknown/.test(t), t);
        ok("incomplete", `${size[0]} px: what was not read has a reason and no health factor`, /unknown|not assessed|unsupported/i.test(t) && !/HF \d|health factor of \d/i.test(t), t);
        await shot(r.page, name, "#panel-coverage"); await r.ctx.close();
      }
      const k = await open("/dashboard/inbox/", PHONE); await k.page.waitForSelector("#pi-rows [data-open]");
      await k.page.locator("#tab-risk").focus(); await k.page.keyboard.press("End");
      for (let i = 0; i < 4 && !/coverage/.test(await k.page.evaluate(() => document.activeElement.id)); i++) await k.page.keyboard.press("ArrowLeft");
      ok("keyboard", "the arrow keys open Coverage", await k.page.locator("#panel-coverage").isVisible() && await k.page.locator("#tab-coverage").getAttribute("aria-selected") === "true");
      await k.page.reload(); await ready(k.page);
      ok("recovery", "loading again keeps Coverage open", await k.page.locator("#panel-coverage").isVisible());
      await k.ctx.close();
      const small = await reflow(url, ready); await shot(small.page, "812-coverage-320-200pct", "#panel-coverage"); await small.ctx.close();
    },

    async 814() {
      const url = "/dashboard/dossiers/#class", ready = (p) => p.waitForSelector("#pd-class-h");
      const why = { stablecoin: /The evidence is disputed/, rwa: /Redemption is currently locked/, nft: /Too few independent sales/ };
      for (const size of [PHONE, DESK]) {
        const r = await open(url, size); await ready(r.page);
        const classes = await r.page.locator("#pd-class option").evaluateAll((o) => o.map((x) => x.value)), bad = [];
        for (const c of classes) {
          await r.page.selectOption("#pd-class", c);
          const t = await text(r.page, "#panel-class");
          if (!/2026-\d\d-\d\d/.test(t) || !/Withheld/i.test(t) || (why[c] && !why[c].test(t))) bad.push([c, t.slice(0, 200)]);
          if (c !== "stablecoin") await shot(r.page, `814-${c}-${size[0]}`, "#panel-class");
        }
        ok("working path", `${size[0]} px: each of ${classes.length} classes shows dated evidence and a field withheld with its reason`, classes.length >= 5 && !bad.length, bad);
        await r.page.selectOption("#pd-class", "stablecoin");
        const t = await text(r.page, "#panel-class");
        ok("incomplete", `${size[0]} px: peers with another method are listed without a rank, and a delisted one is kept`, /incompatible method/.test(t) && /Delisted 2026-10-01/.test(t) && /not listed at cutoff/.test(t));
        await shot(r.page, `814-stablecoin-${size[0]}`, "#panel-class"); await r.ctx.close();
      }
      const k = await open(url, PHONE); await ready(k.page);
      await k.page.selectOption("#pd-class", "rwa");
      const cells = await k.page.locator("#panel-class table").first().locator("tbody tr").evaluateAll((rows) => rows.map((r) => r.children[0].textContent.trim()));
      const at = await tabTo(k.page, "#pd-class-report", "#pd-class");
      ok("keyboard", "Tab reaches “Add to report” with a visible mark", at && at.marked && at.seen, at);
      await k.page.keyboard.press("Enter"); await k.page.waitForURL(/reports/);
      const doc = await reportDoc(k.page);
      ok("working path", "the printed report has every field of the phone's table", cells.length > 0 && cells.every((c) => doc.includes(c)), cells.filter((c) => !doc.includes(c)));
      await shot(k.page, "814-report-390", "#pro-preview");
      await k.page.goBack(); await k.page.waitForURL(/dossiers/); await ready(k.page);
      ok("recovery", "Back returns to the asset classes", /#class$/.test(k.page.url()), k.page.url());
      await k.ctx.close();
      // The export of the real-world asset pages works in the browser, with no request.
      const t = await open("/dashboard/audit-toolkit/", DESK, signedOut), sent = [];
      await t.page.waitForSelector("#audit-toolkit-container button");
      t.page.on("request", (q) => { if (/^http/.test(q.url())) sent.push(q.url()); });
      const buttons = await t.page.locator("#audit-toolkit-container button").allInnerTexts(), files = [];
      for (const kind of [/JSON/i, /CSV/i]) {
        const b = t.page.locator("#audit-toolkit-container button").filter({ hasText: kind }).first();
        if (!await b.count()) continue;
        const [d] = await Promise.all([t.page.waitForEvent("download", { timeout: 8000 }).catch(() => null), b.click()]);
        if (d) files.push([d.suggestedFilename(), fs.statSync(await d.path()).size]);
      }
      ok("working path", "the export of the real-world asset pages makes its files here, signed out, without a request", files.length === 2 && files.every(([, n]) => n > 100) && !sent.length, { files, sent, buttons });
      await t.ctx.close();
      const small = await reflow(url, ready); await shot(small.page, "814-class-320-200pct", "#panel-class"); await small.ctx.close();
    },

    async 815() {
      const url = "/dashboard/dossiers/#exposure", ready = (p) => p.waitForSelector("#pd-nav");
      for (const [name, size] of [["815-shared-390", PHONE], ["815-shared-1440", DESK]]) {
        const r = await open(url, size); await ready(r.page);
        let t = await text(r.page, "#panel-exposure");
        ok("incomplete", `${size[0]} px: a cycle withholds the conclusion and is named`, /Conclusion withheld/.test(await text(r.page, "#pd-nav")) && /cycle/.test(t), t.slice(0, 400));
        ok("working path", `${size[0]} px: the junior claim is used up first`, /junior[\s\S]{0,60}Exhausted/i.test(t), t.slice(0, 900));
        await shot(r.page, name, "#panel-exposure");
        await r.page.selectOption("#pd-fixture", "claims"); t = await text(r.page, "#panel-exposure");
        ok("working path", `${size[0]} px: pending and restricted amounts are not cash`, /Pending \(not cash now\)/.test(t) && /Restricted \(not cash now\)/.test(t) && /leg inaccessible/.test(t), t.slice(0, 900));
        await shot(r.page, name.replace("shared", "claims"), "#panel-exposure"); await r.ctx.close();
      }
      const k = await open(url, PHONE); await ready(k.page);
      const at = await tabTo(k.page, "#pd-lt-report", "#pd-fixture");
      ok("keyboard", "Tab reaches “Add to report” with a visible mark", at && at.marked && at.seen, at);
      await k.page.keyboard.press("Enter"); await k.page.waitForURL(/reports/);
      const doc = await reportDoc(k.page);
      ok("working path", "the report has the look-through with its unresolved leg", /Position look-through/.test(doc) && /cycle/i.test(doc), doc.slice(0, 300));
      await shot(k.page, "815-report-390", "#pro-preview");
      await k.page.goBack(); await k.page.waitForURL(/dossiers/); await ready(k.page);
      ok("recovery", "Back returns to the look-through", /#exposure$/.test(k.page.url()), k.page.url());
      await k.ctx.close();
      const small = await reflow(url, ready); await shot(small.page, "815-shared-320-200pct", "#panel-exposure"); await small.ctx.close();
    },

    async 816() {
      const url = "/dashboard/workspace/", ready = (p) => p.waitForSelector("#pc-cur");
      for (const [name, size] of [["816-account-390", PHONE], ["816-account-1440", DESK]]) {
        const r = await open(url, size); await ready(r.page);
        await shot(r.page, name);
        await r.page.selectOption("#pc-cur", "CHF");
        const t = await text(r.page, "#pc-cur-out");
        ok("incomplete", `${size[0]} px: without a dated rate the amounts are withheld, not shown in dollars`, /Withheld/.test(t) && /not shown in USD under a CHF label/.test(t), t);
        await shot(r.page, name.replace("account", "currency"), "#pc-cur"); await r.ctx.close();
      }
      const k = await open(url, PHONE); await ready(k.page);
      await k.page.selectOption("#pd-scn", { label: "Deletion with records under retention" });
      const at = await tabTo(k.page, "#pd-go", "#pd-scn");
      ok("keyboard", "Tab reaches the deletion with a visible mark", at && at.marked && at.seen, at);
      await k.page.keyboard.press("Enter");
      const t = await text(k.page, "#pd-receipt");
      ok("working path", "the receipt says what was removed and what is kept, until when and why", /Receipt del_/.test(t) && /removed/.test(t) && /kept/i.test(t), t);
      await shot(k.page, "816-receipt-390", "#pd-receipt");
      await k.page.selectOption("#pd-scn", { label: "Deletion service unavailable" }); await k.page.locator("#pd-go").click();
      ok("refused", "a deletion that did not run says that nothing was deleted", /Nothing was deleted/.test(await text(k.page, "#pd-receipt")));
      await shot(k.page, "816-refused-390", "#pd-receipt");
      await k.page.locator("#tab-recovery").click();
      ok("recovery", "nine interrupted states each say where the person returns", await k.page.locator("#panel-recovery li").count() === 9);
      await shot(k.page, "816-recovery-390", "#panel-recovery"); await k.ctx.close();
      const small = await reflow(url, ready); await shot(small.page, "816-account-320-200pct"); await small.ctx.close();
    },
  };

  if (WRITE) fs.mkdirSync(OUT, { recursive: true });
  for (const id of Object.keys(screens)) {
    if (ONLY.length && !ONLY.includes(id)) continue;
    issue = id;
    try { await screens[id](); } catch (e) { ok("run", "finished", false, e.message.slice(0, 500)); }
  }
  const version = browser.version();
  await browser.close(); server.close();
  const failed = results.filter((r) => !r.pass).length;
  if (WRITE && !ONLY.length) fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ browser: "Chromium " + version, data: "synthetic", passed: results.length - failed, total: results.length, results }, null, 1) + "\n");
  console.log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
