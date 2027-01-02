// The page (#1883). It shows what session.mjs answers and decides nothing.
// Text goes in as text, never as markup. Nothing is stored or sent.
import { CHAINS, ERRORS } from "../chain-history-spec.mjs";
import { statementCsv } from "../../tools/history/account/statement.js";
import { MEMBERS, OVERLAP_MS, PROJECTS, createSession } from "./session.mjs";
import { LANGUAGES, snippet } from "./snippets.mjs";
import { ADVICE, AGE, CHARGE, DATA, GAP, LINE, READ, SAY, SOURCE } from "./words.mjs";

const s = createSession(), $ = (id) => document.getElementById(id), DAY = 86_400_000;
const GROUPS = { basic: ["eth_getBlockByNumber", "eth_getBlockByHash", "eth_getTransactionByHash", "eth_getTransactionReceipt"], events: ["eth_getLogs", "transfers"], state: ["eth_getBalance", "eth_getTransactionCount", "eth_getCode", "eth_getStorageAt"] };
const raw = new Map();   // key id → key, in this tab only, because the page is also the caller
let draft = null, last = null, statement = null;

const el = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text ?? "", ...props });
const option = (value, text) => el("option", text, { value });
const fill = (id, nodes) => $(id).replaceChildren(...nodes);
const say = (id, r, good) => { $(id).textContent = r.ok ? good : SAY[r.code] ?? r.code; return r.ok; };
const facts = (id, rows) => fill(id, rows.flatMap(([k, v]) => [el("dt", k), el("dd", v)]));
const credits = (n) => `${n} ${Math.abs(n) === 1 ? "credit" : "credits"}`;
const utc = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const project = (id) => PROJECTS.find((p) => p.id === id)?.name ?? "—";
const chain = (id) => CHAINS.find((c) => c.id === id).name;
const scopeName = (x) => (x === "organization" ? "All projects" : project(x.slice(8)));
const example = () => s.examples($("network").value).find((e) => e.id === $("example").value);
const on = (id, event, run) => $(id).addEventListener(event, (e) => { if (event === "submit") e.preventDefault(); return run(e); });
const button = (text, name, run) => { const b = el("button", text, { type: "button" }); b.setAttribute("aria-label", name); b.addEventListener("click", run); return b; };

async function showCoverage() {
  const c = await s.coverage($("network").value);
  facts("facts", [["Final up to block", c.checkpoint], ["Counted as final", `by the network's own finality mark${c.rollup ? ", after its data is final on Ethereum" : ""}. Rule version ${c.policy_version}`], ["Source", `${SOURCE[c.source_class[0]]} (sample)`], ["Rights record", `${c.rights_revision} (sample)`],
    ["Answers kept", `at most ${c.retention_s / 3600} hour (sample)`], ["Recent speed", "not measured. No service runs"]]);
  const span = (r) => (r.from === r.to ? r.from : `${r.from} to ${r.to}`);
  fill("methods", c.methods.map((m) => {
    const li = el("li"); li.append(el("strong", DATA[m.method] + ": "), m.ranges.length && m.age !== "not_measured" ? `blocks ${m.ranges.map(span).join(", ")}.` : m.ranges.length ? `blocks ${m.ranges.map(span).join(", ")} are ${GAP.not_checked}, so they are not served.` : "nothing measured, so nothing is served.");
    for (const g of m.gaps) li.append(` Missing ${span(g)}: ${GAP[g.reason]}.`);
    if (m.measured_at) li.append(` Checked ${utc(Date.parse(m.measured_at))} (${AGE[m.age]}).`);
    return li;
  }));
}
function showCost() {
  const n = Number($("calls").value), p = $("calls").value === "" ? null : s.preview($("price-method").value, n);
  $("cost").textContent = p ? `Example: ${credits(p.credits)} for ${p.calls} ${p.calls === 1 ? "answer" : "answers"}, ${credits(p.credits_each)} each. This is the most it can cost. A stored answer costs the same. You may repeat a paid request ${p.repeats.free} times within ${p.repeats.within_s / 3600} hours for free.` : "Enter a whole number from 1.";
}
function showRequest() {
  const e = example(), p = s.preview(e.method, 1);
  $("before").textContent = `Example price: ${credits(p.credits)} for an answer, nothing for a refusal.`;
  $("code").textContent = snippet($("language").value, e);
  $("copy-status").textContent = "";
}
function showKeys() {
  const may = s.account.can(s.actor, "manage_keys"), r = s.account.keys(s.actor), list = r.ok ? r.keys : [], chosen = $("use-key").value;
  const words = { active: "active", ending: "ends soon", expired: "ended", revoked: "revoked", maker_removed: "ended, because its maker lost the right to manage keys", project_closed: "ended, because its project is closed" };
  fill("keys", list.map((k) => {
    const li = el("li"), act = el("div", "", { className: "actions" }), name = `${k.label}, ending in ${k.ending_in}`;
    li.append(el("strong", k.label), ` …${k.ending_in}: ${words[k.state]}. ${project(k.project)}. ${k.chains.map(chain).join(", ")}. Until ${utc(k.expires_at)}.`);
    if (k.state === "active") act.append(button("Replace", `Replace ${name}`, () => replace(k.id)));
    if (["active", "ending"].includes(k.state)) act.append(button("Revoke", `Revoke ${name}`, () => { say("key-status", s.account.revokeKey(s.actor, k.id), `${name} is revoked. The next request with it is refused.`); hideSecret(); showKeys(); $("key-status").focus(); }));
    if (act.children.length) li.append(act);
    return li;
  }));
  // The page keeps every key it made, so that an ended one can be tried too.
  // A role without key rights is offered none.
  const ids = may ? [...raw.keys()].reverse() : [];
  fill("use-key", [...ids.map((id) => { const k = list.find((x) => x.id === id); return option(id, k ? `${k.label} …${k.ending_in}` : `Key …${raw.get(id).key.slice(-4)}`); }), option("", "No key")]);
  if (ids.includes(chosen)) $("use-key").value = chosen;
}
function hideSecret() { $("once").hidden = true; $("secret").textContent = ""; }
function issued(r, text) {
  if (!say("key-status", r, text)) return;
  raw.set(r.key.id, { key: r.key_once, project: r.key.project });
  $("secret").textContent = r.key_once; $("once").hidden = false; $("use-key").value = "";
  showKeys(); $("use-key").value = r.key.id; $("hide-key").focus();
}
const replace = async (id) => issued(await s.account.rotateKey(s.actor, id, { overlap_ms: OVERLAP_MS }), `New key made. The old one works for ${OVERLAP_MS / 3_600_000} more hour.`);

function showSpend() {
  const r = s.spending(), word = { ok: "within the limit", alert: "alert reached", stopped: "stopped: no read fits any more", no_limit_set: "no limit set, so reads are refused" };
  $("left").textContent = `${credits(r.available)} left.${r.enough ? "" : " That pays for no read, so every read is refused, whatever the limits say."}`;
  fill("limits", r.scopes.map(({ scope, view: v }) => {
    const li = el("li"), m = el("meter", "", { min: 0, max: Math.max(v.cap ?? 0, 1), value: v.cap ? Math.min(v.used, v.cap) : 1 });
    m.setAttribute("aria-label", `${scopeName(scope)}: ${v.used} of ${v.cap} credits used`);
    li.append(el("strong", scopeName(scope)), `: ${v.used} of ${credits(v.cap)} used this month, ${word[v.state]}.`, m); return li;
  }));
  if (r.alerts.length) $("alerts").textContent = r.alerts.map((a) => `Alert: ${scopeName(a.scope)} has used ${a.percent}% of its limit.`).join(" ");
}
function showPeople() {
  fill("people", s.account.members().map((m) => {
    const li = el("li"); li.append(el("strong", m.name), m.state === "active" ? ": active. " : ": removed. Their keys have ended.");
    if (m.state === "active") { const a = el("div", "", { className: "actions" }); a.append(button("Remove", `Remove ${m.name}`, () => { const r = s.account.removeMember(s.actor, m.id); say("people-status", r, `${m.name} is removed. Keys ended: ${r.keys_ended}.`); showPeople(); showKeys(); $("people-status").focus(); })); li.append(a); }
    return li;
  }));
}
function showReceipt(r) {
  const q = r.receipt, charged = r.usage === null ? "not confirmed" : r.code && r.usage?.charged ? "paid before under this Idempotency-Key, nothing more now" : q && q.state !== "released" ? `${credits(q.credits)}, ${CHARGE[q.state]}` : "nothing";
  facts("receipt", [["Request ID", r.request_id], ["Charge", charged], ...(q && q.state !== "released" ? [["Project", project(q.project)], ["Read", READ[q.method]], ["Price version", `${q.tariff_version} (sample)`]] : [])]);
  $("reverse").hidden = q?.state !== "captured" || q.credits === 0;
}
// The three forms of `usage` in a refusal, from the contract.
const paid = (u) => (u === null ? `Nobody could confirm whether this Idempotency-Key was charged before. ${ADVICE.repeat_same_key}` : u?.charged ? "You paid for this Idempotency-Key before. This costs nothing more." : "You pay nothing.");
async function send() {
  const e = example(), id = $("use-key").value, k = raw.get(id), trouble = $("trouble").value;
  s.flags.conflict = trouble === "conflict"; s.flags.ends_while_reading = trouble === "ends_while_reading";
  const idempotency = $("again").checked && last ? last.idempotency : crypto.randomUUID();
  $("send").disabled = true;
  const asker = s.actor, r = await s.send({ ...e, key: k?.key, project: k?.project, key_id: id, chain: $("network").value, idempotency });
  $("send").disabled = false; $("send").focus();
  if (s.actor !== asker) { showSpend(); return; }   // somebody else looks at the page now
  last = { ...r, idempotency };
  $("result").textContent = r.code ? `Refused (HTTP ${r.status}, ${r.code}). ${ERRORS[r.code].meaning} ${r.body?.error?.data?.missing?.length || r.body?.error?.missing?.length ? "The answer names the missing blocks. " : ""}${paid(r.usage)}` : `Answered (HTTP ${r.status}).${(r.body.data === null || r.body.result === null) ? " It does not exist. The whole history was searched." : ""}`;
  $("answer").textContent = JSON.stringify(r.body, null, 2);
  $("request-id").value = r.request_id;
  showReceipt(r); showSpend(); showKeys();
}
async function showStatement() {
  const r = await s.statement(); statement = r.ok ? r : null;
  say("statement-status", r, r.ok ? `Sample for ${r.period}, not closed yet. Start: ${credits(r.opening)}. Bought: ${r.totals.bought}. Charged: ${-r.totals.charged}. Given back: ${r.totals.reversed}. Left: ${credits(r.closing)}.` : "");
  $("statement").hidden = $("csv").hidden = !r.ok;
  if (!r.ok) { fill("groups", []); fill("lines", []); return; }
  const row = (cells) => { const tr = el("tr"); tr.append(el("th", cells[0], { scope: "row" }), ...cells.slice(1).map((c) => el("td", String(c)))); return tr; };
  fill("groups", r.groups.map((g) => row([project(g.project), READ[g.method], g.answers, -g.charged, g.reversed])));
  fill("lines", r.lines.map((l) => row([l.at.slice(0, 19).replace("T", " "), LINE[l.type] + (l.method ? `: ${READ[l.method]}` : ""), l.project ? project(l.project) : "—", l.credits > 0 ? `+${l.credits}` : String(l.credits)])));
}
function download() {
  const a = el("a", "", { href: URL.createObjectURL(new Blob([statementCsv(statement)], { type: "text/csv" })), download: `sample-statement-${statement.period}.csv` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function find() {
  const r = await s.lookUp($("request-id").value.trim());
  say("lookup-status", r, "Found.");
  const q = r.request;
  facts("found", r.ok ? [["Time", utc(Date.parse(q.at))], ["Network", chain(q.chain)], ["Read", READ[q.method]], ["Project", q.project ? project(q.project) : "not known, because no valid key was sent"], ["Result", q.code ? `HTTP ${q.status}, ${q.code}` : `HTTP ${q.status}`], ...(q.advice ? [["Advice", ADVICE[q.advice]]] : []),
    ["Charge", r.charges.length ? r.charges.map((c) => `${c.credits === null ? "" : credits(c.credits) + ", "}${CHARGE[c.state]}`).join("; ") : "nothing"]] : []);
}
/** What one person asked is not for the next one. */
function forget() {
  last = null; $("again").checked = false; $("reverse").hidden = true;
  facts("receipt", []); $("result").textContent = $("answer").textContent = "Nothing sent yet."; $("request-id").value = "";
}
function showRole() {
  const may = (a) => s.account.can(s.actor, a);
  $("member-note").textContent = s.account.role(s.actor) ? `You see what ${s.account.role(s.actor) === "owner" ? "an owner" : s.account.role(s.actor) === "finance" ? "finance" : "a developer"} sees.` : "This person was removed and may do nothing.";
  hideSecret(); cancel(); forget(); statement = null; $("statement").hidden = $("csv").hidden = true; $("statement-status").textContent = ""; facts("found", []); $("lookup-status").textContent = "";
  if (!may("manage_keys")) $("key-status").textContent = SAY.not_allowed; else $("key-status").textContent = "";
  showKeys();
}
function cancel() { if (draft) s.account.cancelDraft(s.actor, draft); draft = null; $("key-confirm").hidden = true; $("key-form").hidden = false; }
const picked = (id) => [...$(id).querySelectorAll("input:checked")].map((i) => i.value);

fill("member", MEMBERS.map((m) => option(m.id, m.name)));
fill("network", CHAINS.map((c) => option(c.id, c.name)));
fill("price-method", Object.keys(s.SAMPLE_TARIFF.methods).map((m) => option(m, READ[m])));
for (const id of ["key-project"]) fill(id, PROJECTS.map((p) => option(p.id, p.name)));
fill("budget-scope", [option("", "All projects"), ...PROJECTS.map((p) => option(p.id, p.name))]);
$("key-chains").append(...CHAINS.map((c) => { const l = el("label"); l.append(el("input", "", { type: "checkbox", value: c.id, checked: true }), " " + c.name); return l; }));
fill("language", Object.entries(LANGUAGES).map(([k, v]) => option(k, v)));
fill("example", s.examples("1").map((e) => option(e.id, e.title)));
for (const p of document.querySelectorAll("[role=status]")) p.tabIndex = -1;

on("member", "change", () => { cancel(); s.actAs($("member").value); showRole(); });
on("network", "change", () => { showCoverage(); showRequest(); });
on("old", "change", () => { s.flags.old_coverage = $("old").checked; showCoverage(); });
for (const id of ["price-method", "calls"]) on(id, "input", showCost);
for (const id of ["example", "language"]) on(id, "change", showRequest);
on("key-form", "submit", () => {
  const r = s.account.draftKey(s.actor, { label: $("key-label").value, project: $("key-project").value, chains: picked("key-chains"), methods: picked("key-methods").flatMap((g) => GROUPS[g]), expires_at: s.now() + 30 * DAY });
  if (!say("key-status", r, "")) return;
  draft = r.draft; $("key-form").hidden = true; $("key-confirm").hidden = false;
  $("key-ask").textContent = `Create “${$("key-label").value}” for ${project($("key-project").value)}, for 30 days? Networks: ${picked("key-chains").map(chain).join(", ")}.`; $("key-ask").focus();
});
on("key-no", "click", () => { cancel(); $("key-status").textContent = "Cancelled. No key was made."; $("key-create").focus(); });
on("key-yes", "click", async () => { const d = draft; draft = null; cancel(); issued(await s.account.confirmKey(s.actor, d), "Key made."); });
on("hide-key", "click", () => { hideSecret(); $("use-key").focus(); });
on("hour", "click", () => { s.wait(3_600_000); $("key-status").textContent = `Sample time is now ${utc(s.now())}.`; showKeys(); showCoverage(); });
on("send", "click", send);
on("reverse", "click", () => { const r = s.reverse(last.request_id); if (say("result", r, "The charge is given back. The statement shows both lines.")) showReceipt({ ...last, receipt: r.receipt }); showSpend(); $("result").focus(); });
on("copy", "click", async () => { try { await navigator.clipboard.writeText($("code").textContent); $("copy-status").textContent = "Copied."; } catch { $("copy-status").textContent = "Your browser did not allow it. Select the code and copy it."; } });
const limit = (scope, credits) => { say("budget-status", s.setBudget(scope, credits), `The limit for ${scope ? project(scope) : "all projects"} is now ${credits}.`); showSpend(); };
on("budget", "submit", () => limit($("budget-scope").value || null, Number($("budget-credits").value)));
on("stop", "click", () => limit(null, 0));
on("alert-form", "submit", () => { const list = $("alert-shares").value.split(",").map((v) => (v.trim() === "" ? NaN : Number(v))); if (say("budget-status", s.setAlerts(list), `Alerts at ${list.join("%, ")}%.`)) showSpend(); });
on("make-statement", "click", showStatement);
on("csv", "click", download);
on("lookup", "submit", find);

showRole(); $("key-status").textContent = "No key yet."; showCoverage(); showCost(); showRequest(); showSpend(); showPeople();
