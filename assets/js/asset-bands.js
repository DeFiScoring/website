/* Asset-risk band lookup — browser mirror of worker/lib/asset-bands.js (#178).
 *
 * The Worker and the browser are separate bundles, so this table is a copy.
 * test/asset-bands.mjs loads both and asserts they agree on the table and on
 * the band of every integer of the severity scale. Change one, change both.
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

  globalThis.DefiAssetBands = {
    LABELS: LABELS,
    REFERENCE: REFERENCE,
    ABSENT_LABEL: ABSENT_LABEL,
    bandFor: bandFor,
    labelFor: labelFor,
  };
})();
