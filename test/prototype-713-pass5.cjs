#!/usr/bin/env node
// #713 pass 5 prototype pages (DFS-20261218-S05) in a real Chromium.
//
//   1. Every pass 5 page, in every declared state (default, loading, empty,
//      partial, stale, denied, offline, error, retry): no script error, no
//      unresolved {{ hole }}, no horizontal overflow at 320, 390, 430, 768 or
//      1440 px.
//   2. Every enabled button clicked once from a fresh load without an error.
//   3. The fixture behaviours each brief asks for (#716–#722, #724, #728):
//      HF at 0/−15/−20/−25%, the 12:02:00 suppression, a pinned comparison that
//      reset cannot change, duplicate delivery, retraction, focus return after
//      a cancelled flow, local CSV/JSON totals, point-in-time ranks.
//
// Serves prototype/713/ straight from the repository (no site build needed).
// These are design-review checks of a research prototype with simulated data.
// They are not a test with participants, devices or assistive technology.
//   node scripts/build-prototype-713.mjs && node test/prototype-713-pass5.cjs
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const DIR = path.join(ROOT, "prototype/713/pass5");
const STATES = ["default", "loading", "empty", "partial", "stale", "denied", "offline", "error", "retry"];
const SIZES = { 320: 568, 390: 844, 430: 932, 768: 1024, 1440: 900 };
let passed = 0, failed = 0;
const ok = (name, cond, detail) => { if (cond) { passed++; console.log(`PASS  ${name}`); } else { failed++; console.log(`FAIL  ${name}${detail === undefined ? "" : "  →  " + String(detail).slice(0, 400)}`); } };

function serve() {
  const srv = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!p.startsWith(path.join(ROOT, "prototype")) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": p.endsWith(".js") ? "application/javascript" : "text/html; charset=utf-8" });
    fs.createReadStream(p).pipe(res);
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv)));
}

(async () => {
  if (!fs.existsSync(DIR)) { console.error("No prototype/713/pass5: run node scripts/build-prototype-713.mjs"); process.exit(1); }
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const U = (f, q = "") => `${base}/prototype/713/pass5/${f}.html${q}`;
  const b = await chromium.launch(H.chromiumLaunchOptions());

  // 1 and 2: every page, state and button
  const pages = fs.readdirSync(DIR).filter((f) => f.endsWith(".html")).map((f) => f.replace(/\.html$/, ""));
  for (const f of pages) {
    const w = f === "Main" ? 1440 : +((f.match(/_(\d+)$/) || [0, 390])[1]);
    const pg = await b.newPage({ viewport: { width: w + 40, height: SIZES[w] + 120 } });
    const errs = [];
    pg.on("pageerror", (e) => errs.push(e.message));
    pg.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text()); }); // third-party fonts are aborted on purpose
    await pg.route("**/*", (r) => (r.request().url().startsWith(base) ? r.continue() : r.abort()));
    const bad = [];
    for (const st of f === "Main" ? ["default"] : STATES) {
      await pg.goto(U(f, `?scenario=${st}`));
      await pg.waitForTimeout(60);
      const r = await pg.evaluate(() => ({
        holes: /\{\{/.test(document.querySelector("#dc-root").innerText),
        over: Math.max(0, ...[...document.querySelectorAll("#dc-root main")].map((m) => m.scrollWidth - m.clientWidth)),
        doc: document.documentElement.scrollWidth - window.innerWidth,
      }));
      if (r.holes || r.over > 1 || r.doc > 1) bad.push(`${st}: holes=${r.holes} overflow=${r.over}/${r.doc}`);
    }
    ok(`${f}: every state renders with no hole and no horizontal overflow at ${w}px`, bad.length === 0, bad.join("; "));
    await pg.goto(U(f));
    const n = await pg.locator("#dc-root button:not([disabled])").count();
    const failedClicks = [];
    for (let i = 0; i < n; i++) {
      await pg.goto(U(f));
      const btn = pg.locator("#dc-root button:not([disabled])").nth(i);
      try { await btn.click({ timeout: 1500 }); } catch (e) { failedClicks.push(i); }
    }
    ok(`${f}: ${n} buttons clicked`, failedClicks.length === 0, failedClicks.join(","));
    ok(`${f}: no script error`, errs.length === 0, [...new Set(errs)].slice(0, 3).join(" | "));
    await pg.close();
  }

  // 3: fixture behaviours
  const p = await b.newPage({ viewport: { width: 430, height: 900 } });
  await p.route("**/*", (r) => (r.request().url().startsWith(base) ? r.continue() : r.abort()));
  const txt = async () => (await p.innerText('#dc-root'));
  // P00 clock suppression
  await p.goto(U('P00')); await p.getByRole('button', { name: '12:02:00' }).click(); let t = await txt();
  ok('P00: at 12:02:00 the current HF is suppressed', /Current result hidden/.test(t) && /Historical: 1\.25 at 12:00:00 UTC/.test(t), t.slice(0, 300));
  ok('P00: all six status variants present', ['Observed · provisional','Finalized','Stale','Unavailable','Corrected','Unsupported'].every(s => t.includes(s)), '');
  ok('P00: the three score scales are listed apart, each with its direction', /Wallet score: 300 to 850\. Higher is better/.test(t) && /Protocol safety: 0 to 100\. Higher is safer/.test(t) && /Asset risk severity \(demo\): 0 to 100\. Higher is riskier/.test(t) && /never added, averaged or converted/.test(t), '');
  for (const st of ['stale', 'retry']) {
    await p.goto(U('P00', `?scenario=${st}`)); t = await txt();
    ok(`P00: the ${st} state shows no current health factor or total`, /Current result hidden/.test(t) && /was 1\.25 at 12:00:00 UTC/.test(t) && /Totals as of 12:00:00 UTC\. They are not current/.test(t), t.slice(0, 400));
  }
  // P06: a changed factor leads to its evidence, and back
  await p.goto(U('P06')); await p.getByRole('button', { name: 'Open EX-104' }).press('Enter'); t = await txt();
  ok('P06: the changed factor opens EX-104 with block, contract, time, model, digest and correction', await p.evaluate(() => document.activeElement.id === 'ev-h')
    && ['24,000,000', '0x0000…a11e', '12:00:00 UTC', 'hf-demo.1', 'sha256:', 'EX-103 retracted'].every((x) => t.includes(x)) && /does not show that the inputs are correct/.test(t), '');
  await p.getByRole('button', { name: 'Back to the price change' }).press('Enter'); ok('P06: back returns focus to the changed factor', await p.evaluate(() => document.activeElement.id === 'why-ev'), '');
  await p.getByRole('button', { name: 'Model change' }).click(); t = await txt(); ok('P06: a model change is not shown as a price change', /Comparison suppressed/.test(t) && !/−4\.58%/.test(t), '');
  await p.getByRole('tab', { name: 'Lending market' }).click(); await p.getByRole('checkbox', { name: /governance evidence missing/ }).check(); t = await txt(); ok('P06: missing mandatory governance evidence hides the aggregate', /Insufficient coverage/.test(t) && !/71 \/ 100/.test(t), '');
  // P04 fixtures
  await p.goto(U('P04'));
  for (const [preset, hf, lab] of [['0%','1.25','Above threshold'],['−15%','1.0625','under the 1.10 review line'],['−20%','1.00','At threshold'],['−25%','0.9375','Below threshold in this scenario']]) {
    await p.getByRole('button', { name: preset, exact: true }).click(); t = await txt(); ok(`P04: ${preset} → HF ${hf} · ${lab}`, t.includes(hf) && t.includes(lab), t.slice(0, 200)); }
  await p.getByRole('button', { name: '−15%', exact: true }).click(); t = await txt(); ok('P04: −15% margin is $500.00', /Margin above threshold\s*\$500\.00/.test(t), '');
  await p.getByRole('button', { name: '−20.01%' }).click(); t = await txt(); ok('P04: −20.01% rounds to 1.00 but is labelled below', /Rounds to 1\.00 at two decimals, but it is below 1/.test(t) && /Below threshold/.test(t), '');
  await p.fill('#debt', '0'); t = await txt(); ok('P04: zero debt → no HF', /No debt: the health factor is not defined/.test(t), '');
  await p.fill('#debt', '8000'); await p.getByRole('checkbox', { name: 'sSTK-A price missing' }).check(); t = await txt(); ok('P04: missing price withholds HF', /Withheld: sSTK-A price missing/.test(t) && !/1\.0625/.test(t.split('Report draft')[0].split('Result')[1] || ''), '');
  await p.getByRole('checkbox', { name: 'sSTK-A price missing' }).uncheck(); await p.getByRole('checkbox', { name: /Two collateral legs/ }).check(); t = await txt(); ok('P04: multi-leg hides the single crossing', /No single crossing price/.test(t) && !/crosses at/.test(t), '');
  await p.getByRole('checkbox', { name: /Two collateral legs/ }).uncheck(); await p.getByRole('button', { name: '−15%', exact: true }).click(); await p.getByRole('button', { name: 'Pin this comparison' }).click();
  await p.getByRole('button', { name: 'Reset inputs' }).click(); t = await txt(); ok('P04: reset does not rewrite the pin', /after: HF 1\.0625/.test(t) && /price -15%/.test(t), t.match(/Pinned 1[^\n]*\n[^\n]*/)?.[0]);
  // P05 duplicate, reassign, retract
  await p.goto(U('P05')); await p.getByRole('button', { name: 'Simulate a duplicate delivery' }).click(); t = await txt(); ok('P05: duplicate merges into INC-7', /2 deliveries/.test(t) && (t.match(/INC-7 · P-01 review/g) || []).length === 1, '');
  await p.getByRole('button', { name: 'Advance clock to 12:10:00' }).click(); t = await txt(); ok('P05: silent feed opens a separate interruption', /Monitoring interrupted · P-01/.test(t), '');
  await p.getByRole('button', { name: 'Simulate a replaced block' }).click(); await p.getByRole('tab', { name: 'INC-7' }).click(); t = await txt(); ok('P05: retraction links its replacement', /EX-103 retracted/.test(t) && /Follow the replacement: EX-104/.test(t), '');
  await p.getByRole('button', { name: 'Acknowledge' }).click(); await p.getByRole('button', { name: 'Reassign' }).click(); await p.getByRole('button', { name: 'Confirm reassignment' }).click(); t = await txt();
  ok('P05: acknowledge then reassign keep four timestamps', /12:11:30 · Analyst 3/.test(t) && /Reassigned from Analyst 2 to Analyst 3/.test(t) && /12:05:04 UTC/.test(t), '');
  ok('P05: focus returns to Reassign', await p.evaluate(() => document.activeElement && document.activeElement.id === 'reassign'), '');
  // P02 cancel link flow restores focus + filters
  await p.goto(U('P02')); await p.getByRole('button', { name: 'Data gaps' }).click(); await p.getByRole('button', { name: /Link a wallet/ }).click(); await p.getByRole('button', { name: 'Cancel', exact: true }).first().click(); t = await txt();
  ok('P02: cancelled wallet flow keeps filter and returns focus', /view=gaps/.test(t) && await p.evaluate(() => document.activeElement.id === 'link-wallet'), '');
  await p.getByRole('button', { name: 'Dismiss for now' }).click(); t = await txt(); ok('P02: dismissed onboarding keeps Book North scope', /Getting started is hidden\. Your scope stays: Book North · C-017 · Data gaps/.test(t), '');
  await p.getByRole('button', { name: 'Reopen getting started' }).first().click(); ok('P02: reopen restores focus to Getting started', await p.evaluate(() => document.activeElement.id === 'gs-h'), '');
  await p.getByRole('button', { name: 'Watch a public address' }).click(); await p.getByRole('button', { name: 'Duplicate' }).click(); await p.getByRole('button', { name: 'Watch address' }).click(); t = await txt(); ok('P02: duplicate address handled', /Already watched as "Treasury 2"/.test(t), '');
  // P02 route map and address (#718)
  const nav = [...fs.readFileSync(path.join(ROOT, "_data/nav.yml"), "utf8").matchAll(/^ +- \{.*?path: *([^,\s]+),.*$/gm)].map((m) => [m[1], (m[0].match(/flag: *(\w+)/) || [])[1] || "none"]);
  for (const f of ["P02_1440", "P02_320"]) {
    await p.setViewportSize(f === "P02_320" ? { width: 360, height: 688 } : { width: 1480, height: 1000 }); await p.goto(U(f)); await p.waitForTimeout(60);
    const shown = await p.evaluate(() => [...document.querySelectorAll("#dc-root table tbody tr, #dc-root li")].filter((r) => /^\/\S*\/$/.test(r.querySelector("code")?.textContent || "") && /top level|More|Positions|Alerts|Reports/.test(r.textContent)).map((r) => ({ path: r.querySelector("code").textContent, text: r.textContent })));
    const map = new Map(shown.map((r) => [r.path, r.text]));
    ok(`${f}: the route map lists every sidebar destination with its flag`, nav.length > 30 && nav.every(([q, flag]) => (map.get(q) || "").includes(flag)), JSON.stringify(nav.filter(([q, flag]) => !(map.get(q) || "").includes(flag))));
  }
  await p.setViewportSize({ width: 430, height: 964 });
  await p.goto(U("P02")); await p.fill("#rsearch", "rwa research"); t = await txt(); ok("P02: the directory finds all ten RWA modules", /10 of \d+ research destinations/.test(t), t.match(/\d+ of \d+ research[^\n]*/)?.[0]);
  await p.goto(U("P02")); await p.getByRole("button", { name: "Data gaps" }).click(); await p.selectOption("#sort", "debt"); await p.getByRole("button", { name: "Dismiss for now" }).click(); await p.waitForTimeout(60);
  const same = async () => /Data gaps · sorted by largest known debt/.test(await txt()) && await p.locator("#sort").inputValue() === "debt" && await p.locator("#gs-reopen").count() === 1;
  const kept = new URL(p.url()).search; ok("P02: the address carries the view, sort and dismissed onboarding", kept === "?view=gaps&sort=debt&start=dismissed", kept);
  await p.reload(); await p.waitForTimeout(60); ok("P02: reload keeps them", await same(), await txt());
  await p.goto(U("P03")); await p.goBack(); await p.waitForTimeout(60); ok("P02: Back from another screen keeps them", await same(), p.url());
  for (const f of ["P02_320", "P02_1440"]) { await p.goto(U(f, kept)); await p.waitForTimeout(60); ok(`${f}: opens the same link the same way`, await same(), await txt()); }
  await p.goto(U("P02", "?view=nope&sort=nope")); await p.waitForTimeout(60); ok("P02: an unknown value opens the default view", /Needs review · sorted by smallest buffer/.test(await txt()), "");
  await p.getByRole("button", { name: "Watch a public address" }).click(); await p.getByRole("button", { name: "Duplicate" }).click(); await p.waitForTimeout(60); ok("P02: a typed address never reaches the address bar", !/0x/i.test(p.url()), p.url());
  // P08 downloads and issuance
  await p.goto(U('P08')); const btn = await p.getByRole('button', { name: 'Preview report' }).boundingBox(); ok('P08: Preview report above the fold at 390×844', btn && btn.y + btn.height < 844, JSON.stringify(btn));
  const csv = decodeURIComponent((await p.getByRole('link', { name: 'Download CSV' }).getAttribute('href')).split(',').slice(1).join(','));
  ok('P08: CSV has 3 positions, EX-104 and "1 of 3" on every row', csv.split('\n').length === 4 && csv.split('\n').slice(1).every(l => l.includes('EX-104') && l.includes('1 of 3')), csv);
  const js = JSON.parse(decodeURIComponent((await p.getByRole('link', { name: 'Download JSON' }).getAttribute('href')).split(',').slice(1).join(',')));
  ok('P08: JSON totals agree and complete_assessment is false', js.totals.known_debt_usd === '8000.00' && js.assessed.count === 1 && js.complete_assessment === false, '');
  ok('P08: complete issue is disabled', await p.getByRole('button', { name: 'Issue as complete assessment' }).isDisabled(), '');
  await p.getByRole('button', { name: 'Move Exposure down' }).click(); ok('P08: reorder without drag keeps focus on the moved row', await p.evaluate(() => document.activeElement.id === 'dn-Exposure'), '');
  // P09: two plans, a downgrade and a used-up allowance (#725). --shots <dir> keeps the frames.
  const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
  const shoot = async (name) => { if (shots) await p.screenshot({ path: path.join(shots, name + ".png"), fullPage: true }); };
  for (const [f, w, h] of [["P09_320", 320, 568], ["P09", 360, 640], ["P09", 390, 844], ["P09_1440", 1440, 900]]) {
    const at = `P09 at ${w}px`, fits = async () => (await p.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0;
    await p.setViewportSize({ width: w, height: h }); await p.goto(U(f)); await p.waitForTimeout(60); await shoot(`P09_${w}`);
    t = await txt(); ok(`${at}: renewal terms, no checkout, and client issue is a separate right`, /renews every month until you cancel/.test(t) && /no checkout in this prototype/.test(t) && /Client review|Advisor workspace/.test(t), t);
    const second = p.locator("select").filter({ has: p.locator("option", { hasText: "Enterprise" }) }).nth(1);
    await second.selectOption({ label: "Enterprise" }); t = await txt();
    ok(`${at}: Pro beside Enterprise fits, with planned items marked`, /By contract \[NOT SET\]/.test(t) && /Planned · SSO/.test(t) && await fits(), t); await second.evaluate((e) => e.scrollIntoView({ block: "center" })); await shoot(`P09_${w}-enterprise`);
    const show = p.getByRole("button", { name: "Show what would change" });
    for (let i = 0; i < 80 && !(await show.evaluate((e) => e === document.activeElement)); i++) await p.keyboard.press("Tab");
    const ring = await show.evaluate((e) => e === document.activeElement && getComputedStyle(e).outlineStyle !== "none");
    await p.keyboard.press("Enter"); t = await txt();
    ok(`${at}: the downgrade opens from the keyboard, removes nothing and keeps old reports`, ring && /None are removed/.test(t) && /hidden, not deleted/.test(t) && /already made stay readable and exportable/.test(t) && await fits(), t); await shoot(`P09_${w}-downgrade`);
    await p.getByRole("button", { name: "Could not load" }).click(); const lost = await txt();
    await p.getByRole("button", { name: "Retry loading usage" }).click(); const back = await txt();
    ok(`${at}: a used-up allowance bills nothing; an unread one is unknown until the retry`, /1,000 of 1,000/.test(t) && /no overage is charged/.test(t) && /unknown, not 0 and not unlimited/.test(lost) && /Usage loaded at 12:03:40/.test(back), lost);
    await p.goto(U(f, "?scenario=denied")); await p.waitForTimeout(60); t = await txt(); await shoot(`P09_${w}-denied`); await p.getByRole("button", { name: "Back to comparing" }).click();
    ok(`${at}: someone who is not the owner is told so and returns to the comparison`, /Only the account owner can change the plan/.test(t) && /Compare two plans/.test(await txt()), t);
  }
  await p.setViewportSize({ width: 430, height: 964 });
  // P13
  await p.goto(U('P13')); t = await txt(); ok('P13: missing supply prevents rank', /SA09\)[\s\S]{0,120}No rank: circulating supply not independently measured/.test(t), '');
  ok('P13: incompatible peer rejected', /Not compared: SA12 is on Base/.test(t), '');
  await p.getByRole('button', { name: /Synthetic asset 04/ }).first().click(); t = await txt(); ok('P13: record has a deep link', /\/research\/asset\/SA04\?cutoff=/.test(t), '');
  await p.getByRole('button', { name: '← Back to index' }).click(); ok('P13: back returns focus to the row', await p.evaluate(() => document.activeElement.id === 'r-SA04'), '');
  await p.selectOption('#cut', 'nov'); t = await txt(); ok('P13: SA19 is ranked at the November cutoff (history unchanged)', /#\d+ · Synthetic asset 19/.test(t), '');
  await p.goto(U('P13')); await p.getByRole('button', { name: 'Public view' }).click(); await p.selectOption('#cls', 'Stablecoin'); await p.getByRole('button', { name: 'Save these filters' }).click(); t = await txt();
  ok('P13: saved filters and the public link carry the filters and cutoff only', /Saved on this device: Stablecoin/.test(t) && /\/research\/discover\?cutoff=[^&\s]+&class=Stablecoin&chain=all&coverage=all/.test(t) && /No saved lists, account or book data/.test(t), '');
  await p.goto(U('P13')); const boxes = p.locator('input[type=checkbox]');
  for (let i = 0; await p.locator('input[type=checkbox]:checked').count() < 4; i++) if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).click();
  const fifth = p.locator('input[type=checkbox]').nth(9); await fifth.click(); t = await txt();
  ok('P13: a fifth pick is refused, says why and leaves its box clear', !(await fifth.isChecked()) && /Four assets are picked, which is the most\. Clear one to add SA\d+\./.test(t), '');
  await p.goto(U('P13', '?scenario=flag')); t = await txt(); ok('P13: with the flag off no rank or asset is shown', /Discovery is off/.test(t) && !/Synthetic asset/.test(t), '');
  await p.setViewportSize({ width: 1480, height: 1000 }); await p.goto(U('P13_1440')); await p.getByRole('button', { name: 'Market cap' }).press('Enter');
  ok('P13: the desktop index sorts from the keyboard and says so', await p.locator('th[aria-sort="descending"]').innerText() === 'Market cap', '');
  await b.close();
  srv.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
