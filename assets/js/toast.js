/* DeFiScoring – the message box of every dashboard page:
 *   window.DefiToast(message, kind)   kind: "ok" (default), "warn" or "bad"
 * One message at a time; "ok" is announced politely, the others at once.
 * Styles: .defi-toast in assets/css/wallet-picker.css.
 */
(function () {
  "use strict";
  // Both live regions are in the page before the first message: one that
  // arrives together with its text is often not announced.
  var box = document.createElement("div");
  box.className = "defi-toast";
  box.innerHTML = '<span role="status"></span><span role="alert"></span><button type="button" aria-label="Dismiss message">\u00d7</button>';
  document.body.appendChild(box);
  var polite = box.children[0], urgent = box.children[1], timer, ms, from;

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

  box.children[2].addEventListener("click", hide);
  box.addEventListener("focusin", function (e) { if (!box.contains(e.relatedTarget)) from = e.relatedTarget; });
  ["mouseleave", "focusout"].forEach(function (type) {
    box.addEventListener(type, function () { if (box.classList.contains("is-show")) wait(); });
  });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !e.defaultPrevented) hide(); });

  window.DefiToast = function (message, kind) {
    var ok = !kind || kind === "ok";
    clear();
    (ok ? polite : urgent).textContent = message;
    ms = (ok ? 5000 : 9000) + 80 * String(message).length;
    box.className = "defi-toast is-show defi-toast--" + (kind || "ok");
    wait();
  };
})();
