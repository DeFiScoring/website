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
 *
 * The same goes for a page open in one tab while the account changes in
 * another: auth.js keeps the id of the account in `defi_session_user`.
 */
(function () {
  var shown = false, native = window.fetch;
  window.fetch = function (input, init) {
    var p = native.apply(window, arguments), c = init && init.credentials;
    if (c === "include" || c === "same-origin") p.then(function (r) { if (r.ok) shown = true; }, function () {});
    return p;
  };
  var WHO = "defi_session_user", who = null;
  try { who = localStorage.getItem(WHO); } catch (e) {}
  window.addEventListener("storage", function (e) {
    if (e.key !== WHO) return;
    if (shown && who && e.newValue !== who) window.location.reload();
    else who = e.newValue;
  });
  window.addEventListener("pageshow", function (e) { if (e.persisted && shown) window.location.reload(); });
})();
