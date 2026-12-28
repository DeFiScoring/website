/* DeFiScoring — /dashboard/score/
 *
 * The score page as a credential: not just a number, but where the number came
 * from and what would move it.
 *
 * The thing that changed here is the LEDGER. worker/lib/score.js computes
 *
 *     base  = round(300 + Hs/100 * 550)      // Hs is the weighted pillar score
 *     total = base + Σ adjustment deltas
 *     score = clamp(total, 300, 850)
 *
 * and every one of those terms has been on the client object since the API was
 * wired up — `raw_h_s`, `adjustments[]`, `score`. mapWalletScore's comment says
 * it kept them structured precisely so this could be drawn. Until now the only
 * place any of it surfaced was flattened into a sentence, which meant the −150
 * liquidation penalty was something the score had rather than something the
 * page could show.
 *
 * The clamp is a real row, not a footnote. Reachable `base` is [395, 840] and
 * the deltas span −200..+80, so the pre-clamp total reaches [195, 920] — and
 * the ceiling is the easy end: any wallet at Hs ≥ 94.55 with both bonuses tops
 * out at 850. Without the row, someone at 850 who loses the multichain bonus
 * sees no change while the ledger claims they should have dropped 30.
 */
(function () {
  "use strict";

  var B = window.DefiBands;

  function el(id) { return document.getElementById(id); }

  function setNotice(id, text) {
    var node = el(id);
    if (!node) return;
    if (!text) { node.style.display = "none"; node.textContent = ""; return; }
    node.style.display = ""; node.textContent = text;
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  var C = window.DefiCredential;

  /* ---------------- gauge + coverage (shared with /dashboard/) ------------ */

  function drawGauge(score) {
    var host = el("score-circle");
    if (!host) return B.UNKNOWN;
    var scored = score != null;
    var meta = scored ? B.forScore(score) : B.UNKNOWN;
    host.innerHTML = C.gaugeHtml(scored ? score : null);

    var pill = el("score-band-pill");
    if (pill) {
      pill.className = "defi-cred__band " + (scored ? B.className(score) : "");
      pill.style.color = scored ? "" : B.UNKNOWN.color;
      pill.textContent = meta.glyph + " " + meta.label + (scored ? " · " + B.rangeFor(meta.key) : "");
    }
    return meta;
  }

  function drawCoverage(factors, coverage, scored) {
    var host = el("score-coverage");
    if (host) host.innerHTML = C.coverageHtml(factors, coverage, scored);
  }

  /* ---------------- pillar cards ---------------- */

  function drawFactors(factors, data) {
    // #220: the breakdown modal cites the score's date and model too.
    var asOf = data && data.updated_at != null && !isNaN(new Date(data.updated_at).getTime()) ? String(data.updated_at) : "";
    var model = (data && data.model) || "";
    var wrap = el("score-factors");
    if (!wrap) return;
    var scored = !data || (data.scored !== false && data.score != null); // without a score no pillar has a value
    // Every row keeps the four data-factor-* attributes score-breakdown.js
    // delegates on, plus data-factor-real and data-factor-failed so the modal
    // can tell an observed pillar, one the wallet has no activity in and one
    // that could not be read apart. The attributes are always emitted — an
    // absent one becomes NaN through Number() and renders "NaN / 100".
    wrap.innerHTML = factors.map(function (f) {
      var src = B.sourceFor(f.real, f.value != null, f.failed);
      var tier = B.pillarTier(f.value);
      var improve = scored && window.DefiScoreBreakdown
        ? window.DefiScoreBreakdown.improveFor(f.name, f.real, f.value != null, f.failed, f.bound)
        : "";
      var fill = f.value == null ? 0 : Math.max(0, Math.min(100, Number(f.value) || 0));
      return '<div class="defi-factor' + (src.key === "observed" ? "" : " is-" + src.key) + '"' +
        ' role="button" tabindex="0"' +
        ' data-factor-name="'   + esc(f.name) + '"' +
        ' data-factor-value="'  + (f.value == null || !scored ? "" : esc(f.value)) + '"' +
        ' data-factor-scored="' + scored + '"' +
        ' data-factor-weight="' + esc(f.weight) + '"' +
        ' data-factor-detail="' + esc(f.detail || "") + '"' +
        ' data-factor-real="'   + (f.real ? "true" : "false") + '"' +
        ' data-factor-failed="' + (f.failed === false ? "false" : "true") + '"' +
        ' data-factor-bound="'  + esc(f.bound || "") + '"' +
        ' data-factor-as-of="'  + esc(asOf) + '"' +
        ' data-factor-model="'  + esc(model) + '"' +
        ' title="Click for breakdown">' +
          '<div class="defi-factor__row">' +
            '<span class="defi-factor__name">' +
              '<span class="defi-factor__src" style="color:' + src.color + '" title="' + esc(src.label) + '">' +
                src.glyph + '</span> ' + esc(f.name) +
            '</span>' +
            '<span class="defi-factor__num">' +
              (scored ? '<b style="color:' + tier.color + '">' + (f.value == null ? "—" : esc(f.value)) + '</b>' +
              '<span class="defi-factor__of"> / 100</span>' : '<span class="defi-factor__of">' + esc(B.UNKNOWN.label) + '</span>') +
              '<span class="defi-factor__weight">' + esc(f.weight) + '% weight</span>' +
            '</span>' +
          '</div>' +
          (scored ? '<div class="defi-factor__bar"><div class="defi-factor__fill" style="width:' + fill + '%"></div></div>' : "") +
          C.foundHtml("defi-factor__detail", src, f.detail, scored) +
          (improve ? '<div class="defi-factor__improve"><span>What moves it</span> ' + esc(improve) + '</div>' : "") +
        '</div>';
    }).join("");
  }

  /* ---------------- the ledger ---------------- */

  function ledgerRow(cls, label, detail, amount) {
    return '<div class="defi-ledger__row ' + cls + '">' +
      '<div class="defi-ledger__label">' + esc(label) +
        (detail ? '<span class="defi-ledger__detail">' + esc(detail) + '</span>' : "") +
      '</div>' +
      '<div class="defi-ledger__amt">' + esc(amount) + '</div>' +
    '</div>';
  }

  // The engine's own names, not the payload's. `aave_safe_lender` and
  // `liquidation_risk` are NOT Aave-specific — lowestHealthFactor is the
  // minimum across Aave V3, Spark, Compound V3 and Morpho Blue — so labelling
  // the row "Aave" would attribute the adjustment to a protocol the wallet may
  // never have touched.
  var ADJ_LABEL = {
    aave_safe_lender:  "Safe lender",
    multichain_user:   "Active across chains",
    liquidation_risk:  "Liquidation risk",
    over_concentrated: "Over-concentrated",
  };
  var ADJ_NOTE = {
    // Disclosed rather than hidden: the same signal already lifts the
    // portfolio-health pillar by 10, so this is not an independent +30.
    multichain_user: "Chain spread also counts inside portfolio health",
  };

  // Returns true when the ledger actually rendered, so refresh() can drop the
  // prose restatement of the same adjustments from the notice line.
  function drawLedger(data) {
    var card = el("score-ledger-card");
    var host = el("score-ledger");
    var note = el("score-ledger-note");
    if (!card || !host) return false;

    var adjustments = data.adjustments || [];
    if (!data.scored || data.score == null || typeof data.raw_h_s !== "number") {
      card.style.display = "none";
      return false;
    }
    card.style.display = "";

    var base = Math.round(300 + (data.raw_h_s / 100) * 550);
    // A legacy payload carries adjustments as bare strings, normalised to a
    // null delta. Nothing can be summed then, so the rows are listed without
    // the running arithmetic rather than quietly totalling a subset.
    var summable = adjustments.every(function (a) { return typeof a.delta === "number"; });

    var rows = ledgerRow("is-base", "Weighted pillar score",
      data.raw_h_s.toFixed(2) + " / 100 mapped onto 300–850", String(base));

    adjustments.forEach(function (a) {
      var amount = typeof a.delta === "number" ? (a.delta > 0 ? "+" : "−") + Math.abs(a.delta) : "—";
      rows += ledgerRow(typeof a.delta === "number" && a.delta < 0 ? "is-down" : "is-up",
        ADJ_LABEL[a.name] || a.name,
        [a.reason, ADJ_NOTE[a.name]].filter(Boolean).join(" · "),
        amount);
    });

    if (summable) {
      var total = adjustments.reduce(function (s, a) { return s + a.delta; }, base);
      // The clamp is a term in the arithmetic, so it gets a row whenever it
      // moves the number. Silently absorbing it makes the column not add up.
      if (total !== data.score) {
        var d = data.score - total;
        rows += ledgerRow("is-clamp",
          d < 0 ? "Capped at " + B.MAX : "Floor applied at " + B.MIN,
          d < 0 ? "The scale ends at " + B.MAX : "The scale starts at " + B.MIN,
          (d > 0 ? "+" : "−") + Math.abs(d));
      }
      rows += ledgerRow("is-total", "Final score", B.forScore(data.score).label, String(data.score));
    }

    host.innerHTML = rows;
    if (note) {
      note.textContent = summable
        ? "Every row above is applied by the scoring engine in this order. Bonuses and penalties are absolute point values, not percentages."
        : "This score came from the legacy endpoint, which reports its adjustments as text without point values — so they are listed but not totalled.";
    }
    return true;
  }

  /* ---------------- trend ---------------- */

  // Its own fetch: getScore() hard-codes history: [], and the history endpoint
  // is the only thing that carries the model version per point.
  //
  // Drawn even when today's scan produced no score. A wallet can come back
  // unscored because a source was unreachable, not because it has no past —
  // and the scores it already earned remain facts. Hiding them would discard
  // information we hold; the credential above already says "Not scored" without
  // ambiguity. When there genuinely is no history the card stays hidden.
  async function drawTrend(wallet) {
    var card = el("score-trend-card");
    var host = el("score-trend");
    var note = el("score-trend-note");
    if (!card || !host) return;
    card.style.display = "none";
    try {
      var base = (window.DefiAPI && window.DefiAPI.apiBase) || "";
      var res = await fetch(base + "/api/health-score/" + encodeURIComponent(wallet) + "/history?days=365",
        { credentials: "include" });
      if (!res.ok) return;
      var j = await res.json();
      if (movedOn(wallet)) return;
      var history = (j && j.history) || [];
      if (history.length < 2) return;

      var vals = history.map(function (h) { return h.score; }).filter(function (v) { return typeof v === "number"; });
      if (vals.length < 2) return;
      var lo = Math.min.apply(null, vals) - 20, hi = Math.max.apply(null, vals) + 20;
      var W = 100, H = 40;
      var x = function (i) { return (i / (history.length - 1)) * W; };
      var y = function (v) { return H - ((v - lo) / (hi - lo)) * H; };
      // A snapshot with no score ends the line; it is never plotted as 0.
      var runs = [[]];
      history.forEach(function (h, i) {
        if (typeof h.score === "number") runs[runs.length - 1].push(x(i).toFixed(2) + "," + y(h.score).toFixed(2));
        else if (runs[runs.length - 1].length) runs.push([]);
      });
      var line = runs.filter(function (r) { return r.length; }).map(function (r) {
        // One lone point still shows: a zero-length line with a round cap.
        return '<polyline points="' + (r.length === 1 ? r[0] + " " + r[0] : r.join(" ")) + '" fill="none" stroke="var(--tok-chart-line)" stroke-width="1"' +
          ' stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></polyline>';
      }).join("");

      // Only a change BETWEEN two known versions is a change. null → "2026.08"
      // is a row written before versioning, not a model that moved.
      var marks = [];
      for (var i = 1; i < history.length; i++) {
        if (history[i - 1].model && history[i].model && history[i - 1].model !== history[i].model) {
          marks.push({ x: x(i), label: history[i].model });
        }
      }

      var guides = B.BANDS.map(function (b) {
        if (b.floor <= lo || b.floor >= hi) return "";
        return '<line x1="0" y1="' + y(b.floor).toFixed(2) + '" x2="100" y2="' + y(b.floor).toFixed(2) +
          '" stroke="' + b.color + '" stroke-opacity="0.22" stroke-width="0.4" stroke-dasharray="2 2"></line>';
      }).join("");

      // Text and table equivalent (#137), built from the same snapshots. attach()
      // writes the summary into the host, so it runs before the drawing.
      if (window.DefiChartTable) {
        var day = function (h) { var d = new Date(h.computed_at); return h.computed_at && !isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null; };
        var last = history[history.length - 1], gaps = history.length - vals.length;
        window.DefiChartTable.attach(host, {
          entry: "trend", title: "Score history", unit: "score, 300–850", source: "DeFiScoring snapshots", asOf: last.computed_at,
          period: day(history[0]) && day(last) ? day(history[0]) + " to " + day(last) : null,
          summary: history.length + " snapshots; lowest " + Math.min.apply(null, vals) + ", highest " + Math.max.apply(null, vals) + "." +
            (gaps ? " " + gaps + " with no score, shown as a gap." : ""),
          columns: [
            { key: "date", label: "Date (UTC)", rowHeader: true },
            { key: "score", label: "Score", numeric: true },
            { key: "model", label: "Model version" },
          ],
          rows: history.map(function (h) { return { date: day(h), score: typeof h.score === "number" ? h.score : null, model: h.model || "not recorded" }; }),
        });
      }
      host.innerHTML =
        '<svg viewBox="0 0 100 40" preserveAspectRatio="none" class="defi-trend__svg">' +
          guides +
          marks.map(function (m) {
            return '<line x1="' + m.x.toFixed(2) + '" y1="0" x2="' + m.x.toFixed(2) + '" y2="40"' +
              ' stroke="#a855f7" stroke-opacity="0.55" stroke-width="0.5" stroke-dasharray="1.5 1.5"></line>';
          }).join("") +
          line +
        '</svg>' +
        marks.map(function (m) {
          return '<span class="defi-trend__mark" style="left:' + m.x.toFixed(2) + '%">model ' + esc(m.label) + '</span>';
        }).join("");

      card.style.display = "";
      if (note) {
        note.textContent = history.length + " snapshots" +
          (marks.length ? " · dashed purple marks where the scoring model changed" : "") +
          (j.tier_cap_days ? " · " + j.days_applied + " days shown on your plan" : "");
      }
    } catch (e) { /* cosmetic — never break the score page over the trend */ }
  }

  /* ---------------- share ---------------- */

  // The card is drawn from the stored score, so a score that was not stored has none.
  function drawShare(wallet, data, scored) {
    var btn = el("score-share-btn");
    var note = el("score-share-note");
    if (!btn) return;
    if (!scored || !data.saved) {
      btn.disabled = true;
      btn.textContent = "Share unavailable";
      if (note) note.textContent = !scored ? "There is no number to share yet."
        : data.incomplete ? "Some sources did not answer, so this score was not saved and has no card. Scan again later."
        : "This score could not be saved, so it has no card yet. Scan again later.";
      return;
    }
    btn.disabled = false;
    btn.textContent = "Share score card";
    if (note) note.textContent = "A 1200×630 image with a shortened address and no balances. The link to it contains the full address.";
    btn.onclick = function () {
      var base = (window.DefiAPI && window.DefiAPI.apiBase) || "";
      // `stay`: the card itself. Without it the page sends people on to the score.
      window.open(base + "/share/" + encodeURIComponent(wallet) + "?stay=1", "_blank", "noopener");
    };
  }

  /* ---------------- headline ---------------- */

  // #524: the two status sentences every legacy card states (see
  // test/legacy-model-cards.mjs STATUS_SENTENCES).
  var VALIDATION_STATUS = "Not yet validated against outcomes. It does not state a probability of default, loss or exploit.";

  function drawSummary(data, meta) {
    var head = el("score-headline");
    var stamp = el("score-stamp");
    if (head) {
      if (!data.scored || data.score == null) {
        head.textContent = data.reason === "session_ended" ? "Session ended — sign in again to see your score."
          : data.reason === "access_denied" ? "Score access denied."
          : data.reason === "score_paused" ? "Current scores are paused — a price feed has stopped."
          : data.reason === "rate_limited" ? C.unscoredHeadline(data)
          : data.unavailable ? "Score unavailable — our sources did not answer. This is not a zero."
          : C.unscoredHeadline(data);
      } else {
        // #523: the Excellent floor comes from the shared band table
        // (score-bands.js), never a typed 720.
        var top = B.BANDS[0];
        head.textContent = meta.key === top.key
          ? (data.score - top.floor) + " points clear of the " + top.label + " threshold."
          : (top.floor - data.score) + " points from " + top.label + " (" + top.floor + ").";
      }
    }
    if (stamp) {
      var bits = [];
      var when = dateText(data.updated_at);
      // #220: a shown score always states its date; an unknown one says so.
      if (data.unavailable) { stamp.textContent = ""; return; } // nothing was computed
      if (when) bits.push("Computed " + when);
      else if (data.scored !== false && data.score != null) bits.push("Computed: date unavailable");
      if (data.model) bits.push("model " + data.model);
      // #524: the validation status travels with the number (model card:
      // docs/models/cards/legacy/wallet-credit.md).
      var status = data.scored !== false && data.score != null ? VALIDATION_STATUS : "";
      stamp.textContent = bits.join(" · ") + (bits.length && status ? " · " : "") + status;
    }
  }

  // #220: the date and the methodology travel with every shown score. The
  // date is the score's own (updated_at), never the time of the page load;
  // when the API gives none the line says "date unavailable".
  var METHODOLOGY_URL = "/methodology/#model-versioning";
  function dateText(iso) {
    if (iso == null || iso === "") return null;
    var d = new Date(iso);
    return isNaN(d.getTime()) ? null : d.toLocaleString();
  }
  function drawUpdated(data, scored) {
    var updated = el("score-updated");
    if (!updated) return;
    var when = dateText(data.updated_at);
    updated.textContent = when ? "Last updated " + when : scored ? "Last updated: date unavailable" : "";
    if (!scored) return;
    updated.setAttribute("data-as-of", when ? String(data.updated_at) : "");
    updated.appendChild(document.createTextNode(" · " + (data.model ? "model " + data.model + " · " : "")));
    var a = document.createElement("a");
    a.href = METHODOLOGY_URL;
    a.setAttribute("data-methodology", "");
    a.textContent = "Methodology";
    updated.appendChild(a);
  }

  /* ---------------- orchestration ---------------- */

  // /dashboard/score/?wallet=0x…: score-lookup.js shows another address's
  // public score, and nothing here may read or draw the reader's own.
  function showsAnotherAddress() {
    return !!(window.DefiScoreLookup && window.DefiScoreLookup.active());
  }

  // The page moved on to another address while something about this one was being read.
  function movedOn(wallet) { return showsAnotherAddress() || window.DefiState.wallet !== wallet; }

  // The page before any score, and the wallet it is about now.
  var untouched = el("score-main").innerHTML, drawn = null;

  async function refresh(ev) {
    if (showsAnotherAddress()) return;
    var wallet = window.DefiState.wallet;
    var empty = el("score-empty");
    var main = el("score-main");
    if (!wallet) { empty.style.display = ""; main.style.display = "none"; return; }
    empty.style.display = "none"; main.style.display = "";
    // Another wallet: nothing of the last one stays under the new address.
    if (drawn && drawn !== wallet) main.innerHTML = untouched;
    drawn = wallet;

    setNotice("score-notice", "Computing on-chain score…");
    try {
      var data = await window.DefiAPI.getScore(wallet, !!ev && ev.type === "defi:scan");
      if (movedOn(wallet)) return;
      var scored = data.scored !== false && data.score != null;
      var meta = drawGauge(scored ? data.score : null);
      drawCoverage(data.factors, data.coverage, scored);
      drawFactors(data.factors, data);
      C.drawIncomplete(data);
      var ledgerShown = drawLedger(data);
      drawSummary(data, meta);
      drawShare(wallet, data, scored);
      drawUpdated(data, scored);
      // mapWalletScore pre-joins its notes with " • ", and one of them is a
      // prose flattening of the adjustments — which is exactly what the ledger
      // above renders, with the arithmetic and the clamp. Drop that clause here
      // rather than telling the same story twice, worse the second time. What
      // could not be read, or why there is no score, is said beside the number.
      setNotice("score-notice", C.notesOf(data, ledgerShown).join(" • "));
      loadExplanation(wallet, data);
      drawTrend(wallet);
    } catch (e) {
      console.error(e);
      setNotice("score-notice", "Your score could not be shown. Press Refresh to try again.");
    }
  }

  // AI narrative under the credential. Best-effort and clearly labelled: a
  // signed-out visitor, an unscored wallet, or an AI outage all just leave the
  // block hidden — the numbers above are the product, this is gloss.
  async function loadExplanation(wallet, data) {
    var host = el("score-explanation");
    if (!host) {
      host = document.createElement("div");
      host.id = "score-explanation";
      host.style.cssText = "margin-top:14px;font-size:13px;line-height:1.6;color:var(--defi-text-dim,#8b8b99);max-width:560px;display:none";
      var anchor = el("score-notice");
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(host, anchor.nextSibling);
      else return;
    }
    host.style.display = "none";
    if (!wallet || data.scored === false) return;
    try {
      var base = (window.DefiAPI && window.DefiAPI.apiBase) || "";
      var res = await fetch(base + "/api/score-explanation?wallet=" + encodeURIComponent(wallet), {
        credentials: "include",
      });
      if (!res.ok) return;
      var j = await res.json();
      if (movedOn(wallet) || !j.success || !j.explanation) return;
      if (j.based_on && j.based_on.score !== data.score) return; // written about an earlier score
      host.textContent = "";
      var tag = document.createElement("span");
      tag.textContent = "AI-generated summary";
      tag.style.cssText = "display:inline-block;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--defi-accent-2,#a855f7);margin-bottom:4px";
      var body = document.createElement("div");
      body.textContent = j.explanation;
      host.appendChild(tag);
      host.appendChild(body);
      host.style.display = "";
    } catch (e) { /* cosmetic — never break the score page over it */ }
  }

  document.addEventListener("DOMContentLoaded", refresh);
  document.addEventListener("defi:wallet-changed", refresh);
  document.addEventListener("defi:scan", refresh);
  document.addEventListener("defi:score-own", refresh); // score-lookup.js gave the page back
})();
