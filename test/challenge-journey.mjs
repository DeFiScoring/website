// Private challenge, blind review and corrected-report journey (#752, evidence G9).
// Offline, synthetic: test/fixtures/challenge-journey/fixture.json. Reuses #750's
// ReviewPanel and buildNotice (worker/lib/correction-cases.js) unchanged.
// Revocation and restore are synthetic inputs here; #751 owns the replay/restore guarantee.
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/challenge-journey.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as J from "../worker/lib/challenge-journey.js";
import { healthFactor } from "../worker/lib/correction-cases.js";
import { suiteResult } from "./lib/suite-result.mjs";
import { buildPage } from "../scripts/build-challenge-prototype.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/challenge-journey/fixture.json"), "utf8"));
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)?.slice(0, 400)); }
}
const T = (hm) => `2026-12-01T${hm}:00Z`;
const V1 = "rpt_a_2026-12-01_v1", V2 = "rpt_a_2026-12-01_v2";
const fresh = () => J.createJourney(structuredClone(FX));
const HF = { kind: "statement", id: "hf_1000" };
const LINK = { expires_at: "2026-12-08T00:00:00Z" };
const EV = "sha256:evidence-1";
const leaks = (o) => /rv_[abc]|ap_1|internal|commitment|book_b|rpt_b|2\.1/.test(JSON.stringify(o));

// A case through assignment and two sealed judgments.
function reviewed(j, a, b, { conflicts = [] } = {}) {
  const s = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: HF, link: LINK, reason: "Debt at 10:00 was 88,000", at: T("10:40") });
  J.assign(j, s.case_id, { reviewers: ["rv_a", "rv_b"], conflicts, evidence_digest: EV, at: T("10:45") });
  if (a) J.seal(j, s.case_id, "rv_a", a, T("10:50"));
  if (b) J.seal(j, s.case_id, "rv_b", b, T("10:52"));
  J.settle(j, s.case_id);
  return s.case_id;
}
const CORR = { judgment: "evidence_correction", decision: "supersede" };

// ── the worked example the journey carries ──
check("worked example: 125,000 × 0.8 / 80,000 = 1.2500 and / 88,000 = 1.1364",
  healthFactor({ collateral: "125000", threshold: "0.8", debt: "80000" }).value === "1.25" && healthFactor({ collateral: "125000", threshold: "0.8", debt: "88000" }).value === "1.1364"
  && FX.corrected_statements.find((s) => s.id === "hf_1000").value.value === "1.1364");

// ── AC1: challenge a figure, identify the version, return to status, one case per duplicate ──
{
  const j = fresh();
  const s = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: HF, link: LINK, at: T("10:40") });
  check("a permitted viewer can challenge a figure in a dated Pro version", s.ok && !s.duplicate && /^ch_/.test(s.case_id), s);
  const d = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: HF, link: LINK, at: T("10:41") });
  check("a duplicate submission returns the same case (one case)", d.ok && d.duplicate && d.case_id === s.case_id && j.cases.size === 1, d);
  const st = J.recipientStatus(j, s.case_id, "rec_1", T("10:42"));
  check("case status identifies the original version and figure", st.version === V1 && st.target.id === "hf_1000" && st.target.label === "Health factor at 10:00", st);
  check("case status offers a return to the challenged figure", st.return_to.version === V1 && st.return_to.target === "hf_1000");
  check("status carries no private notes, reviewer identity or another book", !leaks(st), st);
  const w = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: { kind: "wallet_association", id: "wa_01" }, link: LINK, at: T("10:43") });
  check("the same path challenges a wallet association", w.ok && w.case_id !== s.case_id && J.recipientStatus(j, w.case_id, "rec_1", T("10:44")).target.kind === "wallet_association");
  check("another book's version is refused", J.submitChallenge(j, { viewer: "rec_1", version: "rpt_b_2026-12-01_v1", target: HF, link: LINK, at: T("10:45") }).reason === "not_permitted");
  check("another viewer cannot read this case (minimal status only)", JSON.stringify(Object.keys(J.recipientStatus(j, s.case_id, "rec_2", T("10:46")))) === '["case_id","status","text"]');
  check("a figure not in the version is refused", J.submitChallenge(j, { viewer: "rec_1", version: V1, target: { kind: "statement", id: "nope" }, link: LINK, at: T("10:47") }).reason === "target_not_in_version");
  check("an undated or public artifact is not challengeable here", J.submitChallenge(j, { viewer: "rec_1", version: "pub_overview_v1", target: HF, link: LINK, at: T("10:48") }).reason === "artifact_not_challengeable");
  check("a version the viewer was not granted is refused", J.submitChallenge(j, { viewer: "rec_2", version: "rpt_b_2026-12-01_v1", target: HF, link: LINK, at: T("10:49") }).ok
    && J.submitChallenge(fresh(), { viewer: "rec_3", version: "pub_overview_v1", target: HF, link: LINK, at: T("10:49") }).reason === "version_not_permitted");
}

// ── AC2: blind review, recusal, distinct states, no stale approval ──
{
  const j = fresh();
  const id = reviewed(j, CORR, null);
  const va = J.reviewerView(j, id, "rv_a"), vb = J.reviewerView(j, id, "rv_b");
  check("a reviewer sees their own sealed judgment", va.own && va.own.judgment === "evidence_correction");
  check("the colleague sees only that a judgment is sealed, never its content", vb.own === null && vb.colleague_sealed === true && !/evidence_correction|supersede|rv_a/.test(JSON.stringify(vb)), vb);
  J.seal(j, id, "rv_b", { judgment: "calculation_defect", decision: "supersede" }, T("10:55"));
  const vb2 = J.reviewerView(j, id, "rv_b");
  check("after both seal, a reviewer view still never shows the colleague's judgment or identity", vb2.colleague_sealed === true && !/rv_a/.test(JSON.stringify(vb2)) && !/evidence_correction/.test(JSON.stringify(vb2)), vb2);
  { const k = fresh(); const c = reviewed(k, CORR, null); const av = J.approverView(k, c, "ap_1");
    check("an approver cannot compare before both are sealed", av.state === "pending" && av.sealed === 1 && !/evidence_correction/.test(JSON.stringify(av)), av);
    check("an approver cannot adjudicate before both are sealed", J.adjudicate(k, c, "ap_1", CORR, T("10:56")).reason === "judgments_not_sealed"); }
  check("substantive disagreement shows as disputed and is withheld", J.settle(j, id) === "disputed" && J.recipientStatus(j, id, "rec_1", T("11:00")).status === "disputed");
  check("a reviewer cannot act as approver", J.adjudicate(j, id, "rv_a", { judgment: "evidence_correction", decision: "supersede" }, T("11:01")).ok === false);
  check("a non-approver cannot publish", J.publish(j, id, "rv_a", { at: T("11:02"), replacement: { version: V2, statements: FX.corrected_statements } }).reason === "not_authorised");

  const r = fresh(); const rid = reviewed(r, null, null);
  J.seal(r, rid, "rv_a", CORR, T("10:50"));
  const rec = J.recuse(r, rid, "rv_a", T("10:51"));
  check("a recusal returns the case for assignment", rec.ok && rec.state === "awaiting_assignment" && J.recipientStatus(r, rid, "rec_1", T("10:52")).status === "awaiting_assignment");
  check("a recused reviewer's sealed judgment is discarded, not revealed", r.cases.get(rid).panel.sealed.size === 0);
  const pre = fresh(); const pid = (() => { const s = J.submitChallenge(pre, { viewer: "rec_1", version: V1, target: HF, link: LINK, at: T("10:40") }); J.assign(pre, s.case_id, { reviewers: ["rv_a", "rv_b"], conflicts: ["rv_b"], evidence_digest: EV, at: T("10:45") }); return s.case_id; })();
  check("a declared conflict recuses at assignment", pre.cases.get(pid).panel.recused.includes("rv_b") && pre.cases.get(pid).state === "awaiting_assignment");

  const states = {
    insufficient_evidence: J.settle(...(() => { const k = fresh(); return [k, reviewed(k, { judgment: "insufficient_evidence" }, { judgment: "insufficient_evidence" })]; })()),
    no_judgment: J.settle(...(() => { const k = fresh(); return [k, reviewed(k, { judgment: "no_judgment" }, { judgment: "no_judgment" })]; })()),
    disputed: J.settle(...(() => { const k = fresh(); return [k, reviewed(k, CORR, { judgment: "unresolved_dispute" })]; })()),
    publication_pending: J.settle(...(() => { const k = fresh(); return [k, reviewed(k, CORR, CORR)]; })()),
  };
  check("insufficient evidence, no judgment, disputed and publication pending are distinct states",
    Object.entries(states).every(([k, v]) => k === v) && new Set(Object.keys(states).map((k) => J.STATUS_TEXT[k])).size === 4, states);

  const e = fresh(); const eid = reviewed(e, CORR, CORR);
  J.edit(e, eid, { artifact_digest: "sha256:edited-artifact" }, T("11:05"));
  const p = J.publish(e, eid, "ap_1", { at: T("11:06"), replacement: { version: V2, statements: FX.corrected_statements } });
  check("an edit after approval prevents a stale approval from publishing", p.ok === false && p.reason === "stale_approval", p);
  check("after the edit the recipient sees in review, not publication pending", J.recipientStatus(e, eid, "rec_1", T("11:07")).status === "in_review");
}

// ── AC3: a correction links both ways and says what stays valid; new event vs correction ──
{
  const j = fresh(); const id = reviewed(j, CORR, CORR);
  const p = J.publish(j, id, "ap_1", { at: T("11:00"), replacement: { version: V2, statements: FX.corrected_statements }, deliveries: [{ channel: "report_copy", recipient: "rec_1", state: "delivered" }] });
  const o = j.artifacts.get(V1), n = j.artifacts.get(V2);
  check("a correction links original → replacement and replacement → original", p.ok && o.replaced_by === V2 && n.replaces === V1, { o: o.replaced_by, n: n.replaces });
  check("the notice lists what changed (debt and HF) and what remains valid (collateral, threshold)",
    JSON.stringify(p.notice.changed.map((c) => c.id).sort()) === '["debt_1000","hf_1000"]' && JSON.stringify(p.notice.unaffected) === '["collateral_1000","threshold"]', p.notice);
  check("HF in the replacement is 1.1364, the original keeps 1.2500", p.notice.changed.find((c) => c.id === "hf_1000").before.value === "1.25" && p.notice.changed.find((c) => c.id === "hf_1000").after.value === "1.1364");
  const st = J.recipientStatus(j, id, "rec_1", T("11:01"));
  check("the recipient sees corrected, the replacement and what is still valid", st.status === "corrected" && st.replacement.version === V2 && st.replacement.available && st.still_valid.includes("collateral_1000"), st);
  check("the recipient keeps access to the replacement of a version they held", j.grants.find((g) => g.viewer === "rec_1").versions.includes(V2));

  const k = fresh(); const kid = reviewed(k, { judgment: "new_observation", decision: "new_event" }, { judgment: "new_observation", decision: "new_event" });
  const kp = J.publish(k, kid, "ap_1", { at: T("11:30") });
  check("a genuine later borrow is a new event: the original stays current, nothing is replaced",
    kp.ok && kp.state === "new_event" && k.artifacts.get(V1).status === "current" && k.artifacts.get(V1).replaced_by === null && kp.notice.changed.length === 0, kp);
  check("new event and correction read differently to the recipient", J.STATUS_TEXT.new_event !== J.STATUS_TEXT.corrected && /later event/.test(J.STATUS_TEXT.new_event));

  const rj = fresh(); const rid = reviewed(rj, CORR, CORR);
  J.restoreProfile(rj, "rec_1", "book_a", { restricted: true });
  const rs = J.recipientStatus(rj, rid, "rec_1", T("11:10"));
  check("restricted access returns a minimal status without sensitive history", JSON.stringify(Object.keys(rs)) === '["case_id","status","text"]' && rs.status === "restricted" && !/1\.25|80000|88000|hf_1000/.test(JSON.stringify(rs)), rs);
}

// ── AC4: revocation, expired link, unavailable replacement, failed notice, offline copy, restore ──
{
  const j = fresh(); const id = reviewed(j, CORR, null);
  J.revoke(j, "rec_1", "book_a", T("10:56"));
  check("[synthetic, pending #751] revocation during review: status becomes minimal", J.recipientStatus(j, id, "rec_1", T("10:57")).status === "restricted");
  J.seal(j, id, "rv_b", CORR, T("10:58")); J.settle(j, id);
  const p = J.publish(j, id, "ap_1", { at: T("11:00"), replacement: { version: V2, statements: FX.corrected_statements }, deliveries: [{ channel: "alert", recipient: "rec_1", state: "delivered" }] });
  check("[synthetic, pending #751] the review still completes, and no notice goes to the revoked account", p.ok && p.suppressed === 1 && p.deliveries.tally.delivered === 0, p.deliveries);
  check("[synthetic, pending #751] a revoked viewer cannot open a new challenge", J.submitChallenge(j, { viewer: "rec_1", version: V1, target: { kind: "statement", id: "debt_1000" }, link: LINK, at: T("11:05") }).reason === "access_revoked");

  check("an expired link is refused before anything is recorded", (() => { const k = fresh(); const r = J.submitChallenge(k, { viewer: "rec_1", version: V1, target: HF, link: { expires_at: T("10:00") }, at: T("10:40") }); return r.reason === "link_expired" && k.cases.size === 0; })());

  const u = fresh(); const uid = reviewed(u, CORR, CORR);
  J.publish(u, uid, "ap_1", { at: T("11:00"), replacement: { version: V2, statements: FX.corrected_statements, available: false } });
  const us = J.recipientStatus(u, uid, "rec_1", T("11:01"));
  check("an unavailable replacement is stated; the original stays readable and marked corrected", us.replacement.available === false && /not available/.test(us.replacement.text) && J.versionStatus(u, V1).status === "corrected", us);

  const f = fresh(); const fid = reviewed(f, CORR, CORR);
  J.publish(f, fid, "ap_1", { at: T("11:00"), replacement: { version: V2, statements: FX.corrected_statements }, deliveries: [{ channel: "alert", recipient: "rec_1", state: "failed" }, { channel: "report_copy", recipient: "rec_1", state: "pending" }, { channel: "api", recipient: "rec_1", state: "delivered" }] });
  const fs2 = J.recipientStatus(f, fid, "rec_1", T("11:01"));
  check("a failed notice is shown as failed, distinct from pending, delivered and read", fs2.notice.failed === 1 && fs2.notice.pending === 1 && fs2.notice.delivered === 1 && fs2.notice.read_confirmed === 0 && /could not deliver/.test(fs2.notice.text), fs2.notice);
  check("the offline copy is described, never claimed deleted", /not changed or deleted/.test(fs2.offline_copies));
  const allText = JSON.stringify([J.STATUS_TEXT, fs2, buildPage()]);
  check("no text claims a downloaded file was remotely deleted or retracted", !/(was|were|has been|have been) (remotely )?(deleted|retracted|recalled)|remotely delet/i.test(allText));

  const r = fresh(); const rid = reviewed(r, CORR, null);
  J.revoke(r, "rec_1", "book_a", T("10:56"));
  J.restoreProfile(r, "rec_1", "book_a", { restricted: true });
  check("[synthetic, pending #751] restoring a restricted profile keeps the minimal status", J.recipientStatus(r, rid, "rec_1", T("11:00")).status === "restricted");
  J.restoreProfile(r, "rec_1", "book_a", { restricted: false });
  check("[synthetic] a restore without restriction returns the full case status", J.recipientStatus(r, rid, "rec_1", T("11:01")).status === "in_review");
}

// ── AC5: the same version status in report history, accessible HTML and print ──
{
  const j = fresh(); const id = reviewed(j, CORR, CORR);
  const before = J.versionStatus(j, V1);
  check("while challenged, the version is current and says which figure is under challenge", before.status === "current" && JSON.stringify(before.under_challenge) === '["hf_1000"]');
  J.publish(j, id, "ap_1", { at: T("11:00"), replacement: { version: V2, statements: FX.corrected_statements } });
  for (const v of [V1, V2]) {
    const s = J.versionStatus(j, v);
    const h = J.renderStatus(s, "history"), html = J.renderStatus(s, "html"), pr = J.renderStatus(s, "print");
    let plain = html, prev;
    do { prev = plain; plain = plain.replace(/<[^>]+>/g, ""); } while (plain !== prev);
    check(`${v}: history, accessible HTML and print carry the same status line`, plain === h && pr.endsWith(h) && /role="status"/.test(html), { h, plain, pr });
  }
  check("original says corrected and replaced by v2; replacement says current and replaces v1",
    /Replaced by rpt_a_2026-12-01_v2/.test(J.renderStatus(J.versionStatus(j, V1), "history")) && /Replaces rpt_a_2026-12-01_v1/.test(J.renderStatus(J.versionStatus(j, V2), "history")));
  check("the case file stays a valid hash chain through the journey", j.cases.get(id).file.verify().ok);
}

// ── Immutable correction history and retry (#752) ──
{
  const j = fresh(), id = reviewed(j, CORR, CORR);
  const request = { version: V2, statements: structuredClone(FX.corrected_statements) };
  const published = J.publish(j, id, "ap_1", { at: T("11:00"), replacement: request });
  const state = () => JSON.stringify({ versions: [...j.artifacts], notices: [...j.notices], status: J.versionStatus(j, V1) });
  const snapshot = state();
  request.statements.find((s) => s.id === "hf_1000").value.value = "9.9";
  check("editing the caller's replacement input cannot change a published version or notice", published.ok && state() === snapshot);
  const retry = J.publish(j, id, "ap_1", { at: T("11:01"), replacement: request });
  check("a repeated publication is refused without changing immutable history", !retry.ok && retry.reason === "already_published" && state() === snapshot);
  check("settling a published case cannot regress the recipient's status", J.settle(j, id) === "corrected");
  check("editing a published case needs a separate correction", J.edit(j, id, { evidence_digest: "sha256:new" }, T("11:02")).reason === "already_published" && state() === snapshot);
  published.notice.changed[0].after.value = "changed";
  check("editing a returned notice cannot alter publication history", state() === snapshot);
  const after = J.submitChallenge(j, { viewer: "rec_1", version: V1, target: { kind: "statement", id: "debt_1000" }, link: LINK, at: T("11:03") });
  J.assign(j, after.case_id, { reviewers: ["rv_a", "rv_b"], evidence_digest: EV, at: T("11:04") });
  J.seal(j, after.case_id, "rv_a", CORR, T("11:05")); J.seal(j, after.case_id, "rv_b", CORR, T("11:06"));
  const fork = J.publish(j, after.case_id, "ap_1", { at: T("11:07"), replacement: { version: "rpt_a_2026-12-01_v3", statements: FX.corrected_statements } });
  check("a second correction cannot fork a superseded original", !fork.ok && fork.reason === "version_already_superseded" && state() === snapshot);
}
{
  const j = fresh(), id = reviewed(j, CORR, CORR);
  const other = "rpt_b_2026-12-01_v1";
  const initial = JSON.stringify([...j.artifacts]);
  for (const version of [V1, other]) {
    const p = J.publish(j, id, "ap_1", { at: T("11:00"), replacement: { version, statements: FX.corrected_statements } });
    check("a correction requires a fresh version id", !p.ok && p.reason === "replacement_version_exists" && JSON.stringify([...j.artifacts]) === initial);
  }
  const dup = J.publish(j, id, "ap_1", { at: T("11:00"), replacement: { version: V2, statements: [...FX.corrected_statements, FX.corrected_statements[0]] } });
  check("duplicate statement IDs do not create an ambiguous replacement", !dup.ok && dup.reason === "invalid_replacement" && JSON.stringify([...j.artifacts]) === initial);
  const deliveries = [{ channel: "unknown", recipient: "rec_1", state: "delivered" }];
  let bad;
  try { bad = J.publish(j, id, "ap_1", { at: T("11:01"), replacement: { version: V2, statements: FX.corrected_statements }, deliveries }); } catch (e) { bad = { ok: false, reason: "threw" }; }
  check("an invalid notice leaves the initial version and case intact, allowing retry", !bad.ok && bad.reason === "invalid_notice_delivery" &&
    JSON.stringify([...j.artifacts]) === initial && j.notices.size === 0 && J.recipientStatus(j, id, "rec_1", T("11:02")).status === "publication_pending");
  check("a valid retry publishes one linked replacement after notice validation", J.publish(j, id, "ap_1", { at: T("11:03"), replacement: { version: V2, statements: FX.corrected_statements } }).ok &&
    j.artifacts.get(V1).replaced_by === V2 && j.artifacts.get(V2).replaces === V1 && j.notices.size === 1);
}
// ── prototype page (built from this module) ──
{
  const html = buildPage();
  const onDisk = path.join(root, "prototype/challenge/journey.html");
  check("prototype/challenge/journey.html matches the generator (run node scripts/build-challenge-prototype.mjs)", fs.existsSync(onDisk) && fs.readFileSync(onDisk, "utf8") === html);
  check("prototype is noindex and carries the research-prototype banner", /<meta name="robots" content="noindex, nofollow">/.test(html) && /Research prototype/.test(html));
  check("prototype is behind the challenge_journey feature gate", /data-gate="challenge_journey"/.test(html) && /preview=challenge_journey/.test(html));
  check("prototype makes no network calls", !/\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource\(/.test(html));
  check("the recipient pane never contains reviewer identities or private notes",
    (() => { const m = html.match(/<section[^>]*data-role="recipient"[\s\S]*?<\/section>\s*<!-- \/recipient -->/); return m && !/rv_[abc]|Reviewer A|Reviewer B|Private note/i.test(m[0]); })());
  check("every state on the page has its text label", Object.keys(J.STATUS_TEXT).filter((k) => k !== "current" && k !== "awaiting_assignment" && k !== "received").every((k) => html.includes(J.STATUS_TEXT[k].replace(/&/g, "&amp;"))));
}

console.log(`\n${pass}/${pass + fail} passed`);
suiteResult(pass, fail);
