/* DeFiScoring — the RWA 300–850 grade and tier table, browser half (#523).
 *
 * One table for the letter grade, the tier word and the tier index of the
 * browser RWA heuristic (registered as rwa-asset-heuristic@browser-2026 in
 * worker/lib/model-registry.js LEGACY_MODELS, retired, outside the gate).
 * Before #523 ten modules each typed their own copy of these cut-offs; they
 * now all call this file, so a cut-off can only change here, and
 * test/browser-scorers.mjs compares TIER_FLOORS with the registry's
 * tier_floors and every integer 300–850 with the table below.
 *
 * Colours stay with each module (each dossier page has its own accent for
 * the second tier); a module passes its four colours to colorOf() and the
 * tier index picks one. No module holds a cut-off.
 *
 * The tier words are the risk_severity labels in another letter case on a
 * higher-is-safer number. Relabelling them is a risk-research decision
 * recorded on #523; this file changes no output.
 *
 * Assigns to globalThis (not window) so Node tests can load it with
 * vm.runInNewContext and read the same object. Load it before any module
 * that grades: rwa-asset-score.js, rwa-report-snapshot.js and the RWA
 * dossier modules all look it up when they grade, not when they load.
 */
(function () {
  "use strict";

  var MIN = 300;
  var MAX = 850;

  // Highest floor first. The last row's floor is the scale minimum.
  var GRADES = [
    { grade: "A+", floor: 800 },
    { grade: "A",  floor: 750 },
    { grade: "A-", floor: 700 },
    { grade: "B",  floor: 650 },
    { grade: "B-", floor: 600 },
    { grade: "C",  floor: 550 },
    { grade: "C-", floor: 500 },
    { grade: "D",  floor: MIN },
  ];
  var TIERS = [
    { label: "Low Risk",      floor: 750 },
    { label: "Moderate Risk", floor: 650 },
    { label: "Elevated Risk", floor: 550 },
    { label: "High Risk",     floor: MIN },
  ];

  function rowFor(rows, score) {
    for (var i = 0; i < rows.length; i++) {
      if (score >= rows[i].floor) return i;
    }
    return rows.length - 1;
  }

  /** 0 (Low Risk) … 3 (High Risk). Below the scale minimum is the last tier. */
  function tierIndex(score) { return rowFor(TIERS, score); }
  function gradeOf(score) { return GRADES[rowFor(GRADES, score)].grade; }
  function tierOf(score) { return TIERS[tierIndex(score)].label; }
  /** palette: four colours, Low Risk first. */
  function colorOf(score, palette) { return palette[tierIndex(score)]; }

  var api = {
    MIN: MIN,
    MAX: MAX,
    GRADES: GRADES,
    TIERS: TIERS,
    // The registry parameter: the floors that separate the four tiers.
    TIER_FLOORS: TIERS.slice(0, -1).map(function (t) { return t.floor; }),
    GRADE_FLOORS: GRADES.slice(0, -1).map(function (g) { return g.floor; }),
    tierIndex: tierIndex,
    gradeOf: gradeOf,
    tierOf: tierOf,
    colorOf: colorOf,
  };
  Object.freeze(GRADES); GRADES.forEach(Object.freeze);
  Object.freeze(TIERS); TIERS.forEach(Object.freeze);
  globalThis.DefiRwaGrades = Object.freeze(api);
})();
