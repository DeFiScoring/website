/* DeFiScoring – Admin: read-only model validation and promotion history (#244 section 2)
 *
 *   GET /api/admin/models     model.read     versions with gate, review, shadow and
 *                                            canary evidence, and one promote/rollback timeline
 *
 * Read-only by owner decision (#244). SELECTs and library reads only; any
 * other method is refused with 405 before anything is read. There is no
 * propose, approve, promote or roll-back route here: those stay library calls
 * (worker/lib/model-change.js) until an owner decides otherwise.
 *
 * Sources:
 *   versions     lib/model-registry.js listModelsPublic()
 *   state        lib/model-change.js candidateState()
 *   gate         lib/class-gate.js gateMissing(), the same check promote() and
 *                transition(..., { gate }) apply
 *   review       model_change_reviews (latest), proposer = the version's author_role
 *   validation   model_shadow_runs (replay_ref; 'pending' is shown as not recorded)
 *   canary       model_canary_plans, model_guardrail_events
 *   timeline     model_transitions, model_promotions, model_rollbacks,
 *                model_change_reviews, model_guardrail_events
 *
 * promotion_blockers lists, for a version in canary, the refusals promote()
 * would raise, from the same stored rows; test/admin-models-view.mjs checks
 * the list is empty exactly when promote() succeeds. It describes; it does
 * not decide.
 *
 * Contract: docs/data-contracts/admin-models-view.md. Route requested through #200.
 */

import { listModelsPublic } from "../../lib/model-registry.js";
import { candidateState, promotionGateMissing } from "../../lib/model-change.js";
import { gateMissing } from "../../lib/class-gate.js";
import { readOnlyGate } from "./universe-read.js";

export const ADMIN_MODELS_CONTRACT = "1.1.0";
export const READ_ACTION = "model.read";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
/** The most rows this view reads per table: the newest ones. */
export const MODEL_ROWS_MAX = 5000;
const by = (rows, k) => { const m = new Map(); for (const r of rows) { if (!m.has(r[k])) m.set(r[k], []); m.get(r[k]).push(r); } return m; };
const last = (a) => (a && a.length ? a[a.length - 1] : null);

/**
 * Refusals promote() (lib/model-change.js) would raise for this version, in
 * its order. Only for a version in canary; null otherwise (promotion is not
 * the next step).
 */
export function promotionBlockers({ state, family_id, class_label, version_id }, { halted, gate_missing, activeOther, review, cardAfterReview, evidenceCut = false }) {
  if (state !== "canary") return null;
  const out = [];
  if (evidenceCut) out.push({ code: "evidence_not_fully_read" });
  if (halted) out.push({ code: "halted_by_guardrail" });
  if (gate_missing.length) out.push({ code: "gate_not_passed", detail: gate_missing });
  if (activeOther) {
    if (!review) out.push({ code: "review_required" });
    else if (review.previous_version_id !== activeOther) out.push({ code: "review_base_changed", detail: [`approved against ${review.previous_version_id}, active is ${activeOther}`] });
    else if (cardAfterReview) out.push({ code: "card_changed_after_review" });
  }
  return out;
}

export async function modelsReadModel(db, { maxRows = MODEL_ROWS_MAX } = {}) {
  const versions = await listModelsPublic(db);
  if (!versions.length) return { status: "empty", versions: [], timeline: [], truncated: [] };
  // Newest rows first, one more than the limit to know whether the list was cut, then back in order.
  const truncated = [];
  const newest = async (table, sql) => {
    const rows = (await db.prepare(sql).bind(maxRows + 1).all()).results || [];
    if (rows.length > maxRows) { truncated.push(table); rows.length = maxRows; }
    return rows.reverse();
  };
  const meta = new Map((await newest("model_versions", "SELECT version_id, author_role, reviewer_role FROM model_versions ORDER BY rowid DESC LIMIT ?")).map((r) => [r.version_id, r]));
  const reviews = await newest("model_change_reviews", "SELECT review_id, version_id, previous_version_id, decision, reviewer_role, reason, at FROM model_change_reviews ORDER BY review_id DESC LIMIT ?");
  const shadows = await newest("model_shadow_runs", "SELECT run_id, version_id, active_version_id, cycles, replay_ref, completed_at FROM model_shadow_runs ORDER BY run_id DESC LIMIT ?");
  const plans = await newest("model_canary_plans", "SELECT plan_id, version_id, selection_rule, actor_role, at FROM model_canary_plans ORDER BY plan_id DESC LIMIT ?");
  const guards = await newest("model_guardrail_events", "SELECT event_id, version_id, stage, metric, observed, limit_value, at FROM model_guardrail_events ORDER BY event_id DESC LIMIT ?");
  const promos = await newest("model_promotions", "SELECT promotion_id, version_id, previous_version_id, changelog_json, actor_role, at FROM model_promotions ORDER BY promotion_id DESC LIMIT ?");
  const rbs = await newest("model_rollbacks", "SELECT rollback_id, withdrawn_version_id, restored_version_id, actor_role, reason, at FROM model_rollbacks ORDER BY rollback_id DESC LIMIT ?");
  const trans = await newest("model_transitions", "SELECT transition_id, version_id, from_state, to_state, actor_role, reason, at FROM model_transitions ORDER BY transition_id DESC LIMIT ?");
  const cards = await newest("model_gate_artifacts", "SELECT version_id, recorded_at FROM model_gate_artifacts WHERE artifact = 'model_card' ORDER BY rowid DESC LIMIT ?");
  const rv = by(reviews, "version_id"), sh = by(shadows, "version_id"), pl = by(plans, "version_id"), gd = by(guards, "version_id");
  const approved = by(reviews.filter((r) => r.decision === "approved"), "version_id");
  const activeBy = new Map(versions.filter((v) => v.state === "active").map((v) => [`${v.family_id}\u0000${v.class_label}`, v.version_id]));

  const out = [];
  for (const v of versions) {
    const m = meta.get(v.version_id) || {};
    const review = last(rv.get(v.version_id));
    const shadow = last(sh.get(v.version_id));
    const gate_missing = v.legacy ? [] : await gateMissing(db, v.version_id);
    const activeOther = activeBy.get(`${v.family_id}\u0000${v.class_label}`) || null;
    const lastApproved = last(approved.get(v.version_id));
    const promo = promos.find((p) => p.version_id === v.version_id) || null;
    out.push({
      ...v,
      candidate_state: await candidateState(db, v.version_id),
      proposer_role: m.author_role ?? null,
      review: review ? { decision: review.decision, reviewer_role: review.reviewer_role, previous_version_id: review.previous_version_id, reason: review.reason, at: review.at } : null,
      two_person: review ? review.reviewer_role !== m.author_role : null,
      gate: v.legacy ? { applies: false, passing: null, missing: [] } : { applies: true, passing: gate_missing.length === 0, missing: gate_missing },
      validation: {
        shadow_runs: (sh.get(v.version_id) || []).length,
        report_ref: shadow && shadow.replay_ref && shadow.replay_ref !== "pending" ? shadow.replay_ref : null,
        completed_at: shadow ? shadow.completed_at : null,
        compared_with: shadow ? shadow.active_version_id : null,
      },
      canary: {
        plan_recorded: (pl.get(v.version_id) || []).length > 0,
        guardrail_halts: (gd.get(v.version_id) || []).length,
      },
      promotion: promo ? { at: promo.at, actor_role: promo.actor_role, previous_version_id: promo.previous_version_id, ...JSON.parse(promo.changelog_json) } : null,
      promotion_blockers: promotionBlockers(v, {
        halted: (gd.get(v.version_id) || []).length > 0,
        // After the governance cutover promote() also needs the #526 review and the #527 validation.
        gate_missing: v.state === "canary" ? await promotionGateMissing(db, v.version_id) : gate_missing,
        // A cut list may hide the row that refuses: say so instead of showing no refusal.
        evidenceCut: ["model_guardrail_events", "model_gate_artifacts"].some((t) => truncated.includes(t)),
        activeOther: activeOther && activeOther !== v.version_id ? activeOther : null,
        review: lastApproved,
        cardAfterReview: lastApproved ? cards.some((c) => c.version_id === v.version_id && c.recorded_at > lastApproved.at) : false,
      }),
    });
  }

  // One timeline; ties in time keep source order (review, transition, promotion, rollback, guardrail) and row order.
  const ev = [];
  for (const r of reviews) ev.push({ at: r.at, order: 0, row: r.review_id, kind: "review", version_id: r.version_id, decision: r.decision, actor_role: r.reviewer_role, reason: r.reason, previous_version_id: r.previous_version_id });
  for (const t of trans) ev.push({ at: t.at, order: 1, row: t.transition_id, kind: "transition", version_id: t.version_id, from: t.from_state, to: t.to_state, actor_role: t.actor_role, reason: t.reason });
  for (const p of promos) { const c = JSON.parse(p.changelog_json); ev.push({ at: p.at, order: 2, row: p.promotion_id, kind: "promotion", version_id: p.version_id, previous_version_id: p.previous_version_id, actor_role: p.actor_role, reason: c.why ?? null, what: c.what ?? null }); }
  for (const r of rbs) ev.push({ at: r.at, order: 3, row: r.rollback_id, kind: "rollback", version_id: r.withdrawn_version_id, restored_version_id: r.restored_version_id, actor_role: r.actor_role, reason: r.reason });
  for (const g of guards) ev.push({ at: g.at, order: 4, row: g.event_id, kind: "guardrail_halt", version_id: g.version_id, metric: g.metric, observed: g.observed, limit: g.limit_value, actor_role: null, reason: null });
  ev.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order || a.row - b.row));
  const timeline = ev.map(({ order, row, ...e }) => e);
  return { status: "populated", versions: out, timeline, truncated };
}

export async function handleAdminModelsRead(request, env) {
  const gate = await readOnlyGate(request, env, READ_ACTION);
  if (gate) return gate;
  try {
    return json({ success: true, contract_version: ADMIN_MODELS_CONTRACT, read_only: true, ...(await modelsReadModel(env.HEALTH_DB)) });
  } catch {
    return json({ success: false, error: "unavailable" }, 503);
  }
}
