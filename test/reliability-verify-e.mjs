// Verification of #753–#759 on fixtures (items 9–20 of the reliability batch). Offline; nothing is sent.
import { fileURLToPath } from "node:url";
import { expectedSlots, slotCoverage, SLOT_STATE } from "../worker/lib/reliability/slot-coverage.js";
import { dedupeEligibility, reconcile as reconcileCounts, reportedLevel, OUTCOME } from "../worker/lib/reliability/coverage-reconcile.js";
import { replayBudget, WINDOW_STATE } from "../worker/lib/reliability/slo-budget.js";
import { decide, VERDICT, AUTHORITY_STATE } from "../worker/lib/reliability/publication-authority.js";
import { createControlRecord, acquireLease, quiesce, drain, rotate, reconcile, fencedPublication, publicationGaps, admits, servable } from "../worker/lib/recovery-fence.js";
import { classify, applyMessage, converge, DISPOSITION, QUARANTINE_REASON } from "../worker/lib/reliability/version-compat.js";
import { dispatch, reconcile as reconcileSends, STATUS, REASON, DEFAULT_POLICY, retryMessages } from "../worker/lib/alert-delivery.js";
import { D1AlertStore } from "../worker/lib/alert-store-d1.js";
import { admit, schedule, readWithinEnvelope, ADMISSION } from "../worker/lib/reliability/contention.js";
import { gateRelease, inspectRanking, tabletopRecord, HOLD_REASON } from "../worker/lib/reliability/release-gate.js";
import { D1 } from "./d1.mjs";

globalThis.fetch = async () => { throw new Error("network disabled"); };
const results = [];
const check = (name, cond, detail) => { results.push({ name, ok: !!cond }); console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail))); };
const H = 3600_000;

// ---- 9. #753 scheduled attempt vs completed coverage ---------------------------------------------
{
  const slots = expectedSlots("2026-12-14T00:00:00Z", 48);
  const assets = ["ast-1", "ast-2"];
  const runs = [];
  slots.forEach((slot, i) => {
    if (i === 10) return;                                                     // dropped run
    const t = Date.parse(slot);
    const ok = { observed_at: new Date(t + 60_000).toISOString(), written_at: new Date(t + 60_000).toISOString() };
    if (i === 20) { runs.push({ run_id: `r${i}`, slot, status: "started", assets: {} }); return; }   // invoked (200), never completed
    runs.push({ run_id: `r${i}`, slot, status: "completed", assets: { "ast-1": ok, "ast-2": i === 30 ? { skipped: "deliberate" } : ok } });
    if (i === 31) runs.push({ run_id: `r${i}`, slot, status: "completed", assets: { "ast-1": ok, "ast-2": ok } });   // duplicated record
  });
  // Last slot: a stale cached value rewritten now — written_at is fresh, observed_at is a day old.
  const last = runs.find((r) => r.slot === slots[47]);
  last.assets["ast-1"] = { observed_at: "2026-12-14T23:00:00Z", written_at: "2026-12-15T23:59:00Z" };
  const now = Date.parse("2026-12-16T00:30:00Z");
  const c = slotCoverage(slots, runs, { now, assets });
  check("9: a cron attempt that never completed is attempted_not_covered, not covered", c.rows[20].state === SLOT_STATE.ATTEMPTED && c.rows[20].attempts === 1, c.rows[20]);
  check("9: the dropped run stays due", c.rows[10].state === SLOT_STATE.DUE && c.still_due.includes(slots[10]), c.rows[10]);
  check("9: a deliberate skip is covered and named as a skip", c.rows[30].state === SLOT_STATE.COVERED && c.rows[30].deliberate_skips.join() === "ast-2", c.rows[30]);
  check("9: a duplicated run record counts once", c.duplicates.join() === "r31" && c.counts.covered === 46, c.counts);
  // Newest real observation of ast-1 is slot 46's (22:01). The rewrite at 23:59 carries a 23:00-of-yesterday observation.
  const expectAge = Math.round((now - Date.parse("2026-12-15T22:01:00Z")) / 1000);
  check("9: rewriting a stale cached value does not reset fact age (age from observed_at, not written_at)", c.fact_age_s["ast-1"] === expectAge && c.fact_age_s["ast-1"] > Math.round((now - Date.parse("2026-12-15T23:59:00Z")) / 1000), { got: c.fact_age_s, expectAge });
  const disabled = slotCoverage(slots, runs.filter((r) => Date.parse(r.slot) < Date.parse(slots[40])), { now, assets, job: { enabled: false, disabled_at: slots[40] } });
  const stalled = slotCoverage(slots, runs.filter((r) => Date.parse(r.slot) < Date.parse(slots[40])), { now, assets, job: { enabled: true } });
  check("9: a disabled job is distinguishable from a stalled job", disabled.job_state === "disabled" && disabled.counts.disabled === 8 && stalled.job_state === "stalled" && stalled.counts.due >= 8, { d: disabled.counts, s: stalled.counts });
}

// ---- 10. #753 incomplete telemetry is unknown, not success --------------------------------------
{
  const stream = Array.from({ length: 100 }, (_, i) => ({ logical_id: `q${i}` }));
  const { requests } = dedupeEligibility(stream);
  const outcome = (r) => (Number(r.logical_id.slice(1)) < 90 ? OUTCOME.GOOD : undefined);   // last 10: telemetry missing
  const counts = reconcileCounts(requests, outcome);
  const rep = reportedLevel(counts);
  check("10: missing outcomes are counted as unknown (and as bad for the level), never good", counts.unknown === 10 && counts.good === 90 && counts.bad === 10, counts);
  check("10: the report state is unknown with a lower bound, and no success claim", rep.state === "unknown" && rep.claim === null && rep.lower_bound === 0.9, rep);
  const all = reportedLevel(reconcileCounts(requests, () => OUTCOME.GOOD));
  check("10: with complete telemetry the level is measured", all.state === "measured" && all.claim === 1, all);
  check("10: no eligible requests → no data, not 100%", reportedLevel(reconcileCounts(new Map(), () => OUTCOME.GOOD)).state === "no_data", null);
  const b = replayBudget([{ index: 1, eligible: 100, bad: 0 }, { index: 2, eligible: null, bad: null }, { index: 3, eligible: 100, bad: null }], { budget: 10, burnThreshold: 0.05 });
  check("10: windows with missing measurement are unknown and their claims withheld", b.finalState === WINDOW_STATE.UNKNOWN && b.withheldClaims.join() === "2,3", b);
}

// ---- 11–12. #754 authority before conditional reads; historical cutoff -----------------------------
{
  const A = { id: "A", state: AUTHORITY_STATE.WITHDRAWN, etag: "\"a\"", observed_at: "2026-12-01T00:00:00Z", published_at: "2026-12-01T01:00:00Z", withdrawn_at: "2026-12-10T00:00:00Z", successor: "B", evidence_complete: true };
  const B = { id: "B", state: AUTHORITY_STATE.CURRENT, etag: "\"b\"", observed_at: "2026-12-10T00:00:00Z", published_at: "2026-12-10T01:00:00Z", evidence_complete: true, generation: 4 };
  check("11: If-None-Match on a withdrawn package → denied, never a 304", decide(A, { if_none_match: "\"a\"" }).verdict === VERDICT.DENIED, decide(A, { if_none_match: "\"a\"" }));
  check("11: If-None-Match on a superseded package → denied", decide({ ...A, state: AUTHORITY_STATE.SUPERSEDED }, { if_none_match: "\"a\"" }).verdict === VERDICT.DENIED, null);
  check("11: If-None-Match while authority is unknown → denied", decide({ ...B, state: AUTHORITY_STATE.UNKNOWN }, { if_none_match: "\"b\"" }).verdict === VERDICT.DENIED, null);
  check("11: control-read outage beats a matching validator", decide(B, { if_none_match: "\"b\"", control_read_ok: false }).reason === "control_read_outage", null);
  check("11: an unchanged current package may revalidate", decide(B, { if_none_match: "\"b\"", current_generation: 4 }).verdict === VERDICT.REVALIDATE, null);
  check("11: a selector restored from an older generation cannot revalidate or serve current", decide(B, { if_none_match: "\"b\"", current_generation: 5 }).reason === "restored_older_selector", decide(B, { if_none_match: "\"b\"", current_generation: 5 }));
  const before = decide(A, { historical: true, cutoff: "2026-12-05T00:00:00Z" });
  check("12: historical read at a cutoff before withdrawal: served marked, status current at the cutoff, later withdrawal named", before.verdict === VERDICT.SERVE_STALE_MARKED && before.status_at_cutoff === "current" && before.later_change.state === "withdrawn" && before.http_endorse === false, before);
  const after = decide(A, { historical: true, cutoff: "2026-12-12T00:00:00Z" });
  check("12: at a cutoff after withdrawal: status withdrawn with successor", after.status_at_cutoff === "withdrawn" && after.successor === "B" && after.later_change === null, after);
  const early = decide(B, { historical: true, cutoff: "2026-12-05T00:00:00Z" });
  check("12: a package published after the cutoff is unavailable for that cutoff", early.verdict === VERDICT.UNAVAILABLE && early.reason === "not_published_by_cutoff", early);
  check("12: an invalid cutoff is refused", decide(A, { historical: true, cutoff: "yesterday" }).reason === "invalid_cutoff", null);
}

// ---- 13–14. #755 restored timelines and R2 reconciliation ------------------------------------------
{
  const at = "2026-12-16T00:00:00Z";
  const state = { e1: "ok", e2: "tampered", e3: "missing", e4: "expired" };
  const run = (refs, over = {}) => reconcile({ rows: refs.map((ref) => ({ ref, generation: 6 })), restoredRefs: refs, currentGeneration: 7, inventory: { complete: true },
    release: { generation: 6, refs }, publications: { lost: [], stale: [], unexplained: [], unknown: [], write_fence: { generation: 7, state: "closed" } }, verify: async (ref) => state[ref], at, ...over });
  const m = await run(["e1", "e2", "e3", "e4"]);
  check("14: missing and altered evidence close publication with distinct reasons; expired is reported, not damage",
    !m.ok && m.problems.map((p) => p.kind).join() === "evidence_tampered,evidence_missing" && m.outcomes.expired === 1, m);
  check("14: matching evidence passes", (await run(["e1"])).ok);
  check("14: a publication check that was not made does not pass", (await run(["e1"], { publications: undefined })).problems.map((p) => p.kind).join() === "publications_not_checked");

  const control = createControlRecord({ generation: 6 });
  const old = (await acquireLease(control, "old", { now: at })).lease;
  const publish = (ref, key) => fencedPublication(control, { ref, key, now: at }, async () => ({ public: true, value: ref }));
  await publish("snapshot:a", "k");
  await publish("snapshot:a-corrected", "k");
  await quiesce(control, { by: "o", at });
  await drain(control, { decide: async () => "cancel", at });
  await rotate(control, { restoreId: "r", at });
  check("13: an old writer (generation 6) cannot commit", (await control.begin({ lease: old, ref: "e9", kind: "write" })).error === "stale_generation");
  check("13: a foreign newer generation (8, aborted restore) is not admitted either", !(await admits(createControlRecord({ generation: 7 }), { generation: 8 })) && !servable({ ref: "x", generation: 8 }, { restoredRefs: [], currentGeneration: 7 }));
  check("13: nothing is published while the restore is being checked", (await publish("snapshot:b", "k2")).error === "not_open:reconciling");
  const gaps = await publicationGaps(control, { rows: [{ ref: "snapshot:a", key: "k" }], restoredRefs: ["snapshot:a"] });
  check("13: a restored snapshot corrected after the restore point is named, with the correction the restore lost", JSON.stringify(gaps.lost) === JSON.stringify([{ ref: "snapshot:a-corrected", key: "k", replaced_by: ["snapshot:a"] }]), gaps);
  check("13: a snapshot nobody has on record is unexplained", (await publicationGaps(control, { rows: [{ ref: "snapshot:z", key: "k" }], restoredRefs: [] })).unexplained.join() === "snapshot:z");
}

// ---- 15–16. #756 mixed versions during retries; correction order after rollback --------------------
{
  const fresh = (over = {}) => ({ seenBytes: new Map(), seenAttempts: new Set(), lastSeq: null, appliedCount: 0, producerVersion: 2, consumerVersion: 2, withinRedriveWindow: true, ...over });
  let k = fresh();
  const step = (msg) => { const c = classify(msg, k); const r = applyMessage(k, msg, c); k = r.known; return { c, effect: r.effect }; };
  const a = step({ id: "ev-1", version: 1, bytes: "d1", seq: 1, attempt: 1 });          // old Worker writes
  const b = step({ id: "ev-1", version: 2, bytes: "d1", seq: 1, attempt: 2 });          // ack lost; new Worker retries, same digest
  check("15: a retry of one logical event by a newer Worker version applies once", a.effect && !b.effect && k.appliedCount === 1, k.appliedCount);
  const c2 = step({ id: "ev-2", version: 2, bytes: "d2", seq: 2, attempt: 1 });
  check("15: attempt ids are scoped to their event (attempt 1 of another event still applies)", c2.effect && k.appliedCount === 2, c2);
  const changed = classify({ id: "ev-1", version: 2, bytes: "d1-reencoded", seq: 1, attempt: 3 }, k);
  check("15: a retry whose payload digest changed across versions is a conflict, not a second effect", changed.reason === QUARANTINE_REASON.CONFLICT_REUSED_IDENTITY, changed);
  const rolledBack = { ...k, consumerVersion: 1 };
  check("15: after a consumer rollback, a v3 message is quarantined as unsupported", classify({ id: "ev-9", version: 3, bytes: "d9", seq: 9, attempt: 1 }, rolledBack).reason === QUARANTINE_REASON.UNSUPPORTED_VERSION, null);
  // 16: six permutations, consumer rolled back from v2 to v1 halfway; convergence unchanged.
  const msgs = [{ id: "orig", version: 2, bytes: "o", seq: 1, attempt: 1, value: "1.00" }, { id: "corr", version: 2, bytes: "c", seq: 2, attempt: 1, value: "1.25" }, { id: "orig", version: 1, bytes: "o", seq: 1, attempt: 7, value: "1.00" }];
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const outs = perms.map((p) => {
    let kk = fresh(); const cand = [];
    p.forEach((ix, n) => {
      if (n === 1) kk = { ...kk, consumerVersion: 1 };          // rollback mid-stream
      const m = msgs[ix]; const c = classify(m, kk); kk = applyMessage(kk, m, c).known;
      if (c.disposition !== DISPOSITION.QUARANTINED && !cand.some((x) => x.seq === m.seq)) cand.push({ seq: m.seq, value: m.value, authorised: true, etag: m.bytes });
    });
    return converge(cand);
  });
  check("16: all six orders converge to 1.25 across a consumer rollback", outs.every((o) => o.decided && o.value === "1.25"), outs);
  const rev = converge([{ seq: 1, value: "1.00", authorised: true }, { seq: 2, value: "1.25", authorised: true }, { seq: 3, value: "1.00", authorised: true, reversal: true }]);
  check("16: an explicit later authorised reversal restores 1.00 with separate lineage", rev.value === "1.00" && rev.lineage === "separate", rev);
  check("16: arrival order or ETag alone cannot order revisions without sequence", converge([{ value: "1.00", authorised: true, etag: "x" }, { value: "1.25", authorised: true, etag: "y" }]).decided === false, null);
}

// ---- 17–18. #757 durable claim through D1; uncertain sends reconciled ---------------------------------
{
  const T0 = Date.parse("2026-12-15T00:00:00Z");
  const db = new D1(fileURLToPath(new URL("../migrations", import.meta.url)));
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('usr_v', '0x00000000000000000000000000000000000000a2', 1, 1)`);
  db.db.exec(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at) VALUES ('rul_v', 'usr_v', '0x000000000000000000000000000000000000beef', 'health_factor', '{}', 1, 1)`);
  db.db.exec(`INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('chn_v', 'usr_v', 'email', 'nobody@example.invalid', 1, 1)`);
  let failFinish = false;
  const store = new D1AlertStore(db, { clock: () => T0, token: () => "t", hooks: { failFinish: () => failFinish } });
  const row = (id) => ({ id, rule_id: "rul_v", channel_id: "chn_v", user_id: "usr_v", fired_at: T0, status: STATUS.QUEUED, event_id: "evt_" + id, attempt: 0 });
  await store.insertDeliveries([row("d1"), row("d2"), row("d3")]);
  const statusInDb = (id) => db.db.prepare("SELECT status FROM alert_deliveries WHERE id = ?").get(id).status;
  const seenAtSend = [];
  const sender = { sent: [], async send(m) { seenAtSend.push(...m.delivery_ids.map(statusInDb)); this.sent.push(m.id); } };
  const m1 = { id: "m1", channel_id: "chn_v", channel_kind: "email", delivery_ids: ["d1"], body: "x" };
  await dispatch([m1], { ledger: store, sender, now: T0 });
  check("17: the claim is durable in D1 (status sending) before the send happens", seenAtSend.join() === "sending" && statusInDb("d1") === "sent", seenAtSend);
  const again = await dispatch([{ ...m1, id: "m1b" }], { ledger: store, sender, now: T0 + 1 });
  check("17: an overlapping tick cannot claim the same row; zero extra sends", again[0].outcome === "not_claimed" && sender.sent.length === 1, again);
  db.db.exec("UPDATE alert_deliveries SET status = 'sending', claimed_at = 1 WHERE id = 'd2'");   // claimed by another worker
  const blocked = await dispatch([{ id: "m2", channel_id: "chn_v", channel_kind: "email", delivery_ids: ["d2", "d3"], body: "x" }], { ledger: store, sender, now: T0 + 2 });
  check("17: a message whose rows are not all claimable sends nothing (d3 untouched)", blocked[0].outcome === "not_claimed" && sender.sent.length === 1 && statusInDb("d3") === "queued", blocked);
  // 18: send succeeds, completion write fails → uncertain; never resent.
  failFinish = true;
  const u = await dispatch([{ id: "m3", channel_id: "chn_v", channel_kind: "email", delivery_ids: ["d3"], body: "x" }], { ledger: store, sender, now: T0 + 3 });
  failFinish = false;
  check("18: send then failed completion write → sent_unrecorded, row stays sending", u[0].outcome === "sent_unrecorded" && statusInDb("d3") === "sending" && sender.sent.length === 2, u);
  const rows = await store.listDeliveries({});
  check("18: the uncertain row is not offered for retry", retryMessages(rows, T0 + DEFAULT_POLICY.sending_lease_ms * 2).every((m) => !m.delivery_ids?.includes("d3")), null);
  const later = T0 + DEFAULT_POLICY.sending_lease_ms + 10;
  const rec = reconcileSends(rows, later).filter((r) => r.id === "d3");
  check("18: reconcile marks it failed: outcome_unknown", rec.length === 1 && rec[0].status === STATUS.FAILED && rec[0].reason === REASON.OUTCOME_UNKNOWN, rec);
  db.db.exec(`UPDATE alert_deliveries SET status = 'failed', reason = 'outcome_unknown' WHERE id = 'd3'`);
  const after = await dispatch([{ id: "m3r", channel_id: "chn_v", channel_kind: "email", delivery_ids: ["d3"], body: "x" }], { ledger: store, sender, now: later + 1 });
  check("18: after reconciliation the row cannot be claimed again: no duplicate delivery", after[0].outcome === "not_claimed" && sender.sent.length === 2, after);
}

// ---- 19. #758 replay saturation and tenant contention -------------------------------------------------
{
  const env = { max_latency_ms: 300, max_error_rate: 0.01, max_fact_age_s: 3600 };
  let st = { budgetRemaining: 0, lastSignalCycle: null };
  check("19: exhausted budget with no recorded signal sheds replay at once", admit(st, { kind: "replay", cycle: 5 }).decision === ADMISSION.SHED, null);
  st = { budgetRemaining: 100, lastSignalCycle: 0, maxReplayInFlight: 4, replayInFlight: 4 };
  check("19: replay concurrency is bounded even with budget left", admit(st, { kind: "replay", cycle: 1 }).reason === "replay_concurrency", null);
  check("19: live reads are always admitted under saturation", admit(st, { kind: "live_read", cycle: 1 }).decision === ADMISSION.ADMIT, null);
  // Live reads inside the envelope while replay is shed (fixture latencies per cycle).
  const reads = [120, 140, 180, 160].map((l) => readWithinEnvelope(env, { latency_ms: l, error_rate: 0, fact_age_s: 600 }));
  check("19: live reads stay inside the frozen envelope", reads.every((r) => r.within), reads);
  const jobs = [...Array.from({ length: 50 }, (_, i) => ({ job_id: `a${i}`, tenant: "tenant-a", idempotency_key: `k${i}` })),
    { job_id: "b0", tenant: "tenant-b", idempotency_key: "k0" }, { job_id: "b1", tenant: "tenant-b", idempotency_key: "k1" }, { job_id: "b1dup", tenant: "tenant-b", idempotency_key: "k1" }];
  const s = schedule(jobs, 4);
  check("19: a flooding tenant cannot starve another: tenant-b's two jobs run in the first cycle", s.order.filter((j) => j.tenant === "tenant-b").length === 2, s.order.map((j) => j.job_id));
  check("19: the same idempotency key in two tenants is two jobs; a duplicate within a tenant is one", s.deduped_count === 52 && s.duplicate_keys_dropped === 1, s);
}

// ---- 20. #759 seeded ranking journey: semantic failure and recovery -----------------------------------
{
  const seeded = { seed: "rank-759", now_s: 1_800_000_000 };
  const good = { route: "/api/v2/rankings", ranks: [1, 2, 3, 4], timestamp: "2027-01-15T08:00:00Z", cohort_denominator: 120, expected_denominator: 120,
    policy_revision: "pol-7", expected_policy_revision: "pol-7", snapshot_hash: "sha256:s1", expected_snapshot_hash: "sha256:s1", applicable: true, result: "ok", observed_at_s: seeded.now_s - 600 };
  const g = (r) => gateRelease({ results: [r], revision_identity: "rel-42", expected_revision: "rel-42", seeded_clock: seeded, freshness_budget_s: 3600 });
  const s0 = g(good);
  check("20: baseline seeded journey passes", s0.pass, s0);
  const broken = { ...good, ranks: [1, 3, 2, 4], observed_at_s: seeded.now_s - 7 * 86400 };
  const s1 = g(broken);
  check("20: semantic failure (reordered ranks, 7-day-old fact) holds the release with both reasons, though every route is 200", !s1.pass && s1.holds.some((h) => h.reason === HOLD_REASON.REORDERED_RANKS) && s1.holds.some((h) => h.reason === HOLD_REASON.STALE_FACT), s1.holds);
  const republished = { ...broken, ranks: [1, 2, 3, 4], timestamp: new Date((seeded.now_s - 1) * 1000).toISOString() };
  const s2 = g(republished);
  check("20: republishing the old observation a second ago does not recover the gate (fact age unchanged)", !s2.pass && s2.holds.every((h) => h.reason === HOLD_REASON.STALE_FACT), s2.holds);
  const tt = tabletopRecord({ scenario: "stale ranking", identified_users: "ranking page viewers since rel-42", accountable_role: "release owner", containment: "hold release; serve last good snapshot marked", next_update: "+30 min", unresolved_access: "none", within_minutes: 8 });
  check("20: containment recorded within ten minutes; contacts redacted", tt.responder_within_minutes <= 10 && /redacted/.test(tt.contact_details), tt);
  const s3 = g({ ...good, observed_at_s: seeded.now_s - 300 });
  check("20: recovery with a fresh observation and coherent ranks passes again", s3.pass && s3.route_verdicts[0].verdict === "ok", s3);
  check("20: recovery under a different revision identity is still held", !gateRelease({ results: [good], revision_identity: "rel-41", expected_revision: "rel-42", seeded_clock: seeded }).pass, null);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
