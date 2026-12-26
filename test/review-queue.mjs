// Research review queue (#235): one item contract, duplicate causes,
// automatic producers, claims, resolution links, authorization, public view.
//
// All subjects, evidence, overrides and reviewers are invented.
import {
  ITEM_TYPES, STATE, createItem, evidenceDueRequests, overrideExpiryRequests, transition,
  subjectView, linkedEvidenceState, itemPermissions, queueMetrics, publicResearchStatus, NOT_ACTIONABLE_REASONS,
} from "../worker/lib/review-queue.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throws = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };

const DAY = 86400_000;
const NOW = Date.parse("2026-12-09T12:00:00Z");
const req = (type, n, extra = {}) => ({ type, subject_id: `ast_s${n}`, cause_ref: `cause-${n}`,
  reason: `fixture ${type}`, source: "fixture", ...extra });

// Injected role model (#239 owns the real one): researchers do everything but
// cannot act on model cards; an approver-less "analyst" may only claim/release.
const authorize = (role, action, type) => {
  if (role === "researcher") return type !== "model_card_review_due";
  if (role === "model_reviewer") return type === "model_card_review_due";
  if (role === "analyst") return action === "claim" || action === "release";
  return false;
};
const audit = [];
const ctx = (user_id, role, if_match, extra = {}) => ({ actor: { user_id, role }, now: NOW, if_match, authorize,
  writeAudit: (r) => audit.push(r), ...extra });

/* ---------- one contract, one item per type ---------- */
let items = [];
for (const [n, t] of ITEM_TYPES.entries()) items.push(createItem(items, req(t, n, { due_at: NOW + DAY }), NOW - n * DAY).item);
check("one item of each type through the one contract", items.length === 7 && eq(items.map((i) => i.type), [...ITEM_TYPES]) &&
  items.every((i) => i.state === STATE.OPEN && i.version === 1 && /^rqi_[0-9a-f]{24}$/.test(i.id)));
{
  const dup = createItem(items, req("correction_request", 2), NOW);
  check("a duplicate creation request for the same cause returns the open item, no second item",
    !dup.created && dup.item.id === items[2].id, dup);
  const otherCause = createItem(items, req("correction_request", 2, { cause_ref: "cause-other" }), NOW);
  check("a different cause on the same subject is a new item", otherCause.created);
  check("unknown types and missing fields are refused",
    throws(() => createItem(items, req("vibes", 1), NOW)) && throws(() => createItem(items, { ...req("correction_request", 1), reason: "" }, NOW)));
}

/* ---------- producers: no manual action ---------- */
{
  const evidence = [
    { id: "ev1", subject_id: "ast_a1", review_by: NOW - DAY, status: "current" },
    { id: "ev2", subject_id: "ast_a2", review_by: NOW + 30 * DAY, status: "current" },
    { id: "ev3", subject_id: "ast_a3", review_by: NOW - DAY, status: "superseded" },
  ];
  const overrides = [
    { id: "ov1", subject_id: "ast_b1", active: true, expires_at: NOW + 3 * DAY },
    { id: "ov2", subject_id: "ast_b2", active: true, expires_at: NOW + 60 * DAY },
    { id: "ov3", subject_id: "ast_b3", active: false, expires_at: NOW + DAY },
  ];
  const reqs = [...evidenceDueRequests(evidence, NOW), ...overrideExpiryRequests(overrides, NOW)];
  let q = [];
  for (const r of reqs) q.push(createItem(q, r, NOW).item);
  check("evidence past review-by and an override inside its notice period each produce an item",
    eq(q.map((i) => [i.type, i.subject_id]), [["evidence_review_due", "ast_a1"], ["override_expiring", "ast_b1"]]), q);
  const again = [...evidenceDueRequests(evidence, NOW + DAY), ...overrideExpiryRequests(overrides, NOW + DAY)];
  const before = q.length;
  for (const r of again) { const c = createItem(q, r, NOW + DAY); if (c.created) q.push(c.item); }
  check("the next scheduled run creates no second item for the same causes", q.length === before);
}

/* ---------- claims ---------- */
{
  const store = { item: items[2], commit(expected, next) { if (this.item.version !== expected) return false; this.item = next; return true; } };
  const a = transition(store.item, { type: "claim" }, ctx("u_alice", "researcher", 1));
  const b = transition(store.item, { type: "claim" }, ctx("u_bob", "researcher", 1));
  const ca = store.commit(1, a.item), cb = store.commit(1, b.item);
  const bRetry = transition(store.item, { type: "claim" }, ctx("u_bob", "researcher", store.item.version));
  check("concurrent claims resolve to one claimant; the other sees the current holder",
    ca && !cb && store.item.holder === "u_alice" && bRetry.http === 409 && bRetry.holder === "u_alice", [store.item, bRetry]);
  const steal = transition(store.item, { type: "resolve", resolved_by: { kind: "correction", id: "cor_1" } }, ctx("u_bob", "researcher", 2));
  check("another reviewer cannot resolve an item someone else holds", steal.error === "claimed_by_other" && steal.holder === "u_alice", steal);
  const rel = transition(store.item, { type: "release" }, ctx("u_alice", "researcher", 2));
  check("the holder can release it back to open", rel.ok && rel.item.state === STATE.OPEN && rel.item.holder === null);
  const stale = transition(store.item, { type: "release" }, ctx("u_alice", "researcher", 1));
  check("a stale version is refused with the current state", stale.http === 409 && stale.error === "stale_version" && stale.current_version === 2);
}

/* ---------- resolution and dismissal ---------- */
{
  const it = items[0];
  const noLink = transition(it, { type: "resolve" }, ctx("u_alice", "researcher", 1));
  check("an item cannot be resolved without a link to the resolving record", noLink.http === 422 && noLink.error === "resolution_link_required");
  const ok = transition(it, { type: "resolve", resolved_by: { kind: "evidence", id: "ev_new_7" } }, ctx("u_alice", "researcher", 1));
  check("resolution records the link, not the decision content",
    ok.ok && ok.item.state === STATE.RESOLVED && eq(ok.item.resolution, { kind: "evidence", id: "ev_new_7" }) &&
    ok.audit.after.state === "resolved", ok);
  const noReason = transition(items[1], { type: "dismiss", reason: " " }, ctx("u_alice", "researcher", 1));
  check("dismissal requires a reason", noReason.http === 422 && noReason.error === "reason_required");
  const dis = transition(items[1], { type: "dismiss", reason: "override already renewed" }, ctx("u_alice", "researcher", 1));
  check("dismissed with its reason", dis.ok && dis.item.resolution.reason === "override already renewed");
  check("a resolved item cannot be resolved again", transition(ok.item, { type: "dismiss", reason: "x" }, ctx("u_alice", "researcher", 2)).error === "invalid_transition");
  const after = createItem([ok.item], req("evidence_review_due", 0), NOW);
  check("after resolution, the same cause may open a new item", after.created);
}

/* ---------- authorization and audit ---------- */
{
  const n = audit.length;
  const denied = transition(items[5], { type: "claim" }, ctx("u_alice", "researcher", 1));
  check("an unauthorized transition is refused (403) and logged with the refusal",
    denied.http === 403 && audit.length === n + 1 && audit.at(-1).refused === "forbidden" && audit.at(-1).role === "researcher", audit.at(-1));
  const analyst = transition(items[3], { type: "dismiss", reason: "x" }, ctx("u_carol", "analyst", 1));
  check("a role without approval rights cannot dismiss", analyst.http === 403);
  check("no actor: 401", transition(items[3], { type: "claim" }, { now: NOW, if_match: 1, authorize, writeAudit: () => {} }).http === 401);
  const okRec = transition(items[5], { type: "claim" }, ctx("u_dan", "model_reviewer", 1));
  check("every allowed transition records actor, role, time, before/after",
    okRec.ok && okRec.audit.actor === "u_dan" && okRec.audit.role === "model_reviewer" && okRec.audit.at === NOW &&
    okRec.audit.before.state === "open" && okRec.audit.after.state === "claimed", okRec.audit);
  const failing = transition(items[3], { type: "claim" }, ctx("u_alice", "researcher", 1, { writeAudit: () => { throw new Error("down"); } }));
  check("audit write failure: the transition fails", !failing.ok && failing.error === "audit_write_failed" && !("item" in failing));
  const perms = itemPermissions(items[5], "researcher", authorize, NOW);
  check("an item the role cannot act on is shown with the reason",
    !perms.claim && !perms.resolve && perms.reason.includes("model_card_review_due"), perms);
  check("the item objects are immutable", throws(() => { items[0].state = "resolved"; }));
}

/* ---------- not actionable: one reason per action, the same rules as transition() ---------- */
{
  const why = (p) => Object.fromEntries(Object.entries(p.actions).map(([a, x]) => [a, x.reason]));
  const role = itemPermissions(items[5], "researcher", authorize, NOW, { user_id: "u_alice" });
  check("role without rights: every action role_not_permitted, not actionable",
    !role.actionable && Object.values(why(role)).every((r) => r === "role_not_permitted"), role);
  const open = itemPermissions(items[3], "researcher", authorize, NOW, { user_id: "u_alice" });
  check("open item: claim, resolve, dismiss allowed; release not_claimed",
    open.actionable && eq(why(open), { claim: null, release: "not_claimed", resolve: null, dismiss: null }), why(open));
  const claimed = transition(items[3], { type: "claim" }, ctx("u_bob", "researcher", 1)).item;
  const byOther = itemPermissions(claimed, "researcher", authorize, NOW, { user_id: "u_alice" });
  check("claimed by another reviewer: every action claimed_by_other, holder named",
    !byOther.actionable && Object.values(byOther.actions).every((x) => x.reason === "claimed_by_other" && x.holder === "u_bob"), byOther);
  const mine = itemPermissions(claimed, "researcher", authorize, NOW, { user_id: "u_bob" });
  check("claimed by me: release, resolve, dismiss allowed; claim already_holder",
    eq(why(mine), { claim: "already_holder", release: null, resolve: null, dismiss: null }), why(mine));
  const analyst = itemPermissions(items[3], "analyst", authorize, NOW, { user_id: "u_carol" });
  check("a role without approval rights: claim allowed, resolve and dismiss role_not_permitted",
    analyst.actions.claim.allowed && analyst.actions.resolve.reason === "role_not_permitted" && analyst.actions.dismiss.reason === "role_not_permitted");
  const done = transition(items[3], { type: "dismiss", reason: "duplicate of another finding" }, ctx("u_alice", "researcher", 1)).item;
  check("resolved or dismissed item: final_state", Object.values(why(itemPermissions(done, "researcher", authorize, NOW, { user_id: "u_alice" }))).every((r) => r === "final_state"));
  const unknown = itemPermissions(items[3], "researcher", authorize, NOW, { user_id: "u_alice", registry: () => null });
  check("subject missing from the registry: subject_unknown, not actionable",
    !unknown.actionable && Object.values(why(unknown)).every((r) => r === "subject_unknown"), unknown);
  const reasons = new Set([role, open, byOther, mine, analyst, unknown].flatMap((p) => Object.values(p.actions).map((x) => x.reason)).filter(Boolean));
  check("every reason given is in the published vocabulary", [...reasons].every((r) => NOT_ACTIONABLE_REASONS.includes(r)), [...reasons]);
  // The list never offers what the server refuses: compare every allowed flag with transition().
  let agree = true;
  for (const [it, user, r] of [[items[3], "u_alice", "researcher"], [claimed, "u_alice", "researcher"], [claimed, "u_bob", "researcher"], [items[3], "u_carol", "analyst"], [done, "u_alice", "researcher"], [items[5], "u_alice", "researcher"]]) {
    const p = itemPermissions(it, r, authorize, NOW, { user_id: user });
    for (const a of ["claim", "release", "resolve", "dismiss"]) {
      const t = transition(it, { type: a, reason: "r", resolved_by: { kind: "evidence", id: "ev_x" } }, ctx(user, r, it.version, { writeAudit: () => {} }));
      if (t.ok !== p.actions[a].allowed) agree = false;
    }
  }
  check("per-action permission agrees with transition() on every fixture (allowed ⇔ accepted)", agree);
}

/* ---------- merged subject, superseded evidence, overdue ---------- */
{
  const registry = (id) => ({ ast_s3: { status: "merged", merged_into: "ast_s9" }, ast_s4: { status: "retired" } }[id] ?? { status: "active" });
  check("a subject merged after the item was created is shown as merged into its successor",
    eq(subjectView(items[3], registry), { subject_id: "ast_s3", status: "merged", merged_into: "ast_s9", actionable: true,
      note: "subject was merged into ast_s9 after this item was created" }));
  check("a retired subject is shown as retired", subjectView(items[4], registry).status === "retired");
  const ev = createItem([], req("evidence_review_due", 7, { links: { evidence_id: "ev9" } }), NOW).item;
  check("an item whose linked evidence was superseded says so",
    eq(linkedEvidenceState(ev, () => ({ status: "superseded", superseded_by: "ev10" })),
      { evidence_id: "ev9", status: "superseded", superseded_by: "ev10" }));
  const overdue = createItem([], req("correction_request", 8, { due_at: NOW - DAY }), NOW - 2 * DAY).item;
  check("an overdue item is flagged", itemPermissions(overdue, "researcher", authorize, NOW).overdue === true);
}

/* ---------- metrics and public view ---------- */
{
  const m = queueMetrics(items, NOW);
  check("metrics: counts and oldest active age per type",
    m.model_card_review_due.open === 1 && m.model_card_review_due.oldest_active_age_ms === 5 * DAY &&
    m.evidence_review_due.oldest_active_age_ms === 0 && Object.keys(m).length === 7, m);
  const pub = publicResearchStatus(items, "ast_s5");
  check("public view: research pending for a withheld subject, and nothing else",
    eq(pub, { research_pending: true }) && eq(publicResearchStatus(items, "ast_nobody"), { research_pending: false }));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
