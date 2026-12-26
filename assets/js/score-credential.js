/* DeFiScoring — the shared pieces of the score credential.
 *
 * The gauge and the coverage meter appear on two pages that load different
 * scripts (/dashboard/ and /dashboard/score/), and they are genuinely the SAME
 * drawing: same 240° arc, same band ring, same ticks, same readout. That is
 * worth sharing — unlike the four gauges score-bands.js deliberately left
 * alone, which differ on rotation, radius, paint and fill mechanism and only
 * looked alike.
 *
 * Assigns to globalThis (not window) so Node can load it, which is what lets
 * test/facts.mjs check the geometry rather than trusting a screenshot. Every
 * function returns a markup string, except drawIncomplete, which also keeps the
 * focus when its button is replaced.
 */
(function () {
  "use strict";

  var B = (typeof globalThis !== "undefined" ? globalThis : this).DefiBands;

  // 240° of arc opening at the bottom, so the low end and the high end are
  // both visible and the number sits in the gap.
  var CX = 110, CY = 110, R = 90, SW = 14;
  var START = 150, SWEEP = 240;
  var RING = 2 * Math.PI * R;
  var ARC = RING * (SWEEP / 360);

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  function polar(v, radius) {
    var a = (START + SWEEP * B.fraction(v)) * Math.PI / 180;
    return { x: CX + radius * Math.cos(a), y: CY + radius * Math.sin(a) };
  }

  // Each band gets a slice of the ring proportional to its width in points, so
  // the ring is a legend as well as a track — you can see how wide "Excellent"
  // is without reading a number.
  function bandRing(dimmed) {
    var out = "", cum = 0;
    // A <circle>'s dash pattern starts at 3 o'clock and runs clockwise, while
    // the arc starts at START. Without this head start the ring sits 150° away
    // from the ticks labelling it — plausible-looking and meaningless.
    var origin = RING * (START / 360);
    var ordered = B.BANDS.slice().reverse();
    for (var i = 0; i < ordered.length; i++) {
      var b = ordered[i];
      var span = ((b.ceil - b.floor + 1) / (B.MAX - B.MIN)) * ARC;
      var len = Math.max(0, span - 2);
      out += '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="none"' +
        ' stroke="' + (dimmed ? "rgba(255,255,255,0.09)" : b.color) + '"' +
        ' stroke-opacity="' + (dimmed ? 1 : 0.3) + '" stroke-width="' + SW + '"' +
        ' stroke-dasharray="' + len.toFixed(2) + " " + (RING - len).toFixed(2) + '"' +
        ' stroke-dashoffset="' + (-(origin + cum)).toFixed(2) + '"></circle>';
      cum += span;
    }
    return out;
  }

  function tickMarks() {
    var marks = [B.MIN]
      .concat(B.BANDS.slice().reverse().map(function (b) { return b.floor; }).slice(1))
      .concat([B.MAX]);
    return marks.map(function (v) {
      var a = polar(v, R - SW / 2 - 4), b2 = polar(v, R + SW / 2 + 3), lab = polar(v, R + SW / 2 + 13);
      return '<line x1="' + a.x.toFixed(1) + '" y1="' + a.y.toFixed(1) +
        '" x2="' + b2.x.toFixed(1) + '" y2="' + b2.y.toFixed(1) +
        '" stroke="rgba(255,255,255,0.22)" stroke-width="1"></line>' +
        '<text x="' + lab.x.toFixed(1) + '" y="' + lab.y.toFixed(1) +
        '" text-anchor="middle" dominant-baseline="middle" class="defi-cred__tick">' + v + '</text>';
    }).join("");
  }

  /** The gauge: band ring, value arc, ticks, and the number in the middle. */
  function gaugeHtml(score) {
    var scored = score != null;
    var meta = scored ? B.forScore(score) : B.UNKNOWN;
    var frac = scored ? B.fraction(score) : 0;
    var start = polar(B.MIN, R), end = polar(scored ? score : B.MIN, R);
    var value = scored && frac > 0
      ? '<path d="M ' + start.x.toFixed(1) + " " + start.y.toFixed(1) +
        " A " + R + " " + R + " 0 " + (SWEEP * frac > 180 ? 1 : 0) + " 1 " +
        end.x.toFixed(1) + " " + end.y.toFixed(1) + '" fill="none" stroke="' + meta.color +
        '" stroke-width="' + SW + '" stroke-linecap="round"></path>'
      : "";
    // The box holds the tick labels too: the top one is above the ring, and
    // nothing is drawn below the ends of the arc.
    return '<svg viewBox="0 -10 220 184" width="240" height="201" role="img" aria-label="' +
        esc(scored ? "Score " + score + " out of 850, " + meta.label : "Not scored") + '">' +
        bandRing(!scored) + value + tickMarks() +
      '</svg>' +
      '<div class="defi-cred__readout">' +
        '<div class="defi-cred__score"' + (scored ? "" : ' style="color:' + B.UNKNOWN.color + '"') + '>' +
          (scored ? score : "—") + '</div>' +
        '<div class="defi-cred__scale">' + (scored ? "out of 850" : "not scored") + '</div>' +
      '</div>';
  }

  /**
   * Coverage as a weighted meter: one segment per pillar, sized by its weight,
   * filled only when the pillar rests on live data. "72% live data" never told
   * anyone WHICH part of their score was not a reading, or why; this does.
   */
  // No pillars means no answer (a refusal or an outage), not "0 of 0 read" or
  // "0 / 100" (#1043, #138): both blocks stay empty and the headline says why.
  function coverageHtml(factors, coverage, scored) {
    if (!factors.length) return "";
    var by = { observed: [], inactive: [], estimated: [], absent: [] };
    var segs = factors.map(function (f) {
      var src = B.sourceFor(f.real, f.value != null, f.failed);
      by[src.key].push(f);
      return '<span class="defi-cov__seg' + (src.key === "observed" ? " is-live" : src.key === "inactive" ? " is-inactive" : "") +
        '" style="flex:' + (f.weight || 1) + ' 0 0" title="' +
        esc((f.short || f.name) + " · " + src.label) + '"></span>';
    }).join("");
    var pct = typeof coverage === "number" ? Math.round(coverage * 100) : null;
    var read = by.observed.length + by.inactive.length, bits = [];
    if (scored) {
      bits.push(by.observed.length + " of " + factors.length + " pillars on live data");
      if (by.inactive.length) bits.push("no activity found in " + B.nameList(by.inactive));
      if (by.estimated.length) bits.push(B.nameList(by.estimated) + " could not be read and " + (by.estimated.length > 1 ? "are" : "is") + " estimated");
      if (bits.length === 1) bits.push("no estimates");
    } else {
      bits.push(read + " of " + factors.length + " pillars read");
      if (by.estimated.length) bits.push(B.nameList(by.estimated) + " could not be read");
      // With a read missing, nobody knows whether there is anything to measure.
      if (read === factors.length) bits.push("no activity to measure yet");
    }
    var legend = bits.join(" · ");
    return '<div class="defi-cov__head">' +
        '<span class="defi-cov__pct" style="color:' +
          (!scored ? B.UNKNOWN.color : pct >= 80 ? "#2bd4a4" : pct >= 60 ? "#00f5ff" : "#facc15") + '">' +
          (pct == null ? "—" : pct + "%") + '</span>' +
        '<span class="defi-cov__cap">live data</span>' +
      '</div>' +
      '<div class="defi-cov__bar">' + segs + '</div>' +
      '<div class="defi-cov__legend">' + esc(legend) + '</div>';
  }

  /**
   * What each pillar actually contributed, in points: weight × value / 100.
   *
   * This is the number that has never been on the dashboard. The home page's
   * chart plotted the WEIGHTS — a constant 35/25/15/10/15 identical for every
   * wallet — so it told a reader nothing about their own score. These five
   * contributions sum to the weighted pillar score, which is the first row of
   * the ledger on /dashboard/score/ and the number that maps onto 300–850.
   */
  function contribution(f) {
    if (!f || f.value == null) return 0;
    return (f.weight || 0) * f.value / 100;
  }

  // Why there is no number, in one line. "Nothing found" is about the wallet and
  // "did not answer" about our sources; a reason this does not know claims neither.
  function unscoredHeadline(data) {
    if (data.reason === "rate_limited") return "Too many requests for now, so there is no score to show. This is not a zero.";
    if (data.reason === "data_unavailable") return "Score unavailable \u2014 our sources did not answer. This is not a zero.";
    if (data.reason !== "no_onchain_history") return "No score yet for this wallet. This is not a zero.";
    return "No score yet \u2014 no on-chain activity was found " +
      ((data.factors || []).some(function (f) { return f.failed; }) ? "in the sources that answered." : "for this wallet.");
  }

  /** A pillar's state when it is not a reading, then the engine's own sentence. */
  function foundHtml(cls, src, detail, scored) {
    var note = scored === false ? src.found : src.note;
    if (!note && !detail) return "";
    return '<div class="' + cls + '">' +
      (note ? '<span class="defi-pillar-note">' + esc(note) + '</span> ' : "") + esc(detail || "") + '</div>';
  }

  /**
   * One line beside the number, on every page that shows it: what a score was
   * made without, or why there is none. An answer without pillars is a refusal
   * or an outage of our own, which the headline explains.
   */
  function incompleteHtml(data) {
    if (!(data.factors || []).length) return "";
    var scored = data.scored !== false && data.score != null, missing = data.missing || "";
    var text = !scored ? data.explanation || "" : missing ? missing + " could not be read in full, so the real score can differ." : "";
    var again = scored ? !!missing : !!missing || data.reason !== "no_onchain_history";
    if (!text && !again) return "";
    return '<span>' + (scored ? '<b><span aria-hidden="true">\u25d0</span> Incomplete.</b> ' : "") +
        esc(text.charAt(0).toUpperCase() + text.slice(1)) + '</span>' +
      (again ? ' <button type="button" class="defi-btn defi-btn--ghost" data-score-again>Try again</button>' : "");
  }

  function drawIncomplete(data) {
    var host = document.getElementById("score-incomplete");
    if (!host) return;
    var here = host.contains(document.activeElement);
    host.innerHTML = incompleteHtml(data);
    var again = host.querySelector("[data-score-again]");
    if (again) again.onclick = function () {
      if (again.getAttribute("aria-disabled")) return;
      again.setAttribute("aria-disabled", "true");
      again.textContent = "Trying again\u2026";
      document.dispatchEvent(new CustomEvent("defi:scan", { detail: { wallet: window.DefiState.wallet } }));
    };
    var next = here && (again || document.getElementById("score-headline"));
    if (!next) return;
    if (!again) next.setAttribute("tabindex", "-1");
    next.focus();
  }

  /** The notes under the score, without the ones that the line above already says. */
  function notesOf(data, noAdjustments) {
    return String(data.notice || "").split(" \u2022 ").filter(function (n) {
      return n && !(data.scored !== false && data.missing && /^(Could not be read|Partly read):/.test(n)) &&
        !((data.factors || []).length && n === data.explanation) && !(noAdjustments && /^Adjustments:/.test(n));
    });
  }

  // `data`: the score these pillars belong to, when there is one.
  function contributionHtml(factors, data) {
    if (!factors.length) return "";
    data = data || {};
    var scored = data.scored !== false; // without a score a pillar has no points either
    var max = factors.reduce(function (m, f) { return Math.max(m, f.weight || 0); }, 1);
    // The engine's own total when it sent one, because the pillars are rounded here.
    var total = typeof data.raw_h_s === "number" ? data.raw_h_s : factors.reduce(function (s, f) { return s + contribution(f); }, 0);
    var rows = factors.map(function (f) {
      var src = B.sourceFor(f.real, f.value != null, f.failed);
      var pts = contribution(f);
      // The track is as wide as the pillar's weight allows, so a full 10%
      // governance bar cannot look like a bigger contribution than a
      // half-filled 35% loan-reliability one.
      return '<div class="defi-contrib' + (src.key === "observed" ? "" : " is-" + src.key) + '"' +
        ' data-factor-name="'   + esc(f.name) + '"' +
        ' data-factor-value="'  + (f.value == null || !scored ? "" : esc(f.value)) + '"' +
        ' data-factor-scored="' + scored + '"' +
        ' data-factor-weight="' + esc(f.weight) + '"' +
        ' data-factor-detail="' + esc(f.detail || "") + '"' +
        ' data-factor-real="'   + (f.real ? "true" : "false") + '"' +
        ' data-factor-failed="' + (f.failed === false ? "false" : "true") + '"' +
        ' data-factor-as-of="'  + esc(data.updated_at || "") + '"' +
        ' data-factor-model="'  + esc(data.model || "") + '"' +
        ' role="button" tabindex="0" title="Click for breakdown">' +
        '<div class="defi-contrib__row">' +
          '<span class="defi-contrib__name">' +
            '<span class="defi-contrib__src" style="color:' + src.color + '" title="' + esc(src.label) + '">' + src.glyph + '</span> ' +
            esc((f.name || "").split(" (")[0]) +
            '<span class="defi-contrib__weight">' + esc(f.weight) + '%</span>' +
          '</span>' +
          '<span class="defi-contrib__pts">' + (scored ? '<b>' + (Math.round(pts * 100) / 100) + '</b> / ' + esc(f.weight || 0) + ' pts' : esc(B.UNKNOWN.label)) + '</span>' +
        '</div>' +
        (scored ? '<div class="defi-contrib__track" style="width:' + ((f.weight || 0) / max * 100).toFixed(1) + '%">' +
          '<div class="defi-contrib__fill" style="width:' + (f.value == null ? 0 : f.value) + '%"></div>' +
        '</div>' : "") +
        foundHtml("defi-contrib__why", src, f.detail, scored) +
      '</div>';
    }).join("");
    return !scored ? rows : rows +
      '<div class="defi-contrib__total">' +
        '<span>Weighted pillar score</span>' +
        '<span><b>' + (Math.round(total * 100) / 100) + '</b> / 100</span>' +
      '</div>';
  }

  // From the points above to the score, in one line, with the way to every step.
  // Nothing without a score. A sum that does not end at the score is not shown.
  function stepsHtml(data) {
    if (!data || data.scored === false || data.score == null || typeof data.raw_h_s !== "number") return "";
    var changes = (data.adjustments || []).map(function (a) { return a.delta; });
    var base = Math.round(B.MIN + data.raw_h_s / 100 * (B.MAX - B.MIN)), text = "";
    if (changes.every(function (d) { return typeof d === "number"; })) {
      var sum = function (sign) { return changes.reduce(function (s, d) { return d * sign > 0 ? s + d * sign : s; }, 0); };
      var up = sum(1), down = sum(-1), total = base + up - down;
      var parts = [up ? "+" + up + " in bonuses" : "", down ? "\u2212" + down + " in penalties" : ""].filter(Boolean).join(" and ");
      var limit = total > B.MAX ? ", and the scale ends at " + B.MAX : total < B.MIN ? ", and the scale starts at " + B.MIN : "";
      if (Math.max(B.MIN, Math.min(B.MAX, total)) === data.score) {
        text = Math.round(data.raw_h_s * 100) / 100 + " / 100 maps to " + base + " on the " + B.MIN + "\u2013" + B.MAX + " scale" +
          (parts ? "; " + parts + " = " + total : "") + limit + ". ";
      }
    }
    return '<p class="defi-contrib__steps">' + esc(text) + '<a href="/dashboard/score/">See every step on My Score</a></p>';
  }

  var g = typeof globalThis !== "undefined" ? globalThis : this;
  g.DefiCredential = {
    CX: CX, CY: CY, R: R, SW: SW, START: START, SWEEP: SWEEP,
    polar: polar, gaugeHtml: gaugeHtml, coverageHtml: coverageHtml,
    contribution: contribution, contributionHtml: contributionHtml, stepsHtml: stepsHtml, foundHtml: foundHtml,
    unscoredHeadline: unscoredHeadline, incompleteHtml: incompleteHtml, drawIncomplete: drawIncomplete, notesOf: notesOf,
  };
})();
