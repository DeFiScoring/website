/* The reading pages: legal texts, API reference and methodology. Everything
 * here adds to a page that already works without it. */
(function () {
  "use strict";
  const prose = document.querySelector(".legal-page");
  if (!prose) return;

  // Wide tables and code blocks. The build puts every one in the tab order,
  // because the arrow keys scroll it only while it has the focus. One that fits
  // its column would be a stop with nothing to do, and /api/ has over a hundred
  // code blocks.
  if (window.ResizeObserver) {
    const boxes = [...prose.querySelectorAll(".mh-scroll, pre")];
    new ResizeObserver(() => {
      const wide = boxes.map((b) => b.scrollWidth > b.clientWidth + 1);
      boxes.forEach((b, i) => { if (wide[i]) b.setAttribute("tabindex", "0"); else b.removeAttribute("tabindex"); });
    }).observe(prose);
  }

  // A button that copies a sample exactly as it is in the page.
  const said = document.createElement("div");
  said.className = "doc-code__said";
  said.setAttribute("role", "status");
  let reset = null;
  prose.querySelectorAll(".doc-code").forEach((head) => {
    const pre = head.parentElement.querySelector("pre");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ds-btn ds-btn--ghost-sm doc-code__copy";
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy " + head.textContent + ", " + pre.getAttribute("aria-label"));
    button.addEventListener("click", async () => {
      if (reset) reset();
      let word = "Copied", line = "Copied to the clipboard.";
      try {
        await navigator.clipboard.writeText(pre.textContent.replace(/\n$/, ""));
      } catch (err) {
        // No clipboard here, or no permission: leave the sample selected.
        getSelection().selectAllChildren(pre);
        word = "Not copied";
        line = "Not copied. The sample is selected, so you can copy it yourself.";
      }
      button.textContent = word;
      said.textContent = line;
      const timer = setTimeout(() => reset && reset(), 4000);
      reset = () => { clearTimeout(timer); button.textContent = "Copy"; said.textContent = ""; reset = null; };
    });
    head.append(button);
  });
  prose.append(said);

  // The contents list of a long document: mark the section being read. The
  // focus stays where it is.
  const toc = prose.querySelector(".doc-toc");
  if (!toc) return;
  const rail = toc.querySelector(".doc-toc__box");
  const fold = toc.querySelector(".doc-toc__fold");
  const here = document.querySelector("[data-doc-here]");
  const links = new Map();
  toc.querySelectorAll("a").forEach((a) => {
    const id = decodeURIComponent(a.hash.slice(1));
    links.set(id, (links.get(id) || []).concat(a));
  });
  const headings = [...links.keys()].map((id) => document.getElementById(id)).filter(Boolean);
  let current = null;

  function mark() {
    // A heading that a link has just opened stands 88px down, below the header.
    let next = null;
    for (const h of headings) { if (h.getBoundingClientRect().top > 120) break; next = h; }
    // The last sections cannot reach the top. At the end of the page the one
    // that a link has opened counts, or else the last one.
    if (scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2) {
      const opened = headings.find((h) => h.id === decodeURIComponent(location.hash.slice(1)));
      next = opened && opened.getBoundingClientRect().top >= 0 ? opened : headings[headings.length - 1];
    }
    if (next === current) return;
    if (current) links.get(current.id).forEach((a) => a.removeAttribute("aria-current"));
    current = next;
    if (here) here.textContent = next ? next.textContent : "";
    if (!next) return;
    links.get(next.id).forEach((a) => a.setAttribute("aria-current", "location"));
    // Keep the mark in view, unless the reader is using the list.
    const a = rail && rail.querySelector("a[aria-current]");
    if (!a || rail.matches(":hover, :focus-within")) return;
    const box = rail.getBoundingClientRect(), row = a.getBoundingClientRect();
    if (row.top < box.top + 40 || row.bottom > box.bottom - 40) rail.scrollTop += row.top - box.top - box.height / 3;
  }
  let waiting = false;
  function soon() {
    if (waiting) return;
    waiting = true;
    requestAnimationFrame(() => { waiting = false; mark(); });
  }
  window.addEventListener("scroll", soon, { passive: true });
  window.addEventListener("resize", soon);
  mark();

  // "Contents" links to the summary of the fold, which takes the focus. Here it
  // opens the list too.
  document.querySelector("[data-doc-contents]")?.addEventListener("click", () => { fold.open = true; });
})();
