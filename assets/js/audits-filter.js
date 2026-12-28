// dashboard/audits.html: the two filters. No request is sent.
(function () {
  /* Client-side only: filters the static firm cards already in the DOM by the
     data-chips attribute set on each card. No network request, no backend —
     this page has never had one, and the firm directory is authored HTML, not
     data from an API. Clicking a filter never changes which reports exist,
     only which cards are visible. */
  var buttons = document.querySelectorAll(".audit-filter__btn");
  var cards = document.querySelectorAll(".audit-firm[data-chips]");
  var countEl = document.querySelector("[data-audit-count]");

  function apply(filter) {
    var shown = 0;
    cards.forEach(function (card) {
      var chips = card.dataset.chips || "";
      var match = !filter || chips.indexOf(filter) !== -1;
      card.hidden = !match;
      if (match) shown++;
    });
    if (countEl) {
      countEl.textContent = filter
        ? "Showing " + shown + " of " + cards.length + " firms"
        : "Showing all " + cards.length + " firms";
    }
  }

  buttons.forEach(function (btn) {
    btn.addEventListener("click", function () {
      buttons.forEach(function (b) { b.classList.remove("is-active"); });
      btn.classList.add("is-active");
      apply(btn.dataset.chipFilter || "");
    });
  });

  apply("");

  // Audits by protocol: the options are the protocols in the table itself, so
  // the list cannot name one that has no row.
  var rows = Array.prototype.slice.call(document.querySelectorAll(".recent-audits tbody tr"));
  var box = document.querySelector("[data-protocol-filter]");
  var select = document.getElementById("audit-protocol");
  var status = document.querySelector("[data-protocol-count]");
  function protocolOf(row) { return row.cells[0].textContent.trim(); }
  rows.map(protocolOf).filter(function (p, i, all) { return all.indexOf(p) === i; }).sort().forEach(function (p) {
    var o = document.createElement("option");
    o.value = o.textContent = p;
    select.appendChild(o);
  });
  function applyProtocol() {
    var shown = 0;
    rows.forEach(function (row) {
      row.hidden = !!select.value && protocolOf(row) !== select.value;
      if (!row.hidden) shown++;
    });
    status.textContent = "Showing " + shown + " of " + rows.length + " reports" + (select.value ? " for " + select.value : "") + ".";
  }
  select.addEventListener("change", applyProtocol);
  window.addEventListener("pageshow", applyProtocol);   // Back can restore a choice without a change event
  box.hidden = false;
  applyProtocol();
})();
