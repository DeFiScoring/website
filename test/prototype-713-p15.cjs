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
const LIST = ["observed", "frozen", "oracle", "conflict", "notapproved", "proxy", "failed", "audfail", "stale", "offline", "loading", "denied", "noinc"];
const DETAIL = ["observed", "frozen", "proxy", "oracle", "failed", "audfail", "stale", "offline", "loading", "denied"];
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
    // The phone picks its state from a list, the desktop boards from buttons.
    r.on = () => r.page.evaluate(() => { const s = document.getElementById("sc15"); return s ? s.selectedOptions[0].text : document.querySelector('#dc-root nav[aria-label="Prototype state"] button[aria-pressed="true"]').innerText; });
    r.pick = async (label) => { await r.page.focus("#sc15"); await r.page.selectOption("#sc15", { label }); };
    r.say = () => r.page.locator('#dc-root [role="status"]').first().textContent();
    r.top = (id) => r.page.evaluate((i) => Math.round(document.getElementById(i).getBoundingClientRect().top), id);
    r.focus = () => r.page.evaluate(() => document.activeElement.id || document.activeElement.tagName);
    return r;
  }

  // ---------------------------------------------------------------- sweep
  const CASES = [];
  for (const s of LIST) for (const t of ["lend", "dex", "lst"]) { CASES.push(["P15Phone", `scenario=${s}&tab=${t}`, P390], ["P15Desk", `scenario=${s}&tab=${t}`, D1440]); }
  for (const s of DETAIL) for (const c of ["pool", "conf", "orc", "lst", "dex", "base"]) { CASES.push(["P15Phone", `scenario=${s}&contract=${c}`, P390], ["P15Contract", `scenario=${s}&contract=${c}`, D1440]); }
  for (const s of LIST) CASES.push(["P15Phone", `scenario=${s}`, P320]);
  for (const s of DETAIL) CASES.push(["P15Phone", `scenario=${s}&contract=lst`, P320]);
  for (const s of LIST) for (const view of ["aud", "cmp"]) CASES.push(["P15Phone", `scenario=${s}&view=${view}`, P390]);
  for (const view of ["aud", "cmp"]) CASES.push(["P15Phone", `view=${view}`, P320]);
  const bad = [];
  const check = async ([b, q, v]) => {
    const r = await open(b, q, v);
    const t = await r.text(), at = `${b}?${q} @${v.id}`;
    const m = await r.page.evaluate(() => {
      const root = document.getElementById("dc-root"), rb = root.firstElementChild.getBoundingClientRect();
      const inX = (el) => { for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth) return true; return false; };
      return { over: document.documentElement.scrollWidth - document.documentElement.clientWidth, out: [...root.querySelectorAll("*")].filter((el) => { const x = el.getBoundingClientRect(); return x.width && !inX(el) && x.right > rb.right + 1; }).length,
        small: [...root.querySelectorAll("button,a[href],select,summary")].filter((el) => { const h = el.getBoundingClientRect().height; return h && h < 43.5; }).length, unnamed: [...root.querySelectorAll("button,a[href]")].filter((el) => !(el.getAttribute("aria-label") || el.innerText).trim()).length,
        live: root.querySelectorAll("[aria-live],[role=status],[role=alert]").length };
    });
    if (m.live !== 1) bad.push([at, `${m.live} live regions`]);
    if (m.over > 0 || m.out || m.small || m.unnamed) bad.push([at, m]);
    if (r.errors.length) bad.push([at, r.errors]);
    if (/undefined|\bNaN\b|\{\{|\[object/.test(t)) bad.push([at, "raw value"]);
    if (/71 of 100|all inputs passed|Score 71/.test(t)) bad.push([at, "score published"]);
    if (/143,160,500/.test(t)) bad.push([at, "liquidity summed"]);
    if (/scenario=failed/.test(q) && /bytecode matches|· matched|Covers the (live|deployed|current)|is live|\(now\)|1\.21875|1 of 3|None recorded/.test(t)) bad.push([at, "reads as current after a failed read"]);
    if (/Covers (the|configurator)|picked at/.test(t)) bad.push([at, "a version label read as coverage"]);
    if (/scenario=(failed|stale|offline)/.test(q) && /nothing has changed yet|pending, not executed/.test(t)) bad.push([at, "a pending change read as confirmed"]);
    if (/scenario=failed/.test(q) && /Open record EX/.test(t)) bad.push([at, "a record link that opens nothing"]);
    if (/\.\.(\s|$)/m.test(t)) bad.push([at, "doubled full stop"]);
    if (/scenario=(stale|offline)/.test(q) && /· matched|bytecode matches|– now|\(now\)|sSTK-B now|1 of 3|Covers the|0\.05% apart/.test(t)) bad.push([at, "reads as current while stale"]);
    if (/scenario=proxy/.test(q) && (/1\.21875|1 of 3|v2\.1 · matched/.test(t) || !/unknown/i.test(t)) && !/contract=base/.test(q)) bad.push([at, "unknown implementation not carried"]);
    // The engineering notes describe rules for the builder, so only the reader's part is checked here.
    if (/scenario=denied/.test(q) && /P-0\d|Book North|EX-104|1\.21875|computable/.test(t.split("Engineering")[0])) bad.push([at, "positions disclosed without access"]);
    if (/scenario=loading/.test(q) && (!/Loading/.test(t) || /\$\d|HF 1|matched|No protocol safety score/.test(t.split("Engineering")[0]))) bad.push([at, "a value shown while loading"]);
    if (/scenario=audfail/.test(q) && /AU-\d|No audit record|0 of 0|no audit covers/.test(t.split("Engineering")[0])) bad.push([at, "unavailable audits read as absent"]);
    if (/scenario=oracle/.test(q) && /tab=lend|view=cmp/.test(q) && !(t.includes("$282,581,750 to $283,481,000") && t.includes("49.50% to 49.64%"))) bad.push([at, "one oracle picked for a total"]);
    if (SHOTS && !/contract=(orc|dex|base)|tab=dex|notapproved|noinc/.test(q)) {
      await r.page.screenshot({ path: path.join(SHOTS, `${b}-${q.replace(/scenario=|&/g, "").replace(/=/g, "-")}-${v.id}.png`), fullPage: true });
    }
    await r.ctx.close();
  };
  const queue = CASES.slice();
  await Promise.all([1, 2, 3, 4].map(async () => { while (queue.length) await check(queue.shift()); }));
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
  await r.page.evaluate(() => window.scrollTo(0, 900));
  await r.btn("Contract detail: sSTK-A proxy").click();
  t = await r.text();
  ok("phone: contract detail opens in place, at the top, with focus on its heading", (await r.focus()) === "cd15" && Math.abs(await r.top("ph15")) <= 1 && (await r.on()) === "Unknown proxy");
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
  await r.btn(/^Export/).click();
  ok("contract: export reports what it prepared", /prepared on this device/.test(await r.text()));
  await r.btn("Source failed").click();
  t = await r.text();
  ok("contract: the export message clears when the state changes", !/prepared on this device/.test(t));
  ok("contract, failed: coverage and P-01 not confirmed", /Coverage of the live version cannot be confirmed/.test(t) && /P-01 health factor not shown/.test(t) && /0 of 3 positions computable/.test(t));
  await r.btn("Retry").click();
  ok("contract: Retry restores the values and moves focus to the result", /1\.21875/.test(await r.text()) && (await r.focus()) === "bn15");
  await r.ctx.close();

  // ------------------------------------------------- medium review findings
  r = await open("P15Phone", "tab=lend", P320);
  await r.page.evaluate(() => window.scrollTo(0, 1500));
  await r.pick("Source failed");
  t = await r.text();
  ok("phone: a new state starts at its banner, keeps focus on the picker and is announced once", Math.abs(await r.top("ph15")) <= 1 && (await r.focus()) === "sc15" && /Protocol read failed/.test(await r.say()), [await r.top("ph15"), await r.focus(), await r.say()]);
  await r.btn("Retry").click();
  ok("phone: Retry moves focus to the result and dates it 12:00:31", (await r.focus()) === "bn15" && /Recovered/.test(await r.page.locator("#bn15").innerText()) && /read at 12:00:31 UTC/.test(await r.text()));
  await r.btn("Compare protocols").click();
  t = await r.text();
  ok("phone: the comparison opens in place with the three protocols on each row", (await r.focus()) === "cx15" && ["Latest implementation change", "Oracle adapter v1.1", "1,313.02 not covered", "DX governance controls the fee switch"].every((x) => t.includes(x)));
  await r.page.reload(); await r.page.waitForSelector("#cx15");
  ok("phone: the address keeps the comparison open after a reload", /view=cmp/.test(r.page.url()));
  await r.btn(/^← Back/).click();
  await r.btn("Audit directory").click();
  t = await r.text();
  ok("phone: the audit directory lists every audit with scope, date and coverage", ["AU-04", "AU-11", "AU-22", "AU-27", "AU-31", "Scope not recorded", "5 of 5 audits shown", "code match is not verified"].every((x) => t.includes(x)));
  await r.btn("LS-1").click();
  ok("phone: the protocol filter narrows the directory and announces the count", /2 of 5 audits shown/.test(await r.say()) && !/AU-11/.test(await r.text()));
  await r.btn("Open provenance: AU-27").click();
  await r.page.locator("summary", { hasText: "AU-27 provenance" }).click();
  t = await r.text();
  ok("phone: provenance opens and names what is not recorded", ["Reviewed commit", "Reviewed bytecode hash", "Not recorded", "[AUDIT SOURCE]"].every((x) => t.includes(x)));
  await r.btn(/^← Back to audit directory/).click();
  ok("phone: Back returns to the audit directory", (await r.focus()) === "ax15");
  await r.ctx.close();

  r = await open("P15Desk", "scenario=offline&tab=lend", D1440);
  await r.btn("Try again").click();
  ok("desk, offline: Try again says it is still offline and moves focus to it", /Still offline at 12:02:35 UTC/.test(await r.text()) && (await r.focus()) === "bn15");
  await r.btn("Audits unavailable").click();
  t = await r.text();
  ok("desk: an unavailable audit directory gives a reason, a retry and a way back", /The audit directory is unavailable/.test(t) && /Coverage is unknown, not absent/.test(t) && (await r.btn(/^Back to/).count()) === 1);
  await r.btn("Retry audit records").click();
  ok("desk: retrying audits brings the directory back", /5 of 5 shown/.test(await r.text()) && (await r.focus()) === "bn15");
  await r.btn(/^Liquid staking/).click();
  ok("desk: choosing a tab keeps focus on it and announces the protocol", /LS-1/.test(await r.say()) && (await r.page.evaluate(() => /^Liquid staking/.test(document.activeElement.innerText))));
  await r.ctx.close();

  r = await open("P15Contract", "", { id: "768", width: 768, height: 900 });
  await r.btn(/^sSTK-A token proxy/).click();
  ok("contract, one column: choosing a contract brings its detail into view with focus", (await r.focus()) === "cd15" && (await r.top("cd15")) >= (await r.page.evaluate(() => document.querySelector(".p713-bar").getBoundingClientRect().bottom)) && (await r.top("cd15")) < 300, [await r.focus(), await r.top("cd15")]);
  await r.page.locator("summary", { hasText: "EX-204 record for v2.1" }).click();
  ok("contract: a version record opens with address, hashes and source", ["Implementation address", "Deployed bytecode hash", "Synthetic record EX-204"].every(((x) => (y) => x.includes(y))(await r.text())));
  await r.btn(/^Price oracle adapter/).click();
  ok("contract: a record opened for one contract is not open on the next", (await r.page.locator("details[open]").count()) === 0);
  await r.btn("Oracles differ").click();
  await r.page.locator("summary", { hasText: "EX-202 record for v1.0" }).click();
  await r.btn("Unknown proxy").click();
  ok("contract: nor after a state button changes the contract", (await r.page.locator("details[open]").count()) === 0 && /^sSTK-A/.test(await r.page.locator("#cd15").innerText()));
  await r.ctx.close();

  for (const b of ["P15Phone", "P15Desk", "P15Contract"]) for (const [sc, name, times] of [["stale", "Check again for newer data", ["12:02:05", "12:02:35"]], ["offline", "Try again", ["12:02:35", "12:03:05"]]]) {
    r = await open(b, `scenario=${sc}`, b === "P15Phone" ? P390 : D1440);
    const seen = [];
    for (const at of times) { await r.btn(name).click(); t = await r.text(); seen.push(t.includes(`clock ${at} UTC`) && (await r.page.locator("#bn15").innerText()).includes(`at ${at} UTC`)); }
    ok(`${b}, ${sc}: the check can be repeated, and the clock agrees with it`, seen.every(Boolean), seen);
    await r.ctx.close();
  }

  r = await open("P15Phone", "tab=lend&view=aud", P390);
  await r.btn("Open provenance: AU-27").click();
  await r.page.reload(); await r.page.waitForSelector("#cd15");
  await r.btn(/^← Back to audit directory/).click();
  await r.btn(/^← Back to Aave V3 Core/).click();
  ok("phone: Back from a record and its directory returns to the protocol the reader came from", /^Aave V3 Core/.test(await r.page.locator("#pn15").innerText()));
  await r.btn("Open record EX-202").click();
  ok("phone: an implementation change opens its record", /^Price oracle adapter/.test(await r.page.locator("#cd15").innerText()));
  await r.pick("Loading");
  ok("phone: loading names the view that is open, with a way back", /^Price oracle adapter/.test(await r.page.locator("#ld15").innerText()) && /^Price oracle adapter/.test(await r.say()) && (await r.btn(/^← Back/).count()) === 1);
  await r.ctx.close();

  for (const b of ["P15Phone", "P15Desk", "P15Contract"]) {
    r = await open(b, "scenario=observed", b === "P15Phone" ? P390 : D1440);
    await r.page.locator("summary", { hasText: "EX-104 record" }).first().click();
    const shown = /12,500 × 0\.78 ÷ 8,000 = 1\.21875/.test(await r.text());
    await r.page.goto(r.page.url().replace("observed", "failed"));
    await r.page.waitForSelector("#dc-root > *");
    ok(`${b}: the P-01 record opens, and is absent after a failed read`, shown && !/EX-104 record/.test(await r.text()));
    await r.ctx.close();
  }

  r = await open("P15Phone", "scenario=failed&tab=lend", P390);
  await r.btn("Retry").click();
  await r.link("Hub").click();
  await r.page.waitForURL(/Main/);
  await r.page.goBack(); await r.page.waitForSelector("#sc15");
  ok("phone: after Retry, leaving and browser Back, the picker matches the state shown", (await r.on()) === "Observed" && !/Protocol read failed/.test(await r.text()), await r.on());
  await r.ctx.close();

  // ---------------------------------------------------- low review findings
  const seenIn = async (b, q, v, has, not) => { const x = await open(b, q, v), tx = await x.text(); await x.ctx.close(); return [...has.filter((y) => !tx.includes(y)).map((y) => "missing: " + y), ...(not || []).filter((y) => tx.includes(y)).map((y) => "still there: " + y)].map((y) => `${b}?${q} ${y}`); };
  const low = async (name, cases) => { const miss = (await Promise.all(cases.map((c) => seenIn(...c)))).flat(); ok(name, !miss.length, miss); };
  const both = (q, has, not) => [["P15Phone", q, P390, has, not], ["P15Desk", q, D1440, has, not]];
  await low("score card never says the evidence is unchanged when it was withheld or failed", ["failed", "stale", "oracle"].flatMap((x) => both(`scenario=${x}`, ["No protocol safety score"], ["evidence is unchanged", "evidence below is unchanged"])));
  await low("each incident names its contract, the version live then, and what is not recorded", [...both("tab=lend", ["Contract: price oracle adapter. Earlier implementation: v1.0", "Contract: none, only the interface", "v3.0.0 was live that month, an earlier implementation", "Block and time not recorded · source [INCIDENT SOURCE]"]), ...both("tab=dex", ["Contract: DX-1 pool v1"]), ...both("tab=lst", ["Contract: withdrawal queue, version not recorded", "was on v2.0 that month"])]);
  await low("a DEX withdrawal is a share of both tokens, and only converting to one has price impact", [...both("tab=dex", ["A pro rata share of both tokens", "no queue, no price impact", "[DEPTH BY SIZE]"], ["applies to large exits"]), ["P15Phone", "view=cmp", P390, ["Pro rata share of both tokens · no queue, no price impact"]]]);
  await low("LS-1 reads as outside coverage in the comparison and under its name", [...both("tab=lst", ["outside proposed coverage"]), ["P15Phone", "view=cmp", P390, ["Liquid staking · outside coverage"]], ["P15Desk", "", D1440, ["Liquid staking · outside coverage"]]]);
  const HIST = { pool: "History starts at block 21,000,000", conf: "The first version read is v3.0.2 at block 23,100,000", orc: "History starts at block 21,000,000", lst: "History starts at block 22,800,000", dex: "Deployed at block 19,700,000" };
  await low("every version history says where it starts, and unread configurator blocks are a row", Object.entries(HIST).flatMap(([c, h]) => [["P15Phone", P390], ["P15Contract", D1440]].map(([b, v]) => [b, `contract=${c}`, v, c === "conf" ? [h, "Not read", "21,000,000 – 23,099,999"] : [h]])));
  await low("P-03 is listed as outside GP-118, under a caption that covers all positions", [["P15Contract", "", D1440, ["All positions in Book North", "Outside GP-118 · not computed", "GP-118 changes the Ethereum pool"], ["positions using sSTK-A or this pool"]], ["P15Contract", "scenario=proxy", D1440, ["All positions in Book North"]], ["P15Phone", "contract=conf", P390, ["Outside GP-118 · not computed"]]]);
  for (const [b, has] of [["P15Desk", ["Keyboard order:", "Test record:", "Not on the phone:"]], ["P15Contract", ["Keyboard order:", "Test record:"]]]) {
    r = await open(b, "", D1440); // the notes come after the state table, where text() stops
    const nt = await r.page.locator("#dc-root").innerText();
    ok(`${b}: the notes give the keyboard order and the test record`, has.every((x) => nt.includes(x)));
    await r.ctx.close();
  }
  r = await open("P15Desk", "", D1440);
  const heads = await r.page.evaluate(() => [...document.querySelectorAll('#cmp15 ~ div th[scope="col"]')].slice(1).map((h) => getComputedStyle(h).color));
  ok("desk: the three compared protocols share one heading color", heads.length === 3 && new Set(heads).size === 1, heads);
  await r.ctx.close();
  for (const [b, q, name] of [["P15Phone", "", "Show full addresses"], ["P15Phone", "contract=lst", "Show full address"], ["P15Contract", "", "Show full address"]]) {
    r = await open(b, q, b === "P15Phone" ? P390 : D1440);
    const at = () => r.page.evaluate(() => { const x = [...document.querySelectorAll("#dc-root button")].find((y) => /^Show (full|short) address/.test(y.innerText)); return [x.innerText, x.getAttribute("aria-expanded"), x.hasAttribute("aria-pressed")]; });
    const before = await at(); await r.btn(name).click(); const after = await at();
    ok(`${b}?${q}: the address toggle uses aria-expanded, never aria-pressed`, before[1] === "false" && after[1] === "true" && /short/.test(after[0]) && !before[2] && !after[2], [before, after]);
    await r.ctx.close();
  }
  for (const b of ["P15Desk", "P15Contract"]) {
    const areas = () => r.page.evaluate(() => [...document.querySelectorAll("main, #dc-root *")].filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowX)).map((el) => ({ n: el.getAttribute("aria-label"), over: el.scrollWidth > el.clientWidth + 1, stop: el.getAttribute("tabindex") === "0" })));
    const okAll = (l) => l.length > 3 && l.every((x) => x.n && x.over === x.stop);
    r = await open(b, "", D1440);
    const wide = await areas();
    await r.page.setViewportSize({ width: 700, height: 900 });
    await r.page.waitForTimeout(100);
    const narrow = await areas(), rings = [];
    for (let i = 0; i < 80; i++) {
      await r.page.keyboard.press("Tab");
      const f = await r.page.evaluate(() => { const el = document.activeElement, c = getComputedStyle(el); return el.getAttribute("tabindex") === "0" ? { n: el.getAttribute("aria-label"), ring: c.outlineStyle === "solid" && parseFloat(c.outlineWidth) >= 2 } : null; });
      if (f) rings.push(f);
    }
    ok(`${b}: scroll areas are named, are stops only while they scroll, and show the 2px outline`, okAll(wide) && !wide[0].stop && okAll(narrow) && narrow.some((x) => x.stop) && rings.length > 0 && rings.every((x) => x.ring), { wide, narrow, rings });
    await r.ctx.close();
  }

  // The shared runtime and page styles: an area that scrolls only downwards stays a stop, and every scroll area shows its outline.
  for (const [file, w, want] of [["pass3/R13Desk", 1200, "Cohort table, scrolls"], ["pass1/System", 700, "main"], ["pass3/G22Desk", 700, "div"]]) {
    const x = await H.newPage(browser, base, { width: w, height: 900 });
    await x.page.goto(`${base}/prototype/713/${file}.html`, { waitUntil: "load" });
    await x.page.waitForSelector("#dc-root > *");
    let hit = null;
    for (let i = 0; i < 90 && !hit; i++) {
      await x.page.keyboard.press("Tab");
      hit = await x.page.evaluate((n) => { const el = document.activeElement, c = getComputedStyle(el); return el.localName === n || el.getAttribute("aria-label") === n ? { style: c.outlineStyle, width: parseFloat(c.outlineWidth) } : null; }, want);
    }
    ok(`${file} at ${w} px: Tab reaches its scroll area (${want}) with a 2px outline`, hit && hit.style === "solid" && hit.width >= 2, hit);
    await x.ctx.close();
  }

  // ------------------------------------------------------------ keyboard
  // The last item is the order the notes promise: these stops, first to last.
  for (const [b, q, v, order] of [["P15Phone", "contract=pool", P390, ["Desktop", "sc15", "Lending", "← Back", "Show full address", "Desktop page"]], ["P15Phone", "", P390, ["Desktop", "sc15", "Lending", "Compare protocols", "Open detail", "Contract detail and GP-118"]], ["P15Phone", "view=aud", P320, ["Desktop", "sc15", "Lending", "← Back", "All", "Open provenance"]],
    ["P15Contract", "scenario=stale", D1440, ["Back to protocol", "Observed", "Check again", "Pool proxy", "Show full address", "Export impact"]], ["P15Desk", "scenario=stale", D1440, ["Journey hub", "Observed", "Check again", "Lending", "What each dimension", "Open contract detail", "All", "EX-202"]]]) {
    r = await open(b, q, v);
    const stops = [];
    for (let i = 0; i < 60; i++) {
      await r.page.keyboard.press("Tab");
      const f = await r.page.evaluate(() => { const el = document.activeElement; if (!el || !document.getElementById("dc-root").contains(el)) return null; const c = getComputedStyle(el); return { n: el.id || el.innerText.slice(0, 30), o: c.outlineStyle !== "none" && parseFloat(c.outlineWidth) >= 2, hid: (() => { const f = document.querySelector("#ph15 > div:last-of-type"), x = el.getBoundingClientRect(); return !!f && !f.contains(el) && x.bottom > f.getBoundingClientRect().top + 1; })(), native: !/^(A|BUTTON|SELECT|SUMMARY)$/.test(el.tagName) }; });
      if (f && !f.native) stops.push(f);
    }
    ok(`${b}?${q}: ${stops.length} control stops, each with a 2px focus outline and clear of the sticky footer`, stops.length > 8 && stops.every((s) => s.o && !s.hid), stops.filter((s) => !s.o || s.hid));
    let from = -1; // each named stop must come after the one before it
    const miss = order.filter((n) => { const at = stops.findIndex((x, i) => i > from && x.n.startsWith(n)); if (at < 0) return true; from = at; return false; });
    ok(`${b}?${q}: Tab follows the order in the notes`, !miss.length, { miss, stops: stops.map((x) => x.n) });
    await r.ctx.close();
  }

  // ------------------------------------------ every board: pressed buttons keep their name
  // aria-pressed carries the state, so the accessible name (text outside aria-hidden) must not change with it.
  {
    const fs = require("node:fs"), path = require("node:path");
    const dir = path.join(__dirname, "..", "prototype", "713");
    const todo = fs.readdirSync(dir).filter((d) => /^pass\d$/.test(d)).flatMap((d) => fs.readdirSync(path.join(dir, d)).filter((f) => f.endsWith(".html")).map((f) => `${d}/${f}`));
    const total = todo.length, renamed = [], unnamed = []; let clicked = 0, named = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      const x = await H.newPage(browser, base, D1440);
      for (let f; (f = todo.shift());) {
        await x.page.goto(`${base}/prototype/713/${f}`, { waitUntil: "load" });
        await x.page.waitForSelector("#dc-root > *");
        // Wait for the event itself, not a fixed time: this listener was added last, so the page's own has run when it does.
        await x.page.evaluate(() => { window.__resized = new Promise((d) => window.addEventListener("resize", () => d(true), { once: true })); });
        await x.page.setViewportSize({ width: 390, height: 844 });
        await x.page.evaluate(() => window.__resized);
        const areas = await x.page.evaluate(() => [...document.querySelectorAll("#dc-root *")].filter((el) => { const c = getComputedStyle(el); return !/^(textarea|select|input|main)$/.test(el.localName) && ((/auto|scroll/.test(c.overflowX) && el.scrollWidth > el.clientWidth + 1) || (/auto|scroll/.test(c.overflowY) && el.scrollHeight > el.clientHeight + 1)); })
          .map((el) => (el.getAttribute("aria-label") || el.hasAttribute("aria-labelledby")) && (el.getAttribute("role") || /^(article|nav|section)$/.test(el.localName)) && el.getAttribute("tabindex") === "0"));
        named += areas.filter(Boolean).length; if (areas.some((v) => !v)) unnamed.push(f);
        await x.page.setViewportSize(D1440);
        const got = await x.page.evaluate(async () => {
          const all = () => [...document.querySelectorAll("#dc-root [aria-pressed]")], bad = [];
          const name = (el) => { const c = el.cloneNode(true); c.querySelectorAll('[aria-hidden="true"]').forEach((h) => h.remove()); return (el.getAttribute("aria-label") || c.textContent).replace(/\s+/g, " ").trim(); };
          let n = 0;
          for (let i = 0; i < all().length; i++) {
            const el = all()[i];
            if (el.disabled) continue;
            const was = name(el), state = el.getAttribute("aria-pressed");
            el.click(); n++;
            await new Promise((d) => setTimeout(d, 15));
            if (el.isConnected && el.getAttribute("aria-pressed") !== state && name(el) !== was) bad.push(`${was} → ${name(el)}`);
          }
          return { n, bad };
        });
        clicked += got.n; renamed.push(...got.bad.map((b) => `${f}: ${b}`));
      }
      await x.ctx.close();
    }));
    ok("every board: a button with aria-pressed keeps its name when it is pressed", total > 120 && clicked > 700 && !renamed.length, { total, clicked, renamed });
    ok("every board at 390 px: an area that scrolls is a tab stop with a role and a name", named > 90 && !unnamed.length, { named, unnamed });
  }

  await browser.close();
  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
