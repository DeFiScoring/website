/* DeFiScoring – Admin: reviewer incidents (#232), /admin/review-incidents/.
 *
 * Lists GET /api/v1/review/incidents with filters and acknowledges several at
 * once, each with the version it was shown at. One incident is reviewed at
 * /research/review/incident/. The server decides every request and answers
 * for each incident on its own.
 */
import { el, age, send, announcer, showGate } from "./admin-review-common.js";

const API = "/api/v1/review/incidents", MAX = 50;
const STATUS = { open: "Open", reopened: "Reopened", acknowledged: "Acknowledged", dispositioned: "Dispositioned" };
const SEVERITY = { critical: "Critical", warning: "Warning", info: "Info" };
const KIND = { rating: "Rating changed", coverage: "Data missing", override: "Override expired" };
const ATTRIBUTION = { complete: "Complete", partial: "Partial", unavailable: "Cannot attribute", none: "Not a rating change" };
const SUBJECT = { asset: "Asset", deployment: "Deployment", collection: "Collection", entity: "Entity", protocol: "Protocol", other: "Other" };
const WHY = { stale_version: "changed in the meantime", invalid_transition: "no longer open", out_of_scope: "outside your scope", not_found: "not found" };
const ACTIVE = "open,reopened,acknowledged";

const root = document.getElementById("queue-root"), say = announcer(document.getElementById("queue-live"));
const query = { status: ACTIVE, severity: "", subject_type: "", attribution: "", assignee: "", sort: "-opened_at" };
const chosen = new Map();   // id → version as shown
let items = [], cursor = null, matched = 0, busy = false;
const canAck = (i) => i.status === "open" || i.status === "reopened";

async function load({ more = false } = {}) {
  const p = new URLSearchParams(Object.entries(query).filter(([, v]) => v));
  if (more) p.set("cursor", cursor);
  const r = await send(`${API}?${p}`);
  if (r.status !== 200 || !Array.isArray(r.body?.incidents)) { chosen.clear(); showGate(root, say, r.status, { title: "list of incidents", retry: () => load() }); return false; }
  const first = more ? items.length : 0;
  items = more ? items.concat(r.body.incidents) : r.body.incidents;
  cursor = r.body.next_cursor; matched = r.body.matched;
  if (!more) chosen.clear();
  render();
  if (more) document.getElementById(`open-${items[first]?.id}`)?.focus();
  return true;
}

function filters() {
  const pick = (label, key, options) => {
    const s = el("select", { name: key, onchange: async (e) => { query[key] = e.target.value; if (await load()) { root.querySelector(`[name="${key}"]`).focus(); say(`${matched} incident${matched === 1 ? "" : "s"}.`); } } },
      ...options.map(([v, t]) => el("option", { value: v, text: t })));
    s.value = query[key];
    return el("label", {}, label, s);
  };
  return el("form", { "aria-label": "Filter the incidents", onsubmit: (e) => e.preventDefault() },
    pick("Status", "status", [[ACTIVE, "Not dispositioned"], ...Object.entries(STATUS), ["", "All"]]),
    pick("Severity", "severity", [["", "All"], ...Object.entries(SEVERITY)]),
    pick("Subject", "subject_type", [["", "All"], ...Object.entries(SUBJECT)]),
    pick("Attribution", "attribution", [["", "All"], ...Object.entries(ATTRIBUTION)]),
    pick("Assigned", "assignee", [["", "Anyone"], ["none", "Nobody"]]),
    pick("Order", "sort", [["-opened_at", "Newest first"], ["opened_at", "Oldest first"], ["-last_event_at", "Latest event first"], ["-severity", "Most severe first"]]));
}

function row(i) {
  const cell = (label, ...kids) => el("td", { "data-label": label }, ...kids);
  const name = `${KIND[i.kind] || i.kind}, ${i.subject.id}`;
  const box = canAck(i) ? el("input", { type: "checkbox", id: `pick-${i.id}`, "aria-label": `Select: ${name}`, onchange: (e) => {
    if (e.target.checked) chosen.set(i.id, i.version); else chosen.delete(i.id);
    count();
  } }) : null;
  if (box) box.checked = chosen.has(i.id);
  return el("tr", { "data-incident": i.id },
    el("th", { scope: "row" }, box ? el("label", { class: "ds-queue__pick" }, box) : null,
      el("a", { id: `open-${i.id}`, href: `/research/review/incident/?id=${encodeURIComponent(i.id)}`, text: KIND[i.kind] || i.kind }), el("br"), i.subject.id),
    cell("Severity", SEVERITY[i.severity] || String(i.severity)), cell("Status", STATUS[i.status] || i.status), cell("Attribution", ATTRIBUTION[i.attribution] || i.attribution),
    cell("Events", String(i.event_count)), cell("Open for", age(i.age_ms)), cell("Assigned to", i.assignee || "Nobody"));
}

function count() {
  const b = document.getElementById("ack");
  b.textContent = chosen.size ? `Acknowledge ${chosen.size} selected` : "Acknowledge selected";
  b.setAttribute("aria-disabled", String(!chosen.size));
}

async function acknowledge() {
  if (busy) return;
  if (!chosen.size) return say("Select an incident first.");
  if (chosen.size > MAX) return result(`At most ${MAX} at a time. Nothing was sent.`);
  busy = true;
  const r = await send(`${API}/acknowledge`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ targets: [...chosen].map(([id, if_match]) => ({ id, if_match })) }) });
  busy = false;
  if (r.status === 401 || r.status === 403) return showGate(root, say, r.status, { title: "list of incidents", retry: () => load() });
  const known = Array.isArray(r.body?.results);
  const subject = new Map(items.map((i) => [i.id, i.subject.id]));
  if (!(await load())) return;
  if (!known) return result("It is not known whether the change was made. The list now shows the current state.");
  const refused = r.body.results.filter((x) => x.status !== 200);
  result(`${r.body.applied} acknowledged.` + (refused.length ? ` ${refused.length} not changed: ${refused.map((x) => `${subject.get(x.id) || x.id} (${WHY[x.error] || x.error})`).join(", ")}.` : ""), refused.length > 0);
}
function result(text, error = true) {
  document.getElementById("queue-error")?.remove();
  const b = el("p", { class: error ? "ds-queue__error" : "ds-queue__note", id: "queue-error", tabindex: "-1", text });
  root.querySelector("form").after(b);
  b.focus(); say(text);
}

function render() {
  root.replaceChildren(
    el("h2", { id: "queue-title", tabindex: "-1", text: "Incidents to review" }), filters(),
    items.length ? el("table", {},
      el("caption", { text: `${matched} incident${matched === 1 ? "" : "s"}${items.length < matched ? `, ${items.length} shown` : ""}` }),
      el("thead", {}, el("tr", {}, ...["Incident", "Severity", "Status", "Attribution", "Events", "Open for", "Assigned to"].map((t) => el("th", { scope: "col", text: t })))),
      el("tbody", {}, ...items.map(row)))
      : el("p", { "data-empty": true, text: query.status === ACTIVE && !query.severity && !query.subject_type && !query.attribution && !query.assignee ? "No incident is waiting." : "No incident matches these filters." }),
    el("div", { class: "ds-queue__actions" },
      items.some(canAck) ? el("button", { type: "button", class: "ds-admin__btn", id: "ack", "aria-disabled": "true", onclick: acknowledge, text: "Acknowledge selected" }) : null,
      cursor ? el("button", { type: "button", class: "ds-admin__btn", id: "queue-more", text: "Show more", onclick: () => load({ more: true }) }) : null));
  if (items.some(canAck)) count();
}
load();
