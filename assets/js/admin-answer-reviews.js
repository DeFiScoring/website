/* DeFiScoring – Admin: the answer review page (#806). Nothing is kept in the browser. */
import { refusalText, renderItem, renderQueue } from "./admin-answer-reviews-view.js";
import { renderReadGate } from "./admin-universe-view.js";

const root = document.getElementById("ar-root"), status = document.getElementById("ar-status"), $ = (s) => root.querySelector(s);
const FIELDS = { explanation: "#ar-explanation", corrected_text: "#ar-corrected", statement_id: "#ar-statement", outcome: "#ar-outcome" };
let busy = false;

async function api(path, body) {
  try {
    const res = await fetch("/api/admin/answer-reviews" + path, { method: body ? "POST" : "GET", cache: "no-store", credentials: "include", headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch { return { status: 0, body: null }; }
}

async function queue(words = "") {
  const r = await api("");
  root.innerHTML = renderQueue(r.body, r.status || 503);
  status.textContent = words;
  if (words) status.focus();
}

function showItem(r) {
  if (r.status !== 200) { root.innerHTML = renderReadGate(r.status || 503, { what: "This review" }); return; }
  root.innerHTML = renderItem(r.body);
  status.textContent = "";
  $("#ar-item")?.focus();
}

async function decide(form) {
  const v = (id) => $(id).value.trim(), outcome = v("#ar-outcome"), reworded = outcome === "reworded";
  const r = await api(`/${form.dataset.id}/decide`, { version: Number(form.dataset.version), outcome, statement_id: v("#ar-statement") || null, explanation: v("#ar-explanation"), ...(reworded ? { corrected_text: v("#ar-corrected") } : {}) });
  if (r.status === 200) return queue("Your decision was recorded. The member sees it with the answer.");
  const no = refusalText(r.status, r.body);
  if (r.status === 401) root.innerHTML = renderReadGate(401); // the answer is not this visitor's to see any more
  status.textContent = no.text;
  (no.field ? $(FIELDS[no.field]) : status).focus();
}

const once = async (work) => { if (busy) return; busy = true; try { await work(); } finally { busy = false; } };
root.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  once(async () => {
    if (b.dataset.act === "queue") return queue("Back at the queue.");
    if (b.dataset.act === "open") return showItem(await api("/" + b.dataset.id));
    const r = await api(`/${b.dataset.id}/take`, { version: Number(b.dataset.version) });
    return r.status === 200 ? showItem(r) : queue(refusalText(r.status, r.body).text);
  });
});
root.addEventListener("change", (e) => { if (e.target.id === "ar-outcome") $("#ar-words").hidden = e.target.value !== "reworded"; });
root.addEventListener("submit", (e) => { e.preventDefault(); once(() => decide(e.target)); });
// Leaving empties the page, so Back never brings an answer from someone's portfolio with it.
addEventListener("pagehide", () => { root.innerHTML = "<p>Loading…</p>"; });
addEventListener("pageshow", (e) => { if (e.persisted) queue(); });
queue();
