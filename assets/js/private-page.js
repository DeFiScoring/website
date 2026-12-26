/* DeFi Scoring – private-page.js
 *
 * Browsers keep a page in memory and show it again on Back, with everything
 * that was on it (#1043). After signing out, or after someone else signed in,
 * that is another person's data. Pages with auth.js ask the server again; this
 * is for the pages without it. Load it before the scripts that read data.
 *
 * A page that has shown an answer given to a signed-in request is loaded again
 * when it comes back. Any other page is left as it is, as the
 * browser kept it.
 */
(function () {
  var shown = false, native = window.fetch;
  window.fetch = function (input, init) {
    var p = native.apply(window, arguments), c = init && init.credentials;
    if (c === "include" || c === "same-origin") p.then(function (r) { if (r.ok) shown = true; }, function () {});
    return p;
  };
  window.addEventListener("pageshow", function (e) { if (e.persisted && shown) window.location.reload(); });
})();
