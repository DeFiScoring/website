// Human review of a challenged research-assistant answer (#806): migration 0087,
// the member's routes through handleV1 and the reviewer's through the Worker.
// Portfolio and people are invented (test/lib/stress-lab-world.mjs). No person
// reviewed anything here: the "reviewer" is a test account with a staff role.
// Standalone: node --import ./test/lib/net-guard.mjs test/answer-review.mjs
import { reviewWorld, A, PF, THEIRS } from "./lib/answer-review-world.mjs";
import * as R from "../worker/lib/answer-review.js";
import * as V from "../assets/js/pro/research-assistant-view.js";
import { renderItem, renderQueue, refusalText, OUTCOMES } from "../assets/js/admin-answer-reviews-view.js";
import { PERMISSIONS, MATRIX, ROLES } from "../worker/lib/permissions.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { eraseAccountRiskData } from "../worker/lib/account-delete.js";
import { collectAccountExport } from "../worker/lib/account-export.js";
import { runRetentionPrune, ANSWER_REVIEW_UNDECIDED_DAYS } from "../worker/lib/retention-prune.js";

const results = [];
const check = (name, cond, detail) => { results.push(!!cond); console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600))); };
const fails = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const w = await reviewWorld();
const { member, staff, db, sql, get, ask } = w;
const C = "/api/v1/answer-challenges", S = "/api/admin/answer-reviews";
const run = await ask("0.15"), run2 = await ask("0.20"), run3 = await ask("0.25"), gov = await ask("0.15", [A.GOV]);
const send = (body, who) => member("POST", C, { run_id: run, share: true, ...body }, who);

/* ---------- off by default, and who may ask ---------- */
const off = await Promise.all([member("GET", C, null, { env: {} }), member("POST", C, { run_id: run, share: true }, { env: { ANSWER_REVIEW_ENABLED: "1" } })]);
check("off unless the variable is exactly \"true\": the typed 404, and nothing is stored", off.every((r) => r.status === 404 && r.body.data.error.code === "not_found") && get("SELECT COUNT(*) AS n FROM answer_challenges").n === 0, off);
check("off: the staff paths do not exist either", (await staff("reviewer", "GET", S, null, { ANSWER_REVIEW_ENABLED: undefined })).status === 404);
check("signed out: 401", (await member("GET", C, null, { sid: null })).status === 401 && (await send({}, { sid: null })).status === 401);
const noConsent = await Promise.all([{ share: undefined }, { share: false }, { share: "true" }].map((b) => send(b)));
check("nothing is sent without agreement", noConsent.every((r) => r.status === 422 && r.body.error === "consent_required") && get("SELECT COUNT(*) AS n FROM answer_challenges").n === 0, noConsent);
const wrong = await Promise.all([send({ run_id: "scn_x" }), send({ statement_id: 4 }), send({ note: {} }), send({ text: "The change is $1" }), send({ statement_id: "c_other" }), member("POST", C, "[]"), member("POST", C, "{"), member("POST", C, JSON.stringify({ run_id: run, share: true, note: "x".repeat(5000) }))]);
check("a malformed request is refused by field; a request cannot carry its own wording", wrong.map((r) => r.status).join() === "400,400,400,400,400,400,400,413" && wrong[3].body.field === "text" && wrong[4].body.field === "statement_id", wrong);
check("another member's run is not found", (await send({}, { sid: "ses_b" })).status === 404);

/* ---------- sending ---------- */
const note = "Too large.\nMy wallet is 0x" + "a".repeat(40) + " and mail a@example.com <b>x</b>";
const [first, twin] = await Promise.all([send({ statement_id: "c_value_change", note }), send({ statement_id: "c_value_change", note })]);
const one = [first, twin].find((r) => r.status === 201)?.body.challenge;
check("the same request sent twice at once is stored once", [first.status, twin.status].sort().join() === "200,201" && first.body.challenge.id === twin.body.challenge.id && get("SELECT COUNT(*) AS n FROM answer_challenges").n === 1, [first, twin]);
check("the answer names its evidence and that no model wrote it", one.state === "received" && one.evidence.run_id === run && /^lkr_|^lkt_/.test(one.evidence.lookthrough_run_id) && one.model_revision === null && one.wording_version === V.WORDING_VERSION && one.decision === null, one);
const stored = JSON.parse(get("SELECT content_json FROM answer_challenges").content_json);
const claim = (c, id) => c.statements.find((s) => s.id === id);
check("the server rebuilt the answer: 1,540 less 15% is −231 (hand-worked), with the exact figure as evidence", /−\$231\.00/.test(claim(stored, "c_value_change").text) && claim(stored, "c_value_change").evidence.some(([k, v]) => k === "Figure on record" && v === "-231 USD") && /15%/.test(stored.question), stored);
check("addresses are taken out of the note, and it stays one line", stored.note === "Too large. My wallet is [removed] and mail [removed] <b>x</b>", stored.note);
check("no member id, wallet, email or portfolio id is in what a reviewer will see", !/usr_|prt_|0x|\w@\w+\.\w/.test(JSON.stringify(stored)), stored);
const list = await member("GET", `${C}?run=${run}`);
check("the member's list is by run, and holds no reviewer", list.body.challenges.length === 1 && (await member("GET", `${C}?run=${run2}`)).body.challenges.length === 0 && (await member("GET", C, null, { sid: "ses_b" })).body.challenges.length === 0, list);

/* ---------- a stored run that was changed ---------- */
{
  const row = get("SELECT run_json FROM scenario_runs WHERE id = ?", run3), bad = JSON.parse(row.run_json);
  bad.results.find((m) => m.metric === "value_change").value = "-1";
  sql("UPDATE scenario_runs SET run_json = ? WHERE id = ?", JSON.stringify(bad), run3);
  const r = await send({ run_id: run3 });
  check("an altered stored run is refused, not passed to a reviewer", r.status === 409 && r.body.error === "answer_not_verified", r);
  sql("UPDATE scenario_runs SET run_json = ? WHERE id = ?", row.run_json, run3);
  const other = await w.scenario({ template_id: "price_shock", template_version: 1, subject: { type: "portfolio", id: PF }, parameters: { direction: "up", magnitude: "0.15", asset_ids: [A.GOV] } });
  if (other) check("a run the assistant could not have shown is refused", (await send({ run_id: other })).body.error === "not_an_assistant_answer");
}

/* ---------- who may review ---------- */
const allowed = Object.keys(ROLES).filter((r) => MATRIX[r].includes("disposition.record"));
const byRole = Object.fromEntries(await Promise.all([...Object.keys(ROLES), "plain", "legacy_admin"].map(async (r) => [r, (await staff(r, "GET", S)).status])));
check("only a role that records dispositions opens the queue; the old admin flag does not", Object.entries(byRole).every(([r, s]) => s === (allowed.includes(r) ? 200 : 403)) && allowed.join() === "analyst", byRole);
check("the permission is not one the legacy flag gives", PERMISSIONS["disposition.record"].status === "planned" && (await staff("legacy_admin", "GET", S, null, { AUTHZ_MODE: "legacy" })).status === 403 && (await staff("analyst", "GET", S, null, { AUTHZ_MODE: "legacy" })).status === 403);
check("signed out: 401", (await staff(null, "GET", S)).status === 401);
const q = await staff("reviewer", "GET", S);
check("the queue holds no figure, holding, run, note or member", q.body.total === 1 && Object.keys(q.body.items[0]).sort().join() === "can_take,held_by_you,id,own,sent_at,state,updated_at,version", q);
const unopened = await staff("reviewer", "GET", `${S}/${one.id}`);
check("an item nobody took shows no content", unopened.status === 200 && unopened.body.content === null, unopened);
check("a decision without taking it is refused", (await staff("reviewer", "POST", `${S}/${one.id}/decide`, { version: 1, outcome: "stands", explanation: "Checked." })).body.error === "not_held");

/* ---------- no one reviews their own answer ---------- */
{
  const id = w.ownedBy("reviewer", one.id), r = await staff("reviewer", "POST", `${S}/${id}/take`, { version: 1 }), row = (await staff("reviewer", "GET", S)).body.items.find((i) => i.id === id);
  check("a member who is also a reviewer cannot take their own request, by the route or in the database", r.status === 403 && r.body.error === "own_challenge" && row.own && !row.can_take
    && fails(() => sql("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) VALUES (?, 2, 'in_review', 'reviewer', 'reviewer', 1)", id), /answer_review_own_challenge/), [r, row]);
}

/* ---------- taking ---------- */
const taken = await Promise.all([staff("reviewer", "POST", `${S}/${one.id}/take`, { version: 1 }), staff("reviewer2", "POST", `${S}/${one.id}/take`, { version: 1 })]);
const holder = taken[0].status === 200 ? "reviewer" : "reviewer2", rival = holder === "reviewer" ? "reviewer2" : "reviewer";
check("two reviewers at once: one gets it, the other is told", taken.map((r) => r.status).sort().join() === "200,409" && taken.find((r) => r.status === 409).body.error === "version_conflict", taken);
const open = await staff(holder, "GET", `${S}/${one.id}`);
check("the holder sees the answer with its evidence and revision", open.body.content.run_id === run && open.body.content.statement_id === "c_value_change" && open.body.content.statements.length === stored.statements.length, open);
check("another reviewer still sees none of it", (await staff(rival, "GET", `${S}/${one.id}`)).body.content === null);
check("the member sees that it is being checked", (await member("GET", C)).body.challenges.find((c) => c.id === one.id).state === "in_review");

/* ---------- what a reviewer may write ---------- */
const decide = (body, who = holder) => staff(who, "POST", `${S}/${one.id}/decide`, { version: 2, ...body });
for (const [name, body, field, reason] of [
  ["no explanation", { outcome: "stands", explanation: " " }, "explanation", "required"],
  ["an unknown outcome", { outcome: "approved", explanation: "x" }, "outcome", "unknown"],
  ["a figure that is not in the answer", { outcome: "stands", explanation: "The change should be −$230.00." }, "explanation", "figure_not_in_answer"],
  ["a true figure with the sign lost", { outcome: "reworded", statement_id: "c_value_change", explanation: "Clearer.", corrected_text: "The value would change by $231.00." }, "corrected_text", "figure_not_in_answer"],
  ["another percentage", { outcome: "stands", explanation: "A 16% fall." }, "explanation", "figure_not_in_answer"],
  ["advice to trade", { outcome: "stands", explanation: "You should exit this position." }, "explanation", "trade_instruction"],
  ["a statement about eligibility", { outcome: "stands", explanation: "The member is eligible." }, "explanation", "eligibility_determination"],
  ["new wording with no statement", { outcome: "reworded", explanation: "x", corrected_text: "Other words." }, "statement_id", "required"],
  ["new wording left out", { outcome: "reworded", statement_id: "c_value_change", explanation: "x" }, "corrected_text", "required"],
  ["new wording with another outcome", { outcome: "stands", explanation: "x", corrected_text: "Other." }, "corrected_text", "only_for_reworded"],
  ["a statement that is not in the answer", { outcome: "stands", statement_id: "c_x", explanation: "x" }, "statement_id", "not_in_answer"],
  ["too long an explanation", { outcome: "stands", explanation: "word ".repeat(300) }, "explanation", "too_long"],
]) { const r = await decide(body); check(`refused: ${name}`, r.status === 400 && r.body.field === field && r.body.reason === reason, r); }
check("a stale version, another reviewer or an extra field changes nothing", (await decide({ version: 1, outcome: "stands", explanation: "x" })).status === 409 && (await decide({ outcome: "stands", explanation: "x" }, rival)).body.error === "not_held" && (await decide({ outcome: "stands", explanation: "x", content: {} })).status === 400
  && get("SELECT MAX(seq) AS n FROM answer_challenge_events WHERE challenge_id = ?", one.id).n === 2);

const refusedRoles = await Promise.all([...Object.keys(ROLES).filter((r) => !allowed.includes(r)), "plain", "legacy_admin"].flatMap((r) => ["", "/take", "/decide"].map((v) => staff(r, v ? "POST" : "GET", `${S}/${one.id}${v}`, v ? { version: 2, outcome: "stands", explanation: "x" } : null))));
check("no other role can read, take or decide one, even by its id", refusedRoles.length > 9 && refusedRoles.every((r) => r.status === 403 && !/231/.test(JSON.stringify(r.body))), refusedRoles.map((r) => r.status));

{
  const c = { question: "falls 15%?", as_of: "2026-06-01", limits: [], statements: [{ id: "a", text: "−$231.00", evidence: [["Run", "scn_87cb4ea106560e"], ["Figure on record", "-231 USD"]] }] };
  check("digits inside a run id do not count as figures of the answer", R.reviewerTextProblems("It is $87.", c).join() === "figure_not_in_answer" && !R.reviewerTextProblems("It is −$231.00 at 15%.", c).length);
}

{
  // Each of these passed when only the digits were compared.
  const c = { question: "What if prices fall 15%?", as_of: "2026-12-26T00:00:00Z", limits: ["1 holding has no value."], statements: [{ id: "a", text: "The value would change by −$231.00, from $1,540.00.", evidence: [["Figure on record", "-231 USD"]] }, { id: "b", text: "Dated 2026-12-20.", evidence: [] }] };
  const P = (t) => R.reviewerTextProblems(t, c).join();
  const bad = ["It is −$231k.", "It is −$231 million.", "It is −$231 thousand.", "It is −€231.00.", "It is 1540 percent.", "It is 1540x.", "It is $1.", "It is $2026.", "It is $26.", "It is .15 of it.", "It is 15,40.", "It is 2 31.",
    "It is 1 540.", "It is 1/15.", "It is ２９９.", "It is ٢٩٩.", "It is ½.", "It is 1²%.", "It is minus $1,540.", "A change of +15%.", "It is $231.00.", "Statement 500 is wrong.", "Statement 2% is wrong.", "It is two hundred dollars.", "It doubles.", "About half of it.", "It is zero.", "As of 2026-12-25."];
  check("a figure with another unit, currency, sign, script or spelling is not the answer's figure", bad.every((t) => P(t) === "figure_not_in_answer"), bad.filter((t) => P(t) !== "figure_not_in_answer"));
  const good = ["The change is −$231.00, or -231 USD, from $1,540.", "A 15% fall, 15 percent.", "Statements 1 and statement 2 agree.", "One holding is left out; no one valued it.", "Checked against prices of 2026-12-26 and 2026-12-20.", "The evidence supports this wording.", "1 holding is not counted."];
  check("the answer's own figures, dates and statement numbers may be used", good.every((t) => P(t) === ""), good.map((t) => [t, P(t)]).filter(([, p]) => p));
  const same = stored.statements.map((x) => [x.text, R.reviewerTextProblems(x.text, stored).filter((p) => p !== "trade_instruction").join()]);
  check("every statement of a real answer may be repeated as it is", same.length > 2 && same.every(([, p]) => !p), same.filter(([, p]) => p));
  const links = ["See https://example.test/a.", "Write to help@example.test.", "Send it to 0x" + "b".repeat(40) + "."];
  check("a reviewer's text cannot send the member to a link or an address", links.every((t) => P(t).split(",").includes("contact_or_link")), links.map(P));
}

/* ---------- a decision ---------- */
const done = await decide({ outcome: "reworded", statement_id: "c_value_change", explanation: "Statement 1 is right. It should say what the $1,540.00 leaves out.", corrected_text: "The value would change by −$231.00, not counting one holding with no price." });
check("a decision is recorded, and the reviewer no longer sees the answer", done.status === 200 && done.body.item.state === "decided" && done.body.content === null, done);
const got = (await member("GET", `${C}?run=${run}`)).body.challenges.find((c) => c.id === one.id);
check("the member sees the corrected statement, tied to its evidence and wording", got.decision.outcome === "reworded" && /−\$231\.00, not counting/.test(got.decision.corrected_text) && got.evidence.run_id === run && got.model_revision === null, got);
check("nobody is named to the member", !/reviewer2?"|actor/.test(JSON.stringify(got)), got);
const again = await decide({ version: 3, outcome: "stands", explanation: "Changed my mind." });
check("a decision cannot be changed, by the route or in the database", again.status === 409 && fails(() => sql("UPDATE answer_challenge_events SET outcome = 'stands'"), /append-only/) && fails(() => sql("DELETE FROM answer_challenge_events"), /append-only/)
  && fails(() => sql("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) VALUES (?, 4, 'in_review', 'reviewer', 'x', 1)", one.id), /answer_review_conflict/), again);
check("the stored answer cannot be changed or replaced", fails(() => sql("UPDATE answer_challenges SET content_json = '{}' WHERE id = ?", one.id), /only the content/) && fails(() => sql("UPDATE answer_challenges SET content_json = NULL, scenario_run_id = 'x' WHERE id = ?", one.id), /only the content/)
  && fails(() => sql("INSERT OR REPLACE INTO answer_challenges SELECT * FROM answer_challenges WHERE id = ?", one.id), /id is taken/));
const audit = db.db.prepare("SELECT * FROM admin_audit_log WHERE action LIKE 'answer_review.%' ORDER BY chain_seq").all();
check("taking and deciding are in the audit log, with ids and states and none of the text", audit.map((a) => a.action).join() === "answer_review.take,answer_review.decide" && audit.every((a) => a.target_id === one.id && a.actor_id === holder) && !/231|1,540|Statement|priced|Too large/.test(audit.map((a) => [a.before_json, a.after_json, a.reason]).join()) && verifyAuditChain(audit).ok === true, [audit, verifyAuditChain(audit)]);

/* ---------- the member's page after a decision ---------- */
const { held, run: shown } = await w.answer(run), Q = { ...V.DEFAULTS };
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const page = text(V.answerHtml(shown, held, Q, { reviews: [got] }));
check("the page shows the corrected statement first and the old one as past", /change by −\$231\.00 , not counting one holding|change by −\$231\.00, not counting one holding/.test(page) && /Corrected by a reviewer on/.test(page) && /It said: The change in value/.test(page), page.slice(0, 900));
const refused = { ...got, decision: { ...got.decision, outcome: "not_supported", statement_id: null, corrected_text: null, explanation: "The holdings on record are incomplete." } };
const gone = text(V.answerHtml(shown, held, Q, { reviews: [refused] }));
check("an answer a reviewer withdrew shows its reason and no figure, and no copy can be saved", /Withheld after a check by a person/.test(gone) && !/[$€]|\d/.test(gone) && V.reviewCopy(shown, held, Q, { reviews: [refused] }) === null, gone);
const copy = V.reviewCopy(shown, held, Q, { reviews: [got] });
check("a saved copy carries the correction and no longer says nobody reviewed it", /Corrected by a reviewer: The value would change/.test(copy) && !/Nobody has reviewed/.test(copy) && /A DeFi Scoring reviewer has checked/.test(copy), copy.slice(0, 500));
const offered = V.answerHtml(shown, held, Q, { reviews: [] }), notOffered = V.answerHtml(shown, held, Q);
check("sending is offered only where the service answers, with consent unticked", /data-act="send"/.test(offered) && /id="ra-share">/.test(offered) && !/data-act="send"/.test(notOffered) && /DeFi Scoring does not review it/.test(notOffered) && !/does not review it/.test(offered));

/* ---------- taking it back ---------- */
const back = (await send({ run_id: run2, note: "secret note" })).body.challenge;
await staff("reviewer", "POST", `${S}/${back.id}/take`, { version: 1 });
check("another member cannot take it back", (await member("POST", `${C}/${back.id}/withdraw`, null, { sid: "ses_b" })).status === 404);
const withdrawn = await member("POST", `${C}/${back.id}/withdraw`);
const left = get("SELECT content_json FROM answer_challenges WHERE id = ?", back.id);
check("taken back during a review: the copy and the note are erased and the reviewer loses it", withdrawn.body.challenge.state === "withdrawn" && left.content_json === null && (await staff("reviewer", "GET", `${S}/${back.id}`)).body.content === null
  && (await staff("reviewer", "POST", `${S}/${back.id}/decide`, { version: 2, outcome: "stands", explanation: "x" })).status === 409, [withdrawn, left]);
check("taking it back twice is the same answer; a decided one stays", (await member("POST", `${C}/${back.id}/withdraw`)).status === 200 && (await member("POST", `${C}/${one.id}/withdraw`)).body.error === "already_decided");
check("the same answer can be sent again afterwards", (await send({ run_id: run2 })).status === 201);

/* ---------- a reviewer who does not decide ---------- */
const slow = (await send({ run_id: gov })).body.challenge;
await staff("reviewer", "POST", `${S}/${slow.id}/take`, { version: 1 });
const early = await staff("reviewer2", "POST", `${S}/${slow.id}/take`, { version: 2 });
w.later(R.HOLD_MS);
const late = await staff("reviewer2", "POST", `${S}/${slow.id}/take`, { version: 2 });
check("after 72 hours without a decision another reviewer can take it, and the first loses it", early.body.error === "not_available" && late.status === 200 && (await staff("reviewer", "GET", `${S}/${slow.id}`)).body.content === null, [early, late]);
sql("DROP TRIGGER answer_challenges_fixed");
sql("UPDATE answer_challenges SET content_json = json_set(content_json, '$.question', 'other') WHERE id = ?", slow.id);
const damaged = await staff("reviewer2", "GET", `${S}/${slow.id}`);
check("a stored answer that no longer matches its hash is not shown or decided", damaged.status === 409 && !damaged.body.content && (await staff("reviewer2", "POST", `${S}/${slow.id}/decide`, { version: 3, outcome: "stands", explanation: "x" })).body.error === "content_damaged", damaged);

/* ---------- 180 days after a decision ---------- */
{
  const x = await reviewWorld(), DAY_MS = 86_400_000, prune = (env = {}, limits) => runRetentionPrune({ HEALTH_DB: x.db, ...env }, limits);
  const sent = async (fall) => (await x.member("POST", C, { run_id: await x.ask(fall), share: true, note: "private note" })).body.challenge;
  const settle = async (c) => { await x.staff("reviewer", "POST", `${S}/${c.id}/take`, { version: 1 }); return x.staff("reviewer", "POST", `${S}/${c.id}/decide`, { version: 2, outcome: "not_supported", explanation: "The holdings on record are incomplete." }); };
  const old = await sent("0.15"), young = await sent("0.20"), waiting = await sent("0.25");
  const settled = [await settle(old), await settle(young)];
  // History is append-only, so the test moves the dates with that trigger off and puts it back.
  const trigger = x.get("SELECT sql FROM sqlite_master WHERE name = 'answer_challenge_events_no_update'").sql, at = Date.now();
  x.sql("DROP TRIGGER answer_challenge_events_no_update");
  x.sql("UPDATE answer_challenge_events SET at = ? WHERE challenge_id = ?", at - 181 * DAY_MS, old.id);
  x.sql("UPDATE answer_challenge_events SET at = ? WHERE challenge_id = ?", at - 179 * DAY_MS, young.id);
  x.sql("UPDATE answer_challenge_events SET at = ? WHERE challenge_id = ?", at - 400 * DAY_MS, waiting.id);
  x.db.db.exec(trigger);
  const copy = (c) => x.get("SELECT content_json FROM answer_challenges WHERE id = ?", c.id).content_json;
  const ran = await prune();
  check("181 days after its decision the copy and the note are erased, with reviews switched off too", settled.every((r) => r.status === 200) && ran.ok && ran.deleted.answer_review_copies === 1 && copy(old) === null, [settled.map((r) => r.status), ran]);
  check("at 179 days, or with no decision yet, the copy stays", /private note/.test(copy(young)) && /private note/.test(copy(waiting)));
  const seen = (await x.member("GET", `${C}?run=${old.run_id}`)).body.challenges[0];
  check("the decision stays, so the answer stays hidden", seen.decision.outcome === "not_supported" && /incomplete/.test(seen.decision.explanation), seen);
  const resent = await x.member("POST", C, { run_id: old.run_id, share: true });
  check("the same statement cannot be sent again after that", resent.status === 200 && resent.body.already_sent === true && resent.body.challenge.id === old.id, resent);
  check("a second run finds nothing to do", (await prune()).deleted.answer_review_copies === 0);
  check("the export still has the decision, without the copy", (await collectAccountExport(x.db, "usr_a")).answer_reviews.some((r) => r.id === old.id && !r.content && r.history.at(-1).outcome === "not_supported"));
  x.sql("DROP TABLE answer_challenge_events"); x.sql("DROP TABLE answer_challenges");
  const before = await prune();
  check("before migration 0087 the job is not a failure and claims no count", before.ok && !("answer_review_copies" in before.deleted), before);
}

/* ---------- nobody decides ---------- */
{
  const x = await reviewWorld(), DAY_MS = 86_400_000, prune = (days) => runRetentionPrune({ HEALTH_DB: x.db }, undefined, { undecidedDays: days });
  const sent = async (fall) => (await x.member("POST", C, { run_id: await x.ask(fall), share: true, note: "private note" })).body.challenge;
  const waiting = await sent("0.15"), held = await sent("0.20"), fresh = await sent("0.25"), decided = await sent("0.30");
  await x.staff("reviewer", "POST", `${S}/${held.id}/take`, { version: 1 });
  await x.staff("reviewer", "POST", `${S}/${decided.id}/take`, { version: 1 });
  await x.staff("reviewer", "POST", `${S}/${decided.id}/decide`, { version: 2, outcome: "stands", explanation: "The evidence supports it." });
  const trigger = x.get("SELECT sql FROM sqlite_master WHERE name = 'answer_challenges_fixed'").sql;
  x.sql("DROP TRIGGER answer_challenges_fixed");
  for (const [c, days] of [[waiting, 31], [held, 31], [fresh, 29], [decided, 31]]) x.sql("UPDATE answer_challenges SET created_at = ? WHERE id = ?", Date.now() - days * DAY_MS, c.id);
  x.db.db.exec(trigger);
  const kept = () => [waiting, held, fresh, decided].map((c) => x.get("SELECT content_json AS j FROM answer_challenges WHERE id = ?", c.id).j !== null).join();
  const unset = await prune(undefined);
  check("no period is set, so no undecided request ends", ANSWER_REVIEW_UNDECIDED_DAYS === null && !("answer_reviews_undecided" in unset.deleted) && kept() === "true,true,true,true", unset);
  const ran = await prune(30);
  check("with 30 days: waiting and held requests end at day 31; day 29 and a decided one stay", ran.ok && ran.deleted.answer_reviews_undecided === 2 && kept() === "false,false,true,true", [ran, kept()]);
  const gone = await x.staff("reviewer", "POST", `${S}/${held.id}/decide`, { version: 2, outcome: "stands", explanation: "Late." });
  check("the reviewer who held it can no longer read or decide it", (await x.staff("reviewer", "GET", `${S}/${held.id}`)).body.content === null && gone.status === 409, gone);
  const seen = (await x.member("GET", `${C}?run=${waiting.run_id}`)).body.challenges[0];
  check("the member sees that nobody checked it", seen.state === "expired" && seen.decision === null && /Nobody checked this in time/.test(V.reviewsHtml([seen])) && !/take-back/.test(V.reviewsHtml([seen])), seen);
  check("…and can send it again", (await x.member("POST", C, { run_id: waiting.run_id, share: true })).status === 201);
  check("a second run ends nothing more", (await prune(30)).deleted.answer_reviews_undecided === 0);
  check("only the job can record this end", fails(() => x.sql("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) VALUES (?, 2, 'expired', 'reviewer', 'x', 1)", fresh.id), /CHECK/) && fails(() => x.sql("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) VALUES (?, 2, 'in_review', 'system', 'x', 1)", fresh.id), /CHECK/));
}

/* ---------- switched off again ---------- */
{
  const x = await reviewWorld(), OFF = { PORTFOLIO_RISK_API_ENABLED: "true" }, at = { env: OFF };
  const send = async (fall) => (await x.member("POST", C, { run_id: await x.ask(fall), share: true })).body.challenge;
  const no = await send("0.15"), open = await send("0.20"), other = await x.ask("0.25");
  await x.staff("reviewer", "POST", `${S}/${no.id}/take`, { version: 1 });
  await x.staff("reviewer", "POST", `${S}/${no.id}/decide`, { version: 2, outcome: "not_supported", explanation: "The holdings on record are incomplete." });
  const seen = await x.member("GET", `${C}?run=${no.run_id}`, null, at), a = await x.answer(no.run_id);
  const html = V.answerHtml(a.run, a.held, { ...V.DEFAULTS }, { reviews: seen.body.challenges, accepting: seen.body.accepting });
  check("an answer a reviewer withdrew stays withheld", seen.status === 200 && seen.body.accepting === false && /Withheld after a check/.test(html) && !/[$€]/.test(html), [seen, html]);
  const wait = await x.member("GET", `${C}?run=${open.run_id}`, null, at), b = await x.answer(open.run_id);
  const page = V.answerHtml(b.run, b.held, { ...V.DEFAULTS, fall: "0.20" }, { reviews: wait.body.challenges, accepting: wait.body.accepting });
  check("a waiting request is shown and can be taken back, and a new one is not offered", /take-back/.test(page) && !/data-act="send"/.test(page) && /data-act="copy"/.test(page), page);
  check("nothing new can be sent, and a run without a request is the typed 404", (await x.member("POST", C, { run_id: other, share: true }, at)).status === 404 && (await x.member("GET", `${C}?run=${other}`, null, at)).status === 404);
  check("another member sees nothing and can take nothing back", (await x.member("GET", `${C}?run=${no.run_id}`, null, { ...at, sid: "ses_b" })).status === 404 && (await x.member("POST", `${C}/${open.id}/withdraw`, null, { ...at, sid: "ses_b" })).status === 404);
  const back = await x.member("POST", `${C}/${open.id}/withdraw`, null, at);
  check("taking it back works and erases the copy", back.status === 200 && x.get("SELECT content_json AS j FROM answer_challenges WHERE id = ?", open.id).j === null, back);
  x.sql("ALTER TABLE answer_challenges RENAME COLUMN statement_id TO broken");
  const failed = await x.member("GET", `${C}?run=${no.run_id}`, null, at).then((r) => r.status, () => "threw");
  check("a read that fails is not reported as no decision", failed === "threw" || failed >= 500, failed);
  x.sql("DROP TABLE answer_challenge_events"); x.sql("DROP TABLE answer_challenges");
  check("before migration 0087: the typed 404", (await x.member("GET", `${C}?run=${no.run_id}`, null, at)).status === 404);
}

/* ---------- limits ---------- */
{
  const template = get("SELECT * FROM answer_challenges WHERE id = ?", slow.id), cols = Object.keys(template), n0 = get("SELECT COUNT(*) AS n FROM answer_challenges WHERE user_id = 'usr_a' AND created_at > ?", w.now() - 86_400_000).n;
  for (let i = n0; i < R.DAY_MAX; i++) sql(`INSERT INTO answer_challenges (${cols}) VALUES (${cols.map(() => "?")})`, ...cols.map((c) => c === "id" ? "ach_" + String(i).padStart(26, "0") : c === "scenario_run_id" ? "scn_" + i : c === "created_at" ? w.now() : template[c]));
  const r = await send({ run_id: run3 });
  check("a limit per day, and nothing is stored past it", r.status === 429 && r.body.day_max === R.DAY_MAX && !get("SELECT 1 AS x FROM answer_challenges WHERE scenario_run_id = ?", run3), r);
}

/* ---------- the staff page ---------- */
const evil = structuredClone(open.body); evil.content.note = "<img src=x onerror=1>"; evil.content.statements[0].text = "<script>1</script>";
check("the staff page escapes what members and token names bring", !/<img|<script>1/.test(renderItem(evil)) && renderItem(evil).includes("&lt;img"));
check("the staff page offers exactly the outcomes the server takes", Object.keys(OUTCOMES).join() === R.OUTCOMES.join());
check("the queue page tells empty from failed, and says when it is cut short", /Nothing is waiting/.test(renderQueue({ items: [], total: 0 })) && /could not be loaded/.test(renderQueue(null, 503)) && /oldest 1 of 9/.test(renderQueue({ ...q.body, total: 9 })));
check("a refusal names the field and why", /Explanation: It uses a number/.test(refusalText(400, { field: "explanation", reason: "figure_not_in_answer" }).text) && /could not be confirmed/.test(refusalText(0, null).text));

/* ---------- export and erasure ---------- */
const exp = (await collectAccountExport(db, "usr_a")).answer_reviews;
check("the export has each request, its decision and no reviewer", exp.some((x) => x.id === one.id && x.history.at(-1).outcome === "reworded" && x.content.question) && !/"reviewer2?"|actor_id/.test(JSON.stringify(exp)), exp?.[0]);
for (const fk of ["ON", "OFF"]) {
  const x = await reviewWorld(), id = (await x.member("POST", C, { run_id: await x.ask("0.15"), share: true })).body.challenge.id;
  await x.staff("reviewer", "POST", `${S}/${id}/take`, { version: 1 });
  x.db.db.exec(`PRAGMA foreign_keys = ${fk}`);
  const other = x.get("SELECT COUNT(*) AS n FROM answer_challenges WHERE user_id <> 'usr_a'").n;
  await eraseAccountRiskData(x.db, "usr_a");
  check(`account deletion removes requests, copies and history (foreign keys ${fk.toLowerCase()})`, x.get("SELECT COUNT(*) AS n FROM answer_challenges").n === other && x.get("SELECT COUNT(*) AS n FROM answer_challenge_events").n === 0);
}
{ // deleting the portfolio alone
  const x = await reviewWorld();
  await x.member("POST", C, { run_id: await x.ask("0.15"), share: true });
  x.db.db.exec("PRAGMA foreign_keys = ON");
  x.sql("DELETE FROM portfolios WHERE id = ?", PF);
  check("deleting the portfolio removes its requests", x.get("SELECT COUNT(*) AS n FROM answer_challenges").n + x.get("SELECT COUNT(*) AS n FROM answer_challenge_events").n === 0);
}
void THEIRS;
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
