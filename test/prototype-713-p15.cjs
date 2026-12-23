#!/usr/bin/env node
// P15 protocol research boards for #730: pass3/P15Phone, P15Desk, P15Contract.
// A tests.yml browser step (needs Chromium), like prototype-713-t26.cjs. It
// opens the built prototype pages, so prototype/713/ must be current.
//
//   node scripts/build-prototype-713.mjs && node test/prototype-713-p15.cjs [--shots <dir>]
//
// The rules these boards must keep in every state: no score while a reserve in
// scope is unpriced, frozen or depends on an unknown implementation; nothing
// reads as current after a failed read or once stale; an unknown implementation
// reaches every surface that depends on it; links and Back keep the contract
// and state; liquidity is per reserve, never one sum.
// Headless Chromium emulation of a design prototype: not a device or
// screen-reader test, and not backend behaviour.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
process.env.SITE_DIR = ROOT;
const H = require("./browser-harness.cjs");
const { chromium } = require("playwright");

const si = process.argv.indexOf("--shots");
const SHOTS = si > 0 ? path.resolve(process.argv[si + 1]) : null;
const LIST = ["observed", "frozen", "oracle", "conflict", "notapproved", "proxy", "failed", "stale", "noinc"];
const DETAIL = ["observed", "frozen", "proxy", "oracle", "failed", "stale"];
const P390 = { id: "390", width: 390, height: 844 }, P320 = { id: "320", width: 320, height: 568 }, D1440 = { id: "1440", width: 1440, height: 900 };

(async () => {
  const results = [];
  const ok = (n, c, d) => { results.push(!!c); console.log(`  ${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  " + JSON.stringify(d === undefined ? null : d).slice(0, 700)}`); };

  const block = (b) => { const m = /\/\/ p15-shared:start[\s\S]*?\/\/ p15-shared:end/.exec(fs.readFileSync(path.join(ROOT, "docs/design/issue-713/pass3", b + ".dc.html"), "utf8")); return m && m[0]; };
  ok("the shared facts block is identical in the three boards", block("P15Phone") && block("P15Phone") === block("P15Desk") && block("P15Desk") === block("P15Contract"));

  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  async function open(board, query, v) {
    const r = await H.newPage(browser, base, { width: v.width, height: v.height });
    await r.page.goto(`${base}/prototype/713/pass3/${board}.html${query ? "?" + query : ""}`, { waitUntil: "load" });
    await r.page.waitForSelector("#dc-root > *");
    r.text = async () => (await r.page.locator("#dc-root").innerText()).split("\nState table")[0];
    r.btn = (name) => r.page.locator("#dc-root").getByRole("button", { name }).first();
    r.link = (name) => r.page.locator("#dc-root").getByRole("link", { name }).first();
    r.on = () => r.page.locator('#dc-root nav[aria-label="Prototype state"] button[aria-pressed="true"]').innerText();
    r.focus = () => r.page.evaluate(() => document.activeElement.id || document.activeElement.tagName);
    return r;
  }

  // ---------------------------------------------------------------- sweep
  const CASES = [];
  for (const s of LIST) for (const t of ["lend", "dex", "lst"]) { CASES.push(["P15Phone", `scenario=${s}&tab=${t}`, P390], ["P15Desk", `scenario=${s}&tab=${t}`, D1440]); }
  for (const s of DETAIL) for (const c of ["pool", "conf", "orc", "lst", "dex", "base"]) { CASES.push(["P15Phone", `scenario=${s}&contract=${c}`, P390], ["P15Contract", `scenario=${s}&contract=${c}`, D1440]); }
  for (const s of LIST) CASES.push(["P15Phone", `scenario=${s}`, P320]);
  for (const s of DETAIL) CASES.push(["P15Phone", `scenario=${s}&contract=lst`, P320]);
  const bad = [];
  for (const [b, q, v] of CASES) {
    const r = await open(b, q, v);
    const t = await r.text(), at = `${b}?${q} @${v.id}`;
    const m = await r.page.evaluate(() => {
      const root = document.getElementById("dc-root"), rb = root.firstElementChild.getBoundingClientRect();
      const inX = (el) => { for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth && p.id !== "scr15") return true; return false; };
      return { over: document.documentElement.scrollWidth - document.documentElement.clientWidth, out: [...root.querySelectorAll("*")].filter((el) => { const x = el.getBoundingClientRect(); return x.width && !inX(el) && x.right > rb.right + 1; }).length,
        small: [...root.querySelectorAll("button,a[href]")].filter((el) => { const h = el.getBoundingClientRect().height; return h && h < 43.5; }).length, unnamed: [...root.querySelectorAll("button,a[href]")].filter((el) => !(el.getAttribute("aria-label") || el.innerText).trim()).length };
    });
    if (m.over > 0 || m.out || m.small || m.unnamed) bad.push([at, m]);
    if (r.errors.length) bad.push([at, r.errors]);
    if (/undefined|\bNaN\b|\{\{|\[object/.test(t)) bad.push([at, "raw value"]);
    if (/71 of 100|all inputs passed|Score 71/.test(t)) bad.push([at, "score published"]);
    if (/143,160,500/.test(t)) bad.push([at, "liquidity summed"]);
    if (/scenario=failed/.test(q) && /bytecode matches|· matched|Covers the (live|deployed|current)|is live|\(now\)|1\.21875|1 of 3|None recorded/.test(t)) bad.push([at, "reads as current after a failed read"]);
    if (/scenario=stale/.test(q) && /· matched|bytecode matches|– now|\(now\)|sSTK-B now|1 of 3|Covers the|0\.05% apart/.test(t)) bad.push([at, "reads as current while stale"]);
    if (/scenario=proxy/.test(q) && (/1\.21875|1 of 3|v2\.1 · matched/.test(t) || !/unknown/i.test(t)) && !/contract=base/.test(q)) bad.push([at, "unknown implementation not carried"]);
    if (SHOTS && /observed|proxy|failed|stale|frozen/.test(q) && !/contract=(orc|dex|base|conf)|tab=dex/.test(q)) {
      if (b === "P15Phone") await r.page.addStyleTag({ content: "#dc-root>div{height:auto!important}#scr15{overflow:visible!important}" });
      await r.page.screenshot({ path: path.join(SHOTS, `${b}-${q.replace(/scenario=|&/g, "").replace(/=/g, "-")}-${v.id}.png`), fullPage: true });
    }
    await r.ctx.close();
  }
  ok(`${CASES.length} board states render, fit, name controls at 44 px, publish no score and never read as current when they are not`, bad.length === 0, bad);

  // ------------------------------------------------------------- journeys
  let r = await open("P15Desk", "", D1440), t = await r.text();
  ok("desk: the score is withheld and names the unpriced reserve", /No protocol safety score/.test(t) && /sUSD-E has had no price since 11:58:00 UTC/.test(t));
  ok("desk: each reserve shows what is available, and the total row does not sum it", ["$45,009,000", "$45,799,500", "$28,776,000", "$23,576,000", "Not summed"].every((x) => t.includes(x)));
  await r.btn("Unknown proxy").click();
  await r.btn(/^Lending/).click();
  t = await r.text();
  ok("desk, unknown proxy: Lending warns, marks the reserve and withholds P-01", /sSTK-A, a reserve in this pool, has had an unknown implementation/.test(t) && /Unknown implementation since block 23,999,880 · GP-118 pending/.test(t) && /P-01: Withheld/.test(t));
  await r.link(/^Open contract detail/).click();
  await r.page.waitForSelector("#cd15");
  t = await r.text();
  ok("desk → contract keeps the state and opens the sSTK-A proxy", (await r.on()) === "Unknown proxy" && (await r.page.locator("#cd15").innerText()).startsWith("sSTK-A token proxy") && /Unknown version since 11:36:00/.test(t));
  ok("contract, unknown proxy: affected positions listed, health factor withheld", /implementation change → affected positions/.test(t) && /Affected · effect not assessed/.test(t) && /P-01 health factor not shown/.test(t) && /0 of 3 positions computable/.test(t));
  await r.page.goBack();
  await r.page.waitForSelector("#pd15");
  ok("browser Back returns to the same tab and state", (await r.on()) === "Unknown proxy" && /^Aave V3 Core/.test(await r.page.locator("#pd15").innerText()));
  await r.btn(/^DEX/).click();
  await r.btn("Data conflict").click();
  await r.link(/^Open contract detail/).click();
  await r.page.waitForSelector("#cd15");
  ok("desk DEX tab → contract opens DX-1", /^DX-1 pool/.test(await r.page.locator("#cd15").innerText()));
  await r.link("Back to protocol research").click();
  await r.page.waitForSelector("#pd15");
  ok("Back to protocol research returns to DX-1 in Data conflict", (await r.on()) === "Data conflict" && /DX-1/.test(await r.page.locator("#pd15").innerText()));
  await r.ctx.close();

  r = await open("P15Phone", "scenario=proxy", P390);
  await r.page.locator("#scr15").evaluate((e) => { e.scrollTop = 900; });
  await r.btn("Contract detail: sSTK-A proxy").click();
  t = await r.text();
  ok("phone: contract detail opens in place, at the top, with focus on its heading", (await r.focus()) === "cd15" && (await r.page.locator("#scr15").evaluate((e) => e.scrollTop)) === 0 && (await r.on()) === "Unknown proxy");
  ok("phone detail: versions, dependencies, oracle, audits and affected positions", ["Version intervals", "0x…c9e1 matches no known version", "Admin and dependencies", "Oracle configuration", "Audit provenance", "affected positions", "0 of 3 positions computable"].every((x) => t.includes(x)));
  await r.link(/^Desktop page for this contract/).click();
  await r.page.waitForSelector("#bn15");
  await r.link("Back to protocol research").click();
  await r.page.waitForSelector("#pn15");
  ok("phone → desktop contract → Back returns to the phone in the same state", /P15Phone\.html/.test(r.page.url()) && (await r.on()) === "Unknown proxy" && /LS-1/.test(await r.page.locator("#pn15").innerText()));
  await r.ctx.close();

  r = await open("P15Phone", "", P390);
  await r.btn("Open detail: Price oracle adapter").click();
  ok("phone: Open detail opens the chosen contract", /^Price oracle adapter/.test(await r.page.locator("#cd15").innerText()));
  await r.btn(/^Back to Aave V3 Core/).click();
  ok("phone: Back returns to the protocol, with focus on its heading", (await r.focus()) === "pn15");
  await r.ctx.close();

  r = await open("P15Contract", "scenario=stale", D1440);
  await r.btn("Check again for newer data").click();
  ok("contract, stale: Check again reports the result and moves focus to it", /Checked again at 12:02:05 UTC/.test(await r.text()) && (await r.focus()) === "bn15");
  await r.btn("Source failed").click();
  t = await r.text();
  ok("contract, failed: coverage and P-01 not confirmed", /Coverage of the live version cannot be confirmed/.test(t) && /P-01 health factor not shown/.test(t) && /0 of 3 positions computable/.test(t));
  await r.btn("Retry").click();
  ok("contract: Retry restores the values and moves focus to the result", /1\.21875/.test(await r.text()) && (await r.focus()) === "bn15");
  await r.ctx.close();

  // ------------------------------------------------------------ keyboard
  for (const [b, q, v] of [["P15Phone", "contract=pool", P390], ["P15Phone", "", P390], ["P15Contract", "scenario=stale", D1440]]) {
    r = await open(b, q, v);
    const stops = [];
    for (let i = 0; i < 45; i++) {
      await r.page.keyboard.press("Tab");
      const f = await r.page.evaluate(() => { const el = document.activeElement; if (!el || !document.getElementById("dc-root").contains(el)) return null; const c = getComputedStyle(el); return { n: el.id || el.innerText.slice(0, 30), o: c.outlineStyle !== "none" && parseFloat(c.outlineWidth) >= 2, native: !/^(A|BUTTON)$/.test(el.tagName) }; });
      if (f && !f.native) stops.push(f);
    }
    ok(`${b}?${q}: ${stops.length} button and link stops, each with a 2px focus outline`, stops.length > 8 && stops.every((s) => s.o), stops.filter((s) => !s.o));
    await r.ctx.close();
  }

  await browser.close();
  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
