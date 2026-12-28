// Reviewer incident view (#225): assets/js/reviewer-incident.js against
// session 11's real handler outputs (test/fixtures/reviewer-api/
// payloads.golden.json, copied byte for byte from PR #422 at 18e2637; re-pinned
// 2026-12-16 when the report banner gained challenged_snapshot_id,
// replacement_snapshot_id, case_id and decision_ref, additive, #234/#752).
//
// Checks: attribution parts shown with their total and a sum check (a
// mutated payload that does not add up is flagged); coverage lost named;
// replay match / differs / unavailable; history lists every entry including
// refusals, in seq order; chain ok vs broken; the form's code list equals
// #344's DISPOSITION_CODES; client validation mirrors applyAction's 422s;
// a dispositioned incident offers reopen with a reason; escaping; every code
// and terse note the Worker modules can send has words, and one without them
// gets a general sentence while only the console names it.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attribute, DISPOSITION_CODES, STATUS } from "../worker/lib/incidents.js";
import { MemoryReviewerStore } from "../worker/lib/reviewer-store.js";
import { buildReportRecord } from "../worker/lib/report-record.js";
import { assignIncident, attachReport, incidentAction, recordHistory, replayAttribution } from "../worker/lib/reviewer-api.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}
const raw = readFileSync(path.join(ROOT, "test/fixtures/reviewer-api/payloads.golden.json"));
ok("golden payloads are the pinned copy of the handler outputs (PR #422, re-pinned for the #234/#752 banner links)",
  createHash("sha256").update(raw).digest("hex") === "aafc247b0ca61655e20f4c90cb34e4e4d257616fc1c7174cc5f6d0c33a1187d4");
const P = JSON.parse(raw);
const clone = (x) => JSON.parse(JSON.stringify(x));
const warned = [];
const sb = { window: { console: { warn: (...a) => warned.push(a.join(" ")) } } };
vm.createContext(sb);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/data-table.js"), "utf8"), sb); // the page loads it first (#535)
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/reviewer-incident.js"), "utf8"), sb);
const V = sb.window.DefiReviewerIncident;
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&(?:#39|amp|quot);/g, (entity) => ({ "&#39;": "'", "&amp;": "&", "&quot;": '"' })[entity]).replace(/\s+/g, " ").trim();
const M = "−";

const inc = P.incident_dispositioned.body.incident;
const at = V.attribution(inc.attribution), att = text(at);
ok("attribution: before → after with total and snapshots/models", new RegExp(`Rating 730 → 690 \\(${M}40\\)`).test(att) && /snap_0 \(model m1\) → snap_1 \(model m2\)/.test(att), att.slice(0, 200));
ok("attribution: model, coverage and input parts with signs", new RegExp(`Model revision \\+50 Coverage ${M}60 Input values ${M}30 Total ${M}40`).test(att), att);
ok("attribution: parts add up, and says so", /data-sum="ok"/.test(at));
ok("attribution: method stated in a sentence, not as the service's note", /The parts are worked out in turn: the model revision first, then coverage, then the input values\./.test(att) && !/sequential/.test(att), att);
ok("attribution: coverage lost named", /Inputs no longer covered: c\./.test(att));
ok("attribution: by-dimension rows for every dimension", inc.attribution.by_dimension.every((d) => at.includes(`data-dimension="${d.dimension}"`)));
const bad = clone(inc.attribution); bad.input_delta = -29;
ok("attribution: parts that do not add up are flagged as inconsistent", /data-sum="mismatch"/.test(V.attribution(bad)) && /role="alert"/.test(V.attribution(bad)));
const snap = (id, rating, inputs) => ({ snapshot_id: id, model_version: "m1", rating, dimensions: { custody: rating }, lineage: inputs && { inputs } });
const seen = { a: { value: 700, status: "observed" } };
const un = attribute(snap("snap_0", 700, null), snap("snap_1", 690, seen), () => ({ rating: 700, dimensions: {} }));
ok("attribution: unavailable says why in a sentence, no parts table and no invented change", text(V.attribution(un)) ===
  "Rating 700 → 690 . Snapshot snap_0 (model m1) → snap_1 (model m1). Attribution not available: the inputs of the snapshot before the change were not recorded." && !/data-part=/.test(V.attribution(un)), text(V.attribution(un)));
ok("attribution: a rating or snapshot that is not there is said to be missing, not left blank",
  /^Rating not recorded → 690 \. Snapshot not recorded → snap_1 \(model m1\)\./.test(text(V.attribution(attribute(null, snap("snap_1", 690, seen), () => ({}))))), text(V.attribution(attribute(null, snap("snap_1", 690, seen), () => ({})))));
ok("attribution: none stored is said", /No attribution is stored/.test(V.attribution(null)));

ok("replay: match", /data-replay="match"/.test(V.replayText(P.attribution_replay.body)));
const diff = clone(P.attribution_replay.body); diff.matches = false; diff.replayed.total_delta = -41;
ok("replay: differs names both totals", new RegExp(`total ${M}40 stored, ${M}41 replayed`).test(text(V.replayText(diff))));
const retired = () => { throw new Error("unknown model m1"); };
const ru = clone(P.attribution_replay.body); ru.matches = false; ru.replayed = attribute(snap("snap_0", 700, seen), snap("snap_1", 690, seen), retired);
ok("replay: unavailable says why and that the stored one is unchanged; the model's own error is for the console",
  text(V.replayText(ru)) === "Replay not available: the recorded model could not be run again. The stored attribution is unchanged." && warned.some((w) => /unknown model m1/.test(w)), [text(V.replayText(ru)), warned]);

const hist = P.incident_history.body, hh = V.history(hist), ht = text(hh);
ok("history: every entry listed in seq order", JSON.stringify((hh.match(/data-seq="(\d+)"/g) || []).map((x) => +x.match(/\d+/)[0])) === JSON.stringify(hist.entries.map((e) => e.seq)));
ok("history: refusals shown, not hidden", (hh.match(/data-refused=/g) || []).length === hist.entries.filter((e) => e.entry.refused).length && /Disposition refused: outside the reviewer's scope/.test(ht) && /Acknowledgement refused: not visible to this user/.test(ht) && /Disposition refused: the incident had changed first/.test(ht), ht);
ok("history: changes name before → after, code and reason", /Acknowledged: Open → Acknowledged/.test(ht) && /Dispositioned: Acknowledged → Dispositioned, Model revision — “m2 weights”/.test(ht), ht);
ok("history: chain verified with its length", /hash chain verified, 7 entries/.test(ht));
const broken = clone(hist); broken.chain = { ok: false, broken_at: 4 };
ok("history: broken chain is an error naming the entry", /data-chain="broken"/.test(V.history(broken)) && /broken at entry 4/.test(text(V.history(broken))));
ok("history: unavailable is said", /could not be loaded/.test(V.history(null)));

// Form.
const open = clone(inc); open.status = "acknowledged";
const fh = V.form(open, {}, {});
const codes = (fh.match(/name="code" value="([a-z_]+)"/g) || []).map((x) => x.match(/value="([a-z_]+)"/)[1]);
ok("form: code list equals #344 DISPOSITION_CODES in order", JSON.stringify(codes) === JSON.stringify(["market_movement", "model_revision", "evidence_loss", "data_error", "false_positive", "unresolved", "escalated"]) && JSON.stringify(codes) === JSON.stringify(DISPOSITION_CODES), codes);
ok("form: acknowledged incident offers no acknowledge button", !/data-ack/.test(fh));
const o2 = clone(inc); o2.status = "open";
ok("form: open incident offers acknowledge", /data-ack/.test(V.form(o2, {}, {})));
const dh = V.form(inc, {}, {});
ok("form: dispositioned incident shows the decision and offers reopen with a reason", /Dispositioned as Model revision by u_rev/.test(text(dh)) && /data-type="reopen"/.test(dh) && /Reason to reopen/.test(dh));
ok("validate: disposition needs a code and a reason (mirrors 422 code_required / reason_required)",
  JSON.stringify(Object.keys(V.validate({ type: "disposition", code: "", reason: " " })).sort()) === '["code","reason"]');
ok("validate: reopen needs a reason", Object.keys(V.validate({ type: "reopen", reason: "" })).join() === "reason");
ok("validate: acknowledge needs nothing", Object.keys(V.validate({ type: "acknowledge" })).length === 0);
ok("validate: unknown code refused", !!V.validate({ type: "disposition", code: "because", reason: "x" }).code);
const eh = V.form(open, { code: "", reason: "kept text" }, { code: "Choose a disposition code.", reason: "Give a reason." });
ok("form errors: summary with links to the fields, fields marked, entries kept", /id="ri-errsum"/.test(eh) && eh.includes('href="#ri-codes"') && eh.includes('href="#ri-reason"') &&
  /id="ri-codes"[^>]*aria-invalid="true"/.test(eh) && /aria-describedby="ri-reason-err"/.test(eh) && eh.includes(">kept text</textarea>"));

ok("header: subject links to its public asset page at the date the incident opened (#536), status and version", /href="\/research\/asset\/\?id=ast_stab1&amp;as_of=2026-12-10"/.test(V.header(inc)) && /Dispositioned \(version 3\)/.test(text(V.header(inc))));
const x = clone(inc); x.attribution.method = "<img src=x onerror=1>"; x.subject = '"><script>1</script>'; x.attribution.by_dimension[0].dimension = "<b>custody</b>";
ok("escaping: method, dimension and subject", !V.attribution(x.attribution).includes("<img") && !V.attribution(x.attribution).includes("<b>") && !V.header(x).includes("<script") && V.header(x).includes("&lt;script&gt;"));

// Codes. Read from the Worker modules, and from what their handlers write.
const source = (f) => readFileSync(path.join(ROOT, "worker/lib", f), "utf8");
const machine = source("incidents.js"), api = source("reviewer-api.js");
const all = (src, re) => [...new Set([...src.matchAll(re)].map((m) => m[1]))];
const plain = (s) => !/[a-z]_[a-z]|lineage|undefined|null/.test(s);
warned.length = 0;
const notes = [...all(machine, /unavailable\("([^"]+)"\)/g), ...all(machine, /unavailable\(`([^`$]+)\$/g).map((n) => n + "unknown model"), ...all(api, /status: "unavailable", reason: "([^"]+)"/g)];
const said = notes.map((reason) => text(V.attribution({ ...un, reason })).split("). ")[1]);
ok("codes: every reason an attribution or a replay is not available is a sentence", notes.length === 6 && said.every((s) => /^Attribution not available: [a-z].+\.$/.test(s) && plain(s)) && new Set(said).size === notes.length && warned.every((w) => /unknown model/.test(w)), [notes, said, warned]);
warned.length = 0;
const partial = attribute(snap("snap_0", 700, seen), { ...snap("snap_1", 690, { a: { value: 690, status: "observed" } }), dimensions: { custody: 690, legal_rights: 1 } }, (m, i) => ({ rating: i.a, dimensions: { custody: i.a } }));
ok("codes: a dimension that could not be taken apart says why", /Partial: some dimensions/.test(text(V.attribution(partial))) && /Legal rights Not attributed: it is missing from one of the snapshots or from the re-run\./.test(text(V.attribution(partial))) && !warned.length, [partial, text(V.attribution(partial)), warned]);

// Every kind of entry the service writes about one incident, written by the service.
const NOW = Date.parse("2026-12-10T12:00:00Z"), rev = { user_id: "u_rev", role: "reviewer", expires_at: NOW + 1, scope: { all: true } };
const store = new MemoryReviewerStore();
const start = { ...clone(inc), status: "open", version: 1, history: [], dispositions: [], reports: [], snapshots: { before: snap("snap_0", 700, seen), after: snap("snap_1", 690, seen) } };
await store.insertIncident(start);
const report = buildReportRecord({ type: "incident", subject: { type: "asset", id: "ast_stab1" }, requested_by: "u_rev", created_at: "2026-12-01T10:00:00.000Z",
  inputs: { incident_id: inc.id, snapshot_ids: ["snap_0"], model_versions: ["m1"] }, snapshot: { schema_version: "incident-report/1", status: "observed" } }).record;
await store.insertReport(report);
const base = { incident_id: inc.id, session: rev, now: NOW };
const act = (type, if_match, more) => incidentAction(store, { ...base, action: { type, ...more }, if_match });
await act("acknowledge", 1);
await assignIncident(store, { ...base, assignee: "u_rev", reason: "on call", if_match: 2 });
await assignIncident(store, { ...base, assignee: null, if_match: 3 });
await attachReport(store, { ...base, report_id: report.id, if_match: 4 });
await replayAttribution(store, { ...base, evaluate: retired });
// Another change is saved between this one's history entry and its own save.
const cas = store.casIncident.bind(store);
store.casIncident = async (...a) => { store.casIncident = cas; await act("acknowledge", 5); await act("disposition", 5, { code: "data_error", reason: "first" }); return cas(...a); };
await act("disposition", 5, { code: "false_positive", reason: "late" });
const real = (await recordHistory(store, { ref: "incident:" + inc.id, session: rev, now: NOW })).body, rt = text(V.history(real));
ok("codes: every kind of history entry the service writes is told in words", !warned.length && plain(rt.replace(/[a-z]+_[a-z0-9]+(?= \(reviewer\)|:| attached| — )|Assigned to u_rev/g, "")) &&
  ["Acknowledged: Open → Acknowledged", "Assigned to u_rev — “on call”", "Assignment cleared", `Report ${report.id} attached`, "Attribution replayed: it did not reproduce the stored one",
    "Dispositioned: Acknowledged → Dispositioned, Data error — “first”", "Disposition (version 6) did not take effect: another change was saved first"].every((s) => rt.includes(s)), [rt, warned]);

const refusedCodes = [...new Set([...machine.matchAll(/fail\(4\d\d, "([a-z_]+)"/g), ...api.slice(0, api.indexOf("export async function incidentReports")).split("export async function incidentAction")[1].matchAll(/refuse\(err\(\d+, "([a-z_]+)"/g),
  ...api.slice(api.indexOf("function sessionError"), api.indexOf("const isReviewer")).matchAll(/err\(\d+, "([a-z_]+)"/g)].map((m) => m[1]))];
const refusals = refusedCodes.map((refused) => text(V.history({ entries: [{ seq: 1, entry: { action: "disposition", actor: "u_rev", at: NOW, refused } }], chain: { ok: true, length: 1 } })).split("u_rev: ")[1].split(" Append-only")[0]);
ok("codes: every refusal the history can hold is told in words", refusedCodes.length >= 20 && !warned.length && refusals.every((s) => /^Disposition refused: [a-z].+/.test(s) && plain(s)) && new Set(refusals).size === refusals.length, [refusedCodes, refusals, warned]);

// What the reviewer is told when an action was not saved.
const c422 = ["code_required", "reason_required", "invalid_follow_up_at"].filter((c) => machine.includes(`fail(422, "${c}"`));
ok("codes: each entry the service can refuse is told at its field", c422.length === 3 && c422.map((c) => Object.keys(V.fieldErrors(c)).join()).join() === "code,reason,follow_up" && !warned.length);
const told = (status, error) => text(V.notSaved({ status, body: error ? { error } : {} }));
ok("not saved: told in words, and what was changed", ["invalid_transition", "not_found", "out_of_scope", "unknown_action"].every((e) => /^Not saved\. [A-Z].+ Your entries are kept\.$/.test(told(409, e)) && plain(told(409, e))) &&
  told(500, "audit_write_failed") === "Not saved. It could not be written to the history, so nothing was changed. Your entries are kept." && !warned.length, warned);
ok("not saved: no clear answer is not called a failure, since the action may have been saved", [[0], [500], [503, "store_unavailable"], [200]].every((a) => /^We cannot tell whether this was saved\./.test(told(...a))));
ok("codes: statuses, kinds and severities have labels", Object.values(STATUS).every((status) => !/Not recognised/.test(V.header({ ...inc, status }))) && ["rating", "coverage"].every((kind) => machine.includes(`"${kind}"`) && !/Not recognised/.test(V.header({ ...inc, kind }))) &&
  ["info", "warning", "critical"].every((severity) => !/Not recognised/.test(V.header({ ...inc, severity }))) && !warned.length);
const odd = [text(V.header({ ...inc, status: "new_status", kind: "new_kind", severity: "new_severity" })), text(V.attribution({ ...un, reason: "new_reason" })), text(V.attribution({ ...inc.attribution, method: "new_method" })),
  text(V.history({ entries: [{ seq: 1, entry: { action: "new_action", actor: "u_rev", role: "new_role", at: NOW } }, { seq: 2, entry: { action: "new_try", actor: "u_rev", at: NOW, refused: "new_refusal" } }], chain: { ok: true, length: 2 } })),
  told(409, "new_conflict"), JSON.stringify(V.fieldErrors("new_field")), text(V.form({ ...inc, dispositions: [{ code: "new_code", actor: "u_rev", at: NOW }] }))].join(" ");
ok("a code without words gets a true general sentence, named in the console only", /Status Not recognised/.test(odd) && /Attribution not available\. The reason was not recognised\./.test(odd) && /u_rev: Action not recognised/.test(odd) &&
  /Action refused; the reason was not recognised/.test(odd) && /did not accept this action/.test(odd) && /did not accept these entries/.test(odd) && /as a code that was not recognised/.test(odd) && !/new_|new (status|kind|reason|action)/.test(odd) &&
  ["status", "kind", "severity", "reason", "method", "action", "role", "try", "refusal", "conflict", "field", "code"].every((c) => warned.some((w) => w.endsWith("new_" + c))), [odd, warned]);

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
