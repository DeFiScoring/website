// Breadcrumb keeps date and index filters (#536): docs/navigation-map.md
(function (w) {
  "use strict";
  function indexHref(saved, asOf) {
    var p = new URLSearchParams(saved || "");
    if (/^\d{4}-\d\d-\d\d$/.test(asOf || "")) {
      if (p.get("as_of") !== asOf) p.delete("page"); // other snapshot, other pages
      p.set("as_of", asOf);
    }
    return "/research/" + (String(p) && "?" + p);
  }
  w.DefiTrail = { indexHref: indexHref };
  var nav = w.document && document.querySelector("[data-rs-crumbs]");
  if (!nav) return;
  function update() {
    var s = "";
    try { s = sessionStorage.getItem("defi.research.index"); } catch (e) { /* blocked: date only */ }
    nav.querySelector("[data-crumb]").href = indexHref(s, nav.dataset.asOf || new URLSearchParams(location.search).get("as_of"));
  }
  update();
  ["pointerover", "pointerdown", "focusin"].forEach(function (t) { nav.addEventListener(t, update); });
})(globalThis);
