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
// a dispositioned incident offers reopen with a reason; escaping.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const sb = { window: {} };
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
ok("attribution: method stated", att.includes("sequential: model, then coverage, then inputs"));
ok("attribution: coverage lost named", /Inputs no longer covered: c\./.test(att));
ok("attribution: by-dimension rows for every dimension", inc.attribution.by_dimension.every((d) => at.includes(`data-dimension="${d.dimension}"`)));
const bad = clone(inc.attribution); bad.input_delta = -29;
ok("attribution: parts that do not add up are flagged as inconsistent", /data-sum="mismatch"/.test(V.attribution(bad)) && /role="alert"/.test(V.attribution(bad)));
const un = clone(inc.attribution); un.status = "unavailable"; un.reason = "model m1 retired";
ok("attribution: unavailable says why, no parts table", /Attribution not available: model m1 retired/.test(text(V.attribution(un))) && !/data-part=/.test(V.attribution(un)));
ok("attribution: none stored is said", /No attribution is stored/.test(V.attribution(null)));

ok("replay: match", /data-replay="match"/.test(V.replayText(P.attribution_replay.body)));
const diff = clone(P.attribution_replay.body); diff.matches = false; diff.replayed.total_delta = -41;
ok("replay: differs names both totals", new RegExp(`total ${M}40 stored, ${M}41 replayed`).test(text(V.replayText(diff))));
const ru = clone(P.attribution_replay.body); ru.matches = false; ru.replayed = { status: "unavailable", reason: "model no longer reproduces" };
ok("replay: unavailable says why and that the stored one is unchanged", /Replay not available: model no longer reproduces\. The stored attribution is unchanged/.test(text(V.replayText(ru))));

const hist = P.incident_history.body, hh = V.history(hist), ht = text(hh);
ok("history: every entry listed in seq order", JSON.stringify((hh.match(/data-seq="(\d+)"/g) || []).map((x) => +x.match(/\d+/)[0])) === JSON.stringify(hist.entries.map((e) => e.seq)));
ok("history: refusals shown, not hidden", (hh.match(/data-refused=/g) || []).length === hist.entries.filter((e) => e.entry.refused).length && /refused: outside the reviewer's scope/.test(ht) && /refused: someone else changed it first/.test(ht));
ok("history: changes name before → after, code and reason", /Acknowledged: Open → Acknowledged/.test(ht) && /Dispositioned: Acknowledged → Dispositioned, Model revision — “m2 weights”/.test(ht), ht);
ok("history: chain verified with its length", /hash chain verified, 7 entries/.test(ht));
const broken = clone(hist); broken.chain = { ok: false, broken_at: 4 };
ok("history: broken chain is an error naming the entry", /data-chain="broken"/.test(V.history(broken)) && /broken at entry 4/.test(text(V.history(broken))));
ok("history: unavailable is said", /could not be loaded/.test(V.history(null)));

// Form.
const open = clone(inc); open.status = "acknowledged";
const fh = V.form(open, {}, {});
const codes = (fh.match(/name="code" value="([a-z_]+)"/g) || []).map((x) => x.match(/value="([a-z_]+)"/)[1]);
ok("form: code list equals #344 DISPOSITION_CODES in order", JSON.stringify(codes) === JSON.stringify(["market_movement", "model_revision", "evidence_loss", "data_error", "false_positive", "unresolved", "escalated"]), codes);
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
const x = clone(inc); x.attribution.method = "<img src=x onerror=1>"; x.subject = '"><script>1</script>';
ok("escaping: method and subject", !V.attribution(x.attribution).includes("<img") && !V.header(x).includes("<script") && V.header(x).includes("&lt;script&gt;"));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
