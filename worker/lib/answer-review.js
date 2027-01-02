// worker/lib/answer-review.js
// ----------------------------------------------------------------------------
// Human review of a challenged research-assistant answer (#806).
//
//   received → in_review → decided      a member sends an answer, one reviewer
//        ↘         ↘                     takes it, and records a decision
//         withdrawn (by the member, any time before the decision)
//         expired   (by the daily job, when nobody decided in time)
//
// - The server rebuilds the answer from the member's stored runs and checks it
//   again. A request names a run; it cannot carry a figure.
// - A reviewer sees the answer only while they hold it. The queue shows no
//   figure, no holding and no member.
// - A reviewer never reviews their own answer. Migration 0087 refuses it too.
// - A reviewer's text may use only figures that are in the answer, with their
//   sign, currency and unit. It may not hold a link or an address, tell the
//   member to trade or say what they are eligible for.
// - No model reads, drafts or decides anything here, and nothing is used to
//   train one.
// Contract: docs/data-contracts/answer-review.md.
// ----------------------------------------------------------------------------
import { answerRecord, askable, NOTE_MAX, questionOf, WORDING_VERSION } from "../../assets/js/pro/research-assistant-view.js";
import { lookthroughEnvelope, parseLookthroughQuery } from "./lookthrough-read.js";
import { wordingProblems } from "./risk/research-assistant.js";
import { redactText, sha256Hex } from "./audit.js";
import { newId } from "./auth.js";

export const OUTCOMES = Object.freeze(["stands", "reworded", "not_supported", "insufficient_evidence"]);
export const CONSENT_VERSION = "answer-review-consent/1";
/** A reviewer who has not decided by then can be replaced. */
export const HOLD_MS = 72 * 3600_000;
/** Per member: waiting or in review at once, and sent in a day. */
export const OPEN_MAX = 20, DAY_MAX = 20;
export const EXPLANATION_MAX = 1000, CORRECTION_MAX = 500;

const DAY = 86_400_000;
const refuse = (error, status, extra = {}) => ({ ok: false, error, status, ...extra });
const oneLine = (s) => String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
// Credential shapes, account addresses and email addresses do not go to a reviewer.
const cleanNote = (s) => redactText(oneLine(s)).replace(/\b0x[0-9a-fA-F]{40}\b|[^\s@]+@[^\s@]+\.[^\s@]+/g, "[removed]").slice(0, NOTE_MAX);

/* ---------- the answer, rebuilt ---------- */

/** { ok, content, run, lookthrough_run_id, portfolio_id } from the member's own stored runs. */
export async function rebuildAnswer(store, user, runId, now) {
  const stored = await store.loadScenarioRun(user, runId);
  if (!stored.ok) return refuse("not_found", 404);
  const { run, lookthrough_run_id } = stored, portfolio_id = run.subject?.id;
  const found = await store.loadLookthroughRun(user, lookthrough_run_id);
  if (!found.ok || found.run.portfolio_id !== portfolio_id) return refuse("not_found", 404);
  const query = parseLookthroughQuery({}, { now });
  query.depth = found.run.max_depth;
  const body = lookthroughEnvelope({ result: found.result, portfolio_id, graph: found.graph, query, now, known_at: found.run.created_at });
  const held = askable({ ...body.data, run: { run_id: found.run.run_id } }), q = questionOf(run, portfolio_id, held);
  if (!q) return refuse("not_an_assistant_answer", 422);
  const positions_changed_since = await store.positionsChangedSince(user, portfolio_id, found.input_positions);
  const content = answerRecord(run, held, q, { input_run: { positions_changed_since } });
  return content ? { ok: true, content, portfolio_id, lookthrough_run_id } : refuse("answer_not_verified", 409);
}

/* ---------- a reviewer's text ---------- */

// A figure is its sign, currency, digits and unit together: with −$231.00 in the
// answer, "−$231k", "$231" and "−€231" are other figures. Digits with a space, a
// slash or a colon between them are one figure too ("2 31", "1/2").
const FIGURE = /(\bminus |\bnegative |[+\-−‐‑–])?\s?(\p{Sc})?\s?([+\-−])?((?:\d|[.,](?=\d))(?:[\d.,]|[ '’_/⁄:](?=\d))*)(%| ?per ?cent\b| ?(?:usd|dollars?)\b| (?:thousand|million|billion|trillion|times|fold|basis points|bps|points?|k|m|mm|bn|b|x|eur|euros?|gbp|pounds?|cents?)\b|[\p{L}×]+)?/giu;
const plain = (d) => { // "1,540.00" and "1540" are the same; a comma anywhere else is not a thousands mark
  const n = d.replace(/[.,]+$/, "");
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)?(?:\.\d+)?$/.test(n)) return n;
  return n.replace(/,/g, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "").replace(/^(?=\.)/, "0");
};
function figures(text) {
  return [...text.matchAll(FIGURE)].map(([, before, currency = "", after, digits, unit = ""]) => {
    const u = unit.trim().toLowerCase(), sign = before || after, usd = /^(usd|dollars?)$/.test(u);
    return { sign: !sign ? "" : sign === "+" ? "+" : "-", currency: currency || (usd ? "$" : ""), n: plain(digits), unit: usd ? "" : /^per ?cent$/.test(u) ? "%" : u };
  });
}
// Amounts written out, or said without a number. "One" alone is ordinary English.
const WRITTEN = /\b(zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|billions?|trillions?|dozens?|half|halves|halved?|thirds|(?:a|one) third|quarters?|doubl(?:e|es|ed|ing)|tripl(?:e|es|ed|ing)|quadrupl\w+|twice|thrice|\w+fold|(?<!\d ?)per ?cent)\b/gi;
const words = (t) => (t.match(WRITTEN) || []).map((x) => x.toLowerCase());
const LINK = /\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(?:mailto|tel):|[^\s@]+@[^\s@]+|\b0x[0-9a-f]{8,}/i;

/** Problems in what a reviewer wrote, given the answer it is about: [] when it may be sent. */
export function reviewerTextProblems(text, content) {
  const raw = String(text ?? ""), t = raw.normalize("NFKC");
  const problems = [...new Set([...wordingProblems(raw), ...wordingProblems(t)])];
  if (LINK.test(t) || redactText(t) !== t) problems.push("contact_or_link");
  // Without the ids: "87" inside a run id is not a figure in the answer. The date is not one either.
  const shown = [content.question, ...content.limits, ...content.statements.flatMap((s) => [s.text, ...s.evidence.flat()])].join("\n").replace(/\b[a-z]+_\w+\b/g, " ");
  // "statement 2" points at the list, and the answer's own date may be named. Neither is a figure.
  const day = String(content.as_of ?? "").slice(0, 10);
  const own = t.replace(/\bstatements? (\d+)\b(?![.,]?\d|\s?[%\p{Sc}])/giu, (m, n) => (+n >= 1 && +n <= content.statements.length ? " ; " : m))
    .replace(/(?<![\w.-])\d{4}-\d\d-\d\d(?![\w-]|\.\d)/g, (d) => (d === day || shown.includes(d) ? " ; " : d));
  const known = figures(shown.normalize("NFKC")), said = new Set(words(shown));
  const inAnswer = (f) => known.some((k) => k.sign === f.sign && k.n === f.n && k.unit === f.unit && (!f.currency || k.currency === f.currency));
  if (/[^\P{N}0-9]/u.test(raw) || figures(own).some((f) => !inAnswer(f)) || words(own).some((x) => !said.has(x))) problems.push("figure_not_in_answer");
  return problems;
}

/* ---------- reads ---------- */

const HEAD = `SELECT c.id, c.user_id, c.portfolio_id, c.scenario_run_id, c.lookthrough_run_id, c.wording_version, c.model_revision, c.statement_id, c.content_json, c.content_hash, c.created_at,
    e.seq, e.state, e.actor_id, e.outcome, e.statement_id AS decided_statement_id, e.explanation, e.corrected_text, e.at
  FROM answer_challenges c JOIN answer_challenge_events e ON e.challenge_id = c.id
   AND e.seq = (SELECT MAX(seq) FROM answer_challenge_events WHERE challenge_id = c.id)`;

const one = (db, id) => db.prepare(`${HEAD} WHERE c.id = ?`).bind(id).first();
const intact = (row) => "sha256:" + sha256Hex(row.content_json) === row.content_hash;

/** What the member sees. A reviewer is never named. */
export function askerView(row) {
  const decided = row.state === "decided";
  return {
    id: row.id, run_id: row.scenario_run_id, state: row.state, statement_id: row.statement_id, sent_at: row.created_at, updated_at: row.at, version: row.seq,
    evidence: { run_id: row.scenario_run_id, lookthrough_run_id: row.lookthrough_run_id }, wording_version: row.wording_version, model_revision: row.model_revision,
    decision: decided ? { outcome: row.outcome, statement_id: row.decided_statement_id, explanation: row.explanation, corrected_text: row.corrected_text, decided_at: row.at } : null,
  };
}

export async function listForAsker(db, user, runId) {
  const { results } = await db.prepare(`${HEAD} WHERE c.user_id = ?1 AND (?2 IS NULL OR c.scenario_run_id = ?2) ORDER BY c.created_at DESC, c.id DESC LIMIT 100`).bind(user, runId ?? null).all();
  return results.map(askerView);
}

/* ---------- the member ---------- */

export async function submitChallenge(db, store, user, { run_id, statement_id = null, note = "" }, now) {
  const built = await rebuildAnswer(store, user, run_id, now);
  if (!built.ok) return built;
  if (statement_id !== null && !built.content.statements.some((s) => s.id === statement_id)) return refuse("invalid_request", 400, { field: "statement_id" });
  const content = JSON.stringify({ ...built.content, note: cleanNote(note) || null });
  // A decision stays the answer after its copy is erased (retention-prune.js).
  const existing = () => db.prepare(`${HEAD} WHERE c.user_id = ? AND c.scenario_run_id = ? AND COALESCE(c.statement_id, '') = ? AND (c.content_json IS NOT NULL OR e.state = 'decided')`).bind(user, run_id, statement_id ?? "").first();
  const again = await existing();
  if (again) return { ok: true, status: 200, already_sent: true, challenge: askerView(again) };
  const id = "ach_" + newId();
  try {
    const [added] = await db.batch([
      db.prepare(`INSERT INTO answer_challenges (id, user_id, portfolio_id, scenario_run_id, lookthrough_run_id, wording_version, model_revision, statement_id, consent_version, content_json, content_hash, created_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, ?9, ?10, ?11
         WHERE (SELECT COUNT(*) FROM answer_challenges WHERE user_id = ?2 AND created_at > ?11 - ${DAY}) < ${DAY_MAX}
           AND (SELECT COUNT(*) FROM answer_challenges c WHERE c.user_id = ?2 AND NOT EXISTS (SELECT 1 FROM answer_challenge_events e WHERE e.challenge_id = c.id AND e.state IN ('decided','withdrawn','expired'))) < ${OPEN_MAX}`)
        .bind(id, user, built.portfolio_id, run_id, built.lookthrough_run_id, WORDING_VERSION, statement_id, CONSENT_VERSION, content, "sha256:" + sha256Hex(content), now),
      db.prepare("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) SELECT id, 1, 'received', 'asker', user_id, created_at FROM answer_challenges WHERE id = ?").bind(id),
    ]);
    if (!added.meta.changes) return refuse("too_many_challenges", 429, { open_max: OPEN_MAX, day_max: DAY_MAX });
  } catch (e) {
    const first = /UNIQUE/i.test(String(e?.message)) && await existing(); // the same request sent twice at once
    if (first) return { ok: true, status: 200, already_sent: true, challenge: askerView(first) };
    throw e;
  }
  return { ok: true, status: 201, already_sent: false, challenge: askerView(await one(db, id)) };
}

const eventStatement = (db, row, e, now) => db.prepare(`INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, outcome, statement_id, explanation, corrected_text, at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(row.id, row.seq + 1, e.state, e.kind, e.actor, e.outcome ?? null, e.statement_id ?? null, e.explanation ?? null, e.corrected_text ?? null, now);
export const isConflict = (e) => /answer_review_conflict|UNIQUE constraint failed: answer_challenge_events/i.test(String(e?.message));

/** The member takes it back: the copy of the answer and the note are erased. */
export async function withdrawChallenge(db, user, id, now) {
  const row = await one(db, id);
  if (!row || row.user_id !== user) return refuse("not_found", 404);
  if (row.state === "withdrawn") return { ok: true, status: 200, challenge: askerView(row) };
  if (row.state === "decided") return refuse("already_decided", 409);
  try {
    await db.batch([eventStatement(db, row, { state: "withdrawn", kind: "asker", actor: user }, now),
      db.prepare("UPDATE answer_challenges SET content_json = NULL WHERE id = ?").bind(id)]);
  } catch (e) { if (isConflict(e)) return refuse("version_conflict", 409); throw e; }
  return { ok: true, status: 200, challenge: askerView(await one(db, id)) };
}

/* ---------- the reviewer ---------- */

const holds = (row, reviewer) => row.state === "in_review" && row.actor_id === reviewer;
const takeable = (row, now) => row.state === "received" || (row.state === "in_review" && now - row.at >= HOLD_MS);

/** Queue row: when it came in and where it stands. Nothing about the member or the portfolio. */
const queueView = (row, reviewer, now) => ({ id: row.id, state: row.state, sent_at: row.created_at, updated_at: row.at, version: row.seq,
  held_by_you: holds(row, reviewer), can_take: takeable(row, now) && !holds(row, reviewer) && row.user_id !== reviewer, own: row.user_id === reviewer });

export async function reviewQueue(db, reviewer, now, { limit = 50 } = {}) {
  const open = "e.state IN ('received', 'in_review')";
  const { results } = await db.prepare(`${HEAD} WHERE ${open} ORDER BY c.created_at, c.id LIMIT ?`).bind(limit).all();
  const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM answer_challenges c JOIN answer_challenge_events e ON e.challenge_id = c.id AND e.seq = (SELECT MAX(seq) FROM answer_challenge_events WHERE challenge_id = c.id) WHERE ${open}`).first();
  return { items: results.map((r) => queueView(r, reviewer, now)), total: n };
}

/** One item. Its content only for the person holding it. */
export async function reviewItem(db, reviewer, id, now) {
  const row = await one(db, id);
  if (!row) return refuse("not_found", 404);
  const item = queueView(row, reviewer, now);
  if (!holds(row, reviewer)) return { ok: true, item, content: null };
  if (!row.content_json || !intact(row)) return refuse("content_damaged", 409, { item });
  return { ok: true, item, content: { ...JSON.parse(row.content_json), statement_id: row.statement_id, run_id: row.scenario_run_id, wording_version: row.wording_version, model_revision: row.model_revision } };
}

/** Take a waiting item. Returns { row, statement } for the caller to commit with its audit row. */
export async function prepareTake(db, reviewer, id, version, now) {
  const row = await one(db, id);
  if (!row) return refuse("not_found", 404);
  if (row.user_id === reviewer) return refuse("own_challenge", 403);
  if (row.seq !== version) return refuse("version_conflict", 409);
  if (holds(row, reviewer) || !takeable(row, now)) return refuse("not_available", 409);
  return { ok: true, row, statement: eventStatement(db, row, { state: "in_review", kind: "reviewer", actor: reviewer }, now) };
}

/** Record the decision of the person holding it. */
export async function prepareDecision(db, reviewer, id, body, now) {
  const row = await one(db, id);
  if (!row) return refuse("not_found", 404);
  if (row.seq !== body.version) return refuse("version_conflict", 409);
  if (!holds(row, reviewer)) return refuse("not_held", 409);
  if (!row.content_json || !intact(row)) return refuse("content_damaged", 409);
  const content = JSON.parse(row.content_json), bad = (field, reason) => refuse("invalid_request", 400, { field, reason });
  if (!OUTCOMES.includes(body.outcome)) return bad("outcome", "unknown");
  const statement_id = body.statement_id ?? null;
  if (statement_id !== null && !content.statements.some((s) => s.id === statement_id)) return bad("statement_id", "not_in_answer");
  const reworded = body.outcome === "reworded";
  if (reworded && statement_id === null) return bad("statement_id", "required");
  const texts = { explanation: typeof body.explanation === "string" ? oneLine(body.explanation) : "", corrected_text: typeof body.corrected_text === "string" ? oneLine(body.corrected_text) : "" };
  if (!texts.explanation) return bad("explanation", "required");
  if (reworded !== !!texts.corrected_text) return bad("corrected_text", reworded ? "required" : "only_for_reworded");
  if (reworded && texts.corrected_text === content.statements.find((s) => s.id === statement_id).text) return bad("corrected_text", "unchanged");
  for (const [field, max] of [["explanation", EXPLANATION_MAX], ["corrected_text", CORRECTION_MAX]]) {
    if (texts[field].length > max) return bad(field, "too_long");
    const problems = reviewerTextProblems(texts[field], content);
    if (problems.length) return bad(field, problems[0]);
  }
  return { ok: true, row, statement: eventStatement(db, row, { state: "decided", kind: "reviewer", actor: reviewer, outcome: body.outcome, statement_id,
    explanation: texts.explanation, corrected_text: texts.corrected_text || null }, now) };
}
