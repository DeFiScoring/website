// #744 permissions-step prototype in Chromium (prototype/744/permissions-step.html).
// Synthetic data only; the page is opened from disk and must fetch nothing.
//
//   node scripts/build-prototype-744.mjs && node test/field-permissions-ui.cjs
//
// Browser: CHROMIUM_PATH if set, else /opt/pw-browsers/chromium when present,
// else Playwright's own download (what CI uses).
// Not covered here, and labelled not run in docs/data-contracts/field-permissions.md:
// a real screen reader, and the Pro report composer itself (not on main).
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const FILE = path.join(__dirname, "..", "prototype", "744", "permissions-step.html");
const URL = pathToFileURL(FILE).href;
// Raw values that no recipient view may show (from the fixtures): the
// display-only quote, the internal-only depth, the unauthorized spread and the full total.
const FORBIDDEN = ["987654.32", "987,654.32", "987,654", "5551212.08", "5,551,212.08", "3141.59", "3,141.59", "1,399,999.99", "1399999.99"];
let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "  PASS " : "  FAIL "} ${name}${ok ? "" : "  → " + JSON.stringify(detail)}`); };
function launchOptions() {
  if (process.env.CHROMIUM_PATH) return { executablePath: process.env.CHROMIUM_PATH };
  return fs.existsSync("/opt/pw-browsers/chromium") ? { executablePath: "/opt/pw-browsers/chromium" } : {};
}

(async () => {
  if (!fs.existsSync(FILE)) { console.error("run node scripts/build-prototype-744.mjs first"); process.exit(1); }
  const browser = await chromium.launch(launchOptions());
  const offsite = [];
  async function open(width, height) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.on("request", (r) => { if (!r.url().startsWith("file:")) offsite.push(r.url()); });
    await page.goto(URL);
    return page;
  }
  const recipientText = (page) => page.evaluate(() => {
    const pane = document.getElementById("pane-recipient");
    const aria = [...pane.querySelectorAll("[aria-label]")].map((e) => e.getAttribute("aria-label")).join(" ");
    return pane.textContent + " " + aria;
  });
  const leaks = (t) => FORBIDDEN.filter((v) => t.includes(v));

  // ── 390 × 844: the working path, by keyboard only ──
  {
    const page = await open(390, 844);
    check("390: noindex and the research banner", (await page.getAttribute('meta[name="robots"]', "content")) === "noindex, nofollow" && (await page.textContent(".bar")).includes("Research prototype"));
    check("390: the internal preview shows the display-only value to the subscriber's own preview", (await page.textContent("#pane-internal")).includes("987,654.32"));
    // Keyboard: Tab to the "Preview as" group, arrow to "Authorized recipient".
    await page.focus('input[name="view"][value="internal"]');
    await page.keyboard.press("ArrowRight");
    check("390: the recipient preview opens from the keyboard", await page.isVisible("#pane-recipient") && !(await page.isVisible("#pane-internal")));
    const t = await recipientText(page);
    check("390: the recipient view, its labels and its print text reveal no restricted value", leaks(t).length === 0, leaks(t));
    check("390: the omission reason is shown in text", t.includes("Withheld: no authorization on record"));
    check("390: the derivative is shown with its attribution", t.includes("≈ 988,000.00") && t.includes("Data: Synthetic Venue B"));
    check("390: the affected subtotal states its revised coverage", t.includes("revised coverage 1 of 2; excludes venue_quote"));
    const focusOutline = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
    check("390: the focused control has a visible outline", focusOutline !== "none", focusOutline);
    // Same decision in CSV and in the mobile summary.
    await page.focus('input[name="format"][value="pdf_shared"]');
    await page.keyboard.press("ArrowRight");
    const csv = await recipientText(page);
    check("390: CSV carries the same decision, attribution and no restricted value", csv.includes('"Venue quote (USD)","≈ 988,000.00 (Data: Synthetic Venue B)"') && leaks(csv).length === 0, leaks(csv));
    await page.keyboard.press("ArrowRight");
    const sum = await recipientText(page);
    check("390: the mobile summary counts shown and withheld fields, with no restricted value", sum.includes("3 of 5 fields shown; 2 withheld with a reason.") && leaks(sum).length === 0, sum.slice(0, 120));
    // Generate, then a revocation during render, then retry.
    await page.focus("#generate");
    await page.keyboard.press("Enter");
    check("390: generate (Enter) announces a ready download", (await page.textContent("#status")).startsWith("Download ready (simulated)") && await page.isVisible("#download-link"));
    await page.focus("#sim-expire");
    await page.keyboard.press("Space");
    await page.focus("#generate");
    await page.keyboard.press("Enter");
    const st = await page.textContent("#status");
    check("390: revoked during render: blocked, names the field, no file and no download link", st.includes("Download blocked") && st.includes("venue_quote") && st.includes("No file was created") && (await page.$("#download-link")) === null, st);
    check("390: the status region is announced (role=status, aria-live=polite)", (await page.getAttribute("#status", "role")) === "status" && (await page.getAttribute("#status", "aria-live")) === "polite");
    await page.focus("#retry");
    await page.keyboard.press("Enter");
    const kept = await page.evaluate(() => ({ view: document.querySelector('input[name="view"]:checked').value, fmt: document.querySelector('input[name="format"]:checked').value, focus: document.activeElement.id }));
    check("390: retry after review keeps the form and returns focus to Generate", kept.view === "recipient" && kept.fmt === "summary" && kept.focus === "generate", kept);
    check("390: a path back to edit sections exists", (await page.getAttribute("#back-edit", "href")) === "#sections");
    // Advisor report specimen: same checks on its recipient copy.
    await page.click('input[name="specimen"][value="advisor_report"]');
    await page.click('input[name="format"][value="pdf_shared"]');
    const adv = await recipientText(page);
    check("390: advisor report, recipient copy: no restricted value; median aggregate shown", leaks(adv).length === 0 && adv.includes("975,310.55"), leaks(adv));
    await page.close();
  }

  // ── 320 × 568: reflow without horizontal scrolling ──
  {
    const page = await open(320, 568);
    await page.click('input[name="view"][value="recipient"]');
    await page.click('input[name="format"][value="csv"]');
    const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    check("320: no horizontal overflow with the CSV text open", ov.sw <= ov.cw + 1, ov);
    const small = await page.evaluate(() => [...document.querySelectorAll("button,input[type=radio],input[type=checkbox],a.btn")].filter((e) => { const r = (e.closest("label") || e).getBoundingClientRect(); return r.height < 44 && r.height > 0; }).length);
    check("320: every control's target is at least 44px tall", small === 0, small);
    await page.close();
  }

  // ── 1440 × 900: side-by-side comparison ──
  {
    const page = await open(1440, 900);
    await page.click('input[name="view"][value="compare"]');
    const a = await page.locator("#pane-internal").boundingBox(), b = await page.locator("#pane-recipient").boundingBox();
    check("1440: internal and recipient panes sit side by side", a && b && Math.abs(a.y - b.y) < 2 && b.x > a.x + a.width - 1, { a, b });
    const t = await recipientText(page);
    check("1440: the recipient pane still reveals no restricted value beside the internal one", leaks(t).length === 0, leaks(t));
    await page.close();
  }

  check("the page fetched nothing outside the file", offsite.length === 0, offsite);
  await browser.close();
  console.log(`\nfield-permissions-ui: ${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
