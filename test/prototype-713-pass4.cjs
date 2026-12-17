#!/usr/bin/env node
// Browser sweep for the Session 06 pass-4 boards (#723 #726 #727 #729–#734 #737).
// NOT in npm test (needs Chromium). Run:  node test/prototype-713-pass4.cjs [--write]
// Renders every board in every declared state at 320, 390, 430, 768, 1440 and 720 (1440 at 200% zoom),
// clicks every enabled button, walks the Tab order, and checks the acceptance invariants listed in
// docs/design/issue-713/pass4/README.md. This is emulation in headless Chromium: it is not a test with
// people, physical devices or assistive technology.
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "docs/design/issue-713/pass4");
const OUT = path.join(ROOT, "prototype/713/pass4");
const canvas = JSON.parse(fs.readFileSync(path.join(SRC, "canvas.json"), "utf8"));
const boards = canvas.order.map((f) => {
  const name = f.replace(/\.dc\.html$/, "");
  const src = fs.readFileSync(path.join(SRC, f), "utf8");
  const props = JSON.parse(/data-props='([^']*)'/.exec(src)[1]);
  return { name, w: canvas.boards[f].w, scenarios: props.scenario.options };
});
const WIDTHS = [320, 390, 430, 768, 1440, 720];

// Acceptance invariants: [board, scenario or "*", description, fn(text, page) → true when it holds]
const INV = [
  ["A07Phone", "viewer", "viewer sees no other book or client (D1)", (t) => !/Book Harbor|Book Ridge|C-021|C-034/.test(t)],
  ["A07Desk", "viewer", "viewer sees no other book or client (D1)", (t) => !/Book Harbor|Book Ridge|C-021|C-034/.test(t)],
  ["A07Phone", "viewer", "viewer cannot issue or approve", (t) => /Not available to viewers/.test(t) && !/Review and approve/.test(t)],
  ["A07Phone", "denied", "denial reveals no book, client or author", (t) => !/Book North|Book Harbor|Book Ridge|C-0\d\d|A-2|rev-/.test(t.replace(/Prototype state[\s\S]*?Loading\n/, ""))],
  ["A07Desk", "denied", "denial reveals no book, client or author", (t) => !/Book North|Book Harbor|Book Ridge|C-0\d\d|A-2|rev-/.test(t.replace(/Prototype state[\s\S]*?Loading\n/, ""))],
  ["A07Phone", "expired", "expired consent hides positions and notes", (t) => /Prior context was removed/.test(t) && !/P-01 · Ethereum/.test(t)],
  ["A07Phone", "analyst", "same author cannot approve", (t) => /blocked · same author/.test(t)],
  ["A07Phone", "reviewer", "approval names book, client and revision", (t) => /R-North-Q4 · rev 3 · frozen/.test(t) && /Book North · client C-017/.test(t)],
  ["D10Phone", "*", "no credential-shaped string", (t) => !/dfs_(sbx|live)_[A-Za-z0-9]{8,}/.test(t) && !/Bearer [A-Za-z0-9]{12,}/.test(t)],
  ["D10Phone", "nullzero", "null shown as not computed, wrong 0 flagged", (t) => /Not computed · missing_oracle_price/.test(t) && /Null is not zero/.test(t)],
  ["D10Phone", "unsupported", "422 carries no value", (t) => /"value": null/.test(t)],
  ["D10Phone", "stale", "503 carries no value", (t) => /"value": null/.test(t) && !/"value": "1\.25"/.test(t)],
  ["D10Phone", "ok", "result shows status, block, scale, direction, method, refresh", (t) => /Finalized/.test(t) && /24,000,000/.test(t) && /higher is safer/i.test(t) && /hf-demo\.1/.test(t) && /Refreshed 12:00:18/.test(t)],
  ["D10Phone", "*", "legacy, sandbox and proposed v2 are distinguished", (t, sc) => sc === "loading" || (/Legacy/.test(t) && /Sandbox/.test(t) && /Proposed/.test(t))],
  ["M11Phone", "*", "every host is marked unverified", (t, sc) => sc === "loading" || (t.match(/[Uu]nverified/g) || []).length >= 3],
  ["M11Desk", "*", "compatibility table claims nothing", (t, sc) => sc === "loading" || (/Client compatibility · not claimed/.test(t) && !/\b(fully )?compatible with\b/i.test(t))],
  ["M11Phone", "*", "three cost sources kept separate", (t, sc) => sc === "loading" || (/Your DeFi Scoring plan/.test(t) && /DeFi Scoring hosted AI tokens/.test(t) && /or your model provider/.test(t))],
  ["M11Phone", "*", "zero-hosted-inference path offered", (t, sc) => sc === "loading" || /zero hosted inference/.test(t)],
  ["M11Phone", "setup", "public ratings only by default", (t) => /Scope: Public ratings only/.test(t)],
  ["M11Phone", "strict", "strict mode: nothing can be approved", async (t, sc, p) => (await p.$$eval("#dc-root button:not([disabled]):not([aria-pressed])", (bs) => bs.filter((b) => /Approve|Preview what leaves/.test(b.textContent)).length)) === 0],
  ["M11Phone", "revoked", "revocation explains no recall", (t) => /access_withdrawn/.test(t) && /cannot recall/.test(t)],
  ["M11Phone", "denied", "denied request discloses zero fields", (t) => /0 fields disclosed/.test(t)],
  ["M11Phone", "quota", "quota stop: no overage or fallback", (t) => /No overage, no automatic purchase, no fallback/.test(t)],
  ["M11Phone", "*", "activity log holds no private values", (t) => !/Client asked|private note:/i.test(t)],
  ["M11Desk", "granted", "−15% answer is deterministic with EX-104", (t) => /1\.25 → 1\.0625/.test(t) && /EX-104/.test(t) && /Illustrative/.test(t)],
  ["M11Desk", "prohibited", "no order or credit decision depicted", (t) => /cannot trade, move funds, approve loans or make credit decisions/.test(t)],
  ["V19Review", "sameauthor", "same author cannot approve", async (t, sc, p) => (await p.$$eval("#dc-root button:not([disabled]):not([aria-pressed])", (bs) => bs.filter((b) => /^Approve/.test(b.textContent)).length)) === 0],
  ["V19Review", "*", "verification outcomes are distinct", (t, sc) => !["intact", "nokey", "altered", "superseded", "incomplete"].includes(sc) || ({ intact: /Signature intact/, nokey: /signing key unavailable/, altered: /Altered/, superseded: /Valid but superseded/, incomplete: /Incomplete reproduction/ })[sc].test(t)],
  ["G22Life", "strict", "strict tenant: no enabled external delivery control", async (t, sc, p) => /cannot be enabled/.test(t) && (await p.$$eval("#dc-root button:not([disabled]):not([aria-pressed])", (bs) => bs.filter((b) => /Replay|Send test/.test(b.textContent)).length)) === 0],
  ["G22Life", "retracted", "light and dark embeds show retraction, method and evidence", (t) => (t.match(/Retracted · no current value/g) || []).length === 2 && (t.match(/hf-demo\.1/g) || []).length >= 2],
  ["G22Life", "*", "sandbox or production named on every view", (t) => /Sandbox|Production/.test(t)],
  ["R00States", "*", "no current value before data arrives", (t, sc) => sc === "retried" || /Not shown/.test(t)],
];

(async () => {
  const browser = await chromium.launch();
  const results = [], fails = [], warns = [];
  const keyboard = {};
  for (const b of boards) for (const sc of b.scenarios) for (const w of WIDTHS) {
    const page = await browser.newPage({ viewport: { width: w, height: 844 }, reducedMotion: "reduce" });
    const errs = [];
    page.on("pageerror", (e) => errs.push(e.message));
    page.on("console", (m) => m.type() === "error" && errs.push(m.text()));
    page.on("request", (r) => { if (!r.url().startsWith("file:") && !/fonts\.(googleapis|gstatic)\.com/.test(r.url())) errs.push("network: " + r.url()); });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ status: 200, contentType: "text/css", body: "" }));
    await page.goto("file://" + path.join(OUT, b.name + ".html") + "?scenario=" + sc);
    await page.waitForTimeout(60);
    const id = `pass4/${b.name}?scenario=${sc}@${w}`;
    const m = await page.evaluate(() => {
      const root = document.getElementById("dc-root");
      const ctrls = [...root.querySelectorAll("button, a[href], input, pre[tabindex]")];
      const name = (e) => (e.getAttribute("aria-label") || e.textContent || (e.labels && e.labels[0] && e.labels[0].textContent) || "").trim();
      const small = ctrls.filter((e) => { const r = e.getBoundingClientRect(); return e.matches("button, a[href], input") && r.width > 0 && (r.height < 44 || r.width < 44); }).map(name);
      const texts = [...root.querySelectorAll("*")].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) && parseFloat(getComputedStyle(e).fontSize) < 16 && e.getBoundingClientRect().width > 0).length;
      return { overflow: document.documentElement.scrollWidth - innerWidth, unnamed: ctrls.filter((e) => !name(e)).length, small, smallText: texts, text: root.innerText, controls: ctrls.length };
    });
    const r = { id, errors: errs, overflow: m.overflow, unnamed: m.unnamed, smallTargets: m.small.length, smallText: m.smallText, invariants: [] };
    if (w === 390) {
      for (const [ib, isc, desc, fn] of INV) {
        if (ib !== b.name || (isc !== "*" && isc !== sc)) continue;
        const ok = await fn(m.text, sc, page);
        r.invariants.push({ desc, ok });
        if (!ok) fails.push(`${id}: invariant failed: ${desc}`);
      }
      // Tab walk: every stop shows a visible focus indicator; record order for the default state.
      const order = [];
      let noRing = 0;
      for (let i = 0; i < Math.min(m.controls + 2, 60); i++) {
        await page.keyboard.press("Tab");
        const f = await page.evaluate(() => {
          const e = document.activeElement;
          if (!e || e === document.body) return null;
          const cs = getComputedStyle(e);
          return { n: (e.getAttribute("aria-label") || e.textContent || e.getAttribute("aria-labelledby") || e.tagName).trim().replace(/\s+/g, " ").slice(0, 60), ring: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2 };
        });
        if (!f) continue;
        order.push(f.n);
        if (!f.ring) noRing++;
      }
      r.tabStops = order.length;
      r.noFocusRing = noRing;
      if (noRing) fails.push(`${id}: ${noRing} tab stops without a visible focus ring`);
      if (sc === b.scenarios[0]) keyboard[b.name] = order;
      // Click every enabled button once (fresh page each time is too slow; click in order and re-query).
      const n = await page.$$eval("#dc-root button:not([disabled])", (bs) => bs.length);
      for (let i = 0; i < n; i++) {
        const bs = await page.$$("#dc-root button:not([disabled])");
        if (!bs[i]) break;
        await bs[i].click({ timeout: 2000 }).catch((e) => errs.push("click: " + e.message.split("\n")[0]));
        await page.waitForTimeout(10);
      }
      r.clicked = n;
      const after = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (after > 0) fails.push(`${id}: overflow ${after}px after clicking`);
    }
    if (errs.length) fails.push(`${id}: ${errs.join(" | ")}`);
    if (m.overflow > 0) fails.push(`${id}: horizontal overflow ${m.overflow}px`);
    if (m.unnamed) fails.push(`${id}: ${m.unnamed} unnamed controls`);
    if (m.small.length) warns.push(`${id}: ${m.small.length} targets under 44px: ${m.small.slice(0, 3).join(" / ")}`);
    if (m.smallText) warns.push(`${id}: ${m.smallText} text elements under 16px`);
    results.push(r);
    await page.close();
  }
  const browserVersion = browser.version();
  await browser.close();
  const inv = results.flatMap((r) => r.invariants);
  const summary = { note: "This is emulation in headless Chromium " + browserVersion + " (Playwright " + require("playwright/package.json").version + "). It is not a test with people, physical devices or assistive technology.", renders: results.length, failures: fails.length, warnings: warns.length, invariants: { checked: inv.length, passed: inv.filter((x) => x.ok).length }, widths: WIDTHS };
  console.log(JSON.stringify(summary, null, 1));
  fails.slice(0, 40).forEach((f) => console.log("FAIL  " + f));
  warns.slice(0, 15).forEach((f) => console.log("WARN  " + f));
  if (process.argv.includes("--write")) {
    const qa = path.join(SRC, "qa");
    fs.mkdirSync(qa, { recursive: true });
    fs.writeFileSync(path.join(qa, "sweep.json"), JSON.stringify({ summary, failures: fails, warnings: warns, keyboard, results: results.map(({ id, errors, overflow, unnamed, smallTargets, smallText, invariants, tabStops, noFocusRing, clicked }) => ({ id, errors: errors.length, overflow, unnamed, smallTargets, smallText, invariants, tabStops, noFocusRing, clicked })) }, null, 1) + "\n");
  }
  process.exit(fails.length ? 1 : 0);
})();
