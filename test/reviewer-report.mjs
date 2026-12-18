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
// input format checks; escaping.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}
const P = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/reviewer-api/payloads.golden.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const sb = { window: {} };
vm.createContext(sb);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/reviewer-report.js"), "utf8"), sb);
const V = sb.window.DefiReviewerReport;
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&(?:#39|amp|quot);/g, (entity) => ({ "&#39;": "'", "&amp;": "&", "&quot;": '"' })[entity]).replace(/\s+/g, " ").trim();

const own = P.report_read_owner.body;
const h = V.view(own), t = text(h);
ok("report: id, type, subject, issued, status", /rpt_43m2yxnxrm6576q255rbfzr69p/.test(t) && /Portfolio exposure/.test(t) && /wallet w_fixture/.test(t) && /2026-12-01 10:00 UTC/.test(t) && /data-report-status="current"/.test(h));
ok("report: inputs listed", /Snapshots: snap_a, snap_b/.test(t) && /Models: custody-1/.test(t) && /Registry: reg-1/.test(t));
const row = (s) => (h.match(new RegExp('<tr data-row-status="' + s + '"[\\s\\S]*?</tr>')) || [""])[0];
ok("report: unpriced holding has no value, never $0", /no value/.test(row("unpriced")) && !/\$/.test(row("unpriced")) && /No price; left out of the total \(no price\)/.test(text(row("unpriced"))));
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
const nr = clone(own); nr.status = { status: "inputs_not_retained", banner: null, can_regenerate: false, regenerate_disabled_reason: "inputs not retained: snap_a" };
const nh = V.view(nr);
ok("not retained: says why, regenerate disabled", /Cannot be regenerated : inputs not retained: snap_a/.test(text(nh)) && /data-regen disabled/.test(nh));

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

const x = clone(own); x.report.snapshot.holdings.rows[0].asset = "<img src=x onerror=1>"; x.report.id = '"><script>1</script>';
const escapedReport = V.view(x);
ok("escaping", !escapedReport.includes("<img") && !escapedReport.includes("<script") && escapedReport.includes("&lt;img"));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
