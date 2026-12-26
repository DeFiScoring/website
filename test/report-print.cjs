// The report in Chromium, on A4 and Letter (#778) and in the on-screen preview at phone, split-view and wider sizes
// (#777): no ordinary word or figure is broken across lines, and no table is wider than its page. Synthetic reports only.
// node test/report-print.cjs
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  → " + JSON.stringify(d).slice(0, 900)}`); };

// Runs in the page. Lines a word covers are counted from its own boxes.
function measure(width) {
  const out = { broken: [], wide: [], tables: 0, words: 0 };
  for (const t of document.querySelectorAll("table")) { out.tables++; if (t.getBoundingClientRect().right > width + 1) out.wide.push(t.caption?.textContent); if (t.caption && t.caption.getBoundingClientRect().width < t.getBoundingClientRect().width * 0.9) out.wide.push(`squeezed title: ${t.caption.textContent}`); }
  for (const cell of document.querySelectorAll("th, td:not(.id)")) {
    if (cell.closest("thead") && getComputedStyle(cell.closest("thead")).position === "absolute") continue; // names shown on the cards instead
    const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode());) for (const m of n.data.matchAll(/[^\s_-]+/g)) {
      if (m[0].length > 18 && !/^[\d.]+$/.test(m[0])) continue; // a long name may break; a short word or a figure may not
      const r = document.createRange(); r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
      out.words++; if (new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size > 1) out.broken.push(m[0]);
    }
  }
  return out;
}

(async () => {
  const load = (p) => import(path.join(__dirname, "..", p));
  const { allCases, loadFixture, wideFixture } = await load("scripts/validation/pro-report-matrix.mjs");
  const { toPrintHTML } = await load("assets/js/pro/export.js");
  const { reportFixture } = await load("test/fixtures/pro-acceptance/report.mjs");
  const { buildRevision } = await load("assets/js/pro/revision.js");
  const { defaultLayout, previewModel } = await load("assets/js/pro/composer.js");
  const FX = JSON.parse(require("node:fs").readFileSync(path.join(__dirname, "fixtures/pro-acceptance/two-wallet.json"), "utf8"));
  const rev = buildRevision(reportFixture(FX).input).revision;
  const wallets = previewModel(rev, defaultLayout(rev.sections), { audience: "owner" });
  const long = structuredClone(wallets);
  Object.assign(long.positions[0], { id: "position-" + "7".repeat(60), asset: "LONGASSETNAME".repeat(6) });
  Object.assign(long.flows.economic[0].gave, { asset: "LONGASSETNAME".repeat(6), amount: "123456789012345678901.123456789" });
  const wideRev = buildRevision(wideFixture()).revision, wideBook = previewModel(wideRev, defaultLayout(wideRev.sections), { audience: "owner" });
  const models = [...allCases(loadFixture()).filter((c) => c.ok).map((c) => [c.key, c.model]), ["two wallets", wallets], ["very long names", long], ["long symbols and figures", wideBook]];
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    // A wide font too: the report uses the reader's own, and a table that just fits in a narrow one runs off the page in another.
    const sizes = [["A4", 210], ["Letter", 215.9], [320], [390], [420], [701], [900]];
    for (const [paper, mm, font] of [...sizes, ["A4", 210, "DejaVu Sans"], ["Letter", 215.9, "DejaVu Sans"], [701, , "DejaVu Sans"]]) {
      const print = mm > 0, width = print ? Math.floor((mm - 28) / 25.4 * 96) : paper, page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.emulateMedia({ media: print ? "print" : "screen" });
      const broken = [], wide = []; let words = 0;
      for (const [name, model] of models) {
        await page.setContent(toPrintHTML(print ? { ...model, paper } : model).replaceAll("system-ui", font ? `"${font}"` : "system-ui"));
        const m = await page.evaluate(measure, width); words += m.words;
        if (m.broken.length) broken.push([name, m.broken]);
        if (m.wide.length) wide.push([name, m.wide]);
      }
      const at = (print ? paper : `screen ${paper}px`) + (font ? `, ${font}` : "");
      check(`${at}: no heading, label or figure is broken inside a word (${models.length} reports)`, words > 1000 && broken.length === 0, broken);
      check(`${at}: no table is wider than the page and no title is squeezed, very long names included`, wide.length === 0, wide);
      await page.close();
    }
    const page = await browser.newPage();
    await page.setContent('<style>td{width:9px;overflow-wrap:anywhere}</style><table><tr><td>holding</td></tr></table>');
    check("the measure does notice a broken word", (await page.evaluate(measure, 900)).broken.includes("holding"), null);
  } finally { await browser.close(); }
  console.log(`\nreport-print: ${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
