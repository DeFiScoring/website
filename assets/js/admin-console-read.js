/* DeFiScoring – Admin: loads one read-only console page (#244, #241).
 * The page names its view in data-view; the renderer owns every state,
 * failure included. GET requests only. */
import { renderReadGate } from "./admin-universe-view.js";

const VIEWS = {
  models: () => import("./admin-models-view.js").then((m) => m.renderModels),
  incidents: () => import("./admin-incidents-view.js").then((m) => m.renderIncidents),
  universe: () => import("./admin-universe-view.js").then((m) => m.renderUniverse),
};
const root = document.getElementById("read-root"), view = root.dataset.view;
try {
  const [render, res] = await Promise.all([VIEWS[view](), fetch("/api/admin/" + view, { credentials: "include", headers: { accept: "application/json" } })]);
  const body = await res.json().catch(() => null);
  root.innerHTML = render(body, { httpStatus: res.status });
  // Signing in leads back to this page, not only to the console.
  for (const a of root.querySelectorAll("a[data-sign-in]")) a.href = "/account/?next=" + encodeURIComponent(location.pathname + location.search);
  // A wide table scrolls in its own box, which the keyboard can reach.
  for (const t of root.querySelectorAll("table")) {
    const box = document.createElement("div");
    box.className = "ds-admin__table-wrap ds-admin-read__scroll";
    box.tabIndex = 0;
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", t.caption?.textContent.trim() || "Table");
    t.replaceWith(box);
    box.append(t);
  }
} catch { root.innerHTML = renderReadGate(503); }
