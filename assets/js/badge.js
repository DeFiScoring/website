// badge/index.html
(function () {
  /* Two kinds of URL on this page, and conflating them broke the page's whole
     purpose. The PREVIEWS below are same-origin, so a relative path is right.
     The SNIPPETS are not: they are pasted into a GitHub README, a forum
     signature, someone else's site — where "/badge/0x….svg" resolves against
     THEIR host and 404s. Every copyable string is absolute, built from
     site.url (data-origin) so this page is not a fourth place the origin is typed out. */
  var ORIGIN = document.getElementById("badge-snippets").dataset.origin.replace(/\/+$/, "");
  var BADGE_BASE = "/badge/";
  var byId = function (id) { return document.getElementById(id); };
  var input = byId("badge-addr"), error = byId("badge-error");
  var preview = byId("badge-preview"), sharePreview = byId("share-preview");
  var img = byId("badge-img"), shareImg = byId("share-img");
  var snipMd = byId("snip-md"), snipHtml = byId("snip-html"), snipBb = byId("snip-bb"), snipShare = byId("snip-share");
  var all = function (sel) { return [].slice.call(document.querySelectorAll(sel)); };
  var NAMES = { md: "Markdown snippet", html: "HTML snippet", bb: "BBCode snippet", share: "Share link" };

  // Without an address the snippets show their shape: "0x…" stands for it.
  function write(address) {
    var badgeUrl = ORIGIN + BADGE_BASE + address + ".svg";   // snippets, absolute
    var profileUrl = ORIGIN + "/dashboard/score/?wallet=" + address;
    snipMd.textContent = "[![DeFi Score](" + badgeUrl + ")](" + profileUrl + ")";
    snipHtml.textContent = '<a href="' + profileUrl + '"><img src="' + badgeUrl + '" alt="DeFi Score" /></a>';
    snipBb.textContent = "[url=" + profileUrl + "][img]" + badgeUrl + "[/img][/url]";
    snipShare.textContent = ORIGIN + "/share/" + address;
  }

  // An address that is still being typed is not an error yet: `done` says that
  // the reader has left the field. One that can no longer become right is.
  var shown = null;
  function update(done) {
    var v = input.value.trim().toLowerCase();
    var ok = /^0x[0-9a-f]{40}$/.test(v);
    var typing = /^(0|0x[0-9a-f]{0,40})?$/.test(v);
    // Leaving the field with the same address must change nothing: images that
    // load again move the page, and the Copy button away from under the pointer.
    if (ok && v === shown) return;
    shown = ok ? v : null;
    var wrong = !ok && v !== "" && (done === true || !typing);
    var text = wrong ? "Enter a full wallet address: 0x followed by 40 characters. ENS names are not supported." : "";
    if (error.textContent !== text) error.textContent = text; // the same text is not announced twice
    byId("badge-hint").hidden = wrong;
    input.setAttribute("aria-describedby", wrong ? "badge-error" : "badge-hint");
    if (wrong) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
    preview.hidden = sharePreview.hidden = !ok;
    all("[data-badge-wait]").forEach(function (p) { p.hidden = ok; });
    all("[data-badge-step]").forEach(function (card) { card.classList.toggle("badge-wait", !ok); });
    all("[data-copy]").forEach(function (b) { b.disabled = !ok; });
    all(".badge-said").forEach(function (p) { p.textContent = ""; });
    write(ok ? v : "0x…");
    if (!ok) return;
    var badgePath = BADGE_BASE + v + ".svg";                 // previews, same-origin
    img.src = badgePath;
    shareImg.src = "/card/" + v + ".svg";
  }
  input.addEventListener("input", function () { update(false); });
  input.addEventListener("change", function () { update(true); });

  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest("[data-copy]");
    if (!btn) return;
    var which = btn.dataset.copy, code = byId("snip-" + which);
    var said = btn.closest(".badge-card").querySelector(".badge-said");
    said.textContent = "";
    // `clipboard` is missing on a page that is not served over HTTPS.
    Promise.resolve().then(function () { return navigator.clipboard.writeText(code.textContent); }).then(function () {
      said.textContent = NAMES[which] + " copied.";
      btn.textContent = "Copied";
      setTimeout(function () { btn.textContent = "Copy"; }, 1500);
    }, function (e) {
      console.warn("[badge] copy failed:", e);
      getSelection().selectAllChildren(code);
      said.textContent = "Could not copy. The text is selected now, so that you can copy it yourself.";
    });
  });
  // Pre-fill from ?wallet= or signed-in user later
  var qs = new URLSearchParams(location.search);
  if (qs.get("wallet")) input.value = qs.get("wallet");
  update(true);
})();
