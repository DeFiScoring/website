// worker/lib/health-text.js
// A health factor read as a number, written for people (#850). Rounded to `dp`
// places, but a figure below 1, or below a rule's own `limit`, never shows as
// that limit: 0.997 is "0.99". The loan can already be liquidated.
// Exact decimals use divBelowOne() in decimal.js and assets/js/pro/canon.js.
export function healthText(hf, dp = 2, limit = 1) {
  const text = hf.toFixed(dp), p = 10 ** dp;
  return [1, limit].some((l) => hf < l && Number(text) >= l) ? (Math.floor(hf * p) / p).toFixed(dp) : text;
}
