/* DeFiScoring – Admin: Blockchain nodes page (#244). Read-only: GET requests only, to the #359 node routes and the #357 audit route. */
import { renderFleet, renderNodeDetail, renderGate, renderAuditReceipts, fromEnrollmentList, fromEnrollmentDetail, withStoredHealth } from "./admin-nodes-view.js";
const root = document.getElementById("nodes-root");
const id = new URLSearchParams(location.search).get("id");
const narrow = window.matchMedia("(max-width: 480px)").matches ? "390" : "desktop";
async function get(path) {
  const res = await fetch(path, { credentials: "include", headers: { accept: "application/json" } });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return res.ok ? { json: body } : { status: res.status, body };
}
try {
  const r = await get(id ? "/api/admin/nodes/" + encodeURIComponent(id) : "/api/admin/nodes");
  if (r.status) root.innerHTML = renderGate(r.status, r.body);
  else if (id) {
    let html = renderNodeDetail(withStoredHealth(fromEnrollmentDetail(r.json, { width: narrow }), r.json.health), { history: r.json.history || [] });
    const audit = await get("/api/admin/audit?verify=1&target=" + encodeURIComponent(id));
    if (!audit.status) html += renderAuditReceipts(audit.json);
    else if (audit.status === 401) html = renderGate(401);
    else html += `<p class="ds-nodes__note">Audit receipts need the audit.read permission.</p>`;
    root.innerHTML = html;
  } else {
    root.innerHTML = renderFleet({ ...withStoredHealth(fromEnrollmentList(r.json), r.json.health), width: narrow });
    for (const row of root.querySelectorAll("tr[data-endpoint] th")) {
      const a = document.createElement("a");
      a.href = "?id=" + encodeURIComponent(row.parentElement.dataset.endpoint);
      a.textContent = row.textContent;
      row.replaceChildren(a);
    }
  }
  // Signing in leads back to this page, not only to the console.
  for (const a of root.querySelectorAll("a[data-sign-in]")) a.href = "/account/?next=" + encodeURIComponent(location.pathname + location.search);
} catch { root.innerHTML = renderGate("unavailable"); }
