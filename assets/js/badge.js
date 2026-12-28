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
  var input = document.getElementById("badge-addr");
  var preview = document.getElementById("badge-preview");
  var img = document.getElementById("badge-img");
  var snippets = document.getElementById("badge-snippets");
  var snipMd = document.getElementById("snip-md");
  var snipHtml = document.getElementById("snip-html");
  var snipBb = document.getElementById("snip-bb");
  var shareBlock = document.getElementById("share-card-block");
  var snipShare = document.getElementById("snip-share");
  var shareImg = document.getElementById("share-img");
  function update() {
    var v = input.value.trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(v)) {
      preview.style.display = "none"; snippets.style.display = "none";
      shareBlock.style.display = "none"; return;
    }
    var badgePath = BADGE_BASE + v + ".svg";       // preview, same-origin
    var badgeUrl  = ORIGIN + badgePath;            // snippets, absolute
    var profileUrl = ORIGIN + "/dashboard/score/?wallet=" + v;
    img.src = badgePath;
    preview.style.display = "";
    snippets.style.display = "";
    snipMd.textContent  = "[![DeFi Score](" + badgeUrl + ")](" + profileUrl + ")";
    snipHtml.textContent = '<a href="' + profileUrl + '"><img src="' + badgeUrl + '" alt="DeFi Score" /></a>';
    snipBb.textContent  = "[url=" + profileUrl + "][img]" + badgeUrl + "[/img][/url]";
    snipShare.textContent = ORIGIN + "/share/" + v;
    shareImg.src = "/card/" + v + ".svg";
    shareBlock.style.display = "";
  }
  input.addEventListener("input", update);
  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest("[data-copy]");
    if (!btn) return;
    var which = btn.dataset.copy;
    var text = which === "md" ? snipMd.textContent
             : which === "html" ? snipHtml.textContent
             : which === "share" ? snipShare.textContent
             : snipBb.textContent;
    navigator.clipboard.writeText(text).then(function () {
      var orig = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(function () { btn.textContent = orig; }, 1200);
    });
  });
  // Pre-fill from ?wallet= or signed-in user later
  var qs = new URLSearchParams(location.search);
  if (qs.get("wallet")) { input.value = qs.get("wallet"); update(); }
})();
