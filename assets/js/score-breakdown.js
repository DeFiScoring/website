/* ---------------------------------------------------------------------------
   Score breakdown modal — explains *why* a subscore is what it is.

   Wired up by dashboard-score.js after it renders the factor list. Each
   `.defi-factor` element gets data-factor-name + data-factor-value +
   data-factor-detail attributes and a click handler that opens this modal.

   Templates per factor name come from EXPLAIN_TEMPLATES below. We
   substitute the factor's actual numbers + the free-text `detail`
   string the worker returns. If the factor name isn't recognised we
   fall back to the generic "What this measures" copy.
--------------------------------------------------------------------------- */
(function () {
  "use strict";

  // Static, human-readable explanations of each subscore. The agent that
  // writes the scoring engine owns the *math*; this file owns the *story*
  // we tell users about that math.
  var EXPLAIN_TEMPLATES = {
    "Loan reliability": {
      what: "How responsibly you've borrowed against collateral on Aave V3, Spark, Compound V3 and Morpho Blue. The riskiest position sets the band — Morpho is read on Ethereum only, and any chain we could not read is reported as not checked rather than as no position.",
      good: "A health factor above 2.0 on your riskiest loan, or lending without borrowing.",
      bad:  "A low health factor on any one loan. Below 1.0 the loan can be liquidated and this pillar drops to 0.",
      inputs: [
        "Lowest health factor across every protocol and chain read",
        "Collateral supplied and debt owed (USD)",
      ],
      // Forward-looking, unlike `good`/`bad` which describe what already
      // happened. Three variants because the same advice is not true in all
      // three states: telling someone to keep their health factor above 2.0
      // when we could not read their lending data at all is confidently wrong.
      // Observed uses `improve`, "no activity found" uses `improveAbsent` and
      // "could not be read" uses `improveEstimated`. The neutral 50 itself is
      // stated by the note in score-bands.js, next to each of these.
      improve: "Keep every health factor above 2.0 by adding collateral or repaying debt. This is the heaviest pillar at 35%, and the riskiest single position sets the band.",
      improveEstimated: "Nothing on your side \u2014 at least one lending source did not answer at scan time. That is not the same as having no loans. Scan again later.",
      improveAbsent: "Borrow against collateral on a supported money market and keep the health factor above 2.0, or lend there without borrowing. At 35% this is the heaviest pillar.",
    },
    "Portfolio health": {
      what: "How large and how spread out your token balances are right now.",
      good: "No position above 40% of the portfolio, $10,000 or more in total, and balances on more than one chain.",
      bad:  "One position above 80% of the portfolio, or less than $50 in total.",
      inputs: [
        "Largest single-position share",
        "Total value (USD)",
        "Number of distinct chains active",
      ],
      improve: "Bring your largest position down to 40% of portfolio value or less. Total value and the number of chains count as well.",
      improveEstimated: "Nothing on your side \u2014 the balances or their prices could not be read at scan time. That is not the same as an empty wallet. Scan again later.",
      improveAbsent: "Hold assets in this wallet, spread across more than one position and more than one chain.",
    },
    "Liquidity provision": {
      what: "Your contribution to DEX liquidity, scored on the USD value of your live Uniswap V3 positions rather than how many you hold — twenty dust positions no longer outrank one large one.",
      good: "More value in live positions, and positions on more than one chain.",
      bad:  "Nothing takes it below the neutral 50. Dust and closed positions add nothing to it.",
      inputs: [
        "Live LP positions (count)",
        "Total LP value (USD)",
        "Number of chains with liquidity",
      ],
      improve: "Add value to your live positions \u2014 this is valued in USD, so one meaningful position outranks twenty dust ones.",
      improveEstimated: "Nothing on your side \u2014 the Uniswap V3 positions could not be read at scan time. That is not the same as holding none. Scan again later.",
      improveAbsent: "Provide liquidity on Uniswap V3. Value counts, not the number of positions.",
    },
    "Governance": {
      what: "Governance participation on Snapshot — a proxy for engagement and reputation.",
      good: "Five or more Snapshot votes. The next steps are at 25 and 100.",
      bad:  "No Snapshot votes recorded.",
      inputs: [
        "Snapshot votes (lifetime)",
        "Number of distinct DAOs, which is shown but not scored",
      ],
      improve: "Vote in more Snapshot proposals. The number of votes counts, in one DAO or in several.",
      improveEstimated: "Nothing on your side \u2014 the Snapshot votes could not be read at scan time. That is not scored as zero votes. Scan again later.",
      improveAbsent: "Vote in a DAO proposal on Snapshot. Five votes take this pillar from 30 to 75.",
    },
    "Account age": {
      what: "How long ago this wallet was first used on-chain. The oldest first transaction across every scored chain wins, so a wallet that started on an L2 keeps that age instead of being reset to the date it bridged to Ethereum.",
      good: "A first transaction three or more years ago.",
      bad:  "A first transaction less than 30 days ago, or none at all.",
      inputs: [
        "Date of the earliest first transaction found on any scored chain",
        "Which chain that transaction was on",
        "How many chains answered the lookup",
      ],
      improve: "Nothing to do \u2014 this rises on its own with time. It reads the oldest first transaction across every scored chain, so an L2 origin keeps its age.",
      improveEstimated: "Nothing on your side \u2014 the first-transaction lookup failed on every chain. That is not an age of zero. Scan again later.",
      improveAbsent: "Make your first transaction. This pillar then grows on its own, and counts the oldest one found on any scored chain.",
    },
  };

  // Factor names arrive suffixed with their live sources — "Loan reliability
  // (Aave V3, Spark, Compound V3, Morpho Blue)" — while the templates above are
  // keyed on the bare pillar name. A direct lookup therefore missed on every
  // factor and every modal silently rendered the generic fallback copy below.
  // Key on the leading phrase; dashboard.js owns the suffix.
  function templateFor(name) {
    var key = String(name || "").split(" (")[0].trim();
    return EXPLAIN_TEMPLATES[key] || {
      what: "This component contributes to the overall on-chain credit score.",
      good: "Higher is better; consistent positive on-chain activity raises this.",
      bad:  "Lower values indicate risk or limited history.",
      inputs: [],
    };
  }

  // A pillar's 0–100 value is a different scale from the 300–850 band, and it
  // now has different words. This used to read "Excellent / Good / Fair /
  // Needs work" at 80/60/40 with its own hard-coded hexes — three of those
  // words also name bands, at unrelated thresholds, so "Good" beside a pillar
  // and "Good" beside the score meant two different things. score-bands.js
  // owns both vocabularies now, and keeps them provably distinct.
  function badgeFor(value) {
    var t = window.DefiBands.pillarTier(value);
    return { text: t.label, color: t.color, glyph: t.glyph };
  }

  /*
   * The forward-looking line for a pillar, in the state it is actually in.
   * Exported below so dashboard-score.js's credential and this modal read the
   * same sentence rather than authoring two. As in DefiBands.sourceFor, only an
   * explicit `failed === false` counts as "read, and nothing was there".
   */
  function improveFor(name, real, hasValue, failed) {
    var tpl = templateFor(name);
    if (real === false && failed !== false) return tpl.improveEstimated || tpl.improve || "";
    if (real === false || hasValue === false) return tpl.improveAbsent || tpl.improve || "";
    return tpl.improve || "";
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  // #220: the pillar score is part of a dated score made by a stated model;
  // the modal says which, and links to the methodology. A date the score
  // does not carry reads "date unavailable", never the time of the page load.
  var METHODOLOGY_URL = "/methodology/#model-versioning";
  function citeHtml(factor) {
    var iso = factor.asOf || "";
    var ok = /^\d{4}-\d{2}-\d{2}/.test(iso) && !isNaN(Date.parse(iso));
    return '<p class="defi-breakdown-modal__cite" data-citation data-as-of="' + (ok ? escapeHtml(iso) : "") + '">' +
      (ok ? 'Score as of <time datetime="' + escapeHtml(iso) + '">' + escapeHtml(iso.slice(0, 10)) + "</time>" : "Score as of: date unavailable") +
      " · " + (factor.model ? "model " + escapeHtml(factor.model) : "model version not recorded") +
      ' · <a href="' + METHODOLOGY_URL + '" data-methodology>Methodology</a></p>';
  }

  var opener = null; // has the focus back afterwards

  function buildModal() {
    var existing = document.getElementById("defi-breakdown-modal");
    if (existing) return existing;
    var el = document.createElement("div");
    el.id = "defi-breakdown-modal";
    el.className = "defi-breakdown-modal";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-hidden", "true");
    el.setAttribute("aria-labelledby", "defi-breakdown-title");
    el.innerHTML = '' +
      '<div class="defi-breakdown-modal__backdrop" data-close></div>' +
      '<div class="defi-breakdown-modal__panel" role="document">' +
        '<button type="button" class="defi-breakdown-modal__close" data-close aria-label="Close">×</button>' +
        '<div class="defi-breakdown-modal__body" id="defi-breakdown-body"></div>' +
      '</div>';
    document.body.appendChild(el);
    el.addEventListener("click", function (ev) {
      if (ev.target.closest("[data-close]")) close();
    });
    return el;
  }

  function open(factor) {
    var modal = buildModal();
    var tpl = templateFor(factor.name);
    var src = window.DefiBands.sourceFor(factor.real, factor.value != null, factor.failed);
    // A neutral 50 is not a verdict on the wallet, so only an observed value
    // gets a word like "Thin"; the others say where they came from.
    var badge = src.key === "observed" ? badgeFor(factor.value) : { text: src.label, color: src.color, glyph: src.glyph };
    var weight = factor.weight != null ? factor.weight + "%" : "—";
    var valueStr = factor.value == null ? "no data" : factor.value + " / 100";
    var found = [src.note, factor.detail].filter(Boolean).join(" ");
    var detail = found ? '<p class="defi-breakdown-modal__detail">' + escapeHtml(found) + '</p>' : "";
    var improve = improveFor(factor.name, factor.real, factor.value != null, factor.failed);

    var inputsHtml = tpl.inputs.length
      ? '<ul class="defi-breakdown-modal__inputs">' +
          tpl.inputs.map(function (i) { return '<li>' + escapeHtml(i) + '</li>'; }).join("") +
        '</ul>'
      : "";

    document.getElementById("defi-breakdown-body").innerHTML = '' +
      '<div class="defi-breakdown-modal__head">' +
        '<div class="defi-breakdown-modal__title" id="defi-breakdown-title">' + escapeHtml(factor.name) + '</div>' +
        '<div class="defi-breakdown-modal__meta">' +
          '<span class="defi-breakdown-modal__weight">Weight ' + weight + '</span>' +
          '<span class="defi-breakdown-modal__badge" style="background:' + badge.color + '">' +
            valueStr + ' · ' + badge.glyph + ' ' + badge.text +
          '</span>' +
        '</div>' +
      '</div>' +
      '<p class="defi-breakdown-modal__what">' + escapeHtml(tpl.what) + '</p>' +
      detail +
      '<div class="defi-breakdown-modal__cols">' +
        '<div class="defi-breakdown-modal__col">' +
          '<div class="defi-breakdown-modal__col-label">What raises it</div>' +
          '<p>' + escapeHtml(tpl.good) + '</p>' +
        '</div>' +
        '<div class="defi-breakdown-modal__col">' +
          '<div class="defi-breakdown-modal__col-label">What lowers it</div>' +
          '<p>' + escapeHtml(tpl.bad) + '</p>' +
        '</div>' +
      '</div>' +
      (improve
        ? '<div class="defi-breakdown-modal__improve">' +
            '<div class="defi-breakdown-modal__col-label">What would move it</div>' +
            '<p>' + escapeHtml(improve) + '</p>' +
          '</div>'
        : "") +
      (inputsHtml
        ? '<div class="defi-breakdown-modal__inputs-wrap">' +
            '<div class="defi-breakdown-modal__col-label">Inputs we look at</div>' +
            inputsHtml +
          '</div>'
        : "") +
      citeHtml(factor);

    opener = document.activeElement;
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    document.documentElement.style.overflow = "hidden";
    modal.querySelector(".defi-breakdown-modal__close").focus();
  }

  function close() {
    var modal = document.getElementById("defi-breakdown-modal");
    if (!modal || !modal.classList.contains("is-open")) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    document.documentElement.style.overflow = "";
    // The rows are drawn anew with each scan: then the focus goes to the same pillar.
    if (opener && !opener.isConnected) {
      var name = opener.dataset.factorName;
      opener = Array.prototype.filter.call(document.querySelectorAll("[data-factor-name]"), function (r) { return r.dataset.factorName === name; })[0];
    }
    if (opener) opener.focus({ preventScroll: true });
  }

  // The rows are drawn anew all the time, so their keys are handled here too: a row is
  // a button, and Enter or Space opens it once, however long the key is held.
  document.addEventListener("keydown", function (e) {
    var modal = document.getElementById("defi-breakdown-modal");
    var isOpen = modal && modal.classList.contains("is-open"), press = e.key === "Enter" || e.key === " ";
    if (isOpen) {
      if (e.key === "Escape") close();
      else if (press && e.repeat) e.preventDefault();
      else if (e.key === "Tab") {
        var items = modal.querySelectorAll("button, a[href]"), first = items[0], last = items[items.length - 1];
        if (!modal.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
      return;
    }
    if (!press || !e.target.matches || !e.target.matches("[data-factor-name]")) return;
    e.preventDefault();
    if (!e.repeat) e.target.click();
  });

  // Delegate clicks on any factor row
  document.addEventListener("click", function (ev) {
    var row = ev.target.closest("[data-factor-name]");
    if (!row) return;
    open({
      name:   row.dataset.factorName,
      value:  row.dataset.factorValue === "" ? null : Number(row.dataset.factorValue),
      weight: row.dataset.factorWeight === "" ? null : Number(row.dataset.factorWeight),
      detail: row.dataset.factorDetail || "",
      // Fifth attribute, added with the credential. "false" is the only value
      // that means estimated; an absent attribute reads as observed, which is
      // what every caller before this one implied.
      real:   row.dataset.factorReal !== "false",
      // Only "false" means the pillar was read and nothing was there.
      failed: row.dataset.factorFailed !== "false",
      asOf:   row.dataset.factorAsOf || "",
      model:  row.dataset.factorModel || "",
    });
  });

  window.DefiScoreBreakdown = { open: open, close: close, improveFor: improveFor, citeHtml: citeHtml };
})();
