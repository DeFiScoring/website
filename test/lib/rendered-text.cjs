// What a reader can really see on a rendered page, for the browser suites:
// text contrast (WCAG 1.4.3).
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

module.exports = { lowContrast };
