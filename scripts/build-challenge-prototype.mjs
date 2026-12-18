// Builds prototype/challenge/journey.html (#752) from worker/lib/challenge-journey.js
// and the synthetic fixture test/fixtures/challenge-journey/fixture.json, so every
// value and status line on the page is what the module returns.
//
//   node scripts/build-challenge-prototype.mjs          # write the page
//   node scripts/build-challenge-prototype.mjs --check  # exit 1 if the page is stale
//
// The page is a research prototype: noindex, disallowed in robots.txt (/prototype/),
// behind the challenge_journey preview gate, no network calls, simulated data only.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as J from "../worker/lib/challenge-journey.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "prototype/challenge/journey.html");
const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/challenge-journey/fixture.json"), "utf8"));
const T = (hm) => `2026-12-01T${hm}:00Z`;
const V1 = "rpt_a_2026-12-01_v1", V2 = "rpt_a_2026-12-01_v2";
const HF = { kind: "statement", id: "hf_1000" };
const LINK = { expires_at: "2026-12-08T00:00:00Z" };
const CORR = { judgment: "evidence_correction", decision: "supersede" };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (v) => (v && v.value != null ? (/^\d+$/.test(v.value) ? Number(v.value).toLocaleString("en-US") : Number(v.value).toFixed(4).replace(/^(\d+\.\d{4})$/, "$1")) : "withheld");
const fmtStmt = (s) => (s.id === "threshold" ? `${Math.round(Number(s.value.value) * 100)}%` : s.id === "hf_1000" ? Number(s.value.value).toFixed(4) : `USD ${fmt(s.value)}`);

/** Run the scenarios the page shows through the module. */
function scenarios() {
  const fresh = () => J.createJourney(structuredClone(FX));
  const open = (j, a, b) => {
    const s = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: HF, link: LINK, reason: "Debt at 10:00 was 88,000", at: T("10:40") });
    J.assign(j, s.case_id, { reviewers: ["rv_a", "rv_b"], evidence_digest: "sha256:evidence-1", at: T("10:45") });
    if (a) J.seal(j, s.case_id, "rv_a", a, T("10:50"));
    if (b) J.seal(j, s.case_id, "rv_b", b, T("10:52"));
    J.settle(j, s.case_id);
    return s.case_id;
  };
  const out = {};
  { const j = fresh(); const s = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: HF, link: LINK, at: T("10:40") });
    out.received = J.recipientStatus(j, s.case_id, "rec_1", T("10:41"));
    out.duplicate = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: HF, link: LINK, at: T("10:42") }); }
  { const j = fresh(); const id = open(j, CORR, null);
    out.in_review = J.recipientStatus(j, id, "rec_1", T("10:55"));
    out.reviewer_b_before = J.reviewerView(j, id, "rv_b");
    out.approver_before = J.approverView(j, id, "ap_1");
    out.v1_before = J.versionStatus(j, V1); }
  for (const [k, a, b] of [["insufficient_evidence", { judgment: "insufficient_evidence" }, { judgment: "insufficient_evidence" }],
    ["no_judgment", { judgment: "no_judgment" }, { judgment: "no_judgment" }], ["disputed", CORR, { judgment: "unresolved_dispute" }], ["publication_pending", CORR, CORR]]) {
    const j = fresh(); const id = open(j, a, b); out[k] = J.recipientStatus(j, id, "rec_1", T("11:00"));
    if (k === "disputed") out.approver_disputed = J.approverView(j, id, "ap_1");
  }
  { const j = fresh(); const id = open(j, CORR, CORR);
    J.edit(j, id, { artifact_digest: "sha256:edited" }, T("11:05"));
    out.stale = J.publish(j, id, "ap_1", { at: T("11:06"), replacement: { version: V2, statements: FX.corrected_statements } }); }
  { const j = fresh(); const id = open(j, CORR, CORR);
    out.publish = J.publish(j, id, "ap_1", { at: T("11:00"), replacement: { version: V2, statements: FX.corrected_statements },
      deliveries: [{ channel: "alert", recipient: "rec_1", state: "failed" }, { channel: "report_copy", recipient: "rec_1", state: "delivered" }] });
    out.corrected = J.recipientStatus(j, id, "rec_1", T("11:01"));
    out.v1 = J.versionStatus(j, V1); out.v2 = J.versionStatus(j, V2); }
  { const j = fresh(); const id = open(j, { judgment: "new_observation", decision: "new_event" }, { judgment: "new_observation", decision: "new_event" });
    J.publish(j, id, "ap_1", { at: T("11:30") }); out.new_event = J.recipientStatus(j, id, "rec_1", T("11:31")); }
  { const j = fresh(); const id = open(j, CORR, CORR);
    J.publish(j, id, "ap_1", { at: T("11:00"), replacement: { version: V2, statements: FX.corrected_statements, available: false } });
    out.unavailable = J.recipientStatus(j, id, "rec_1", T("11:01")); }
  { const j = fresh(); const id = open(j, CORR, null); J.revoke(j, "rec_1", "book_a", T("10:56"));
    out.revoked = J.recipientStatus(j, id, "rec_1", T("10:57")); }
  { const j = fresh(); out.expired = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: HF, link: { expires_at: T("10:00") }, at: T("10:40") }); }
  out.upheld_text = J.STATUS_TEXT.upheld; out.withdrawn_text = J.STATUS_TEXT.withdrawn;
  return out;
}

const card = (title, st, extra = "") => `<article class="state" data-status="${esc(st.status)}"><h4>${esc(title)}</h4><p><span class="tag tag-${esc(st.status)}">${esc(st.status.replace(/_/g, " "))}</span> ${esc(st.text)}</p>${extra}</article>`;

export function buildPage() {
  const S = scenarios();
  const v1 = FX.artifacts.find((a) => a.version === V1);
  // The case id each target would get, from the module (one case per viewer, version and target).
  const caseFor = (kind, id) => J.submitChallenge(J.createJourney(structuredClone(FX)), { viewer: "rec_1", version: V1, target: { kind, id }, link: LINK, at: T("10:40") }).case_id;
  const rows = v1.statements.map((s) => `<tr><th scope="row">${esc(s.label)}</th><td>${esc(fmtStmt(s))}</td><td>${s.id === "hf_1000" || s.id === "debt_1000"
    ? `<button type="button" class="btn" data-act="challenge" data-target="${esc(s.id)}" data-case="${esc(caseFor("statement", s.id))}" data-label="${esc(s.label)}" data-value="${esc(fmtStmt(s))}">Challenge this figure<span class="sr"> (${esc(s.label)})</span></button>` : ""}</td></tr>`).join("\n");
    const changed = S.publish.notice.changed.map((c) => { const lab = v1.statements.find((s) => s.id === c.id); return `<li>${esc(lab.label)}: ${esc(fmtStmt({ ...lab, value: c.before }))} → ${esc(fmtStmt({ ...lab, value: c.after }))}</li>`; }).join("");
  const valid = S.publish.notice.unaffected.map((id) => { const lab = v1.statements.find((s) => s.id === id); return `<li>${esc(lab.label)}: ${esc(fmtStmt(lab))}</li>`; }).join("");
  const stateTable = [
    ["received", "submitChallenge → recipientStatus", "One case per viewer, version and figure; a repeat returns the same case."],
    ["awaiting_assignment", "assign / recuse", "A conflict or recusal returns the case for assignment."],
    ["in_review", "ReviewPanel (sealed)", "Neither reviewer sees the other's provisional judgment."],
    ["insufficient_evidence", "settle: both judge insufficient_evidence", "The figure stands; distinct from no judgment."],
    ["no_judgment", "settle: both abstain", "A further review is pending."],
    ["disputed", "ReviewPanel.compare: withheld", "Result withheld until an independent approver adjudicates."],
    ["publication_pending", "compare: approved, not yet published", "An edit after approval sends it back to review."],
    ["corrected", "publish + buildNotice", "Original ↔ replacement linked both ways; changed vs still valid listed."],
    ["new_event", "publish: new_observation", "Original stays current; nothing is replaced."],
    ["restricted", "recipientStatus on revoked or restricted access", "Case id and one sentence only; no history or values."],
  ].map(([k, f, n]) => `<tr><th scope="row">${esc(k.replace(/_/g, " "))}</th><td><code>${esc(f)}</code></td><td>${esc(n)}</td></tr>`).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>#752 research prototype · challenge, blind review and correction</title>
<style>
:root{--bg:#0A0A0A;--panel:#141414;--line:#2E2E2E;--text:#F5F5F5;--muted:#B5B5B5;--accent:#00F5FF;--warn:#FDE68A;--bad:#FCA5A5;--good:#86EFAC}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 Inter,system-ui,sans-serif;overflow-wrap:anywhere}
.p752-bar{background:#1C1A0C;border-bottom:1px solid #6B5A0A;color:var(--warn);padding:8px 16px;font-size:14px}
.wrap{max-width:1360px;margin:0 auto;padding:16px}
h1{font-size:24px;margin:8px 0}
h2{font-size:20px;margin:24px 0 8px}
h3{font-size:17px;margin:16px 0 8px}
h4{font-size:15px;margin:0 0 4px}
p{margin:6px 0}
.muted{color:var(--muted);font-size:14px}
.roles{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
.btn{font:inherit;font-size:15px;background:transparent;color:var(--accent);border:1px solid var(--accent);border-radius:8px;padding:8px 12px;min-height:44px;cursor:pointer}
.btn[aria-pressed="true"]{background:var(--accent);color:#000}
.btn:focus-visible,a:focus-visible,textarea:focus-visible,select:focus-visible,input:focus-visible,[tabindex="-1"]:focus-visible{outline:3px solid var(--warn);outline-offset:2px}
a{color:var(--accent)}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px;margin:12px 0}
table{width:100%;border-collapse:collapse;font-size:15px}
th,td{text-align:left;padding:8px 6px;border-top:1px solid var(--line);vertical-align:top}
.grid{display:grid;gap:12px;grid-template-columns:1fr}
.state{background:#101010;border:1px solid var(--line);border-radius:10px;padding:12px}
.tag{display:inline-block;border:1px solid currentColor;border-radius:999px;padding:0 8px;font-size:13px;margin-right:4px}
.tag-corrected,.tag-upheld{color:var(--good)}.tag-disputed,.tag-restricted,.tag-withdrawn{color:var(--bad)}
.tag-publication_pending,.tag-in_review,.tag-received,.tag-insufficient_evidence,.tag-no_judgment,.tag-new_event{color:var(--warn)}
label{display:block;margin:8px 0 4px}
textarea,select{width:100%;font:inherit;background:#0F0F0F;color:var(--text);border:1px solid var(--line);border-radius:8px;padding:8px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.compare{display:grid;gap:12px;grid-template-columns:1fr}
.notice{border:2px solid var(--accent)}
code{font-size:13px}
@media (min-width:768px){.grid{grid-template-columns:1fr 1fr}}
@media (min-width:1200px){.grid{grid-template-columns:repeat(3,1fr)}.compare{grid-template-columns:1fr 1fr}.split{display:grid;grid-template-columns:1fr 1fr;gap:16px}}
@media print{.p752-bar,.roles,[data-role="reviewer"],[data-role="approver"],.gallery,.btn,#flow{display:none!important}body{background:#fff;color:#000}.panel{border:1px solid #000}}
</style>
</head>
<body data-gate="challenge_journey">
<div class="p752-bar" role="note"><strong>Research prototype</strong> · Simulated data · not the DeFi Scoring product · #752</div>
<div class="wrap">
<p id="gate-off">This preview is off. Open it with <code>?preview=challenge_journey</code>.</p>
<main id="app" hidden>
<h1>Challenge a figure, blind review and corrected report</h1>
<p class="muted">Synthetic Book A Pro report, version ${esc(V1)}, as of 2026-12-01 10:00 UTC. Coverage: 1 of 1 positions assessed. Three roles are shown separately; switch role below.</p>
<div class="roles" role="group" aria-label="Role">
<button type="button" class="btn" data-role-btn="recipient" aria-pressed="true">Recipient</button>
<button type="button" class="btn" data-role-btn="reviewer" aria-pressed="false">Reviewer</button>
<button type="button" class="btn" data-role-btn="approver" aria-pressed="false">Approver</button>
</div>
<p id="announce" class="sr" role="status" aria-live="polite"></p>

<section data-role="recipient" aria-labelledby="h-rec">
<h2 id="h-rec">Recipient</h2>
<div class="split">
<div>
<div class="panel" id="report">
<h3 id="h-report" tabindex="-1">Pro report · Book A · ${esc(V1)}</h3>
<p class="muted">As of 2026-12-01 10:00 UTC · coverage 1 of 1 · method hf-v1</p>
<p>${esc(J.renderStatus(S.v1_before, "history"))}</p>
<table><caption class="sr">Figures in this version</caption><thead><tr><th scope="col">Figure</th><th scope="col">Value</th><th scope="col">Action</th></tr></thead><tbody>
${rows}
</tbody></table>
<p>${esc(v1.wallet_associations[0].label)} <button type="button" class="btn" data-act="challenge" data-target="wa_01" data-case="${esc(caseFor("wallet_association", "wa_01"))}" data-label="${esc(v1.wallet_associations[0].label)}" data-value="wallet association">Challenge this association</button></p>
</div>
<div class="panel" id="confirm" hidden>
<h3 id="h-confirm" tabindex="-1">Confirm what you are challenging</h3>
<p>You are challenging <strong id="c-label"></strong> (<span id="c-value"></span>) in version <strong>${esc(V1)}</strong> only. Other figures and other books are not included.</p>
<label for="c-reason">What is wrong? (optional)</label>
<textarea id="c-reason" rows="3">Debt at 10:00 was USD 88,000</textarea>
<p><button type="button" class="btn" id="c-submit">Submit challenge</button> <button type="button" class="btn" id="c-cancel">Cancel and return to the report</button></p>
</div>
<div class="panel" id="status" hidden>
<h3 id="h-status" tabindex="-1">Your case</h3>
<p>Case <code id="s-case">${esc(S.received.case_id)}</code> · version ${esc(V1)} · <span id="s-target"></span></p>
<p><span class="tag tag-received">received</span> <span id="s-text">${esc(S.received.text)}</span></p>
<p id="s-dup" hidden>Already submitted. This is the same case; no second case was opened.</p>
<p><button type="button" class="btn" id="s-again">Submit again</button> <a href="#report" id="s-back">Back to the figure</a></p>
<p class="muted">Only you can see this case. Reviewer names and internal notes are never shown here.</p>
</div>
</div>
<div>
<div class="panel notice" id="notice">
<h3>Correction notice · ${esc(V1)} → ${esc(V2)}</h3>
<p>${esc(J.renderStatus(S.v1, "print"))}</p>
<p>${esc(J.renderStatus(S.v2, "print"))}</p>
<p>Effective 2026-12-01 11:00 UTC. This was a factual correction of the 10:00 debt, not a new borrow.</p>
<h4>Changed</h4><ul>${changed}</ul>
<h4>Still valid</h4><ul>${valid}</ul>
<p>${esc(S.corrected.offline_copies)}</p>
<p class="muted">Notice delivery: ${S.corrected.notice.failed} failed, ${S.corrected.notice.pending} pending, ${S.corrected.notice.delivered} delivered. Delivery does not mean it was read.</p>
</div>
</div>
</div>
<h3>Every recipient state</h3>
<div class="grid gallery">
${card("Received", S.received)}
${card("In review", S.in_review)}
${card("Insufficient evidence", S.insufficient_evidence)}
${card("No judgment", S.no_judgment)}
${card("Disputed", S.disputed)}
${card("Publication pending", S.publication_pending)}
${card("Corrected", S.corrected, `<p>Replacement: ${esc(S.corrected.replacement.version)}. Changed: ${esc(S.corrected.changed.join(", "))}. Still valid: ${esc(S.corrected.still_valid.join(", "))}.</p>`)}
${card("A later event, not a correction", S.new_event)}
${card("Replacement unavailable", S.unavailable, `<p>${esc(S.unavailable.replacement.text)}</p>`)}
${card("Notice failed", { status: "corrected", text: S.corrected.notice.text })}
${card("Access revoked during review", S.revoked)}
${card("Restricted profile restored", { status: "restricted", text: J.STATUS_TEXT.restricted }, `<p class="muted">Restoring a restricted profile keeps this minimal status. The full guarantee after replay and restore is #751.</p>`)}
${card("Link expired", { status: "restricted", text: "This link has expired. Open the report from your account to challenge a figure." }, `<p class="muted">Reason code: ${esc(S.expired.reason)}. Nothing was recorded.</p>`)}
${card("Upheld", { status: "upheld", text: S.upheld_text })}
${card("Withdrawn", { status: "withdrawn", text: S.withdrawn_text })}
${card("Offline copy", { status: "corrected", text: S.corrected.offline_copies })}
</div>
</section>
<!-- /recipient -->

<section data-role="reviewer" aria-labelledby="h-rev" hidden>
<h2 id="h-rev" tabindex="-1">Reviewer B</h2>
<div class="panel">
<p>Case ${esc(S.in_review.case_id)} · ${esc(S.reviewer_b_before.label)} · version ${esc(V1)}</p>
<p>Evidence: synthetic debt receipt at 10:00 showing USD 88,000 · digest <code>${esc(S.reviewer_b_before.evidence_digest)}</code></p>
<p>Recipient's reason: ${esc(S.reviewer_b_before.reason)}</p>
<p id="r-colleague">${S.reviewer_b_before.colleague_sealed ? "Your colleague has sealed a judgment." : "Your colleague's judgment is sealed and hidden until you both submit."}</p>
<fieldset class="panel"><legend>Conflicts</legend>
<label><input type="checkbox" id="r-conflict"> I have a conflict with this book or recipient</label>
<button type="button" class="btn" id="r-recuse" disabled>Recuse and return the case for assignment</button>
</fieldset>
<label for="r-judgment">Classification</label>
<select id="r-judgment">
<option value="evidence_correction">Evidence correction (a fact was wrong)</option>
<option value="new_observation">New event (a later borrow)</option>
<option value="insufficient_evidence">Insufficient evidence</option>
<option value="no_judgment">No judgment</option>
<option value="unresolved_dispute">Unresolved dispute</option>
</select>
<label for="r-note">Private note (never shown to the recipient)</label>
<textarea id="r-note" rows="2"></textarea>
<p><button type="button" class="btn" id="r-seal">Seal my judgment</button></p>
<p id="r-result" role="status"></p>
</div>
</section>

<section data-role="approver" aria-labelledby="h-app" hidden>
<h2 id="h-app" tabindex="-1">Approver</h2>
<div class="panel">
<p>Before both judgments are sealed: ${esc(S.approver_before.state)} (${S.approver_before.sealed} of 2 sealed). Nothing to compare yet.</p>
<h3>After both are sealed</h3>
<div class="compare">
<div class="state"><h4>Judgment 1</h4><p>${esc(S.approver_disputed.assessments[0].judgment.replace(/_/g, " "))}</p></div>
<div class="state"><h4>Judgment 2</h4><p>${esc(S.approver_disputed.assessments[1].judgment.replace(/_/g, " "))}</p></div>
</div>
<p><span class="tag tag-disputed">disputed</span> ${esc(J.STATUS_TEXT.disputed)}</p>
<p><button type="button" class="btn" id="a-publish">Supersede this version with the correction</button> <button type="button" class="btn" id="a-withhold">Withhold</button> <button type="button" class="btn" id="a-event">Record as a new event</button></p>
<p id="a-result" role="status"></p>
<p class="muted">After an edit to the artifact, an earlier approval no longer counts: publishing returns <code>${esc(S.stale.reason)}</code>.</p>
</div>
</section>

<section aria-labelledby="h-map" class="panel">
<h2 id="h-map">State to contract</h2>
<table><thead><tr><th scope="col">State</th><th scope="col">Contract</th><th scope="col">Rule</th></tr></thead><tbody>
${stateTable}
</tbody></table>
<p class="muted">Contract: docs/data-contracts/challenge-journey.md · module: worker/lib/challenge-journey.js · suite: test/challenge-journey.mjs.</p>
</section>
</main>
</div>
<script>
(function(){
  if (!/[?&]preview=challenge_journey\\b/.test(location.search)) return;
  document.getElementById('gate-off').hidden = true;
  var app = document.getElementById('app'); app.hidden = false;
  var say = function(t){ var a = document.getElementById('announce'); a.textContent = ''; setTimeout(function(){ a.textContent = t; }, 30); };
  var show = function(id, on){ document.getElementById(id).hidden = !on; };
  document.querySelectorAll('[data-role-btn]').forEach(function(b){
    b.addEventListener('click', function(){
      var r = b.getAttribute('data-role-btn');
      document.querySelectorAll('[data-role-btn]').forEach(function(x){ x.setAttribute('aria-pressed', String(x === b)); });
      document.querySelectorAll('section[data-role]').forEach(function(s){ s.hidden = s.getAttribute('data-role') !== r; });
      say(b.textContent + ' view');
    });
  });
  var submitted = [], last = null;
  document.querySelectorAll('[data-act="challenge"]').forEach(function(b){
    b.addEventListener('click', function(){
      last = b;
      document.getElementById('c-label').textContent = b.getAttribute('data-label');
      document.getElementById('c-value').textContent = b.getAttribute('data-value');
      show('confirm', true); document.getElementById('h-confirm').focus();
      say('Confirm what you are challenging');
    });
  });
  document.getElementById('c-cancel').addEventListener('click', function(){ show('confirm', false); if (last) last.focus(); });
  document.getElementById('c-submit').addEventListener('click', function(){
    show('confirm', false); show('status', true);
    document.getElementById('s-target').textContent = document.getElementById('c-label').textContent;
    var key = last.getAttribute('data-case');
    document.getElementById('s-case').textContent = key;
    document.getElementById('s-dup').hidden = submitted.indexOf(key) < 0; if (submitted.indexOf(key) < 0) submitted.push(key);
    document.getElementById('h-status').focus();
    say('Challenge received. Case ' + document.getElementById('s-case').textContent);
  });
  document.getElementById('s-again').addEventListener('click', function(){
    document.getElementById('s-dup').hidden = false; say('Already submitted. Same case.');
  });
  document.getElementById('s-back').addEventListener('click', function(e){ e.preventDefault(); document.getElementById('h-report').focus(); if (last) last.focus(); });
  var conflict = document.getElementById('r-conflict'), recuse = document.getElementById('r-recuse');
  conflict.addEventListener('change', function(){ recuse.disabled = !conflict.checked; });
  recuse.addEventListener('click', function(){ document.getElementById('r-result').textContent = 'You recused. The case returns for assignment; your judgment, if any, is discarded unseen.'; });
  document.getElementById('r-seal').addEventListener('click', function(){
    document.getElementById('r-result').textContent = 'Sealed. Your colleague cannot see it, and you cannot see theirs, until both are submitted.';
    document.getElementById('r-seal').disabled = true;
  });
  var res = document.getElementById('a-result');
  document.getElementById('a-publish').addEventListener('click', function(){ res.textContent = 'Not published: the judgments disagree. Adjudicate first; then the correction supersedes this version only.'; });
  document.getElementById('a-withhold').addEventListener('click', function(){ res.textContent = 'Withheld. The recipient sees: ' + ${JSON.stringify(String(J.STATUS_TEXT.disputed)).replace(/</g, "\\u003c")}; });
  document.getElementById('a-event').addEventListener('click', function(){ res.textContent = 'Recorded as a new event. The original version stays current.'; });
})();
</script>
</body>
</html>
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const html = buildPage();
  if (process.argv.includes("--check")) {
    const ok = fs.existsSync(OUT) && fs.readFileSync(OUT, "utf8") === html;
    console.log(ok ? "prototype/challenge/journey.html is current" : "prototype/challenge/journey.html is stale: run node scripts/build-challenge-prototype.mjs");
    process.exit(ok ? 0 : 1);
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, html);
  console.log(`wrote ${path.relative(root, OUT)} (${html.length} bytes)`);
}
