/* DeFiScoring – Admin: research review queue (#235), /admin/review-queue/.
 *
 * Renders GET /api/v1/review/items and sends actions with the version it
 * shows. The server decides every request: a button is shown only when the
 * answer says this account may use it now, and a refusal is shown as one.
 * All values are set as text, never as markup. Nothing is stored in the browser.
 */
const API = "/api/v1/review/items";
const TYPES = {
  evidence_review_due: "Evidence due for review", override_expiring: "Override expiring", correction_request: "Correction request",
  reconciliation_finding: "Reconciliation finding", withheld_missing_fact: "Withheld: missing fact", model_card_review_due: "Model card due for review",
};
const STATES = { open: "Open", claimed: "Claimed", resolved: "Resolved", dismissed: "Dismissed" };
const ACTIONS = { claim: "Claim", release: "Release", resolve: "Resolve", dismiss: "Dismiss" };
const DONE = { claim: "Claimed.", release: "Released.", resolve: "Resolved.", dismiss: "Dismissed." };
const KINDS = { inclusion_decision: "Inclusion decision", risk_override: "New override", risk_override_revocation: "Revoked override" };
const WHY = {
  role_not_permitted: "Your role cannot act on this type.", claimed_by_other: "Another reviewer holds it.",
  final_state: "Closed.", subject_unknown: "The subject is not in the registry.",
};
const ERRORS = {
  stale_version: "Someone else changed this item first. Nothing was changed. The list now shows its current state.",
  claimed_by_other: "Another reviewer holds this item. Nothing was changed.",
  invalid_transition: "That is not possible in the item's current state. Nothing was changed.",
  forbidden: "Your role cannot do this. Nothing was changed.",
  not_found: "This item no longer exists. Nothing was changed.",
  reason_required: "Give a reason.",
  resolution_link_required: "Choose the kind of record and give its ID.",
  resolution_record_not_found: "No such record exists for this subject. Nothing was changed.",
  resolution_is_the_cause: "That is the record that raised this item. Give the new record that settles it.",
  resolution_kind_not_supported: "That kind of record cannot be linked yet. Nothing was changed.",
};
const FAILED = "The change could not be made. Nothing was recorded. Try again.";
const UNKNOWN = "No answer came back, so it is not known whether the change was made. The list now shows the current state.";

const root = document.getElementById("queue-root"), live = document.getElementById("queue-live");
const query = { state: "", type: "", mine: false, overdue: false, sort: "age" };
let items = [], cursor = null, matched = 0, open = null, busy = false;

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v); else if (k === "text") n.textContent = v; else n.setAttribute(k, v === true ? "" : v);
  }
  n.append(...kids.filter((x) => x != null));
  return n;
}
const say = (t) => { live.textContent = ""; requestAnimationFrame(() => { live.textContent = t; }); };
const when = (ms) => (ms == null ? "None" : new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC");
function age(ms) {
  const h = Math.floor(ms / 3600000);
  return h < 1 ? "under 1 hour" : h < 48 ? `${h} hour${h === 1 ? "" : "s"}` : `${Math.floor(h / 24)} days`;
}
async function send(path, init) {
  try {
    const res = await fetch(path, { credentials: "include", ...init, headers: { accept: "application/json", ...(init?.headers || {}) } });
    let body = null; try { body = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, body };
  } catch { return { status: 0, body: null }; }
}

function gate(status) {
  open = null;
  const [title, text] = status === 401 ? ["Session ended", "Sign in again to continue. Nothing was changed."]
    : status === 403 || status === 404 ? ["Not found", "There is nothing here for this account."]
    : ["Queue unavailable", "The queue could not be loaded. This does not mean that it is empty."];
  root.replaceChildren(el("section", { "data-gate": String(status) }, el("h2", { id: "queue-title", tabindex: "-1", text: title }), el("p", { text }),
    status === 401 ? el("a", { href: "/dashboard/", text: "Sign in from the dashboard" })
      : status === 403 || status === 404 ? null : el("button", { type: "button", class: "ds-admin__btn", onclick: () => load(), text: "Try again" })));
  say(title);
}

async function load({ more = false, focus = null } = {}) {
  const p = new URLSearchParams({ sort: query.sort });
  if (query.state) p.set("state", query.state);
  if (query.type) p.set("type", query.type);
  if (query.mine) p.set("holder", "me");
  if (query.overdue) p.set("overdue", "true");
  if (more) p.set("cursor", cursor);
  const r = await send(`${API}?${p}`);
  if (r.status !== 200 || !Array.isArray(r.body?.items)) return gate(r.status);
  const first = more ? items.length : 0;
  items = more ? items.concat(r.body.items) : r.body.items;
  cursor = r.body.next_cursor; matched = r.body.matched;
  render();
  if (more) document.getElementById(`item-${items[first]?.id}`)?.focus();
  else if (focus) (document.getElementById(focus) || document.getElementById("queue-title")).focus();
  return true;
}

function filters() {
  const pick = (label, key, options) => {
    const s = el("select", { name: key, onchange: (e) => { query[key] = e.target.value; open = null; refilter(e.target.name); } }, ...options.map(([v, t]) => el("option", { value: v, text: t })));
    s.value = query[key];
    return el("label", {}, label, s);
  };
  const tick = (label, key) => el("button", { type: "button", class: "ds-admin__btn", name: key, "aria-pressed": String(query[key]), text: label,
    onclick: () => { query[key] = !query[key]; open = null; refilter(key); } });
  return el("form", { "aria-label": "Filter the queue", onsubmit: (e) => e.preventDefault() },
    pick("State", "state", [["", "Open and claimed"], ...Object.entries(STATES)]),
    pick("Type", "type", [["", "All types"], ...Object.entries(TYPES)]),
    pick("Order", "sort", [["age", "Oldest first"], ["due", "Due first"]]),
    tick("Held by me", "mine"), tick("Overdue", "overdue"));
}
async function refilter(name) {
  if (await load()) { root.querySelector(`form [name="${name}"]`)?.focus(); say(`${matched} item${matched === 1 ? "" : "s"}.`); }
}

function row(i) {
  const acts = i.permissions?.actions || {};
  const allowed = Object.keys(ACTIONS).filter((a) => acts[a]?.allowed);
  const mine = !!acts.release?.allowed;
  const why = allowed.length ? null : WHY[Object.values(acts).find((a) => WHY[a.reason])?.reason] || "Nothing to do here.";
  const cell = (label, ...kids) => el("td", { "data-label": label }, ...kids);
  const tr = el("tr", { "data-item": i.id },
    el("th", { scope: "row", id: `item-${i.id}`, tabindex: "-1" }, el("strong", { text: TYPES[i.type] || i.type }), el("br"), i.subject_id),
    cell("Why", i.reason),
    cell("State", STATES[i.state] || i.state, i.state === "claimed" ? ` by ${mine ? "you" : i.holder}` : "",
      i.resolution ? el("div", { class: "ds-queue__note", text: i.resolution.kind === "dismissed" ? i.resolution.reason : `${KINDS[i.resolution.kind] || i.resolution.kind}: ${i.resolution.id}` }) : null),
    cell("Waiting", age(i.age_ms)),
    cell("Due", when(i.due_at), i.permissions?.overdue ? el("span", { class: "ds-queue__late", text: " Overdue" }) : null),
    cell("Actions", el("div", { class: "ds-queue__actions" },
      ...allowed.map((a) => el("button", { type: "button", class: "ds-admin__btn", id: `${a}-${i.id}`, "aria-label": `${ACTIONS[a]}: ${TYPES[i.type] || i.type}, ${i.subject_id}`, text: ACTIONS[a],
        "aria-expanded": a === "resolve" || a === "dismiss" ? String(open?.id === i.id && open.type === a) : null,
        onclick: () => (a === "resolve" || a === "dismiss" ? toggle(i.id, a) : act(i, { type: a })) })),
      el("button", { type: "button", class: "ds-admin__btn", id: `history-${i.id}`, "aria-expanded": String(open?.id === i.id && open.type === "history"), "aria-label": `History: ${TYPES[i.type] || i.type}, ${i.subject_id}`, text: "History", onclick: () => toggle(i.id, "history") })),
      why ? el("p", { class: "ds-queue__note", text: why }) : null));
  return open?.id === i.id ? [tr, el("tr", { "data-panel": open.type }, el("td", { colspan: "6" }, open.type === "history" ? history() : form(i)))] : [tr];
}

function form(i) {
  const d = open.draft, resolve = open.type === "resolve";
  const keep = (k) => (e) => { d[k] = e.target.value; };
  const kind = resolve ? el("select", { id: "f-kind", onchange: keep("kind") }, el("option", { value: "", text: "Choose" }), ...Object.entries(KINDS).map(([v, t]) => el("option", { value: v, text: t }))) : null;
  if (kind) kind.value = d.kind;
  const id = resolve ? el("input", { id: "f-id", maxlength: "80", autocomplete: "off", oninput: keep("id") }) : null;
  if (id) id.value = d.id;
  const reason = el("textarea", { id: "f-reason", rows: "2", maxlength: "500", oninput: keep("reason") });
  reason.value = d.reason;
  return el("form", { "aria-label": `${ACTIONS[open.type]} this item`, onsubmit: (e) => {
    e.preventDefault();
    const problem = resolve ? (d.kind && d.id.trim() ? null : ["resolution_link_required", d.kind ? "f-id" : "f-kind"]) : d.reason.trim() ? null : ["reason_required", "f-reason"];
    if (problem) { open.error = ERRORS[problem[0]]; render(); document.getElementById(problem[1]).focus(); return; }
    act(i, { type: open.type, ...(d.reason.trim() ? { reason: d.reason.trim() } : {}), ...(resolve ? { resolved_by: { kind: d.kind, id: d.id.trim() } } : {}) });
  } },
    open.error ? el("p", { class: "ds-queue__error", role: "alert", id: "f-error", text: open.error }) : null,
    resolve ? el("p", { class: "ds-queue__note", text: "Link the record that settles this item. The decision itself is made where that record lives." }) : null,
    resolve ? el("label", {}, "Kind of record", kind) : null, resolve ? el("label", {}, "Record ID", id) : null,
    el("label", {}, resolve ? "Note (optional)" : "Reason", reason),
    el("button", { type: "submit", class: "ds-admin__btn", text: ACTIONS[open.type] }),
    el("button", { type: "button", class: "ds-admin__btn", text: "Cancel", onclick: () => toggle(i.id, open.type) }));
}

function history() {
  if (open.entries === undefined) return el("p", { text: "Loading history…" });
  if (!open.entries) return el("p", { class: "ds-queue__error", role: "alert", text: "The history could not be loaded." });
  return el("ol", { "aria-label": "History" }, ...open.entries.map((e) => el("li", { text:
    `${when(e.at)}: ${e.action}${e.refused ? `, refused (${e.refused.replace(/_/g, " ")})` : ""}, by ${e.actor || "unknown"}${e.role ? ` (${e.role})` : ""}${e.reason ? `. ${e.reason}` : ""}` })));
}

async function toggle(id, type) {
  const closing = open?.id === id && open.type === type;
  open = closing ? null : { id, type, draft: { kind: "", id: "", reason: "" }, error: null };
  render();
  if (closing || type === "history") document.getElementById(`${type}-${id}`)?.focus();
  else document.getElementById(type === "resolve" ? "f-kind" : "f-reason").focus();
  if (!closing && type === "history") {
    const mine = open, r = await send(`${API}/${encodeURIComponent(id)}`);
    if (open !== mine) return;
    if (r.status === 401) return gate(401);
    open.entries = r.status === 200 && Array.isArray(r.body?.history) ? r.body.history : null;
    render(); document.getElementById(`history-${id}`)?.focus();
    say(open.entries ? `History: ${open.entries.length} entries.` : "The history could not be loaded.");
  }
}

async function act(i, body) {
  if (busy) return;
  busy = true;
  for (const b of root.querySelectorAll("button")) b.disabled = true;
  const r = await send(`${API}/${encodeURIComponent(i.id)}/actions`, { method: "POST", headers: { "content-type": "application/json", "if-match": String(i.version) }, body: JSON.stringify(body) });
  busy = false;
  if (r.status === 401) return gate(401);
  if (r.status === 200) {
    open = null;
    if (await load({ focus: `item-${i.id}` })) say(DONE[body.type]);
    return;
  }
  const text = r.status === 0 ? UNKNOWN : ERRORS[r.body?.error] || FAILED;
  if (r.status === 422 && open) {               // the entries are kept, so they can be corrected
    open.error = text; render(); document.getElementById(body.type === "resolve" ? "f-id" : "f-reason").focus();
    return;
  }
  if (await load()) { banner(text); say(text); }
}
function banner(text) {
  if (open && !items.some((i) => i.id === open.id && i.permissions.actions?.[open.type]?.allowed)) { open = null; render(); }
  const b = el("p", { class: "ds-queue__error", id: "queue-error", tabindex: "-1", text });
  root.querySelector("form").after(b);
  b.focus();
}

function render() {
  const filtered = query.type || query.mine || query.overdue || query.state;
  root.replaceChildren(
    el("h2", { id: "queue-title", tabindex: "-1", text: "Items waiting for review" }), filters(),
    items.length ? el("table", {},
      el("caption", { text: `${matched} item${matched === 1 ? "" : "s"}${items.length < matched ? `, ${items.length} shown` : ""}` }),
      el("thead", {}, el("tr", {}, ...["Item", "Why", "State", "Waiting", "Due", "Actions"].map((t) => el("th", { scope: "col", text: t })))),
      el("tbody", {}, ...items.flatMap(row)))
      : el("p", { "data-empty": true, text: filtered ? "No item matches these filters." : "No item is waiting." }),
    cursor ? el("button", { type: "button", class: "ds-admin__btn", id: "queue-more", text: "Show more", onclick: () => load({ more: true }) }) : null);
}
load();
