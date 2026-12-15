/* Asset-risk band lookup — browser mirror of worker/lib/asset-bands.js (#178).
 *
 * The Worker and the browser are separate bundles, so this table is a copy.
 * test/asset-bands.mjs loads both and asserts they agree on the table, on the
 * band and label of every integer of the severity scale (for the reference
 * table and for every valid parameter table it generates), and on hysteresis.
 * Change one, change both.
 *
 * Severity is an ordinal index, higher = more risk. Bands are descriptions,
 * not probabilities. The reference table is provisional and not in effect for
 * any published rating (effective_from: null); per-class cut-offs come from
 * the model version's parameter document.
 */
(function () {
  "use strict";
  var LABELS = {
    low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk",
    high: "High risk", severe: "Severe risk",
  };
  var REFERENCE = {
    scale: { min: 0, max: 100 },
    effective_from: null,
    bands: [
      { key: "severe", floor: 80 },
      { key: "high", floor: 60 },
      { key: "elevated", floor: 40 },
      { key: "moderate", floor: 20 },
      { key: "low", floor: 0 },
    ],
  };
  var ABSENT_LABEL = "Not scored";
  // Abstention contract version this mirror was written against (#178).
  var CONTRACT_VERSION = "1";

  function bandFor(severity, table) {
    table = table || REFERENCE;
    if (typeof severity !== "number" || !isFinite(severity)) return null;
    if (severity < table.scale.min || severity > table.scale.max) return null;
    for (var i = 0; i < table.bands.length; i++) {
      if (severity >= table.bands[i].floor) return table.bands[i].key;
    }
    return null;
  }

  function labelFor(severity, table) {
    var k = bandFor(severity, table);
    return k ? LABELS[k] : ABSENT_LABEL;
  }

  function ranges(table) {
    table = table || REFERENCE;
    return table.bands.map(function (b, i) {
      return { key: b.key, floor: b.floor, ceil: i === 0 ? table.scale.max : table.bands[i - 1].floor - 1 };
    });
  }

  // Same rule as the Worker: leave the previous band only h points past the boundary crossed.
  function bandWithHysteresis(severity, prevKey, h, table) {
    table = table || REFERENCE;
    var raw = bandFor(severity, table);
    if (raw == null || !prevKey || !h || raw === prevKey) return raw;
    var prev = null, r = ranges(table);
    for (var i = 0; i < r.length; i++) if (r[i].key === prevKey) prev = r[i];
    if (!prev) return raw;
    if (severity > prev.ceil && severity - prev.ceil < h + 1) return prevKey;
    if (severity < prev.floor && prev.floor - severity < h + 1) return prevKey;
    return raw;
  }

  globalThis.DefiAssetBands = {
    CONTRACT_VERSION: CONTRACT_VERSION,
    bandWithHysteresis: bandWithHysteresis,
    LABELS: LABELS,
    REFERENCE: REFERENCE,
    ABSENT_LABEL: ABSENT_LABEL,
    bandFor: bandFor,
    labelFor: labelFor,
  };
})();
