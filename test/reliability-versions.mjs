// test/reliability-versions.mjs — Reliability E4 (#756).
// ----------------------------------------------------------------------------
// Mixed-version job compatibility and correction order across retries and
// rollback. Offline; every producer/consumer/message is synthetic.
//
//   node test/reliability-versions.mjs
// ----------------------------------------------------------------------------
import { classify, applyMessage, converge, supportedPair, DISPOSITION, QUARANTINE_REASON, HELD_REASON, makeEnvelope, envelopeProblem, compatibilityTable, writerDeployAllowed, rollbackAllowed, redriveWindowFits, makeConsumer, convergeStream, payloadDigest } from "../worker/lib/reliability/version-compat.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const freshKnown = (over = {}) => ({
  seenBytes: new Map(), seenAttempts: new Set(), lastSeq: null, appliedCount: 0,
  producerVersion: 2, consumerVersion: 2, withinRedriveWindow: true, ...over,
});

// 1. Every old/new producer-consumer pair, an unsupported version, a delayed old-generation message.
{
  for (const [p, c] of [[1, 1], [1, 2], [2, 1], [2, 2]]) {
    check("E4/1: producer " + p + " → consumer " + c + " is supported", supportedPair(p, c) === true, null);
    const cls = classify({ id: "m1", version: p, bytes: "b1", seq: 1, attempt: 1 }, freshKnown({ consumerVersion: c }));
    check("E4/1: a supported " + p + "→" + c + " message is applied", cls.disposition === DISPOSITION.APPLIED, cls);
  }
  const unsupported = classify({ id: "m9", version: 9, bytes: "b9", seq: 1, attempt: 1 }, freshKnown());
  check("E4/1: an unsupported version is quarantined, never published", unsupported.disposition === DISPOSITION.QUARANTINED && unsupported.reason === QUARANTINE_REASON.UNSUPPORTED_VERSION, unsupported);
  const delayed = classify({ id: "m0", version: 1, bytes: "b0", seq: 1, attempt: 2 }, freshKnown({ lastSeq: 5 }));
  check("E4/1: a delayed old-generation message is held with a stable reason", delayed.disposition === DISPOSITION.HELD && delayed.reason === HELD_REASON.OUT_OF_ORDER, delayed);
}

// 2. All six permutations of original 1.00 / correction 1.25 / duplicate original.
{
  const orig = { seq: 1, value: 1.00, authorised: true, etag: "e1" };
  const corr = { seq: 2, value: 1.25, authorised: true, etag: "e2" };
  const dupe = { seq: 1, value: 1.00, authorised: true, etag: "e1", arrived_at: "later" };
  const perms = [
    [orig, corr, dupe], [orig, dupe, corr], [corr, orig, dupe],
    [corr, dupe, orig], [dupe, orig, corr], [dupe, corr, orig],
  ];
  perms.forEach((perm, i) => {
    const c = converge(perm);
    check("E4/2: permutation " + (i + 1) + " converges to 1.25", c.decided === true && c.value === 1.25 && c.seq === 2, c);
  });
  // An explicit later authorised reversal restores 1.00 with separate lineage.
  const rev = converge([orig, corr, { seq: 3, value: 1.00, authorised: true, reversal: true, etag: "e3" }]);
  check("E4/2: a later authorised reversal restores 1.00 with separate lineage", rev.value === 1.00 && rev.reversal === true && rev.lineage === "separate", rev);
  const none = converge([{ seq: 1, value: 1.00, authorised: false, etag: "e1" }]);
  check("E4/2: no authorised candidate is held, not decided", none.decided === false && none.reason === HELD_REASON.INCOMPARABLE && none.preserved.length === 0, none);
  const tied = converge([
    { seq: 2, value: 1.10, authorised: true, etag: "ea" },
    { seq: 2, value: 1.20, authorised: true, etag: "eb" },
  ]);
  check("E4/2: a tied highest sequence is held with both candidates", tied.decided === false && tied.preserved.length === 2, tied);
}

// 3. ETags + arrival timestamps alone cannot order incomparable revisions; both preserved; reused identity w/ changed bytes is a conflict.
{
  const inc = converge([{ value: 1.0, authorised: true, etag: "ea", arrived_at: "t1" }, { value: 1.25, authorised: true, etag: "eb", arrived_at: "t0" }]);
  check("E4/3: incomparable revisions are not ordered by ETag/arrival", inc.decided === false && inc.reason === HELD_REASON.INCOMPARABLE, inc);
  check("E4/3: both candidates are preserved for review", Array.isArray(inc.preserved) && inc.preserved.length === 2, inc);
  const conflict = classify({ id: "m1", version: 2, bytes: "CHANGED", seq: 2, attempt: 3 }, freshKnown({ seenBytes: new Map([["m1", "b1"]]) }));
  check("E4/3: a reused identity with changed bytes is a conflict", conflict.disposition === DISPOSITION.QUARANTINED && conflict.reason === QUARANTINE_REASON.CONFLICT_REUSED_IDENTITY, conflict);
}

// 4. Failure after durable commit but before acknowledgement → reprocessing leaves one business effect; malformed beside valid does not erase progress.
{
  let known = freshKnown();
  const m = { id: "m1", version: 2, bytes: "b1", seq: 1, attempt: 1 };
  const c1 = classify(m, known);
  const r1 = applyMessage(known, m, c1); known = r1.known;
  // Transport fails before ack; the sender retries the same attempt id.
  const c2 = classify(m, known);
  const r2 = applyMessage(known, m, c2); known = r2.known;
  check("E4/4: a retry after a lost acknowledgement applies exactly once", r1.effect === true && r2.effect === false && known.appliedCount === 1, { appliedCount: known.appliedCount });
  // A malformed record beside valid ones does not erase their progress.
  const malformed = classify(null, known);
  check("E4/4: a malformed record is quarantined without erasing prior progress", malformed.disposition === DISPOSITION.QUARANTINED && malformed.reason === QUARANTINE_REASON.MALFORMED && known.appliedCount === 1, malformed);
}

// 5. Retry/redrive window fits retained dedup state; beyond it, hold and reconcile manually.
{
  const within = classify({ id: "m2", version: 2, bytes: "b2", seq: 2, attempt: 9 }, freshKnown({ withinRedriveWindow: true }));
  check("E4/5: inside the redrive window a supported message applies", within.disposition === DISPOSITION.APPLIED, within);
  const beyond = classify({ id: "m3", version: 2, bytes: "b3", seq: 3, attempt: 10 }, freshKnown({ withinRedriveWindow: false }));
  check("E4/5: beyond the redrive window work is held for reconciliation", beyond.disposition === DISPOSITION.HELD && beyond.reason === HELD_REASON.BEYOND_REDRIVE_WINDOW, beyond);
}

// 6. Versioned outbox envelope through a real consumer (1.1.0).
const NOW = "2026-12-16T12:00:00Z";
const env = (o) => makeEnvelope({ job: "ingest:price", version: 2, attempt: "a1", expires_at: "2026-12-17T00:00:00Z", recovery_generation: 1, ...o });
{
  const e = env({ id: "ev1", payload: { value: "1.00", authorised: true }, seq: 1 });
  check("E4/6: an envelope carries the stable event, digest, attempt, expiry, generation and reader range", envelopeProblem(e) === null && e.digest === payloadDigest({ authorised: true, value: "1.00" }) && e.reader_compat.min === 1 && e.reader_compat.max === 3, e);
  const tampered = { ...e, payload: { value: "9.99", authorised: true } };
  check("E4/6: a payload that no longer matches its digest is refused", envelopeProblem(tampered) === QUARANTINE_REASON.DIGEST_MISMATCH, null);

  // Every old/new writer × reader pair, end to end; unsupported never publishes.
  const table = compatibilityTable([1, 2, 3], [1, 2]);
  for (const row of table) {
    const c = makeConsumer({ consumerVersion: row.reader, generation: 1, dedup_retention_ms: 3600000 });
    const o = c.receive(env({ id: `p${row.writer}${row.reader}`, version: row.writer, payload: { value: "1.00" }, seq: 1 }), { now: NOW });
    const expect = row.compatible ? DISPOSITION.APPLIED : DISPOSITION.QUARANTINED;
    check(`E4/6: writer ${row.writer} → reader ${row.reader} is ${expect}` + (row.compatible ? "" : " (unsupported_version) and never published"),
      o.disposition === expect && (row.compatible || (o.reason === QUARANTINE_REASON.UNSUPPORTED_VERSION && c.published().length === 0)), o);
  }
  const c = makeConsumer({ consumerVersion: 2, generation: 2, dedup_retention_ms: 3600000 });
  const old = c.receive(env({ id: "late", payload: { value: "1.00" }, seq: 1, recovery_generation: 1 }), { now: NOW });
  check("E4/6: a delayed message from an older recovery generation is held, not applied", old.disposition === DISPOSITION.HELD && old.reason === HELD_REASON.OLD_GENERATION && c.published().length === 0, old);
  const exp = c.receive(env({ id: "exp", payload: { value: "1.00" }, seq: 2, recovery_generation: 2, expires_at: "2026-12-16T11:00:00Z" }), { now: NOW });
  check("E4/6: an expired message is held with reason expired", exp.disposition === DISPOSITION.HELD && exp.reason === HELD_REASON.EXPIRED, exp);
}

// 7. Six permutations through the consumer, the duplicate on a fresh transport attempt id.
{
  const orig = env({ id: "o", payload: { value: "1.00", authorised: true }, seq: 1, attempt: "t1" });
  const corr = env({ id: "c", payload: { value: "1.25", authorised: true }, seq: 2, predecessor: "o", attempt: "t2" });
  const dup = env({ id: "o", payload: { value: "1.00", authorised: true }, seq: 1, attempt: "t3-fresh" });
  const perms = [[orig, corr, dup], [orig, dup, corr], [corr, orig, dup], [corr, dup, orig], [dup, orig, corr], [dup, corr, orig]];
  perms.forEach((p, i) => {
    const r = convergeStream(p, { now: NOW });
    const ok = r.result.decided && r.result.value === "1.25" && (r.effects.get("o") ?? 0) <= 1 && r.effects.get("c") === 1;
    check(`E4/7: consumer permutation ${i + 1} converges to 1.25 with each event applied at most once`, ok, { result: r.result, effects: [...r.effects] });
  });
  const rev = convergeStream([orig, corr, env({ id: "r", payload: { value: "1.00", authorised: true, reversal: true }, seq: 3, predecessor: "c", attempt: "t4" })], { now: NOW });
  check("E4/7: a later authorised reversal restores 1.00 with separate lineage", rev.result.value === "1.00" && rev.result.lineage === "separate", rev.result);
  // Attempt ids are per message: another event reusing attempt "t1" is not mistaken for a duplicate.
  const k = makeConsumer({ consumerVersion: 2, generation: 1, dedup_retention_ms: 3600000 });
  k.receive(orig, { now: NOW });
  const other = k.receive(env({ id: "x", payload: { value: "2.00" }, seq: 5, attempt: "t1" }), { now: NOW });
  check("E4/7: a different event that reuses an attempt id is still applied", other.effect === true && other.already === false, other);
  const changed = k.receive(env({ id: "o", payload: { value: "1.01", authorised: true }, seq: 1, attempt: "t9" }), { now: NOW });
  check("E4/7: a reused event id with changed bytes is a conflict, dead-lettered", changed.reason === QUARANTINE_REASON.CONFLICT_REUSED_IDENTITY && k.deadLetters().length === 1, changed);
}

// 8. Commit before acknowledgement; malformed beside valid; dead-letter redrive.
{
  const k = makeConsumer({ consumerVersion: 2, generation: 1, dedup_retention_ms: 3600000 });
  const a = env({ id: "a", payload: { value: "1" }, seq: 1, attempt: "s1" });
  const first = k.receive(a, { now: NOW, failBeforeAck: true });
  const again = k.receive({ ...a, attempt: "s2" }, { now: NOW });
  check("E4/8: commit then lost ack then redelivery leaves one business effect", first.effect && !first.acked && !again.effect && k.effects().get("a") === 1 && k.published().length === 1, k.outcomes());
  const bad = k.receive({ ...env({ id: "b", payload: { value: "2" }, seq: 4 }), schema: "nope" }, { now: NOW });
  const good = k.receive(env({ id: "c", payload: { value: "3" }, seq: 3 }), { now: NOW });
  check("E4/8: a malformed record beside valid ones keeps their progress", bad.reason === QUARANTINE_REASON.MALFORMED && good.effect && k.published().map((p) => p.id).join() === "a,c", k.published());
  const redriven = k.redrive((e) => ({ ...e, schema: "outbox-envelope/1", attempt: "s9" }), { now: NOW });
  const redriveAgain = k.redrive((e) => e, { now: NOW });
  check("E4/8: a fixed dead letter redrives once, and a second redrive has nothing to apply", redriven.length === 1 && redriven[0].effect === true && redriveAgain.length === 0 && k.effects().get("b") === 1, redriven);
}

// 9. Deploy order, rollback prohibition, redrive window arithmetic.
{
  check("E4/9: a v3 writer is refused while a v1 reader still runs", writerDeployAllowed({ writer: 3, readers: [1, 2] }).allowed === false, null);
  check("E4/9: a v3 writer is allowed once readers are v2 and v3", writerDeployAllowed({ writer: 3, readers: [2, 3] }).allowed === true, null);
  const blocked = rollbackAllowed({ to_reader: 1, outstanding: [{ version: 3 }, { version: 2 }] });
  check("E4/9: rollback to a v1 reader is prohibited while v3 work is outstanding", blocked.allowed === false && blocked.count === 1, blocked);
  check("E4/9: rollback is allowed once that work has drained", rollbackAllowed({ to_reader: 1, outstanding: [{ version: 2 }] }).allowed === true, null);
  const fits = redriveWindowFits({ max_retry_ms: 6 * 3600e3, max_redrive_ms: 48 * 3600e3, dedup_retention_ms: 7 * 86400e3, clock_skew_ms: 300e3 });
  check("E4/9: a 6 h retry + 48 h redrive window fits 7-day dedup retention", fits.fits === true && fits.margin_ms === 7 * 86400e3 - (54 * 3600e3 + 300e3), fits);
  check("E4/9: a window longer than retention does not fit", redriveWindowFits({ max_retry_ms: 6 * 3600e3, max_redrive_ms: 7 * 86400e3, dedup_retention_ms: 7 * 86400e3 }).fits === false, null);
  const first = env({ id: "r1", payload: { value: "1", wallet: "0xSYNTHETIC" }, seq: 3, attempt: "r1a", expires_at: "2026-12-18T00:00:00Z" });
  // r1 is first seen (held out of order) and then retried two hours later, past the 1 h retention.
  const pre = makeConsumer({ consumerVersion: 2, generation: 1, dedup_retention_ms: 3600e3 });
  pre.receive(env({ id: "base", payload: { value: "0" }, seq: 10, attempt: "b" }), { now: "2026-12-16T00:00:00Z" });
  const heldEarly = pre.receive(first, { now: "2026-12-16T00:00:00Z" }); // seq 3 < 10: held out_of_order, first seen now
  const heldLate = pre.receive({ ...first, attempt: "r1b" }, { now: "2026-12-16T02:00:00Z" });
  check("E4/9: a retry past the dedup retention window is held, not applied", heldEarly.reason === HELD_REASON.OUT_OF_ORDER && heldLate.disposition === DISPOSITION.HELD && heldLate.reason === HELD_REASON.BEYOND_REDRIVE_WINDOW, heldLate);
  check("E4/9: the held work carries a redacted operator procedure (no payload, no wallet)", heldLate.procedure && heldLate.procedure.steps.length === 4 && !JSON.stringify(heldLate.procedure).includes("0xSYNTHETIC") && heldLate.procedure.digest === first.digest, heldLate.procedure);
}

// 10. Transport retries must not change business ordering; malformed envelopes
// are quarantined independently of good work in the same stream.
{
  const c = makeConsumer({ consumerVersion: 2, generation: 1, dedup_retention_ms: 3600000 });
  const original = env({ id: "retry-original", payload: { value: "1.00" }, seq: 1 });
  c.receive(original, { now: NOW });
  const retry = c.receive({ ...original, attempt: "retry-fresh", seq: 100 }, { now: NOW });
  const correction = c.receive(env({ id: "retry-correction", payload: { value: "1.25" }, seq: 2 }), { now: NOW });
  check("E4/10: a duplicate with changed transport ordering cannot advance the business watermark",
    retry.effect === false && correction.effect === true && c.effects().get("retry-original") === 1, c.outcomes());

  const bad = env({ id: "bad-shape", payload: { value: "9" }, seq: 3 });
  const fixtures = [
    ["invalid expiry", { ...bad, expires_at: "bad-date" }, QUARANTINE_REASON.MALFORMED],
    ["invalid sequence", { ...bad, seq: "not-a-sequence" }, QUARANTINE_REASON.MALFORMED],
    ["missing payload", { ...bad, payload: undefined }, QUARANTINE_REASON.MALFORMED],
    ["contradictory bytes identity", { ...bad, bytes: "other" }, QUARANTINE_REASON.DIGEST_MISMATCH],
  ];
  for (const [name, message, reason] of fixtures) {
    const k = makeConsumer({ consumerVersion: 2, generation: 1, dedup_retention_ms: 3600000 });
    const result = k.receive(message, { now: NOW });
    const next = k.receive(env({ id: "valid-after", payload: { value: "1" }, seq: 1 }), { now: NOW });
    check("E4/10: " + name + " is quarantined and the following valid event progresses",
      result.disposition === DISPOSITION.QUARANTINED && result.reason === reason && !result.effect && next.effect && k.published().length === 1, k.outcomes());
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
