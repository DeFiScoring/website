/* DeFi Scoring – dashboard-risk.js
 *
 * Page controller for /dashboard/risk-profiler/.
 * Reads the portfolio (DefiAPI.getPortfolio), compares it with the chosen
 * profile (DefiProfiler.profile) and shows one of three things: what to do when
 * there is no wallet to read, the comparison, or why no score is given together
 * with what is known about the wallet.
 */
(function () {
  // The rest of a long list is on the portfolio page.
  const MAX_TILES = 24;

  let selectedId = "balanced";
  let lastPortfolio = null;   // the current wallet's last answer, or null while the first one loads
  // The newest read and the newest comparison. An older one that finishes late
  // draws nothing.
  let readTurn = 0, turn = 0;

  function $ (id) { return document.getElementById(id); }
  function profilesById() {
    const map = {};
    (window.DEFI_RISK_PROFILES || []).forEach((p) => { map[p.id] = p; });
    return map;
  }
  let readAt = 0;                           // when lastPortfolio was read
  const READ_AGAIN_AFTER_MS = 10 * 60 * 1000;
  // The session as wallet-connect.js sees it: it gives up on a check that never answers.
  function pageWallet() { return window.DefiWallet && window.DefiWallet.pageWallet ? window.DefiWallet.pageWallet() : { status: "wallet", signedIn: true }; }
  let waiting = false;                      // a read that waits for the session check
  function currentWallet() { return (window.DefiState && window.DefiState.wallet) || null; }
  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // Label and class come from the alignment table in profiler.js, which the page loads first (#523).
  function bandFor(score) { return window.DefiProfiler.alignmentRow(score); }

  function setStatus(msg) {
    const el = $("risk-source");
    if (el) el.textContent = msg || "";
  }

  function announce(message) {
    if (window.DefiStatus && window.DefiStatus.announce && document.body) window.DefiStatus.announce(document.body, message);
  }

  // aria-disabled, not disabled: a disabled button loses keyboard focus.
  function setBusy(on) {
    const btn = $("risk-run-btn");
    if (!btn) return;
    btn.setAttribute("aria-disabled", on ? "true" : "false");
    btn.textContent = on ? "Reading…" : "Refresh holdings";
  }

  // The parts of the results area, one list per view.
  const PARTS = ["risk-state", "risk-stats", "risk-shares", "risk-charts", "risk-bars-card", "risk-summary-card", "risk-holdings-card"];
  function showParts(visible) {
    PARTS.forEach((id) => { const node = $(id); if (node) node.hidden = !visible.includes(id); });
  }

  /* ---------- profile cards ---------- */

  // Built once per mode and then updated in place: rebuilding the cards would
  // drop keyboard focus on every choice. With no wallet there is nothing to
  // compare, so the cards are text to read, not buttons.
  function renderPicker(canChoose) {
    const wrap = $("risk-profile-picker");
    if (!wrap) return;
    const mode = canChoose ? "choose" : "read";
    if (wrap.getAttribute("data-mode") !== mode) {
      wrap.setAttribute("data-mode", mode);
      wrap.setAttribute("role", canChoose ? "group" : "list");
      const title = $("risk-picker-title");
      if (title) title.textContent = canChoose ? "Choose a target profile" : "Target profiles";
      wrap.textContent = "";
      (window.DEFI_RISK_PROFILES || []).forEach((p) => {
        const card = make(canChoose ? "button" : "div", "defi-profile");
        const head = make("span", "defi-profile__head");
        const dot = make("span", "defi-profile__dot");
        dot.style.background = p.color;
        const name = make("span", "defi-profile__name", p.name);
        head.append(dot, name);
        const about = make("span", "defi-profile__about");
        about.append(make("span", "defi-profile__summary", p.summary),
          make("span", "defi-profile__limits", "Max loan-to-value " + Math.round(p.target.max_ltv * 100) + "%, min health factor " + p.target.min_health_factor));
        card.setAttribute("data-profile", p.id);
        card.append(head, about);
        if (canChoose) {
          card.type = "button";
          // The word is for the eye; aria-pressed says the same to a screen reader.
          const picked = make("span", "defi-profile__picked", "Selected");
          picked.setAttribute("aria-hidden", "true");
          head.append(picked);
          card.addEventListener("click", () => choose(p.id));
        } else {
          card.setAttribute("role", "listitem");
        }
        wrap.appendChild(card);
      });
    }
    if (canChoose) markSelected();
  }

  function markSelected() {
    document.querySelectorAll("#risk-profile-picker [data-profile]").forEach((card) => {
      card.setAttribute("aria-pressed", card.getAttribute("data-profile") === selectedId ? "true" : "false");
    });
  }

  function choose(id) {
    if (id === selectedId) return;
    selectedId = id;
    markSelected();
    if (lastPortfolio && Date.now() - readAt > READ_AGAIN_AFTER_MS) refresh(); else compare();
  }

  /* ---------- no wallet to read ---------- */

  function gate(text, control) {
    const line = $("risk-gate-text"), action = $("risk-gate-action");
    if (line && line.textContent !== text) line.textContent = text;
    if (!action) return;
    action.textContent = "";
    if (control) action.appendChild(control);
    action.hidden = !control;
  }

  function signInLink(label, className) {
    const here = window.location.pathname + window.location.search + window.location.hash;
    const link = make("a", "defi-btn " + className, label);
    link.href = "/account/?next=" + encodeURIComponent(here);
    return link;
  }

  function button(label, className, onClick) {
    const btn = make("button", "defi-btn " + className, label);
    btn.type = "button";
    btn.addEventListener("click", onClick);
    return btn;
  }

  function renderGate() {
    const auth = window.DefiAuth && window.DefiAuth.snapshot ? window.DefiAuth.snapshot() : null;
    const reload = () => button("Reload the page", "defi-btn--ghost", () => window.location.reload());
    const unchecked = () => gate("Your sign-in could not be checked.", reload());
    if (auth && !auth.ready) return pageWallet().status === "unreadable" ? unchecked() : gate("Checking your sign-in…");
    if (auth && auth.isSignedIn) {
      // wallet-picker.js is about to select one of these.
      if (auth.primaryWallet || auth.wallets.length) return gate("Loading your wallet…");
      if (auth.walletsError != null) return gate("Your linked wallets could not be read. Nothing was changed.", reload());
      return gate("Link a wallet to compare it with one of these profiles.",
        button("Link a wallet", "defi-btn--primary", () => { const top = $("defi-connect-btn"); if (top) top.click(); }));
    }
    if (auth && auth.error) return unchecked();
    gate("Sign in to compare your wallet with one of these profiles.", signInLink("Sign in", "defi-btn--primary"));
  }

  function show() {
    const connected = !!currentWallet();
    const empty = $("defi-risk-empty"), grid = $("defi-risk-grid"), actions = $("risk-actions");
    if (empty) empty.style.display = connected ? "none" : "";
    if (grid) grid.style.display = connected ? "" : "none";
    if (actions) actions.hidden = !connected;
    renderPicker(connected);
    if (!connected) renderGate();
    return connected;
  }

  /* ---------- reading and comparing ---------- */

  // Two steps, so that choosing a profile compares again without another read,
  // and a read that finishes compares with whatever is selected by then.
  async function refresh() {
    const wallet = currentWallet();
    if (!wallet) return;
    const mine = ++readTurn;
    if (!lastPortfolio) renderLoading();
    // Balances need a session, so nothing is asked before it is known, or without one.
    const page = pageWallet();
    waiting = page.status === "checking";
    if (waiting) return;
    // A sign-in check that failed says nothing about the session: the read answers that.
    const unchecked = !!(window.DefiAuth && window.DefiAuth.snapshot().error);
    if (!page.signedIn && page.status !== "unreadable" && !unchecked) { endSession(); return; }
    setBusy(true);
    setStatus("Reading your holdings…");
    let portfolio = null, refusal = null;
    try {
      if (!window.DefiAPI || !window.DefiAPI.getPortfolio) throw new Error("dashboard.js is not loaded");
      portfolio = await window.DefiAPI.getPortfolio(wallet);
    } catch (e) {
      console.error("[risk-profiler] portfolio read failed:", e);
      refusal = e && e.status;
    }
    if (mine !== readTurn) return;
    if (refusal === 401) { endSession(); return; }
    setBusy(false);
    // A failed read is kept too, so choosing another profile does not repeat it.
    readAt = Date.now();
    lastPortfolio = portfolio && typeof portfolio === "object" ? portfolio : { wallet, unavailable: true, refused: refusal === 403 };
    compare();
  }

  async function compare() {
    if (!lastPortfolio) return;
    const mine = ++turn;
    const target = profilesById()[selectedId];
    try {
      if (!target) throw new Error("no such profile: " + selectedId);
      const result = await window.DefiProfiler.profile({
        wallet: currentWallet(),
        portfolio: lastPortfolio,
        target_profile_id: selectedId,
        target,
        // The figures need no AI answer, so they do not wait for one.
        onLocal: (local) => render(local, target),
      });
      if (mine !== turn) return;
      if (result.reason === "session_ended") { endSession(); return; }
      if (result.unavailable || result.score == null) { renderWithheld(result, target); return; }
      renderSummary(result);
      announce(result.source === "ai" ? "AI summary ready." : "Rule-based summary ready.");
      // Anonymized telemetry — risk profile name comes from the selected target.
      if (window.DefiIntel) {
        window.DefiIntel.log("profiler_run", {
          riskProfile: (target && target.label) || (target && target.name) || null,
          metadata: { alignment: result.score, source: result.source },
        });
      }
    } catch (e) {
      console.error("[risk-profiler] comparison failed:", e);
      if (mine === turn) renderFailure();
    }
  }

  /* ---------- views ---------- */

  const FIGURES = ["risk-score", "risk-band", "risk-breaches", "risk-top-proto", "risk-top-pct", "risk-longtail"];

  // Old figures are overwritten as well as hidden, so nothing from another
  // wallet or an ended session stays in the page.
  function clearFigures(state, label, message, canvases) {
    FIGURES.forEach((id) => {
      const node = $(id);
      if (!node) return;
      node.setAttribute("data-state", state);
      node.textContent = label;
    });
    const band = $("risk-band");
    if (band) band.className = "defi-card__delta";
    ["risk-breaches-note", "risk-summary", "risk-recs", "risk-heatmap", "risk-shares", "risk-heatmap-count", "risk-unclassified-note"].forEach((id) => {
      const node = $(id);
      if (node) node.textContent = "";
    });
    ["risk-unclassified-note", "risk-heatmap-more"].forEach((id) => { const node = $(id); if (node) node.hidden = true; });
    canvases.forEach(id => {
      const canvas = $(id);
      if (!canvas) return;
      if (window.Chart && typeof window.Chart.getChart === "function") {
        const chart = window.Chart.getChart(canvas); if (chart) chart.destroy();
      }
      canvas.style.display = "none";
      if (window.DefiChartTable) window.DefiChartTable.attach(canvas, {
        title: "Allocation", summary: message, empty: message, expanded: false,
        columns: [{ key: "cls", label: "Asset class" }, { key: "actual", label: "Actual" }], rows: [],
      });
    });
    fxNotice(null);
  }

  // One block that says what happened. Its container keeps keyboard focus when
  // the button inside it is replaced.
  function stateBlock(state, title, sentences, control) {
    const box = $("risk-state");
    if (!box || !window.DefiStatus) return;
    box.innerHTML = window.DefiStatus.block(state, { title: title, detail: sentences[0] });
    const body = box.querySelector(".defi-state__body");
    sentences.slice(1).forEach((s) => body.appendChild(make("p", "defi-state__sentence", s)));
    if (control) {
      const line = make("p", "defi-state__action");
      line.appendChild(control);
      body.appendChild(line);
    }
  }

  function tryAgain() {
    return button("Try again", "defi-btn--ghost", () => {
      const box = $("risk-state");
      lastPortfolio = null;
      refresh();
      if (box) box.focus();
    });
  }

  // Focus moves to the figures that replace the block. Call it while the block
  // is still visible: hiding a focused element drops its focus.
  function leaveState() {
    const box = $("risk-state"), grid = $("defi-risk-grid");
    if (box && grid && document.activeElement === box) grid.focus();
  }

  function renderLoading() {
    clearFigures("loading", "Loading", "Reading your holdings.", ["risk-target-chart", "risk-bars-chart"]);
    showParts(["risk-state"]);
    stateBlock("loading", "Your holdings", ["Reading balances and prices on every supported chain."]);
  }

  // The bar at the top of the page carries the main button for this, so the one
  // here is the quieter kind. With nothing left to refresh or compare, the
  // controls above become text; keyboard focus moves on if it was in them.
  function endSession() {
    readTurn++; turn++;     // whatever is still running may not draw
    lastPortfolio = null;
    const box = $("risk-state"), actions = $("risk-actions"), cards = $("risk-profile-picker");
    const inControls = [actions, cards].some((node) => node && node.contains && node.contains(document.activeElement));
    clearFigures("signed-out", "Session ended", "Sign in again to see your allocation.", ["risk-target-chart", "risk-bars-chart"]);
    showParts(["risk-state"]);
    stateBlock("signed-out", "Session ended", ["Sign in again to see your allocation."], window.DefiStatus && signInLink("Sign in again", "defi-btn--ghost"));
    setBusy(false);
    setStatus("");
    renderPicker(false);
    if (actions) actions.hidden = true;
    if (box && inControls) box.focus();
  }

  function renderFailure() {
    clearFigures("error", "Not shown", "The comparison could not be shown.", ["risk-target-chart", "risk-bars-chart"]);
    showParts(["risk-state"]);
    stateBlock("error", "Your comparison", ["The page could not show this comparison. The fault is ours, and nothing was changed."], tryAgain());
    setStatus("");
    announce("The comparison could not be shown.");
  }

  // `retry`: the read itself failed, so asking again can help. A token without
  // a price or a class is the same on the next read.
  const WITHHELD = {
    not_answered: { state: "unavailable", title: "Your holdings", retry: true },
    partial_scan: { state: "insufficient", retry: true },
    stale: { state: "insufficient", retry: true },
    no_priced_allocation: { state: "insufficient" },
    unpriced: { state: "insufficient" },
    mostly_unclassified: { state: "insufficient" },
  };

  function renderWithheld(result, target) {
    const rules = result.reasons.map((r) => WITHHELD[r]);
    const held = result.holdings;
    const title = rules[0].title || "Alignment with " + target.name;
    const sentences = lastPortfolio.refused
      ? ["The portfolio service refused this request, so your holdings could not be read. This does not mean the wallet is empty."] : result.sentences;
    // Without the portfolio service there may still be a few balances from
    // another source. They are not the wallet's holdings, so no share is
    // worked out from them.
    const known = result.reason !== "not_answered";

    clearFigures(rules[0].state, "Withheld", sentences[0], ["risk-bars-chart"]);
    showParts(["risk-state", "risk-charts"].concat(
      known && held.largest ? ["risk-shares"] : [], known && held.priced.length + held.unpriced.length ? ["risk-holdings-card"] : []));
    stateBlock(rules[0].state, title, sentences, rules.some((r) => r.retry) && tryAgain());
    if (known) { renderShares(held); renderHoldings(); }
    targetTable(target);
    drawTarget(target);
    setStatus(target.name + ": no alignment score");
    announce(title + ": no score. " + sentences.join(" "));
  }

  function tile(title, value, detail, isName) {
    const card = make("div", "defi-card");
    card.append(make("div", "defi-card__title", title), make("div", "defi-card__value" + (isName ? " defi-card__value--name" : ""), value),
      make("div", "defi-card__delta", detail));
    return card;
  }

  // What is known about a wallet that is not scored.
  function renderShares(held) {
    const box = $("risk-shares");
    if (!box || !held.largest) return;
    const percent = window.DefiProfiler.percent;
    const basis = held.failedCount ? "of the priced value that was read" : "of priced value";
    box.appendChild(tile("Largest holding", held.largest.name, percent(held.largest.share) + " " + basis + onChains(held.largest), true));
    held.groups.forEach((g) => box.appendChild(tile(g.label, percent(g.share), basis)));
  }

  function onChains(asset) {
    const n = asset.chains.length;
    return !n ? "" : n > 3 ? ", on " + n + " chains" : ", on " + asset.chains.slice(0, -1).join(", ") + (n > 1 ? " and " : "") + asset.chains[n - 1];
  }

  function render(result, target) {
    FIGURES.forEach((id) => { const el = $(id); if (el) el.removeAttribute("data-state"); });
    leaveState();
    // Before the charts: a canvas in a hidden card has no size to draw into.
    showParts(["risk-stats", "risk-charts", "risk-bars-card", "risk-summary-card", "risk-holdings-card"]);

    const percent = window.DefiProfiler.percent;
    const held = result.holdings;
    const band = bandFor(result.score);
    $("risk-score").textContent = result.score + "/100";
    const bandEl = $("risk-band");
    bandEl.textContent = band.label;
    bandEl.className = "defi-card__delta " + band.cls;
    $("risk-breaches").textContent = result.limit_breaches.length;
    $("risk-breaches-note").textContent = result.limit_breaches.length ? result.limit_breaches.join(". ") + "."
      : "Within the single-protocol and long-tail limits.";
    $("risk-top-proto").textContent = held.largest.name;
    $("risk-top-pct").textContent = percent(held.largest.share) + " of portfolio value" + onChains(held.largest);
    const tail = (result.class_actual.long_tail || 0) * 100, most = tail + held.unknown * 100;
    $("risk-longtail").textContent = tail.toFixed(1) + (held.unknown ? " to " + most.toFixed(1) : "") + "%";
    if (tail <= target.target.max_long_tail_pct && most > target.target.max_long_tail_pct) $("risk-breaches-note").textContent += " The long-tail limit cannot be checked, because " + percent(held.unknown) + " is in tokens this page does not recognise.";

    const note = $("risk-unclassified-note");
    const unclassified = result.class_actual.unclassified || 0;
    note.hidden = !unclassified;
    note.textContent = unclassified ? percent(unclassified) + " of the value has no known class. It counts as off target and is listed as not classified." : "";

    renderSummary(null);
    allocationTables(target, result.class_actual);
    const rows = comparisonRows(target, result.class_actual);
    const pick = (key) => rows.reduce((out, r) => { out[r.label] = r[key]; return out; }, {});
    drawTarget(target);
    draw("risk-bars-chart", (c) => window.DefiCharts.targetVsActualBars(c, pick("target"), pick("actual")), true);
    renderHoldings();

    const line = target.name + ": " + result.score + "/100, " + band.label.toLowerCase();
    setStatus(line);
    announce("Alignment with " + line + ".");
  }

  // null while the AI answer is awaited. The title names the author, so it
  // changes with the answer.
  function renderSummary(result) {
    const card = $("risk-summary-card");
    const ai = !!result && result.source === "ai";
    if (card) card.setAttribute("aria-busy", result ? "false" : "true");
    $("risk-summary-title").textContent = !result ? "Summary & recommendations"
      : ai ? "AI summary & recommendations" : "Summary & recommendations (rule-based)";
    $("risk-summary-note").textContent = !result ? "Waiting for the AI summary…"
      : ai ? "Written by an AI model that was given your wallet address, the chosen profile, the alignment score and any limit breaches. It can be wrong and is not financial advice."
      : "The AI summary is not available right now, so this text follows fixed rules. It is not financial advice.";
    $("risk-summary").textContent = result ? result.summary : "";
    const recs = $("risk-recs");
    recs.textContent = "";
    ((result && result.recommendations) || []).forEach((r) => recs.appendChild(make("li", "", r)));
  }

  // Each chart on its own: one that fails to draw hides its canvas and opens
  // its table, and does not stop the others.
  function draw(id, fn, hasTable) {
    if (!window.DefiCharts) return;
    try { fn($(id)); } catch (e) {
      console.warn("[risk-profiler] " + id + " failed:", e);
      if (hasTable && window.DefiChartTable && window.DefiChartTable.fallback) window.DefiChartTable.fallback($(id));
    }
  }

  function drawTarget(target) {
    draw("risk-target-chart", (c) => window.DefiCharts.allocationDoughnut(c, byLabel(target.weights || {})), true);
  }

  function renderHoldings() {
    const all = (lastPortfolio && lastPortfolio.positions) || [];
    const positions = all.filter(Boolean).slice(0, MAX_TILES).map((p) => Object.assign({}, p, { name: window.DefiProfiler.displayName(p) }));
    // The feed carries no risk figure per holding today, and a title that
    // promises one would be wrong.
    const rated = positions.some((p) => Number.isFinite(p.risk));
    $("risk-heatmap-title").textContent = rated ? "Portfolio risk heatmap" : "Holdings by value";
    // #73: format in the currency the figures are in. A response without
    // `fiat` is dollar-denominated, so it falls back to USD, never to the
    // preferred currency.
    // Drawn in the DOM, not by Chart.js, so it has no table to fall back to.
    draw("risk-heatmap", (c) => window.DefiCharts.heatmap(c, positions, { currency: portfolioCurrency(lastPortfolio) }));
    $("risk-heatmap-more").hidden = all.length <= positions.length;
    $("risk-heatmap-count").textContent = all.length > positions.length ? "Showing " + positions.length + " of " + all.length + " holdings, largest first." : "";
    fxNotice(lastPortfolio);
  }

  function portfolioCurrency(p) {
    const f = String((p && p.fiat) || "USD").toUpperCase();
    return /^[A-Z]{3}$/.test(f) ? f : "USD";
  }

  // Same wording as the portfolio page: when the requested currency's rate is
  // unavailable the worker prices in USD and says so.
  function fxNotice(p) {
    const el = $("risk-fx-note");
    if (!el) return;
    const fiat = portfolioCurrency(p);
    const req = p && p.requested_fiat ? String(p.requested_fiat).toUpperCase() : "";
    const text = req && req !== fiat ? "Shown in " + fiat + ": the USD→" + req + " rate is unavailable right now." : "";
    el.textContent = text;
    el.hidden = !text;
  }

  /* ---------- charts and their tables ---------- */

  function byLabel(shares) {
    const out = {};
    Object.keys(shares).forEach((k) => { out[window.DefiProfiler.classLabel(k)] = shares[k]; });
    return out;
  }

  // The rows the bars and their table are both drawn from. Value without a
  // class is a row of its own with a 0% target: not hidden, and not long tail.
  function comparisonRows(target, actual) {
    const weights = target.weights || {};
    const keys = Object.keys(weights).concat(Object.keys(actual).filter((k) => !(k in weights)));
    return keys.map((k) => ({ label: window.DefiProfiler.classLabel(k), target: weights[k] || 0, actual: actual[k] || 0 }));
  }

  // Text and table equivalents of the two allocation charts (#137). Values
  // use the same rounding the charts plot (charts.js: Math.round(w * 100)).
  // Written before Chart.js is touched; when it did not load, the canvases are
  // hidden and the tables open, so the comparison is still readable.
  const wholePct = (w) => (typeof w === "number" && isFinite(w) ? Math.round(w * 100) : null);

  function attachTable(canvas, spec) {
    const T = window.DefiChartTable;
    if (!T || !canvas) return;
    const hasChart = typeof window.Chart !== "undefined";
    canvas.style.display = hasChart ? "" : "none";
    T.attach(canvas, Object.assign({ asOf: new Date(readAt), expanded: !hasChart }, spec));
  }

  function targetTable(target) {
    const weights = byLabel(target.weights || {});
    const rows = Object.keys(weights).map((label) => ({ cls: label, target: wholePct(weights[label]) }));
    const top = rows.slice().sort((a, b) => (b.target || 0) - (a.target || 0))[0];
    const profile = target.name || target.label || target.id || "selected";
    attachTable($("risk-target-chart"), {
      entry: "composition", period: "current profile", source: "selected risk profile",
      title: "Target allocation", unit: "% of portfolio, " + profile + " profile",
      summary: rows.length
        ? "The " + profile + " profile targets " + rows.length + " asset classes; the largest is " + top.cls + " at " + top.target + "%."
        : "The selected profile has no target weights.",
      columns: [{ key: "cls", label: "Asset class", rowHeader: true }, { key: "target", label: "Target", unit: "%", numeric: true }],
      rows: rows, empty: "No target weights.",
    });
  }

  function allocationTables(target, actual) {
    targetTable(target);
    const rows = comparisonRows(target, actual).map((r) => {
      const t = wholePct(r.target), a = wholePct(r.actual);
      return { cls: r.label, target: t, actual: a, gap: a == null || t == null ? null : a - t };
    });
    const worst = rows.filter((r) => r.gap != null).sort((x, y) => Math.abs(y.gap) - Math.abs(x.gap))[0];
    attachTable($("risk-bars-chart"), {
      entry: "limit", period: "current positions", source: "selected risk profile and wallet scan",
      title: "Target vs actual by class", unit: "% of portfolio value",
      summary: worst
        ? "Largest gap: " + worst.cls + " is " + worst.actual + "% against a " + worst.target + "% target (" + (worst.gap > 0 ? "+" : "") + worst.gap + " points)."
        : "Actual allocation matches the target in every class.",
      columns: [
        { key: "cls", label: "Asset class", rowHeader: true },
        { key: "target", label: "Target", unit: "%", numeric: true },
        { key: "actual", label: "Actual", unit: "%", numeric: true },
        { key: "gap", label: "Gap (points)", numeric: true, format: (v) => (v > 0 ? "+" : "") + v },
      ],
      rows: rows, empty: "No target weights.",
    });
  }

  function init() {
    const btn = $("risk-run-btn");
    if (btn) btn.addEventListener("click", () => {
      if (btn.getAttribute("aria-disabled") !== "true") refresh();
    });
    if (window.DefiAuth && window.DefiAuth.subscribe) window.DefiAuth.subscribe(() => { if (!currentWallet()) renderGate(); });
    if (window.DefiWallet && window.DefiWallet.onPageWallet) window.DefiWallet.onPageWallet(() => {
      if (!currentWallet()) renderGate();
      else if (waiting) refresh();
    });
    if (show()) refresh();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
  document.addEventListener("defi:wallet-changed", () => {
    readTurn++; turn++;
    lastPortfolio = null;
    if (show()) refresh();
  });
  document.addEventListener("defi:scan", refresh);
  window.addEventListener("defi:session-expired", endSession);
})();
