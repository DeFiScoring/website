#!/usr/bin/env node
// Validation S5 (#805) study prototype: pass3/S805Study, matched books A and B.
// A tests.yml browser step (needs Chromium). It opens the built prototype page,
// so prototype/713/ must be current.
//
//   node scripts/build-prototype-713.mjs && node test/prototype-713-s805.cjs [--shots]
//
// Every ?scenario= of both books at 390, 320, 320 with a wide font, 1440 and
// 1440 at 200%: errors, overflow, names, 44 px targets. Then the study tasks by
// keyboard, the arithmetic of both books, focus after each step, and that the
// answer key is not in the participant view. Scripted headless emulation: no
// participant, device or assistive technology took part, and it is no study result.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
process.env.SITE_DIR = path.resolve(__dirname, "..");
const H = require("./browser-harness.cjs");
const { chromium } = require("playwright");

const SHOTS = process.argv.includes("--shots");
const SHOT_DIR = path.resolve(__dirname, "../docs/design/issue-713/qa/s16");
const SCENS = ["watchlist", "import", "decision", "share", "report", "handoff", "loading", "changed", "missing", "blocked", "offline", "expired", "denied"];
const VIEWS = [
  { id: "390", width: 390, height: 844 },
  { id: "320", width: 320, height: 568 },
  { id: "320 wide font", width: 320, height: 568, wideFont: true },
  { id: "1440", width: 1440, height: 900 },
  { id: "1440@200%", width: 720, height: 450, dsf: 2 },
];
// What each book must add up to, worked out by hand from the fixture.
const WANT = {
  A: { label: "Book Larch", other: "Book Rowan", client: "S-101", sum: "57,000", sep: "66,500", corr: "56,500", debt: "12,000", hf: "1.60 to 1.44", stale: "A-02", none: "A-03", lend: "A-01" },
  B: { label: "Book Rowan", other: "Book Larch", client: "S-202", sum: "63,300", sep: "71,100", corr: "62,800", debt: "14,500", hf: "1.80 to 1.62", stale: "B-05", none: "B-08", lend: "B-02" },
};

(async () => {
  const results = [];
  const ok = (n, c, d) => { results.push(!!c); console.log(`  ${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  " + JSON.stringify(d)}`); };
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  if (SHOTS) fs.mkdirSync(SHOT_DIR, { recursive: true });

  async function open(book, scenario, v = VIEWS[0]) {
    const r = await H.newPage(browser, base, { width: v.width, height: v.height, deviceScaleFactor: v.dsf || (SHOTS && v.id === "390" ? 2 : 1) });
    const consoleErrors = [], failed = [];
    r.page.on("requestfailed", (q) => failed.push(q.url()));
    r.page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    await r.page.goto(`${base}/prototype/713/pass3/S805Study.html?book=${book}&scenario=${scenario}`, { waitUntil: "load" });
    if (v.wideFont) await r.page.addStyleTag({ content: '#dc-root *{font-family:"DejaVu Sans Mono",monospace!important}' });
    await r.page.waitForSelector("#dc-root > *");
    // The harness blocks other origins; the Inter stylesheet's failed load is expected.
    const fontOnly = failed.every((u) => u.startsWith("https://fonts.googleapis.com/"));
    r.bad = () => r.errors.concat(fontOnly ? consoleErrors.filter((e) => !/^Failed to load resource/.test(e)) : consoleErrors.concat(failed));
    r.text = () => r.page.locator("#dc-root").innerText();
    r.btn = (name) => r.page.locator("#dc-root").getByRole("button", { name, exact: false }).first();
    r.focus = () => r.page.evaluate(() => (document.activeElement.innerText || "").trim().split("\n")[0]);
    r.kv = (k) => r.page.evaluate((key) => { const t = [...document.querySelectorAll("#dc-root dt")].find((x) => x.offsetParent && x.textContent === key); return t && t.nextElementSibling.textContent; }, k);
    // Keyboard only: focus the control, then press Enter.
    r.key = async (name) => { await r.btn(name).focus(); await r.page.keyboard.press("Enter"); };
    return r;
  }

  console.log("Sweep");
  const hints = [];
  for (const v of VIEWS) {
    const bad = [];
    for (const book of ["A", "B"]) for (const sc of SCENS) {
      const r = await open(book, sc, v);
      const m = await r.page.evaluate(() => {
        const root = document.getElementById("dc-root"), box = root.firstElementChild.getBoundingClientRect();
        const seen = [...root.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().width);
        const ctl = seen.filter((e) => e.matches("button,a[href],select,textarea,input"));
        return {
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          outside: seen.filter((e) => { const b = e.getBoundingClientRect(); return b.right > box.right + 1 || b.left < box.left - 1; }).length,
          unnamed: ctl.filter((e) => !(e.getAttribute("aria-label") || (e.labels && e.labels[0] && e.labels[0].innerText) || e.innerText || "").trim()).length,
          small: ctl.filter((e) => (e.type === "checkbox" ? e.labels[0] : e).getBoundingClientRect().height < 43.5).length,
          h2: seen.filter((e) => e.localName === "h2").length,
          label: /Research prototype · simulated data/.test(root.innerText),
        };
      });
      const e = r.bad();
      if (m.overflow > 0 || m.outside || m.unnamed || m.small || !m.h2 || !m.label || e.length) bad.push([book, sc, m, e]);
      if (v.id === "390" && /answer key|moderator|participant|critical error|false completeness|stale-as-current|correct answer/i.test(await r.page.locator("#dc-root").innerText())) hints.push([book, sc]);
      if (SHOTS && book === "A" && ((v.id === "390" && ["watchlist", "import", "share", "handoff", "blocked"].includes(sc)) || (["320", "1440"].includes(v.id) && ["watchlist", "handoff"].includes(sc)))) await r.page.screenshot({ path: path.join(SHOT_DIR, `S805Study-${sc}-${v.id}.png`) });
      await r.ctx.close();
    }
    ok(`${v.id}: both books, ${SCENS.length} states, no error, overflow, unnamed control or target under 44 px`, !bad.length, bad.slice(0, 4));
  }
  ok("the participant view holds no answer key or moderator wording", !hints.length, hints);

  for (const book of ["A", "B"]) {
    const w = WANT[book];
    console.log(`\nBook ${book} · tasks by keyboard`);
    let r = await open(book, "watchlist");
    let t = await r.text();
    ok("9 of 10 priced and unknown monetary coverage are shown together, with the hand-checked subtotal and debt", t.includes("9 of 10 positions priced") && t.includes("Monetary coverage unknown") && t.includes(`Priced subtotal USD ${w.sum}`) && t.includes(`Known debt USD ${w.debt}`), t.slice(0, 500));
    ok("no percentage or total that would suggest complete coverage", !/\d\s?% (?:priced|covered|complete)|total value|portfolio total/i.test(t));
    ok("the other book is never named", !t.includes(w.other));
    await r.key("Incomplete data 4");
    ok("the filter announces its count and lists four positions", /4 of 10 listed positions shown/.test(await r.text()) && (await r.page.locator(".s5-pos").count()) === 4);
    await r.key(w.stale);
    ok("opening a position moves focus to its heading", (await r.focus()).startsWith(w.stale), await r.focus());
    const obs = await r.kv("Observed"), col = await r.kv("Collected");
    ok("stale position: observed and collected are separate, and hours apart", /^0[78]:\d\d/.test(obs) && /^11:5/.test(col), { obs, col });
    await r.key("Back to the watchlist");
    ok("back returns focus to the same row, with the filter kept", (await r.focus()).startsWith(w.stale) && (await r.page.locator(".s5-pos").count()) === 4, await r.focus());
    await r.key(w.none);
    ok("unpriced position: unknown, never zero", /^Unknown/.test(await r.kv("Value")) && !/USD 0/.test(await r.kv("Value")));
    await r.key("Back to the watchlist");
    await r.key("All 10");
    await r.key(w.lend);
    ok("changed position gives both health factors", (await r.kv("Change since 14 Dec")).includes(w.hf));
    await r.key("Back to the watchlist");
    t = await r.text();
    ok("an observed zero debt and an unread debt read differently", /Health factor does not apply/.test(t) && /Health factor not computed/.test(t));

    await r.key("4 Report");
    await r.key("Save report");
    ok("a report cannot be saved before a decision", /Record a decision first/.test(await r.text()));
    await r.key("2 Import check");
    ok("import step takes focus", (await r.focus()) === "Import check");
    await r.key("Separate holding");
    ok("separate holding: 10 of 11 priced", /10 of 11 positions priced/.test(await r.text()));
    await r.key("1 Watchlist");
    ok("separate holding raises the subtotal", (await r.text()).includes(`Priced subtotal USD ${w.sep}`));
    await r.key("2 Import check");
    await r.key("Undo");
    await r.key("Same holding as");
    await r.key("1 Watchlist");
    ok("same holding is not counted twice", (await r.text()).includes(`Priced subtotal USD ${w.sum}`) && (await r.text()).includes("9 of 10 positions priced"));
    await r.key("3 Decision");
    await r.key("Save decision");
    ok("an empty decision is refused and names all three fields", /Add a decision, a reason, a next review date/.test(await r.text()));
    await r.page.selectOption("#s5-disp", "Ask the client for information");
    await r.page.locator("#s5-why").fill("Need a price source.");
    await r.page.selectOption("#s5-next", "22 Dec 2026");
    await r.key("Save decision");
    ok("a saved decision moves on to the report step", (await r.focus()) === "Report and sharing", await r.focus());
    ok("private by default: nothing leaves, client and addresses hidden", /Nothing leaves/.test(await r.kv("Recipient")) && /^Hidden/.test(await r.kv("Client label")) && (await r.kv("Wallet addresses")) === "Hidden");
    await r.page.selectOption("#s5-copy", "team");
    await r.page.selectOption("#s5-to", "outside");
    ok("the preview names the outside recipient", /outside the team/.test(await r.kv("Recipient")));
    await r.key("Save report");
    ok("outside recipient: blocked, nothing sent", (await r.focus()) === "Sharing was blocked" && /Nothing was sent/.test(await r.text()));
    await r.key("Choose another recipient");
    ok("recovery returns to the preview with the decision kept", (await r.focus()) === "Report and sharing" && /same team/.test(await r.kv("Recipient")));
    await r.key("Save report");
    t = await r.text();
    ok("saved report keeps the entered decision, reason, date and restriction", ["Ask the client for information", "Need a price source.", "22 Dec 2026", "licensed for internal use and is omitted"].every((x) => t.includes(x)));
    ok("exceptions-only: 7 positions included, the other 3 listed as omitted", (await r.page.locator("#dc-root .s5-panel > strong").count()) === 7 && ((/Positions: (.*)/.exec(t) || [])[1] || "").split(", ").length === 3);
    ok("the hidden client label is not in the report", !(await r.kv("Client")).includes(w.client));
    await r.ctx.close();

    r = await open(book, "handoff");
    const before = await r.text();
    ok("handoff gives all six items to reconstruct", (await r.kv("Book")) === w.label && before.includes(w.hf) && before.includes("EV-" + w.lend) && /Value unknown/.test(before) && !!(await r.kv("Decision")) && (await r.kv("Next review")) === "22 Dec 2026");
    ok("handoff opens on the original and says a correction exists", /^Original snapshot/.test(await r.kv("Version")) && (await r.kv("Correction")).includes(w.stale));
    await r.key("Correction, 14:20");
    ok("the correction changes the subtotal and still states the original value", (await r.kv("Priced subtotal")).includes("USD " + w.corr) && /original value USD [\d,]+ stays/.test(await r.text()), await r.kv("Priced subtotal"));
    await r.key("Original, 12:00");
    ok("going back shows the original unchanged", (await r.text()) === before);
    ok("the reviewer has no field to edit", (await r.page.locator("#dc-root").locator("input,select,textarea").count()) === 0);
    await r.ctx.close();
  }

  console.log("\nRecovery and layouts");
  for (const [sc, go, land] of [["changed", "Keep the 12:00 snapshot", "Decision"], ["changed", "Discard the draft", "Watchlist"], ["missing", "Try again", "A-01"], ["offline", "Try again", "Report saved"], ["offline", "Return to the decision", "Decision"], ["loading", "Continue", "Watchlist"], ["expired", "Ask for a new link", "This review link has expired"], ["denied", "Ask the sender", "You do not have access"]]) {
    const r = await open("A", sc);
    await r.key(go);
    ok(`${sc} → ${go}`, (await r.focus()).startsWith(land), await r.focus());
    await r.ctx.close();
  }
  for (const sc of ["expired", "denied"]) {
    const r = await open("B", sc);
    ok(`${sc}: no book, client, position or value shown`, !/Rowan|S-202|B-\d\d|USD/.test(await r.text()), await r.text());
    await r.ctx.close();
  }
  {
    const r = await open("A", "share");
    await r.page.selectOption("#s5-lay", "lending");
    await r.key("Save report");
    ok("lending stress: 3 positions, 7 listed as omitted", (await r.page.locator("#dc-root .s5-panel > strong").count()) === 3 && ((/Positions: (A-.*)/.exec((await r.text()).split("Omitted sections")[1]) || [])[1] || "").split(", ").length === 7);
    await r.ctx.close();
    const d = await open("A", "watchlist", VIEWS[3]);
    ok("1440: list and detail side by side", await d.page.evaluate(() => { const a = document.querySelector(".s5-two").children; return a[0].getBoundingClientRect().right <= a[1].getBoundingClientRect().left && a[1].getBoundingClientRect().height > 0; }));
    await d.ctx.close();
  }

  await browser.close();
  server.close();
  const passed = results.filter(Boolean).length;
  console.log(`\nsuite-result ${JSON.stringify({ suite: "prototype-713-s805", passed, failed: results.length - passed, total: results.length })}`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
