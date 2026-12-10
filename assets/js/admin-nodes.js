/* DeFiScoring – Admin: Blockchain nodes page (#244). Read-only: GET requests to the #359 read routes only. */
import { renderFleet, renderNodeDetail, renderGate, fromEnrollmentList, fromEnrollmentDetail } from "./admin-nodes-view.js";
// Read-only: this page only issues GET requests to the #359 read routes.
const root = document.getElementById("nodes-root");
const id = new URLSearchParams(location.search).get("id");
const narrow = window.matchMedia("(max-width: 480px)").matches ? "390" : "desktop";
async function get(path) {
  const res = await fetch(path, { credentials: "include", headers: { accept: "application/json" } });
  if (!res.ok) return { status: res.status };
  return { json: await res.json() };
}
try {
  const r = await get(id ? "/api/admin/nodes/" + encodeURIComponent(id) : "/api/admin/nodes");
  if (r.status) root.innerHTML = renderGate(r.status);
  else if (id) root.innerHTML = renderNodeDetail(fromEnrollmentDetail(r.json, { width: narrow }), { history: r.json.history || [] });
  else {
    root.innerHTML = renderFleet({ ...fromEnrollmentList(r.json), width: narrow });
    for (const row of root.querySelectorAll("tr[data-endpoint] th")) {
      const a = document.createElement("a");
      a.href = "?id=" + encodeURIComponent(row.parentElement.dataset.endpoint);
      a.textContent = row.textContent;
      row.replaceChildren(a);
    }
  }
} catch { root.innerHTML = renderGate("unavailable"); }
