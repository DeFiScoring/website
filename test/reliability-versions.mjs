// test/reliability-versions.mjs — Reliability E4 (#756).
// ----------------------------------------------------------------------------
// Mixed-version job compatibility and correction order across retries and
// rollback. Offline; every producer/consumer/message is synthetic.
//
//   node test/reliability-versions.mjs
// ----------------------------------------------------------------------------
import { classify, applyMessage, converge, supportedPair, DISPOSITION, QUARANTINE_REASON, HELD_REASON } from "../worker/lib/reliability/version-compat.js";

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

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
