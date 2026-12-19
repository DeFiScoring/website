/* Operational verification, session S03 (#148, #201, #235, #241, #244, #531,
 * #753–#759). Frozen fixtures and the node:sqlite D1 shim only: no network,
 * no remote database, no production rehearsal. Each check names the task
 * number from docs/handoffs/2026-12-16/operational-verification-S03.md.
 *
 * Tasks already proven by a named check in another suite are listed in the
 * handoff with that check's name; this file holds the probes that were
 * missing (3, 4, 5, 6, 7, 18) and the cross-cutting ones (1 with 18).
 * Task 19 (support views) runs inside test/admin-audit.mjs, which already
 * signs in a fixture admin through the real worker.
 *
 * Standalone: `node test/operational-verification.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { aggregate, incidentUpdates, SOURCE_STATE, SOURCE_RECOVERY, SOURCE_MONITOR_OWNER } from "../worker/lib/source-monitor.js";
import { jobLag, JOB_CATALOG, JOB_RECOVERY } from "../worker/lib/job-lag.js";
import { beginRun, finishRun, upsertWorkItem } from "../worker/lib/jobs.js";
import { evidenceDueRequests, overrideExpiryRequests, createItem } from "../worker/lib/review-queue.js";
import { overrideState, toReviewQueueOverrides } from "../worker/lib/overrides.js";
import { freshness, freshnessReport, DATASETS } from "../worker/lib/freshness.js";
import { submitRequest, stewardAction, currentState } from "../worker/lib/corrections.js";
import { applyEvent } from "../worker/lib/registry-lifecycle.js";
import { rehearse, manifestOf, exportManifest, DATA_CLASSES } from "../scripts/restore-rehearsal.mjs";
import { buildAuditRow, commitAudited, verifyAuditChain } from "../worker/lib/audit.js";
import { gateRelease, HOLD_REASON, ROUTE_CLASS, SEMANTIC_RESPONSE, SEMANTIC_OWNER } from "../worker/lib/reliability/release-gate.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500)));
}
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

/* ---------- 3. divergence records the compared sources and observation times (#201) ---------- */
{
  const CFG = { now: iso(NOW), monitorLastRunAt: iso(NOW - MIN), intervalMs: 5 * MIN, divergenceTolBp: 200 };
  const sources = [
    { source_id: "src_primary", configured: true, corroborated_by: "src_check", licence_class: "synthetic" },
    { source_id: "src_check", configured: true, licence_class: "synthetic" },
  ];
  const ok = (id, at, value) => ({ source_id: id, at: iso(at), ok: true, value, latency_ms: 100, attempts: 1 });
  const results0 = [
    ok("src_primary", NOW - 10 * MIN, 1.00), ok("src_primary", NOW - 2 * MIN, 1.10),
    ok("src_check", NOW - 3 * MIN, 1.00),
    { source_id: "src_check", at: iso(NOW - MIN), ok: false, error: "timeout", latency_ms: 5000, attempts: 3 },
  ];
  const [row] = aggregate(sources, results0, CFG);
  const d = row.divergence;
  check("3: a diverging row names both compared sources",
    row.state === SOURCE_STATE.DIVERGING && d && d.compared_sources.join() === "src_primary,src_check", row);
  check("3: each side records the value compared and when it was observed (latest ok, not the later failure)",
    d.primary.value === 1.10 && d.primary.observed_at === iso(NOW - 2 * MIN)
      && d.corroborating.value === 1.00 && d.corroborating.observed_at === iso(NOW - 3 * MIN), d);
  check("3: the gap between the two observations and the evaluation time are recorded",
    d.observation_skew_ms === MIN && d.evaluated_at === iso(NOW), d);

  const stale = [ok("src_primary", NOW - MIN, 1.10), ok("src_check", NOW - 2 * HOUR, 1.00)];
  const [rs] = aggregate(sources, stale, CFG);
  check("3: observations further apart than the monitor interval are flagged, not compared silently",
    rs.divergence.observation_skew_ms === 2 * HOUR - MIN && rs.reasons.some((r) => r.startsWith("divergence_observation_skew:")), rs.reasons);

  const [rn] = aggregate(sources, [ok("src_primary", NOW - MIN, 1.10)], CFG);
  check("3: with no corroborating value the record says so (null value and time) and no divergence is claimed",
    rn.divergence.corroborating.value === null && rn.divergence.corroborating.observed_at === null && rn.divergence_bp === null && !rn.diverging, rn);
  const [, uncorroborated] = aggregate(sources, results0, CFG);
  check("3: a source with no corroborator carries no divergence record", uncorroborated.divergence === null, uncorroborated);
}

/* ---------- 4. evidence due for review names the rule that made it due (#235) ---------- */
{
  const evidence = [
    { id: "ev_due", subject_id: "ast_fx1", review_by: NOW - DAY, status: "current" },
    { id: "ev_later", subject_id: "ast_fx2", review_by: NOW + DAY, status: "current" },
    { id: "ev_old", subject_id: "ast_fx3", review_by: NOW - DAY, status: "superseded" },
    { id: "ev_none", subject_id: "ast_fx4", status: "current" },
  ];
  const due = evidenceDueRequests(evidence, NOW);
  check("4: only evidence past its review-by date is due (not future, superseded or undated)", due.length === 1 && due[0].links.evidence_id === "ev_due", due);
  check("4: the request names the rule (review-by date reached) and the date that triggered it",
    due[0].type === "evidence_review_due" && due[0].reason === "evidence reached its review-by date" && due[0].due_at === NOW - DAY && due[0].cause_ref === `ev_due@${NOW - DAY}`, due[0]);
  const first = createItem([], due[0], NOW);
  const again = createItem([first.item], evidenceDueRequests(evidence, NOW + MIN)[0], NOW + MIN);
  check("4: the same due rule raises one queue item, not one per run", first.created && !again.created && again.item.id === first.item.id, again);
  check("4: the queue item keeps the rule's reason and the evidence link", first.item.reason === due[0].reason && first.item.links.evidence_id === "ev_due", first.item);
}

/* ---------- 5. expired overrides reach the review queue before they change a publication ---------- */
{
  const SOON = 14 * 86400; // the queue's notice period, in seconds for overrideState
  const base = { override_id: "ovr_fx", subject: { type: "asset", id: "ast_fx1" }, audited: "ovr_fx", recorded_at: iso(NOW - 30 * DAY),
    starts_at: iso(NOW - 30 * DAY), expires_at: iso(NOW + 10 * DAY), review_by: iso(NOW + 20 * DAY), revoked_at: null };
  const at = (t) => toReviewQueueOverrides([{ ...base, state: overrideState(base, iso(t), SOON) }]);
  const before = at(NOW);
  const qBefore = overrideExpiryRequests(before, NOW);
  check("5: ten days before expiry the override still applies to publications",
    ["active", "expiring_soon"].includes(overrideState(base, iso(NOW))) && overrideState(base, iso(NOW), SOON) === "expiring_soon", overrideState(base, iso(NOW), SOON));
  check("5: and it is already in the review queue, with the expiry as the due date",
    qBefore.length === 1 && qBefore[0].type === "override_expiring" && qBefore[0].reason === "override expires within the notice period" && qBefore[0].due_at === NOW + 10 * DAY, qBefore);
  const after = NOW + 10 * DAY + 1;
  const qAfter = overrideExpiryRequests(at(after), after);
  check("5: after expiry the override no longer applies, and the queue says it expired (same cause, so no second item)",
    overrideState(base, iso(after)) === "expired" && qAfter.length === 1 && qAfter[0].reason === "override has expired" && qAfter[0].cause_ref === qBefore[0].cause_ref, qAfter);
  const raised = createItem([], qBefore[0], NOW);
  const dup = createItem([raised.item], qAfter[0], after);
  check("5: the item raised before expiry is the one the reviewer sees after it", raised.created && !dup.created && dup.item.id === raised.item.id, dup);
  const revoked = { ...base, revoked_at: iso(NOW - DAY) };
  check("5: a revoked override is not queued for renewal",
    overrideExpiryRequests(toReviewQueueOverrides([{ ...revoked, state: overrideState(revoked, iso(NOW), SOON) }]), NOW).length === 0);
}

/* ---------- 6. correction requests keep requester, reason and resolution state (#757 slice / #158) ---------- */
{
  const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/registry-lifecycle/01-ticker-collision.json"), "utf8"));
  const db = new D1(path.join(root, "migrations"));
  for (const e of fx.events) await applyEvent(db, e);
  const CONTACT = "requester-private@example.invalid";
  const T = 1700000000000 + 30 * DAY;
  const sub = await submitRequest(db, { subject_id: fx.ids.A, field: "ticker", claimed_value: "FXT", note: "ticker is wrong", reporter_contact: CONTACT, reporter_kind: "self-declared-issuer", evidence_links: ["https://example.invalid/proof"] }, { now: T });
  check("6: a fixture request is accepted", sub.status === "accepted" && sub.state === "received", sub);
  const rv = await stewardAction(db, sub.request_id, { actor: "steward:fx", state: "under-review" }, { now: T + 1000 });
  const rj = await stewardAction(db, sub.request_id, { actor: "steward:fx", state: "rejected", reason: "evidence-insufficient" }, { now: T + 2000 });
  const req = await db.prepare("SELECT reporter_kind, reporter_contact, field, claimed_value, note FROM correction_requests WHERE request_id = ?").bind(sub.request_id).first();
  const acts = (await db.prepare("SELECT state, actor, reason FROM correction_actions WHERE request_id = ? ORDER BY action_id").bind(sub.request_id).all()).results;
  check("6: after resolution the requester (kind and private contact) is still on the request",
    rv.status === "recorded" && rj.status === "recorded" && req.reporter_kind === "self-declared-issuer" && req.reporter_contact === CONTACT, req);
  check("6: the requester's own reason (field, claimed value, note) is kept as sent", req.field === "ticker" && req.claimed_value === "FXT" && req.note === "ticker is wrong", req);
  check("6: every state is kept in order with its actor; the resolution carries its reason category",
    acts.map((a) => a.state).join() === "received,under-review,rejected" && acts[2].actor === "steward:fx" && acts[2].reason === "evidence-insufficient", acts);
  const cur = await currentState(db, sub.request_id);
  check("6: the current state reads as the resolution", (cur?.state ?? cur) === "rejected", cur);
}

/* ---------- 7. freshness age and its budget travel together (#241) ---------- */
{
  const ds = Object.keys(DATASETS)[0];
  const f = freshness(ds, NOW - 2 * HOUR, NOW);
  check("7: one freshness row carries the age, both budget limits and whether the budget is approved",
    f.age_ms === 2 * HOUR && Number.isFinite(f.stale_after_ms) && Number.isFinite(f.withhold_after_ms) && ["approved", "provisional"].includes(f.budget), f);
  const rows = freshnessReport({}, NOW);
  check("7: with no as-of recorded the age is null and the budget is still shown beside it",
    rows.every((r) => r.age_ms === null && Number.isFinite(r.stale_after_ms) && r.freshness === "unknown-age"), rows.slice(0, 2));
}

/* ---------- 9. restore drills measure recovery time by data class (#531) ---------- */
{
  const fixture = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/restore-rehearsal/fixture.json"), "utf8"));
  let t = 0; const clock = () => (t += 1); // deterministic: every clock read advances 1 ms
  const r = rehearse({ fixture, manifest: manifestOf(fixture), exportManifest: exportManifest(fixture), target: "local", clock });
  const measured = r.by_class.map((c) => c.class);
  check("9: the local drill passes and reports a verification time per data class it exercises",
    r.status === "passed" && measured.join() === "1,2,5,7,9" && r.by_class.every((c) => c.verify_ms > 0), r.by_class);
  check("9: classes the fixture does not exercise are named as unmeasured, never shown as 0 ms",
    r.unmeasured_classes.join() === "3,4,6,8,10" && [...measured, ...r.unmeasured_classes].sort((a, b) => a - b).join() === DATA_CLASSES.join(), r.unmeasured_classes);
  const sum = r.by_class.reduce((a, c) => a + c.verify_ms, 0);
  check("9: the shared load and the per-class times add up to the total (nothing double-counted)",
    Math.abs(r.load_ms + sum - r.duration_ms) < 0.01, { load: r.load_ms, sum, total: r.duration_ms });
  check("9: the drill refuses a production target", rehearse({ fixture, manifest: manifestOf(fixture), target: "production" }).status === "refused");
}

/* ---------- 10. restored audit history stays attributable (#531, #236) ---------- */
{
  const live = { HEALTH_DB: new D1(path.join(root, "migrations")), AUDIT_ENV: "test" };
  const actors = [{ id: "fx-admin-1", primary_wallet: "0x" + "a1".repeat(20) }, { id: "fx-admin-2", primary_wallet: "0x" + "a2".repeat(20) }];
  for (let i = 0; i < 4; i++) {
    await commitAudited(live, buildAuditRow(live, { actor: actors[i % 2], action: "lead.opt_out", targetId: `t${i}`, after: { marketing_opt_out: 1 }, reason: `fixture ${i}`, now: NOW + i }));
  }
  const dump = (await live.HEALTH_DB.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
  // Restore into a fresh, separately migrated database (the isolated target).
  const restored = new D1(path.join(root, "migrations"));
  const cols = Object.keys(dump[0]);
  for (const row of dump) {
    await restored.prepare(`INSERT INTO admin_audit_log (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => row[c])).run();
  }
  const back = (await restored.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
  check("10: the restored chain verifies end to end", back.length === 4 && verifyAuditChain(back).ok, verifyAuditChain(back).problems);
  check("10: every restored row still names its actor, wallet, action, target and reason",
    back.every((r, i) => r.actor_id === actors[i % 2].id && r.actor_wallet === actors[i % 2].primary_wallet && r.action === "lead.opt_out" && r.target_id === `t${i}` && r.reason === `fixture ${i}`),
    back.map((r) => [r.actor_id, r.actor_wallet, r.target_id, r.reason]));
  const reassigned = back.map((r) => (r.chain_seq === 2 ? { ...r, actor_id: "fx-admin-1" } : r));
  const v = verifyAuditChain(reassigned);
  check("10: a restored row whose actor was changed is detected, not accepted", !v.ok && v.problems.some((p) => p.seq === 2), v.problems);
}

/* ---------- 17. a semantic failure names its expected response (#759) ---------- */
{
  const good = { route: "ranking", applicable: true, result: "ok", ranks: [1, 2, 3], timestamp: iso(NOW), cohort_denominator: 25, expected_denominator: 25,
    policy_revision: "p1", expected_policy_revision: "p1", snapshot_hash: "h1", expected_snapshot_hash: "h1" };
  const seeded = [
    { ...good, route: "dup", ranks: [1, 1, 2] },
    { ...good, route: "hash", snapshot_hash: "h2" },
    { ...good, route: "denominator", cohort_denominator: 24 },
    { ...good, route: "missing", result: null },
  ];
  const g = gateRelease({ results: seeded, revision_identity: "rev-a", expected_revision: "rev-b", seeded_clock: { now: iso(NOW) } });
  check("17: the seeded anomalies each hold the gate with their own reason",
    !g.pass && ["duplicate_rank", "mismatched_snapshot_hash", "changed_cohort_denominator", "missing_applicable_result", "inconsistent_revision_identity"].every((r) => g.holds.some((h) => h.reason === r)), g.holds.map((h) => h.reason));
  check("17: every hold carries its expected response: effect, first action and owner",
    g.holds.every((h) => h.expected_response && ["hold_release", "hold_publication"].includes(h.expected_response.effect) && h.expected_response.action.length > 20 && h.expected_response.owner_issue === SEMANTIC_OWNER), g.holds);
  check("17: a payload failure holds publication; missing evidence or a split revision holds the release",
    g.holds.find((h) => h.reason === "mismatched_snapshot_hash").expected_response.effect === "hold_publication"
      && g.holds.find((h) => h.reason === "inconsistent_revision_identity").expected_response.effect === "hold_release", g.holds);
  const nonOk = Object.values(ROUTE_CLASS).filter((c) => ![ROUTE_CLASS.OK, ROUTE_CLASS.VALID_EMPTY, ROUTE_CLASS.WITHHELD].includes(c));
  check("17: every hold reason and every failing route class has an expected response",
    [...Object.values(HOLD_REASON), ...nonOk].every((k) => SEMANTIC_RESPONSE[k]?.effect && SEMANTIC_RESPONSE[k]?.action), [...Object.values(HOLD_REASON), ...nonOk].filter((k) => !SEMANTIC_RESPONSE[k]));
  check("17: a coherent payload raises no hold and no response", gateRelease({ results: [good], revision_identity: "r", expected_revision: "r" }).holds.length === 0);
}

/* ---------- 1 + 18. delayed vs failed work, each with an owner and a recovery action (#148) ---------- */
{
  const fresh = () => ({ HEALTH_DB: new D1(path.join(root, "migrations")) });
  const addr = (i) => "0x" + i.toString(16).padStart(40, "0");

  const lagEnv = fresh();
  for (let i = 0; i < 5; i++) await upsertWorkItem(lagEnv, "rescore", "wallet", addr(i), { partition: `p${i}`, dueAt: NOW - 30 * HOUR, now: NOW - 31 * HOUR });
  const r = await beginRun(lagEnv, "rescore", { now: NOW - MIN });
  await finishRun(lagEnv, r, { outcome: "ok", now: NOW - MIN + 500 });
  const delayed = await jobLag(lagEnv, "rescore", { now: NOW });

  const failEnv = fresh();
  for (let i = 2; i >= 1; i--) {
    const x = await beginRun(failEnv, "rescore", { now: NOW - i * 15 * MIN });
    await finishRun(failEnv, x, { outcome: "failed", errorClass: "fixture_error", now: NOW - i * 15 * MIN + 500 });
  }
  const failed = await jobLag(failEnv, "rescore", { now: NOW });
  check("1: delayed work (runs succeed, backlog old) and failed work (runs fail) are different states",
    delayed.state === "lagging" && failed.state === "failing" && delayed.consecutive_failures === 0, [delayed.state, failed.state]);
  check("1: the two warnings do not share wording", delayed.warning && failed.warning && !/fail/.test(delayed.warning) && !/backlog/.test(failed.warning), [delayed.warning, failed.warning]);
  check("18: each job alert names its owner issue and a recovery action specific to its state",
    delayed.owner_issue === JOB_CATALOG.rescore.owner_issue && failed.owner_issue === JOB_CATALOG.rescore.owner_issue
      && delayed.recovery_action === JOB_RECOVERY.lagging && failed.recovery_action === JOB_RECOVERY.failing && delayed.recovery_action !== failed.recovery_action,
    [delayed.owner_issue, delayed.recovery_action, failed.recovery_action]);
  const unknown = await jobLag(fresh(), "rescore", { now: NOW });
  check("18: an unknown job (no runs) also names its owner and a first action", unknown.owner_issue && unknown.recovery_action === JOB_RECOVERY.unknown, unknown);

  // Every state the evaluator can warn in has an action (read from the source so a new state cannot skip it).
  const src = fs.readFileSync(path.join(root, "worker/lib/job-lag.js"), "utf8");
  const warnStates = [...src.matchAll(/state = "([a-z_]+)";\s*\n\s*warning =/g)].map((m) => m[1]);
  check("18: every job state that raises a warning has a recovery action", warnStates.length >= 6 && warnStates.every((s) => typeof JOB_RECOVERY[s] === "string" && JOB_RECOVERY[s].length > 20), { warnStates });
  check("18: every scheduled job has an owner issue", Object.values(JOB_CATALOG).every((j) => /^#\d+$/.test(j.owner_issue)), JOB_CATALOG);

  const alerting = [SOURCE_STATE.FAILING, SOURCE_STATE.RATE_LIMITED, SOURCE_STATE.MISCONFIGURED, SOURCE_STATE.SCHEMA_DRIFT, SOURCE_STATE.DIVERGING, SOURCE_STATE.UNKNOWN];
  const rows = alerting.map((state, i) => ({ source_id: `src_${i}`, state }));
  const { notify } = incidentUpdates({}, rows, { now: iso(NOW) });
  check("18: every source incident that opens names the owner and the action for its state",
    notify.length === alerting.length && notify.every((n) => n.kind === "opened" && n.owner_issue === SOURCE_MONITOR_OWNER && n.recovery_action === SOURCE_RECOVERY[n.state] && n.recovery_action), notify);
  const { notify: closed } = incidentUpdates(Object.fromEntries(rows.map((r) => [r.source_id, { opened_at: iso(NOW), state: r.state }])),
    rows.map((r) => ({ ...r, state: SOURCE_STATE.OK })), { now: iso(NOW + MIN) });
  check("18: a resolved notice still names the owner and carries no action", closed.every((n) => n.kind === "resolved" && n.owner_issue === SOURCE_MONITOR_OWNER && n.recovery_action === null), closed);
}

const failedChecks = results.filter((x) => !x.ok);
console.log(`\n${results.length - failedChecks.length}/${results.length} passed`);
process.exit(failedChecks.length ? 1 : 0);
