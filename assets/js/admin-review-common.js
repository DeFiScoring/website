/* DeFiScoring – shared by the staff review pages /admin/review-queue/ (#235)
 * and /admin/review-incidents/ (#232). Values are set as text, never as markup.
 */
export function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v); else if (k === "text") n.textContent = v; else n.setAttribute(k, v === true ? "" : v);
  }
  n.append(...kids.filter((x) => x != null));
  return n;
}
export const when = (ms) => (ms == null ? "None" : new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC");
export function age(ms) {
  const h = Math.floor(ms / 3600000);
  return h < 1 ? "under 1 hour" : h < 48 ? `${h} hour${h === 1 ? "" : "s"}` : `${Math.floor(h / 24)} days`;
}
export async function send(path, init) {
  try {
    const res = await fetch(path, { credentials: "include", ...init, headers: { accept: "application/json", ...(init?.headers || {}) } });
    let body = null; try { body = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, body };
  } catch { return { status: 0, body: null }; }
}

/** Announces in a live region, also when the same words come twice. */
export const announcer = (live) => (t) => { live.textContent = ""; requestAnimationFrame(() => { live.textContent = t; }); };

/** Replaces the page when there is no list to show. 403 and 404 read the same. */
export function showGate(root, say, status, { title, retry }) {
  const hidden = status === 403 || status === 404;
  const [head, text] = status === 401 ? ["Session ended", "Sign in again to continue. Nothing was changed."]
    : hidden ? ["Not found", "There is nothing here for this account."]
    : [title[0].toUpperCase() + title.slice(1) + " unavailable", `The ${title} could not be loaded. This does not mean that it is empty.`];
  root.replaceChildren(el("section", { "data-gate": String(status) }, el("h2", { id: "queue-title", tabindex: "-1", text: head }), el("p", { text }),
    status === 401 ? el("a", { href: "/dashboard/", text: "Sign in from the dashboard" })
      : hidden ? null : el("button", { type: "button", class: "ds-admin__btn", onclick: retry, text: "Try again" })));
  say(head);
}
