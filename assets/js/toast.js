/* DeFiScoring – the message box of every dashboard page:
 *   window.DefiToast(message, kind)   kind: "ok" (default), "warn" or "bad"
 *   window.DefiToast.hide()   takes away a message that is no longer true
 *   window.DefiToast.whyNot(answer, "the rule", "added")   a failure in words
 * One message at a time; "ok" is announced politely, the others at once.
 * Styles: .defi-toast in assets/css/wallet-picker.css.
 * A third argument says which one of many things the message is about, such as
 * the id of a rule. An "ok" about another one does not take away a failure that
 * is still shown: it stands under it.
 */
(function () {
  "use strict";
  // Both live regions are in the page before the first message: one that
  // arrives together with its text is often not announced.
  var box = document.createElement("div");
  box.className = "defi-toast";
  box.innerHTML = '<div><span role="alert"></span><span role="status"></span></div><button type="button" aria-label="Dismiss message">\u00d7</button>';
  document.body.appendChild(box);
  var urgent = box.firstChild.children[0], polite = box.firstChild.children[1], timer, ms, from, subject;

  function clear() { polite.textContent = urgent.textContent = ""; }
  function hide() {
    // Dismissing from the keyboard returns focus to where it came from.
    if (from && from.isConnected && box.contains(document.activeElement)) from.focus();
    box.classList.remove("is-show");
    clearTimeout(timer);
    timer = setTimeout(clear, 300); // after the fade
  }
  // The clock stops while a pointer or focus is on the message, and leaving
  // it gives the full reading time again.
  function wait() {
    clearTimeout(timer);
    timer = setTimeout(function () { if (box.matches(":hover, :focus-within")) wait(); else hide(); }, ms);
  }

  box.lastChild.addEventListener("click", hide);
  box.addEventListener("focusin", function (e) { if (!box.contains(e.relatedTarget)) from = e.relatedTarget; });
  ["mouseleave", "focusout"].forEach(function (type) {
    box.addEventListener(type, function () { if (box.classList.contains("is-show")) wait(); });
  });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !e.defaultPrevented) hide(); });

  window.DefiToast = function (message, kind, id) {
    var ok = !kind || kind === "ok";
    var under = ok && id !== subject && urgent.textContent && box.classList.contains("is-show");
    if (!under) {
      clear();
      subject = id;
      box.className = "defi-toast is-show defi-toast--" + (kind || "ok");
    }
    (ok ? polite : urgent).textContent = message;
    ms = (ok && !under ? 5000 : 9000) + 80 * (urgent.textContent + polite.textContent).length;
    wait();
  };
  window.DefiToast.hide = hide;

  // The code stays in the console. No status means that no answer came, which
  // is not a refusal: the change may have reached the server.
  window.DefiToast.whyNot = function (answer, what, done) {
    console.warn("[dashboard] " + what + " not " + done + ":", answer.__status, answer.error, answer.reason || "");
    if (!answer.__status) return "No answer from DeFi Scoring, so we can't tell whether " + what + " was " + done + ". Check your connection and try again.";
    return what[0].toUpperCase() + what.slice(1) + " was not " + done + (answer.__status === 401
      ? " because your session has ended. Sign in again first."
      : " because of a problem on our side. Try again in a few minutes.");
  };
})();
