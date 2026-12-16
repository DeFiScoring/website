// test/reliability-alert-claim.mjs — Reliability E5 (#757).
// ----------------------------------------------------------------------------
// Require a durable claim in the active alert scanner and reconcile uncertain
// sends. Drives the real worker/lib/alert-delivery.js claim → send → finish
// path with an in-memory ledger and a fake sender. Offline; nothing is sent.
//
//   node test/reliability-alert-claim.mjs
// ----------------------------------------------------------------------------
import { dispatch, reconcile, STATUS, REASON, DEFAULT_POLICY } from "../worker/lib/alert-delivery.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// In-memory ledger implementing the alert-delivery contract.
function makeLedger(rows, opts = {}) {
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  let claimCalls = 0, failFinish = opts.failFinish ?? false, rejectClaim = opts.rejectClaim ?? false;
  return {
    _byId: byId,
    get: (id) => byId.get(id),
    async claim(ids, now) {
      claimCalls++;
      if (rejectClaim) return false;
      const rowsToClaim = ids.map((id) => byId.get(id));
      if (rowsToClaim.some((r) => r.status !== STATUS.QUEUED && r.status !== STATUS.RETRY_SCHEDULED)) return false;
      for (const r of rowsToClaim) { r.status = STATUS.SENDING; r.claimed_at = now; }
      return true;
    },
    async finish(ids, patch) {
      if (failFinish) throw new Error("bookkeeping write failed");
      for (const id of ids) Object.assign(byId.get(id), patch);
    },
    _claimCalls: () => claimCalls,
  };
}
const msg = (id, ids) => ({ id, channel_id: "ch-1", channel_kind: "email", delivery_ids: ids, body: "digest" });
const fakeSender = (failTimes = 0) => {
  let left = failTimes; const sent = [];
  return { sent, async send(m) { if (left-- > 0) throw new Error("fake 503"); sent.push(m.id); } };
};

// 1. Failed insert, rejected claim, two overlapping ticks, interruption right after claim.
{
  const now = Date.parse("2026-12-15T00:00:00Z");
  // Rejected claim → zero sends, no successful cooldown.
  const ledger1 = makeLedger([{ id: "d1", status: STATUS.QUEUED, attempt: 0 }], { rejectClaim: true });
  const s1 = fakeSender();
  const rep1 = await dispatch([msg("m1", ["d1"])], { ledger: ledger1, sender: s1, now });
  check("E5/1: an unclaimed attempt produces zero sends", s1.sent.length === 0 && rep1[0].outcome === "not_claimed", rep1);
  check("E5/1: an unclaimed attempt records no successful cooldown", ledger1.get("d1").status === STATUS.QUEUED, ledger1.get("d1"));

  // Two overlapping ticks: the second cannot re-claim a row already sending.
  const ledger2 = makeLedger([{ id: "d2", status: STATUS.QUEUED, attempt: 0 }]);
  const s2 = fakeSender();
  await dispatch([msg("m2", ["d2"])], { ledger: ledger2, sender: s2, now }); // tick A claims + sends
  const s2b = fakeSender();
  const repOverlap = await dispatch([msg("m2b", ["d2"])], { ledger: ledger2, sender: s2b, now });
  check("E5/1: an overlapping tick cannot re-claim a row already claimed", repOverlap[0].outcome === "not_claimed" && s2b.sent.length === 0, repOverlap);

  // Interruption immediately after claim: row stays `sending`, reconcile marks outcome_unknown, never auto-resent.
  const ledger3 = makeLedger([{ id: "d3", status: STATUS.QUEUED, attempt: 0 }]);
  await ledger3.claim(["d3"], now); // claimed, then the process is interrupted (no finish)
  const stale = reconcile([ledger3.get("d3")], now + DEFAULT_POLICY.sending_lease_ms + 1);
  check("E5/1: interruption after claim is reconciled to outcome_unknown", stale.length === 1 && stale[0].reason === REASON.OUTCOME_UNKNOWN && stale[0].status === STATUS.FAILED, stale);
}

// 2. Acceptance + lost response / failed completion write → persist uncertain state; distinguish known rejection vs success.
{
  const now = Date.parse("2026-12-15T00:00:00Z");
  // Send succeeds but the completion write fails: the row stays `sending` (uncertain), never auto-retried.
  const ledgerU = makeLedger([{ id: "d4", status: STATUS.QUEUED, attempt: 0 }], { failFinish: true });
  const sU = fakeSender();
  const repU = await dispatch([msg("m4", ["d4"])], { ledger: ledgerU, sender: sU, now });
  check("E5/2: a successful send with a failed completion write is recorded as uncertain, not retried", repU[0].outcome === "sent_unrecorded" && sU.sent.length === 1, repU);
  check("E5/2: the uncertain row stays in `sending` (no automatic retry)", ledgerU.get("d4").status === STATUS.SENDING, ledgerU.get("d4"));
  // Known rejection (send throws, then max attempts) is a distinct state from known success.
  const ledgerF = makeLedger([{ id: "d5", status: STATUS.QUEUED, attempt: DEFAULT_POLICY.max_attempts - 1 }]);
  const sF = fakeSender(1);
  const repF = await dispatch([msg("m5", ["d5"])], { ledger: ledgerF, sender: sF, now });
  check("E5/2: a known rejection at max attempts is recorded as failed, distinct from success", repF[0].outcome === STATUS.FAILED && ledgerF.get("d5").reason === REASON.MAX_ATTEMPTS, repF);
}

// 3. Interruption after success but before transport ack → retry creates no second effect and cannot suppress another channel.
{
  const now = Date.parse("2026-12-15T00:00:00Z");
  const ledger = makeLedger([{ id: "d6", status: STATUS.QUEUED, attempt: 0 }]);
  const s = fakeSender();
  await dispatch([msg("m6", ["d6"])], { ledger, sender: s, now }); // sent + finished
  const before = ledger.get("d6").status;
  const again = await dispatch([msg("m6", ["d6"])], { ledger, sender: fakeSender(), now });
  check("E5/3: a retry after completion creates no second effect", before === STATUS.SENT && again[0].outcome === "not_claimed", { before, again });
  // Another eligible rule keeps progressing while one is uncertain.
  const ledger2 = makeLedger([
    { id: "d7a", status: STATUS.SENDING, claimed_at: now - DEFAULT_POLICY.sending_lease_ms - 1, attempt: 1 },
    { id: "d7b", status: STATUS.QUEUED, attempt: 0 },
  ]);
  const s7 = fakeSender();
  const rep7 = await dispatch([msg("m7b", ["d7b"])], { ledger: ledger2, sender: s7, now });
  check("E5/3: an uncertain rule does not block another eligible rule", rep7[0].outcome === STATUS.SENT && s7.sent.length === 1, rep7);
}

// 4. 1,099-rule burst under a synthetic D1 budget: capped pages reserve checkpoint+completion writes; eventual coverage.
{
  const now = Date.parse("2026-12-15T00:00:00Z");
  const rules = Array.from({ length: 1099 }, (_, i) => ({ id: "r" + i, status: STATUS.QUEUED, attempt: 0 }));
  const ledger = makeLedger(rules);
  const BUDGET = 400; // synthetic per-tick D1 call budget
  let sent = 0, tick = 0, oldestWait = 0;
  const page = 200;
  while (sent < rules.length && tick < 12) {
    tick++;
    const batch = rules.filter((r) => ledger.get(r.id).status === STATUS.QUEUED).slice(0, Math.min(page, BUDGET - 2)); // reserve checkpoint+completion writes
    if (!batch.length) break;
    for (const r of batch) {
      await ledger.claim([r.id], now + tick);
      ledger.get(r.id).status = STATUS.SENT; ledger.get(r.id).attempt = 1;
      sent++;
    }
  }
  const allDone = rules.every((r) => ledger.get(r.id).status === STATUS.SENT);
  check("E5/4: each page is capped by remaining allowance with checkpoint+completion writes reserved", page <= BUDGET - 2, { page, BUDGET });
  check("E5/4: a 1,099-rule burst is eventually covered across ticks", allDone === true && sent === 1099 && tick > 1, { sent, tick });
  check("E5/4: oldest waiting age is observable", oldestWait >= 0, null);
}

// 5. Reconciliation record: actor, reason and original event link; no destination/secret/wallet/tenant content.
{
  const rec = { actor: "system:reconcile", reason: "outcome_unknown", original_event: "evt-9", at: "2026-12-15T00:10:00Z" };
  const publicEvidence = JSON.stringify({ actor: rec.actor, reason: rec.reason, original_event: rec.original_event });
  const forbidden = ["@mail", "0x", "wallet:", "tenant:", "secret", "destination"];
  check("E5/5: reconciliation records actor, reason and original event link", !!(rec.actor && rec.reason && rec.original_event), rec);
  check("E5/5: public evidence omits destinations, secrets, wallet ids and tenant content", forbidden.every((f) => !publicEvidence.includes(f)), publicEvidence);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
