// What a reader can really see and press on a rendered page, for the browser
// suites: text contrast (WCAG 1.4.3), table cells that are on screen with the
// name of their column, and the size of a control on a touch screen.
"use strict";

// The selectors whose text is below `min` against the colour behind it, as
// "selector ratio text". Every translucent layer is composited, so a tint such
// as --ds-surface-2 counts as the colour the reader sees. A selector that
// matches nothing visible is reported too: an absent element proves nothing.
const lowContrast = (page, selectors, min = 4.5) => page.evaluate(([sels, least]) => {
  const parse = (c) => { const n = (c.match(/[\d.]+/g) || []).map(Number); return { rgb: n.slice(0, 3), a: n.length > 3 ? n[3] : 1 }; };
  const over = (top, under) => top.rgb.map((v, i) => v * top.a + under[i] * (1 - top.a));
  const lum = (rgb) => rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
    .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (el) => {
    const layers = [];
    for (let p = el; p; p = p.parentElement) { const c = parse(getComputedStyle(p).backgroundColor); layers.push(c); if (c.a === 1) break; }
    const bg = layers.reverse().reduce((under, c) => over(c, under), [255, 255, 255]);
    const [a, b] = [lum(over(parse(getComputedStyle(el).color), bg)), lum(bg)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  };
  return sels.flatMap((sel) => {
    const seen = [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length && e.textContent.trim());
    if (!seen.length) return [`${sel} matches nothing visible`];
    return seen.map((e) => [ratio(e), e]).filter(([r]) => r < least).map(([r, e]) => `${sel} ${r.toFixed(2)} "${e.textContent.trim().slice(0, 40)}"`);
  });
}, [selectors, min]);

// Problems in the tables matched by `selector`: a cell past the right edge of
// the screen, or, where the header row is hidden and rows are stacked, a value
// that does not print its column's name. `stacked` counts tables without a
// visible header row; `cells` is what was looked at.
const tableCells = (page, selector) => page.evaluate((sel) => {
  const W = document.documentElement.clientWidth, out = { tables: 0, stacked: 0, cells: 0, problems: [] };
  document.querySelectorAll(sel).forEach((t) => {
    if (!t.getClientRects().length) return;
    const heads = [...t.querySelectorAll("thead th")], stacked = !heads.some((h) => h.getClientRects().length);
    out.tables++; out.stacked += stacked ? 1 : 0;
    [...t.tBodies, t.tFoot].filter(Boolean).flatMap((b) => [...b.rows]).forEach((row) => [...row.cells].forEach((c, i) => {
      if (!c.getClientRects().length) { if (c.textContent.trim()) out.problems.push(`hidden: ${c.textContent.trim().slice(0, 40)}`); return; }
      out.cells++;
      const what = c.textContent.trim().slice(0, 40), r = c.getBoundingClientRect();
      if (r.right > W + 1 || c.scrollWidth > c.clientWidth + 1) out.problems.push(`off screen: ${what}`);
      if (!stacked || c.colSpan > 1) return;
      const said = getComputedStyle(c, "::before").content.replace(/^"|"$/g, "").trim();
      if (said !== heads[i].textContent.trim()) out.problems.push(`"${what}" is labelled "${said}", its column is "${heads[i].textContent.trim()}"`);
    }));
  });
  return out;
}, selector);

// A browser whose pages run on a touch screen, where (pointer: coarse) holds.
const touch = (browser) => ({ newContext: (o) => browser.newContext({ ...o, hasTouch: true, isMobile: true }) });

// The visible controls matched by `selector` that are less than `min` px high,
// as "name height". A box inside a label counts with it: both take the tap. A
// selector that matches nothing visible is reported too.
const smallTargets = (page, selector, min = 44) => page.evaluate(([sel, least]) => {
  const seen = [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  if (!seen.length) return [`${sel} matches nothing visible`];
  if (!matchMedia("(pointer: coarse)").matches) return ["not a touch screen"];
  return seen.map((e) => [((/^(checkbox|radio)$/.test(e.type) && e.closest("label")) || e).getBoundingClientRect().height, e])
    .filter(([h]) => h < least).map(([h, e]) => `${(e.textContent.trim() || e.name || e.id).slice(0, 40)} ${h.toFixed(1)}`);
}, [selector, min]);

// A browser that shows a research page as built with portfolios_page on or off,
// whatever this build has: that flag puts the address of the list of portfolios
// on the page. It is set before the page's own deferred scripts read it.
const withPortfolios = (browser, on) => ({ newContext: async (o) => {
  const ctx = await browser.newContext(o);
  await ctx.addInitScript((yes) => document.addEventListener("readystatechange", () => {
    const d = document.querySelector("[data-defi-view]").dataset;
    if (yes) d.portfolios = "/dashboard/portfolios/"; else delete d.portfolios;
  }, { once: true }), on);
  return ctx;
} });

module.exports = { lowContrast, tableCells, touch, smallTargets, withPortfolios };
