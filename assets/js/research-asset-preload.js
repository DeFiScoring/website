/*
 * Asset detail: start the data downloads before the page scripts finish (#537).
 *
 * Loaded async, first on /research/asset/. On a slow phone the page's
 * deferred scripts take seconds to arrive, and research-source.js only asks
 * for the asset record once they have all run. This file runs as soon as it
 * arrives and adds <link rel="preload" as="fetch"> hints for the fixture files
 * the page is about to ask for, so those downloads overlap the scripts. The
 * browser hands the preloaded responses to research-source.js's own request:
 * no data passes through this file, and nothing else reads what it does.
 *
 * Fixture mode only, and only for a well-formed ?id= (the same pattern
 * research-source.js accepts). In live mode (window.DEFI_RESEARCH_LIVE) or
 * with ?symbol= it does nothing. If a hint is never used the browser drops it.
 */
(function () {
  if (window.DEFI_RESEARCH_LIVE === true || !document.head) return;
  var id = new URLSearchParams(location.search).get("id") || "";
  if (!/^(ast|col)_[0-9a-hjkmnp-tv-z]{26}$/.test(id)) return;
  var dir = "/assets/fixtures/research/";
  // The asset record draws the page; the manifest and peer groups feed the
  // peers section, which loads after it.
  [dir + "assets/" + id + ".json", dir + "index.json", dir + "peer-groups.json"].forEach(function (href) {
    var l = document.createElement("link");
    l.rel = "preload"; l.as = "fetch"; l.crossOrigin = "anonymous"; l.href = href;
    document.head.appendChild(l);
  });
})();
