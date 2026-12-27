/* Wide tables and code blocks on the reading pages. The build puts every one in
 * the tab order, because the arrow keys scroll it only while it has the focus.
 * One that fits its column would be a stop with nothing to do, and /api/ has
 * over a hundred code blocks. */
(function () {
  "use strict";
  const prose = document.querySelector(".legal-page");
  if (!prose || !window.ResizeObserver) return;
  const boxes = [...prose.querySelectorAll(".mh-scroll, pre")];
  new ResizeObserver(() => {
    const wide = boxes.map((b) => b.scrollWidth > b.clientWidth + 1);
    boxes.forEach((b, i) => { if (wide[i]) b.setAttribute("tabindex", "0"); else b.removeAttribute("tabindex"); });
  }).observe(prose);
})();
