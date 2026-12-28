/* The header menu of the public pages on narrow screens (_includes/site-header.html).
 * It behaves like the dashboard drawer (_layouts/dashboard.html): focus moves
 * into it on open, and Escape, a click outside or leaving it with Tab closes it
 * and brings focus back to the button. Pure vanilla JS, no build step. */
(function () {
  "use strict";

  const toggle = document.querySelector("[data-ds-menu-toggle]");
  const links = document.querySelector(".ds-nav__links");
  if (!toggle || !links) return;

  const isOpen = () => links.classList.contains("is-open");
  const inMenu = (el) => links.contains(el) || toggle.contains(el);

  function set(open) {
    links.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
  }
  function open() {
    set(true);
    links.scrollTop = 0;
    links.querySelector("a").focus();
  }
  function close(returnFocus) {
    if (!isOpen()) return;
    set(false);
    if (returnFocus) toggle.focus();
  }

  toggle.addEventListener("click", () => (isOpen() ? close(true) : open()));
  // The link goes somewhere, so there is nothing to return to.
  links.addEventListener("click", (e) => { if (e.target.closest("a")) close(false); });

  document.addEventListener("click", (e) => {
    if (inMenu(e.target)) return;
    // A click on another control has already moved focus there. It stays.
    const at = document.activeElement;
    close(!at || at === document.body || inMenu(at));
  });
  // Focus can also be moved out by a script or a screen reader.
  document.addEventListener("focusin", (e) => { if (!inMenu(e.target)) close(false); });

  document.addEventListener("keydown", (e) => {
    if (!isOpen()) return;
    if (e.key === "Escape") { close(true); return; }
    if (e.key !== "Tab") return;
    const all = links.querySelectorAll("a");
    const edge = e.shiftKey ? toggle : all[all.length - 1];
    if (document.activeElement === edge) { e.preventDefault(); close(true); }
  });

  // The button is there only while the links do not fit in one row. A menu
  // left open must not outlive a resize or a rotation (landing.css).
  window.addEventListener("resize", () => {
    if (isOpen() && getComputedStyle(toggle).display === "none") close(false);
  });
})();
