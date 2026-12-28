// Report record and public verify (#225, data #234/#235): assets/js/
// reviewer-report.js against session 11's real handler outputs
// (test/fixtures/reviewer-api/payloads.golden.json, PR #422).
//
// Checks: report facts, inputs and holdings as issued (unpriced has no
// value, never 0; total labelled priced total); verified hash shown;
// corrected banner before the content; not-retained disables regeneration;
// regeneration differences list; the download text is the stored record
// exactly as received (byte slice of the body, parses to the same object);
// public verify answers known / not recognised without saying which field;
// input format checks; escaping; every code and terse note the Worker modules
// can send has words, and one without them gets a general sentence while only
// the console names it.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPORT_TYPES, reportStatus } from "../worker/lib/report-record.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}
const P = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/reviewer-api/payloads.golden.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const warned = [];
const sb = { window: { console: { warn: (...a) => warned.push(a.join(" ")) } } };
vm.createContext(sb);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/reviewer-report.js"), "utf8"), sb);
const V = sb.window.DefiReviewerReport;
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&(?:#39|amp|quot);/g, (entity) => ({ "&#39;": "'", "&amp;": "&", "&quot;": '"' })[entity]).replace(/\s+/g, " ").trim();

const own = P.report_read_owner.body;
const h = V.view(own), t = text(h);
ok("report: id, type, subject, issued, status", /rpt_43m2yxnxrm6576q255rbfzr69p/.test(t) && /Portfolio exposure/.test(t) && /wallet w_fixture/.test(t) && /2026-12-01 10:00 UTC/.test(t) && /data-report-status="current"/.test(h));
ok("report: inputs listed", /Snapshots: snap_a, snap_b/.test(t) && /Models: custody-1/.test(t) && /Registry: reg-1/.test(t));
const row = (s) => (h.match(new RegExp('<tr data-row-status="' + s + '"[\\s\\S]*?</tr>')) || [""])[0];
ok("report: unpriced holding has no value, never $0", /no value/.test(row("unpriced")) && !/\$/.test(row("unpriced")) && /No price; left out of the total$/.test(text(row("unpriced"))), text(row("unpriced")));
ok("report: priced total labelled as such, with the unpriced count", /Priced total \$1,500\.00 1 unpriced left out/.test(t), t);
ok("report: caption says partial", /Holdings as issued \(partial\)/.test(t));
ok("report: verified and hash shown", /data-verified="true"/.test(h) && h.includes(own.report.content_hash));
ok("report: download named with the id, link to the verify page", /download="rpt_43m2yxnxrm6576q255rbfzr69p\.json"/.test(h) && h.includes('href="/research/review/verify/"'));
ok("report: no banner when current", !/data-banner=/.test(h));

// S06-30: a 200 without a confirmed hash match is a failed verification.
const unv = [["matches false", (b) => { b.verification.matches = false; }], ["matches \"true\" (string)", (b) => { b.verification.matches = "true"; }],
  ["verification missing", (b) => { delete b.verification; }], ["hash differs from the report's", (b) => { b.verification.content_hash = "sha256:" + "0".repeat(64); }],
  ["report hash missing", (b) => { delete b.report.content_hash; }]];
for (const [name, mut] of unv) {
  const b = clone(own); mut(b); const u = V.view(b);
  ok(`unverified (${name}): alert, no content, no download, never "verified"`, !V.verified(b) && /data-integrity="unverified"/.test(u) && /role="alert"/.test(u) &&
    !/<table|data-download|data-verified="true"|\$1,500|snap_a/.test(u) && /Verification failed/.test(text(u)), text(u));
}
ok("verified only with matches === true and the same hash", V.verified(own));
ok("public verify: known must be exactly true", /data-verify="unknown"/.test(V.verifyText({ known: "true", created_at: "2026-12-01T10:00:00Z" })) && /data-verify="unknown"/.test(V.verifyText({ known: 1 })) &&
  /data-verify="known"/.test(V.verifyText(P.public_verify_known.body)));

const cor = clone(own); cor.status = P.report_read_corrected.body.status;
const ch = V.view(cor);
ok("corrected: banner before the content, with changelog link, says the report is unchanged", ch.indexOf('data-banner="corrected"') >= 0 && ch.indexOf('data-banner="corrected"') < ch.indexOf("Holdings as issued") &&
  ch.includes('href="/changelog#c1"') && /unchanged, as issued/.test(text(ch)));
ok("corrected: the banner names the challenged input version (#752)", /Changed input: snap_a \./.test(text(ch)) && !/data-banner-link="decision"/.test(ch));
{
  const linked = clone(cor);
  linked.status.banner = { ...linked.status.banner, replacement_snapshot_id: "snap_a2", case_id: "case_<1>", decision_ref: "notice:case_1:v2" };
  const lh = V.view(linked);
  ok("corrected: the banner links the replacement, the case and the decision, escaped",
    /Changed input: snap_a , replaced by snap_a2 \. Case case_&lt;1&gt; , decision notice:case_1:v2 \./.test(text(lh)) && lh.includes("case_&lt;1&gt;") && !lh.includes("case_<1>"), text(lh));
}
const nr = clone(own); nr.status = reportStatus(own.report, { retained: (id) => id !== "snap_a" });
const nh = V.view(nr);
ok("not retained: says why, regenerate disabled", /Cannot be regenerated\. Some of its inputs are no longer stored: snap_a\./.test(text(nh)) && /Status Some inputs are no longer stored/.test(text(nh)) && /data-regen disabled/.test(nh), text(nh));

const rg = V.regenText(P.regenerate_drift.body), rgt = text(rg);
ok("regenerate: differences counted and listed with stored and regenerated", /1 difference/.test(rgt) && /\/holdings\/total_usd "1500" "1501"/.test(rgt), rgt);
ok("regenerate: both hashes shown", rg.includes(P.regenerate_drift.body.stored_hash) && rg.includes(P.regenerate_drift.body.regenerated_hash));
const same = clone(P.regenerate_drift.body); same.matches = true; same.differences = [];
ok("regenerate: identical", /data-regen-result="match"/.test(V.regenText(same)));

// Download text: the stored record exactly as received.
const raw = JSON.stringify(own, null, 1);
const rec = V.recordText(raw);
ok("download: a byte slice of the received body", rec !== null && raw.includes(rec));
ok("download: parses to the stored record", JSON.stringify(JSON.parse(rec)) === JSON.stringify(own.report));
const tricky = '{"x":"\\"report\\" {","report":{"a":"}{\\"","b":[1,{"c":2}]},"z":1}';
ok("download: braces and quotes inside strings do not cut it short", V.recordText(tricky) === '{"a":"}{\\"","b":[1,{"c":2}]}', V.recordText(tricky));
ok("download: no report member → null", V.recordText('{"error":"x"}') === null);

// Public verify.
ok("verify: known says issued and when", /Recognised\..*issued by DeFi Scoring on 2026-12-01 10:00 UTC/.test(text(V.verifyText(P.public_verify_known.body))));
const unk = text(V.verifyText(P.public_verify_unknown.body));
ok("verify: unknown does not say which of id or hash was wrong", /Not recognised\..*does not say which/.test(unk) && !/hash is wrong|id is wrong|unknown id/i.test(unk));
ok("verify input: id and hash formats", Object.keys(V.checkVerify("rpt_43m2yxnxrm6576q255rbfzr69p", own.report.content_hash)).length === 0 &&
  JSON.stringify(Object.keys(V.checkVerify("rpt_x", "sha256:abc")).sort()) === '["hash","id"]');
ok("money: exact", V.money("1500") === "$1,500.00" && V.money("1234567.005") === "$1,234,567.01");

// Codes. Read from the Worker modules, so that a new one needs words here first.
const source = (f) => readFileSync(path.join(ROOT, "worker", f), "utf8");
const api = source("lib/reviewer-api.js"), route = source("handlers/report-records.js"), record = source("lib/report-record.js");
const label = (html, dt) => (text(html).match(new RegExp("\\b" + dt + " (.+?) (?:Subject|Issued|Status|Inputs it) ")) || [])[1] || "";
const withStatus = (status, more) => { const b = clone(own); b.status = { status, banner: null, can_regenerate: true, regenerate_disabled_reason: null, ...more }; return b; };
warned.length = 0;
const types = Object.keys(REPORT_TYPES).map((type) => { const b = clone(own); b.report.type = type; return label(V.view(b), "Type"); });
ok("codes: every report type has a label", types.length === 6 && types.every((t) => /^[A-Z][a-z -]+$/.test(t)) && new Set(types).size === 6 && !warned.length, types);
const unchecked = (route.match(/status: "([a-z_]+)", banner: null, can_regenerate: false, regenerate_disabled_reason: "([^"]+)"/) || []).slice(1);
const states = [...new Set([...record.matchAll(/\? "(current|superseded|corrected|inputs_not_retained)"|: "(current|superseded)"/g)].map((m) => m[1] || m[2]))].concat(unchecked[0]);
const shown = states.map((s) => label(V.view(withStatus(s)), "Status"));
ok("codes: every report status has a label", states.length === 5 && shown.every((s) => /^[A-Z][a-z ]+$/.test(s) && s !== "Not recognised") && new Set(shown).size === 5 && !warned.length, [states, shown]);
ok("codes: inputs nobody could check are not called gone", /Cannot be regenerated\. We could not check whether its inputs are still stored\./.test(text(V.view(withStatus(unchecked[0], { can_regenerate: false, regenerate_disabled_reason: unchecked[1] })))) && !warned.length, unchecked);
const regenCodes = [...new Set([...api.split("export async function regenerateReport")[1].split("/* ---------- #232 incidents")[0].matchAll(/err\(4\d\d, "([a-z_]+)"/g)].map((m) => m[1]))];
const why = regenCodes.map((error) => text(V.notRebuilt({ status: 409, body: { error, reason: "inputs not retained: snap_a, snap_b", missing: ["registry_version"], detail: "x" } })));
ok("codes: every reason a report is not regenerated is a sentence that says the stored one is unchanged", regenCodes.length === 4 && !warned.length && new Set(why).size === 4 &&
  why.every((w) => /^Not regenerated\. [A-Z].+\. The stored report is unchanged\.$/.test(w) && !/[a-z]_[a-z]{3}/.test(w)) && why.some((w) => /no longer stored: snap_a, snap_b\./.test(w)), [regenCodes, why]);
ok("not regenerated: no answer, signed out and not served are told apart", ["did not answer", "signed out", "not available yet"].every((s, i) => text(V.notRebuilt({ status: [503, 401, 404][i], body: { error: ["reports_unavailable", "sign_in_required", undefined][i] } })).includes(s)));
const failedScan = clone(own); failedScan.report.snapshot.holdings = { status: "unavailable", rows: [], total_usd: null, unpriced_count: 0 };
ok("holdings that were not read have no total, and are not called priced", /Priced total no value No total could be worked out when the report was issued/.test(text(V.view(failedScan))) && !/every holding priced|\$/.test(text(V.view(failedScan))));
const zero = clone(own); zero.report.snapshot.holdings.rows[0].status = "observed_zero"; zero.report.snapshot.holdings.rows[0].value_usd = 0;
ok("codes: a holding priced at zero is not an unknown status", /SYN-A \$0\.00 Priced at zero/.test(text(V.view(zero))) && !warned.length, text(V.view(zero)));
const strange = withStatus("new_status", { banner: { kind: "new_kind", at: "2026-12-05T00:00:00Z" }, can_regenerate: false, regenerate_disabled_reason: "new_note" });
strange.report.type = "new_type"; strange.report.subject.type = "new_subject"; Object.assign(strange.report.snapshot.holdings.rows[0], { status: "new_row", reason: "new_reason" });
const odd = text(V.view(strange)) + " " + text(V.notRebuilt({ status: 409, body: { error: "new_error" } }));
ok("a code without words gets a true general sentence, named in the console only", /A source of this report changed on 2026-12-05/.test(odd) && /Cannot be regenerated\. The reason was not recognised\./.test(odd) && /Type Not recognised/.test(odd) && /Status Not recognised/.test(odd) &&
  /Status not recognised/.test(odd) && /did not accept the request/.test(odd) && !/new_|new (status|kind|note|type|subject|row|reason|error)/.test(odd) &&
  ["status", "kind", "note", "type", "subject", "row", "reason", "error"].every((c) => warned.some((w) => w.endsWith("new_" + c))), [odd, warned]);

const x = clone(own); x.report.snapshot.holdings.rows[0].asset = "<img src=x onerror=1>"; x.report.id = '"><script>1</script>';
const escapedReport = V.view(x);
ok("escaping", !escapedReport.includes("<img") && !escapedReport.includes("<script") && escapedReport.includes("&lt;img"));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
