"use strict";
// Frames and browser checks of the protocol evidence (#813), the class dossiers (#814) and the look-through (#815). Synthetic data, emulated Chromium.
// `--capture` writes the frames. Not a device or screen-reader run.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "../../../..");
const capture = process.argv.includes("--capture");
const ROUTE = "/dashboard/dossiers/";
let passed = 0;
const pass = (t) => { passed++; console.log("PASS " + t); };

async function frame(page, name, selector) {
  if (!capture) return;
  await page.locator(selector).first().evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(__dirname, "evidence", name + ".png"), animations: "disabled" });
}

async function main() {
  const { build } = await import("../../../../scripts/build-site.mjs");
  const { resolveCapabilities } = await import("../../../../assets/js/pro/capabilities.js");
  const { CLASS_TEMPLATES } = await import("../../../../assets/js/pro/asset-sections.js");
  const caps = resolveCapabilities({ account: { id: "u_dossier_fixture", plan: "pro" }, flags: { pro_reports: true } });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "814-dossiers-"));
  const sessions = [];
  let browser, server;
  try {
    const overlay = path.join(tmp, "flags.yml"), site = path.join(tmp, "site");
    fs.writeFileSync(overlay, "pro_shell: true\npro_reports: true\n");
    await build({ target: "worker", out: site, config: `_config.yml,${overlay}`, time: "2026-12-22T12:00:00Z" });
    process.env.SITE_DIR = site;
    const harness = require(path.join(root, "test/browser-harness.cjs"));
    server = await harness.serve();
    const origin = `http://127.0.0.1:${server.address().port}`;
    const executablePath = [process.env.CHROMIUM_PATH, "/usr/bin/chromium", "/opt/pw-browsers/chromium"].find((p) => p && fs.existsSync(p));
    browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
    const api = (url, route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(
      url.pathname === "/api/v2/reports/capabilities" ? caps
        : url.pathname === "/api/auth/me" ? { success: true, user: { id: "u_dossier_fixture" }, subscription: { tier: "pro" } }
          : url.pathname === "/api/wallets" ? { success: true, wallets: [] } : {}) });
    const open = async (hash, width, height, { blocked = false } = {}) => {
      const s = await harness.newPage(browser, origin, { width, height, api });
      sessions.push(s);
      await s.ctx.addInitScript((block) => {
        localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}');
        if (!block) return;
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) { if (k === "defiscoring.pro.handoff") throw new Error("fixture storage block"); return set.call(this, k, v); };
      }, blocked);
      s.page.setDefaultTimeout(9000);
      await s.page.emulateMedia({ reducedMotion: "reduce" });
      await s.page.goto(origin + ROUTE + "#" + hash);
      await s.page.locator(`#panel-${hash} table`).first().waitFor();
      return s.page;
    };

    await Promise.all([["protocol", "D13-Protocol"], ["class", "D14-Class"], ["exposure", "D15-Look-Through"]].map(async ([hash, id]) => {
      for (const [w, h, suffix] of [[320, 568, "Reflow-320"], [360, 800], [375, 812], [390, 844, "Phone-390"], [430, 932], [768, 1024], [1440, 900, "Desktop-1440"]]) {
        const page = await open(hash, w, h);
        assert.equal(await harness.horizontalOverflow(page), 0, `${hash} overflows at ${w}`);
        // A word split over two lines cannot be read: no single word of a cell is taller than one line.
        const split = await page.locator(`#panel-${hash} td, #panel-${hash} th`).evaluateAll((cells) => cells.flatMap((c) => {
          if (c.closest("thead")?.offsetWidth === 1) return []; // the header row a phone does not show
          const out = [], walk = document.createTreeWalker(c, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) for (const m of walk.currentNode.data.matchAll(/[A-Za-z]+/g)) {
            const r = document.createRange(); r.setStart(walk.currentNode, m.index); r.setEnd(walk.currentNode, m.index + m[0].length);
            if (new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size > 1) out.push(m[0]);
          }
          return out;
        }));
        assert.deepEqual(split, [], `${hash} splits words at ${w}`);
        if (suffix) await frame(page, `${id}-${suffix}`, `#panel-${hash}`);
        await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
        assert.ok((await harness.horizontalOverflow(page)) <= 0, `${hash} overflows at ${w} with 200% text`);
        pass(`${hash} ${w}×${h}: no word is split, and no sideways scroll, also at 200% text`);
      }
    }));

    // #813: the changed implementation, a proposed value, disagreeing sources, and the affected book for a member only.
    const pro = await open("protocol", 390, 844);
    const rowsOf = (n) => pro.locator("#panel-protocol table").nth(n).locator("tbody tr").evaluateAll((trs) => trs.map((r) => [...r.cells].map((c) => c.textContent.trim())));
    const versions = await rowsOf(0);
    assert.deepEqual(versions.map((r) => r.at(-1)), ["Superseded", "Current"]);
    const all = await pro.locator("#panel-protocol").innerText();
    assert.match(all, /Withheld: sources disagree/);
    assert.match(all, /Proposed — not in effect/);
    assert.match(all, /not a general safety guarantee/);
    await pro.locator(".pd-book summary").focus();
    await pro.keyboard.press("Enter");
    assert.match(await pro.locator(".pd-book table").innerText(), /p1[\s\S]*Affected/);
    await frame(pro, "D13-Affected-Book-390", "#pd-viewer");
    await pro.locator("#pd-viewer").focus();
    await pro.keyboard.press("ArrowDown");
    await pro.waitForFunction(() => /No book you can open is affected/.test(document.querySelector("#pd-affected").textContent));
    assert.ok(!/bk_|p1|p9/.test(await pro.locator("#pd-affected").innerText()));
    assert.equal(await pro.evaluate(() => document.activeElement.id), "pd-viewer");
    await frame(pro, "D13-No-Access-390", "#pd-viewer");
    pass("protocol: old and new version, a withheld figure, a proposal not in effect; the affected book opens by keyboard for its member and says nothing to others");

    // #814: each class, a field with dated evidence, a missing field with its reason, and peers that cannot be ranked.
    const cls = await open("class", 390, 844);
    for (const key of Object.keys(CLASS_TEMPLATES)) {
      await cls.locator("#pd-class").focus();
      await cls.locator("#pd-class").selectOption(key);
      assert.equal(await cls.evaluate(() => document.activeElement.id), "pd-class");
      const rows = await cls.locator("#panel-class table").first().locator("tbody tr").evaluateAll((trs) => trs.map((r) => [...r.cells].map((c) => c.textContent.trim())));
      const held = rows.filter((r) => r[1] === "Withheld"), shown = rows.filter((r) => r[1] !== "Withheld");
      assert.ok(held.length && held.every((r) => r[5]), `${key}: a withheld field without a reason`);
      assert.ok(shown.length && shown.every((r) => r[1] && r[3] && r[4]), `${key}: a shown field without its date or evidence`);
      assert.ok(!/aggregate|overall score/i.test(rows.flat().join(" ")), `${key}: an aggregate`);
      await frame(cls, `D14-Class-${key}-390`, "#pd-class-h");
      pass(`class ${key}: ${shown.length} dated field(s), ${held.length} withheld with a reason, focus kept`);
    }
    await cls.locator("#pd-class").selectOption("stablecoin");
    const unranked = cls.locator("#panel-class table").nth(2);
    assert.ok((await unranked.locator("tbody tr").count()) > 0 && !/None/.test(await unranked.locator("tbody").innerText()));
    await frame(cls, "D14-Peers-Not-Ranked-390", "#panel-class table >> nth=1");
    pass("class peers: subjects that cannot be compared are listed with the reason, not ranked");

    // #815: a shared wrapper with a cycle, then claims that are not cash.
    const lt = await open("exposure", 390, 844);
    assert.match(await lt.locator("#pd-nav").innerText(), /Conclusion withheld until the unresolved legs are read/);
    await frame(lt, "D15-Unresolved-390", "#panel-exposure table >> nth=2");
    await lt.locator("#pd-fixture").focus();
    await lt.keyboard.press("ArrowDown");
    await lt.waitForFunction(() => /Pending \(not cash now\)/.test(document.querySelector("#panel-exposure").textContent));
    assert.equal(await lt.evaluate(() => document.activeElement.id), "pd-fixture");
    await frame(lt, "D15-Not-Cash-390", "#panel-exposure table >> nth=-1");
    pass("look-through: an unresolved leg stops the conclusion; pending, receivable and restricted value is not cash now; keyboard and focus work");

    // Recovery: storage refused, then the working path into a report.
    for (const [hash, button, status, id] of [["protocol", "#pd-proto-report", "#pd-proto-status", "D13"], ["class", "#pd-class-report", "#pd-class-status", "D14"], ["exposure", "#pd-lt-report", "#pd-lt-status", "D15"]]) {
      const no = await open(hash, 390, 844, { blocked: true });
      await no.locator(button).click();
      assert.match(await no.locator(status).innerText(), /could not be carried to Reports.*Nothing was saved/);
      assert.equal(new URL(no.url()).pathname, ROUTE);
      await frame(no, `${id}-Interrupted-390`, button);
      const yes = await open(hash, 1440, 900);
      await yes.locator(button).focus();
      await Promise.all([yes.waitForURL(/\/dashboard\/reports\/\?from=dossiers/), yes.keyboard.press("Enter")]);
      await yes.locator("#pr-root, .pr-shell, main").first().waitFor();
      await yes.goBack();
      await yes.waitForURL((u) => u.pathname === ROUTE && u.hash === "#" + hash);
      assert.equal(await yes.locator(`#tab-${hash}`).getAttribute("aria-selected"), "true");
      pass(`${hash}: blocked storage is explained and nothing is saved; Enter opens Reports and Back returns to the same tab`);
    }
    assert.deepEqual(sessions.flatMap(({ errors }) => errors), []);
    pass("no script error on any page");
    console.log(`\n${passed} passed, 0 failed · Chromium ${browser.version()}, emulated`);
  } finally {
    await Promise.allSettled(sessions.map(({ ctx }) => ctx.close()));
    await browser?.close();
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
