/* DeFiScoring – Watched Wallets page
 * CRUD against /api/watched-wallets. Score chips reuse the canonical band
 * thresholds via DefiState.bandFor and the shared coverage phrasing via
 * DefiState.coverageLabel, so a watched wallet renders exactly like the
 * owner's own score elsewhere.
 */
(function () {
  function $(s) { return document.querySelector(s); }
  var API = (window.DefiAPI && window.DefiAPI.apiBase) || "";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function short(wallet) { return wallet.slice(0, 6) + "…" + wallet.slice(-4); }

  // Never rejects: no answer at all is __status 0.
  async function api(path, opts) {
    var res, j;
    try { res = await fetch(API + path, Object.assign({ credentials: "include" }, opts || {})); }
    catch (e) { return { success: false, error: "no_answer", __status: 0 }; }
    try { j = await res.json(); } catch (e) { j = { success: false, error: "bad_response" }; }
    j.__status = res.status;
    return j;
  }

  function chip(entry) {
    if (entry.score == null) {
      return '<span style="color:var(--defi-text-muted)">no scan yet</span>';
    }
    // Derived from the score rather than the API's persisted score_band, for
    // the same reason the share card derives it: a stale stored band would
    // print a word next to a number that contradicts it. This also retires
    // the last of the ad-hoc capitalise-the-key bridges.
    var meta = window.DefiBands.forScore(entry.score);
    var band = meta.glyph + " " + meta.label;
    var cov = window.DefiState.coverageLabel && window.DefiState.coverageLabel(entry.coverage);
    var covHtml = cov && entry.coverage != null && entry.coverage < 1
      ? ' <span style="color:' + cov.color + ';font-size:11px">· ' + cov.pct + "% data</span>"
      : "";
    return '<span style="font-family:var(--defi-font-mono);font-weight:700">' + entry.score + "</span> " +
      '<span class="defi-band--' + esc(band) + '">' + esc(band) + "</span>" + covHtml;
  }

  // #220: a shown score carries its own as-of. One the API did not date is
  // "date unavailable", never today; a wallet with no score has nothing to date.
  // (Split so scripts/browser-scorers.mjs does not read "300850" as a cut-off.)
  var METHODOLOGY_URL = "/methodology/#wallet-score" + "-300850";
  function scoredCell(entry) {
    if (entry.score == null) return '<td role="cell" data-label="Last scored" style="color:var(--defi-text-dim)">—</td>';
    var d = entry.scored_at ? new Date(entry.scored_at) : null;
    var ok = d && !isNaN(d.getTime());
    return '<td role="cell" data-label="Last scored" style="color:var(--defi-text-dim)" data-as-of="' + (ok ? d.toISOString() : "") + '">' + (ok ? esc(d.toLocaleDateString()) : "date unavailable") + "</td>";
  }

  /* ---------- the list ---------- */

  var entries = []; // the wallets on show, in the order of the rows

  // One row, or with `asking` the same row at the second step of Remove.
  function actionCell(entry, asking) {
    var name = esc(short(entry.wallet));
    if (!asking) return '<button type="button" class="defi-btn defi-btn--ghost" data-wl-remove="' + esc(entry.id) + '" aria-label="Remove ' + name + '">Remove</button>';
    // tabindex: a click on the question itself must not take focus out of it.
    return '<div role="group" tabindex="-1" aria-label="Remove ' + name + '?" style="white-space:nowrap">' +
      '<div style="margin-bottom:8px">Remove ' + name + "?</div>" +
      '<button type="button" class="defi-btn defi-btn--ghost" data-wl-confirm>Remove</button>' +
      '<button type="button" class="defi-btn defi-btn--ghost" data-wl-keep style="margin-left:10px">Keep</button></div>';
  }

  function paint() {
    $("#wl-empty").style.display = entries.length ? "none" : "";
    var rows = entries.map(function (e) {
      var name = esc(short(e.wallet));
      return '<tr role="row">' +
        '<td role="cell" data-label="Wallet" style="white-space:nowrap"><a href="/dashboard/score/?wallet=' + esc(e.wallet) + '" aria-label="' + name + ', open this wallet\'s score" style="font-family:var(--defi-font-mono)">' + name + "</a></td>" +
        '<td role="cell" data-label="Label" style="overflow-wrap:anywhere">' + esc(e.label || "") + "</td>" +
        '<td role="cell" data-label="Latest score">' + chip(e) + "</td>" +
        scoredCell(e) +
        '<td role="cell">' + actionCell(e) + "</td>" +
        "</tr>";
    }).join("");
    $("#wl-table").innerHTML = entries.length
      ? '<table class="defi-table" role="table" aria-label="Watched wallets">' +
        // What is left over goes to the label. The last column fits the question
        // of Remove, so that asking it does not move the others.
        '<colgroup><col style="width:110px"><col><col style="width:190px"><col style="width:125px"><col style="width:190px"></colgroup>' +
        '<thead role="rowgroup"><tr role="row">' +
        ["Wallet", "Label", "Latest score", "Last scored"].map(function (h) { return '<th role="columnheader">' + h + "</th>"; }).join("") +
        '<th role="columnheader" aria-label="Actions"></th></tr></thead><tbody role="rowgroup">' + rows + "</tbody></table>" +
        '<p style="color:var(--defi-text-dim);font-size:13px">Each score is a wallet score from 300 to 850, as of the date beside it. <a href="' + METHODOLOGY_URL + '">How it is calculated</a></p>'
      : "";
  }

  // "5 of 5 watched". A count that could not be read is left out, never guessed.
  var quotaRead = 0;
  async function showQuota() {
    var read = ++quotaRead;
    var r = await api("/api/quota");
    if (read !== quotaRead) return; // a later read answers for this one
    var q = (r.success && r.quotas && r.quotas["watchlist.size"]) || {};
    var known = q.status === "known" && typeof q.used === "number" && typeof q.limit === "number";
    $("#wl-quota").textContent = !known ? ""
      : q.used > q.limit ? q.used.toLocaleString() + " watched. Your plan includes " + q.limit.toLocaleString() + "."
      : q.used.toLocaleString() + " of " + q.limit.toLocaleString() + " watched";
  }

  // The same rows again, or newer ones, with the focus and an open question
  // where they were. For a list that arrives while the person is working in it.
  function repaint(list) {
    if (list.length && JSON.stringify(list) === JSON.stringify(entries)) return;
    var a = document.activeElement, row = $("#wl-table").contains(a) && a.closest("tbody tr");
    var spot = row && { id: entries[row.sectionRowIndex].id, control: [].indexOf.call(row.querySelectorAll("a, button"), a), at: row.sectionRowIndex };
    var open = $("#wl-table [data-wl-confirm]"), asked = open && entries[open.closest("tr").sectionRowIndex].id;
    var find = function (id) { return list.findIndex(function (e) { return e.id === id; }); };
    entries = list;
    paint();
    if (asked && find(asked) >= 0) cellOf(find(asked)).innerHTML = actionCell(entries[find(asked)], true);
    if (!spot) return;
    if (!entries.length) return $("#wl-address").focus();
    // A wallet that is gone hands the focus to the one in its place.
    var i = find(spot.id), controls = $("#wl-table tbody").rows[i < 0 ? Math.min(spot.at, entries.length - 1) : i].querySelectorAll("a, button");
    (controls[i < 0 ? 1 : spot.control] || controls[1]).focus();
  }

  // `quiet`: the list on show may be older than the server's. Only a good
  // answer changes the page then.
  // `reading`: an answer is on its way. `owed`: one was asked for around a
  // removal, so it may still hold the wallet that went, and is asked for again.
  var listRead = 0, reading = false, owed = false;
  async function render(quiet) {
    if (removing) { owed = true; return; }
    var read = ++listRead;
    reading = true;
    var list = await api("/api/watched-wallets");
    if (read !== listRead) return; // a later read answers for this one, or the list changed since
    reading = false;
    if (quiet && !(list.success && Array.isArray(list.entries))) return;
    if (list.__status === 401) {
      $("#wl-signin-required").style.display = "";
      $("#wl-unavailable").style.display = "none";
      $("#wl-main").style.display = "none";
      return;
    }
    $("#wl-signin-required").style.display = "none";
    // A failed read is "unavailable", never the empty list (#138): only a
    // successful answer that carries an entries array may say "no wallets".
    if (!(list.__status >= 200 && list.__status < 300) || list.success === false || !Array.isArray(list.entries)) {
      $("#wl-main").style.display = "none";
      $("#wl-unavailable").style.display = "";
      return;
    }
    $("#wl-unavailable").style.display = "none";
    $("#wl-main").style.display = "";
    repaint(list.entries);
    showQuota();
  }

  /* ---------- add ---------- */

  function clearError() {
    $("#wl-address").removeAttribute("aria-invalid");
    $("#wl-error").textContent = "";
  }
  // Next to the form, with what was typed left in place (#809). When the
  // address itself is the problem it is marked and gets focus back.
  function addFailed(message, isAddress, link) {
    $("#wl-error").replaceChildren(message, link || "");
    if (!isAddress) return;
    $("#wl-address").setAttribute("aria-invalid", "true");
    $("#wl-address").focus();
  }

  async function onAdd(ev) {
    ev.preventDefault();
    var button = ev.target.querySelector("button[type=submit]");
    if (button.getAttribute("aria-disabled")) return; // the last one is still being added
    var wallet = $("#wl-address").value.trim();
    var label = $("#wl-label").value.trim();
    var notAnAddress = "That is not a wallet address. Enter 0x followed by 40 characters (0 to 9, a to f). Watching an address does not mean you own it.";
    clearError();
    if (!wallet) return addFailed("Enter the address of the wallet you want to watch.", true);
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return addFailed(notAnAddress, true);

    button.setAttribute("aria-disabled", "true");
    button.textContent = "Adding…";
    var r = await api("/api/watched-wallets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: wallet, label: label || null }),
    });
    // The list may be older than what was just refused. And no answer can also
    // mean that the wallet was added and only the answer got lost.
    if (!r.__status || r.error === "already_watching" || r.error === "watchlist_limit_reached") await render(true);
    if (!r.__status && entries.some(function (e) { return e.wallet === wallet.toLowerCase(); })) r = { success: true };
    button.removeAttribute("aria-disabled");
    button.textContent = "Watch wallet";

    if (r.success) {
      $("#wl-address").value = ""; $("#wl-label").value = "";
      window.DefiToast("Watching " + short(wallet) + ". Its score is updated automatically.", "ok");
      return render();
    }
    if (r.error === "invalid_wallet_address") return addFailed(notAnAddress, true);
    if (r.error === "already_watching") return addFailed("You already watch " + short(wallet) + ", so nothing was added.", true);
    if (r.error === "watchlist_limit_reached") {
      var tier = r.current_tier ? r.current_tier[0].toUpperCase() + r.current_tier.slice(1) + " " : "";
      var plans = document.createElement("a");
      plans.href = "/pricing/";
      plans.textContent = "See plans";
      return addFailed("Your " + tier + "plan includes " + r.limit + " watched wallets and you have " + r.current + ", so nothing was added. Remove " + (r.current > r.limit ? r.current - r.limit + 1 : "one") + " to make room, or choose a larger plan. ", false, plans);
    }
    addFailed(window.DefiToast.whyNot(r, "the wallet", "added"));
  }

  /* ---------- remove, in two steps ---------- */

  // `person` counts the changes of who is signed in.
  var removing = false, askedAt = 0, person = 0;

  // The answer can come while the person is already elsewhere on the page, and
  // must not take the focus from there. True when it is still in the list, or
  // went with what was drawn again.
  function inList() {
    var a = document.activeElement;
    return !a || a === document.body || $("#wl-table").contains(a);
  }
  function cellOf(index) { return $("#wl-table tbody").rows[index].cells[4]; }
  // Back to the single button, in whichever row is asking.
  function stopAsking(focus) {
    var open = $("#wl-table [data-wl-confirm]");
    if (!open) return;
    var index = open.closest("tr").sectionRowIndex;
    cellOf(index).innerHTML = actionCell(entries[index]);
    if (focus) cellOf(index).firstChild.focus();
  }
  function startAsking(index) {
    stopAsking();
    cellOf(index).innerHTML = actionCell(entries[index], true);
    $("#wl-table [data-wl-confirm]").focus();
    askedAt = Date.now();
  }

  async function remove(button) {
    var entry = entries[button.closest("tr").sectionRowIndex];
    var name = short(entry.wallet), whom = person;
    removing = true;
    owed = reading;
    listRead++;
    button.textContent = "Removing…";
    var r = await api("/api/watched-wallets/" + encodeURIComponent(entry.id), { method: "DELETE" });
    if (whom !== person) return; // the page shows somebody else's list by now
    removing = reading = false;
    if (owed) setTimeout(render, 0, true); // once the page shows what became of this
    // Already gone (removed in another tab) is what was asked for.
    if (!r.success && r.__status !== 404) {
      stopAsking(inList());
      return window.DefiToast(window.DefiToast.whyNot(r, name, "removed"), "bad");
    }
    var index = Math.max(0, entries.findIndex(function (e) { return e.id === entry.id; }));
    entries = entries.filter(function (e) { return e.id !== entry.id; });
    paint();
    // The next wallet, the one before it, or the form when none are left.
    if (inList()) (entries.length ? cellOf(Math.min(index, entries.length - 1)).firstChild : $("#wl-address")).focus();
    window.DefiToast(r.success ? "Stopped watching " + name + "." : name + " was already removed.", "ok");
    showQuota();
  }

  /* ---------- wire up ---------- */

  document.addEventListener("DOMContentLoaded", function () {
    var form = $("#wl-add-form"), table = $("#wl-table"), retry = $("#wl-retry");
    if (form) form.addEventListener("submit", onAdd);
    if (form) $("#wl-address").addEventListener("input", clearError);
    if (retry) retry.addEventListener("click", async function () {
      await render();
      // The button goes with its message, so focus moves to what is there now:
      // the first wallet, the form when there is none, or the request to sign in.
      var now = ["#wl-table a", "#wl-address", "#wl-signin-required"].map(function (s) { return $(s); })
        .find(function (e) { return e && e.getClientRects().length; });
      if (now) now.focus();
      else window.DefiToast("Your watchlist still could not be loaded. Try again in a few minutes.", "bad");
    });
    if (table) {
      table.addEventListener("click", function (ev) {
        var b = ev.target.closest("button");
        if (!b || removing) return;
        // The second half of a double click is not an answer to the question,
        // whichever button lies under it. From the keyboard, detail is 0.
        var early = Date.now() - askedAt <= 500;
        if (b.hasAttribute("data-wl-remove")) startAsking(b.closest("tr").sectionRowIndex);
        else if (b.hasAttribute("data-wl-confirm")) { if (!early) remove(b); }
        else if (b.hasAttribute("data-wl-keep")) { if (!early || !ev.detail) stopAsking(true); }
      });
      table.addEventListener("keydown", function (ev) {
        if (!ev.target.closest("[role=group]")) return;
        if (ev.key === "Escape") { ev.preventDefault(); if (!removing) stopAsking(true); }
        // A held Enter key must not run through both steps.
        else if (ev.repeat && ev.key !== "Tab") ev.preventDefault();
      });
    }
    render();
    // Signing in or out, here or in another tab, changes whose list this is.
    // Other news about the account leaves the page alone: a question may be open.
    var whose; // the id of the person who is signed in, "" for nobody
    if (window.DefiAuth) window.DefiAuth.subscribe(function (s) {
      var before = whose, asked = $("#wl-signin-required").style.display !== "none";
      whose = s.isSignedIn ? String(s.user.id) : "";
      if (before === undefined || (before === whose && !(whose && asked))) return;
      if (before !== whose) { form.reset(); clearError(); }
      listRead++; quotaRead++; person++; // answers that are still on their way are not about this list
      removing = reading = false;
      entries = [];
      paint();
      $("#wl-quota").textContent = "";
      $("#wl-main").style.display = $("#wl-unavailable").style.display = "none";
      $("#wl-signin-required").style.display = whose ? "none" : "";
      if (whose) render();
    });
  });
})();
