// Checks shared by the browser suites of the staff review pages (#232, #235).
"use strict";
const focused = (page) => page.evaluate(() => document.activeElement.id);
const heard = (page, re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById("queue-live").textContent), re.source, { timeout: 3000 }).then(() => true, () => false);
const key = async (page, sel, k = "Enter") => { await page.focus(sel); await page.keyboard.press(k); };

// WCAG contrast of every visible text node against the nearest opaque background.
const lowContrast = (page) => page.evaluate(() => {
  const rgb = (c) => { const m = c.match(/[\d.]+/g).map(Number); return { v: m.slice(0, 3), a: m[3] ?? 1 }; };
  const lum = (v) => { const [r, g, b] = v.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const bad = [], walk = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
  for (let n; (n = walk.nextNode());) {
    const p = n.parentElement;
    if (!n.textContent.trim() || !p.getClientRects().length || p.disabled) continue;
    let b = p; while (b && rgb(getComputedStyle(b).backgroundColor).a < 1) b = b.parentElement;
    const f = lum(rgb(getComputedStyle(p).color).v), g = lum(b ? rgb(getComputedStyle(b).backgroundColor).v : [10, 10, 10]);
    const ratio = (Math.max(f, g) + 0.05) / (Math.min(f, g) + 0.05);
    if (ratio < 4.5) bad.push([n.textContent.trim().slice(0, 30), ratio.toFixed(2)]);
  }
  return bad;
});
const smallTargets = (page) => page.evaluate(() => [...document.querySelectorAll("main button, main select, main input, main textarea")].filter((b) => { const r = b.getBoundingClientRect(); return r.width < 44 || r.height < 44; }).map((b) => b.id || b.name || b.textContent));
const unnamed = (page) => page.evaluate(() => [...document.querySelectorAll("main button, main select, main input, main textarea")].filter((b) => !(b.getAttribute("aria-label") || b.labels?.length || b.textContent.trim())).length);

module.exports = { focused, heard, key, lowContrast, smallTargets, unnamed };
