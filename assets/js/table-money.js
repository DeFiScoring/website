/*
 * assets/js/table-money.js — computed money amounts for the shared table (#535).
 * Load after data-table.js, on pages that show amounts the server computed.
 * Adds the quantity "money" to DefiTable.fmt: to the cent, on the decimal
 * string (no float rounding), always two decimals, with a true minus. `unit`
 * is the currency, written after the figure unless it is USD.
 */
(function (root) {
  "use strict";
  var T = root.DefiTable;

  // Round half away from zero to dp places. A value that rounds to zero has no
  // sign. null when it is not a decimal.
  function round(v, dp) {
    var s = typeof v === "number" && /e/.test(String(v)) ? v.toFixed(20) : String(v);
    if (typeof v === "boolean" || !/^-?\d+(\.\d+)?$/.test(s)) return null;
    var neg = s.charAt(0) === "-", p = (neg ? s.slice(1) : s).split(".");
    var digits = p[0] + ((p[1] || "") + new Array(dp + 2).join("0")).slice(0, dp + 1);
    var n = BigInt(digits.slice(0, -1)) + (Number(digits.slice(-1)) >= 5 ? BigInt(1) : BigInt(0));
    var t = n.toString();
    while (t.length < dp + 1) t = "0" + t;
    return (neg && n !== BigInt(0) ? "−" : "") + T.group(t.slice(0, t.length - dp) + (dp ? "." + t.slice(-dp) : ""));
  }

  T.round = round;
  T.quantities.money = function (v, unit) {
    var s = round(v, 2);
    if (s == null || (unit && unit !== "USD")) return s && s + " " + unit;
    return s.charAt(0) === "−" ? "−$" + s.slice(1) : "$" + s;
  };
})(typeof window !== "undefined" ? window : globalThis);
