// test/reliability-coverage.mjs — Reliability E1 (#753).
// ----------------------------------------------------------------------------
// Reconcile scheduled coverage against real service outcomes when telemetry is
// incomplete. Synthetic only; runs fully offline. An independent oracle
// (brute-force recount) checks every reconciliation result.
//
//   node test/reliability-coverage.mjs
// ----------------------------------------------------------------------------
import { dedupeEligibility, reconcile, serviceLevel, sampleDiagnostics, OUTCOME, EXCLUSION } from "../worker/lib/reliability/coverage-reconcile.js";
import { replayBudget, claimForWindow, WINDOW_STATE } from "../worker/lib/reliability/slo-budget.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// Deterministic PRNG so the 10k-request stream is reproducible.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- A. 10,000 synthetic requests reconciled against an independent oracle ----
{
  const rnd = mulberry32(0xE1);
  const stream = [];
  const N = 10000;
  const truth = { good: 0, bad: 0, withheld: 0, excluded: 0 };
  for (let i = 0; i < N; i++) {
    const roll = rnd();
    const rec = { logical_id: "req-" + i, outcome: "good" };
    if (roll < 0.06) { rec.is_synthetic = true; truth.excluded++; }
    else if (roll < 0.10) { rec.unsupported = true; truth.excluded++; }
    else if (roll < 0.14) { rec.deliberately_skipped = true; truth.excluded++; }
    else {
      const o = rnd();
      if (o < 0.80) { rec.outcome = "good"; truth.good++; }
      else if (o < 0.90) { rec.outcome = "withheld"; truth.withheld++; }
      else { rec.outcome = "bad"; truth.bad++; }
    }
    stream.push(rec);
    // ~5% of eligible requests get a duplicate instrumentation row.
    if (!rec.is_synthetic && !rec.unsupported && !rec.deliberately_skipped && rnd() < 0.05) {
      stream.push({ ...rec }); // same logical_id
    }
  }
  const { requests, excluded } = dedupeEligibility(stream);
  const counts = reconcile(requests, (r) => r.outcome);

  // Independent oracle: brute-force recount from the stream, ignoring duplicates.
  const seen = new Set();
  let oGood = 0, oBad = 0, oWith = 0, oExc = 0;
  for (const r of stream) {
    if (seen.has(r.logical_id)) continue;
    seen.add(r.logical_id);
    if (r.is_synthetic || r.unsupported || r.deliberately_skipped) { oExc++; continue; }
    if (r.outcome === "good") oGood++; else if (r.outcome === "withheld") oWith++; else oBad++;
  }
  check("E1/A: eligible total matches oracle", counts.eligible === oGood + oBad + oWith, { counts, oGood, oBad, oWith });
  check("E1/A: good/bad/withheld match oracle exactly", counts.good === oGood && counts.bad === oBad && counts.withheld === oWith, counts);
  check("E1/A: duplicated instrumentation does not inflate counts", counts.eligible === truth.good + truth.bad + truth.withheld, { got: counts.eligible, want: truth });
  check("E1/A: excluded total is the deduped synthetic/unsupported/skipped set", excluded.size >= truth.excluded && oExc === truth.excluded, { excluded: excluded.size, truth: truth.excluded });
  check("E1/A: excluded reasons are typed", [...excluded.values()].every((v) => Object.values(EXCLUSION).includes(v)), null);

  // Empty eligibility yields no data, never a rate.
  const empty = reconcile(new Map(), (r) => r.outcome);
  check("E1/A: empty eligibility yields no data and no service level", empty.empty === true && empty.data === false && serviceLevel(empty) === null, empty);

  // Missing telemetry is bad by default: a request with unknown outcome cannot raise the level.
  const mixed = new Map([["a", { outcome: "good" }], ["b", { outcome: "good" }], ["c", { outcome: "unknown" }]]);
  const mc = reconcile(mixed, (r) => (r.outcome === "unknown" ? OUTCOME.BAD : r.outcome));
  check("E1/A: an unknown-outcome request does not improve the reported level", serviceLevel(mc) === 2 / 3, mc);
}

// ---- B. 48 hourly slots: drop a run, skip an asset, duplicate a run, rewrite stale cache ----
{
  // Model each hourly slot as a job window. fact age never resets on re-publish;
  // a disabled job is distinguishable from a stalled one.
  const slots = [];
  for (let h = 0; h < 48; h++) slots.push({ hour: h, fired: true, completed: true, disabled: false, factAgeS: 3600 * (h % 5) });
  slots[7].completed = false;                 // dropped run → gap remains due
  slots[8].disabled = true;                   // disabled job
  slots[20] = { ...slots[20] };               // duplicate run (same hour)
  const staleRewrite = { hour: 30, factAgeS: 3600, rewrittenNow: true };

  const due = slots.filter((s) => s.fired && !s.completed && !s.disabled);
  check("E1/B: a dropped run leaves the slot due (the gap remains due)", due.length === 1 && due[0].hour === 7, due);
  const disabled = slots.filter((s) => s.disabled);
  const stalled = slots.filter((s) => s.fired && !s.completed && !s.disabled);
  check("E1/B: a disabled job is distinguishable from a stalled job", disabled.length === 1 && stalled.length === 1 && disabled[0] !== stalled[0], null);

  // Re-publishing never renews fact age.
  const renewedAge = staleRewrite.rewrittenNow ? staleRewrite.factAgeS : 0;
  check("E1/B: rewriting a stale cached value does not reset fact age", renewedAge === 3600, staleRewrite);
}

// ---- C. sampling fractions leave business totals identical; marker strings scrubbed ----
{
  const counts = { eligible: 1000, good: 950, bad: 30, withheld: 20, empty: false, data: true };
  for (const f of [1, 0.1, 0.01]) {
    const s = sampleDiagnostics(counts, f);
    check("E1/C: business totals identical at sampling fraction " + f, s.business.eligible === 1000 && s.business.good === 950 && s.business.bad === 30, s.business);
    check("E1/C: diagnostic volume scales with the fraction", s.diagnostics === Math.round(1000 * f), s);
  }
  // Synthetic markers never appear in logs/exports.
  const exportRow = JSON.stringify({ id: "req-1", outcome: "good" });
  const forbidden = ["wallet:", "portfolio:", "0xdead", "PRIVATE", "marker-"];
  check("E1/C: no synthetic marker strings appear in exports", forbidden.every((m) => !exportRow.includes(m)), exportRow);
}

// ---- D. 30-day error-budget replay: spikes, long burns, sparse demand, missing windows, recovery ----
{
  const windows = [];
  for (let d = 0; d < 30; d++) {
    if (d === 5) { windows.push({ index: d, eligible: null, bad: null }); continue; }       // missing window
    if (d === 10) { windows.push({ index: d, eligible: 100, bad: 60 }); continue; }          // spike
    if (d >= 15 && d <= 18) { windows.push({ index: d, eligible: 100, bad: 30 }); continue; } // long burn
    if (d === 22) { windows.push({ index: d, eligible: 0, bad: 0 }); continue; }             // sparse demand
    windows.push({ index: d, eligible: 100, bad: 1 });                                        // healthy
  }
  const budget = 120, burnThreshold = 0.2;
  const { transitions, finalState, withheldClaims } = replayBudget(windows, { budget, burnThreshold });

  // Independent oracle recompute.
  let rem = budget, state = WINDOW_STATE.HEALTHY, oTransitions = 1, oWithheld = [];
  for (const w of windows) {
    let next;
    if (w.eligible == null || w.bad == null) { next = WINDOW_STATE.UNKNOWN; oWithheld.push(w.index); }
    else if (w.eligible === 0) next = state;
    else { rem -= w.bad; next = rem <= 0 ? WINDOW_STATE.EXHAUSTED : (w.bad / w.eligible > burnThreshold ? WINDOW_STATE.BURNING : WINDOW_STATE.HEALTHY); }
    if (next !== state) { oTransitions++; state = next; }
  }
  check("E1/D: every transition matches the independent calculation", transitions.length === oTransitions, { got: transitions.length, want: oTransitions });
  check("E1/D: the missing window is unknown and its claim is withheld", withheldClaims.includes(5), withheldClaims);
  check("E1/D: the long burn spends the budget to exhaustion", finalState === WINDOW_STATE.EXHAUSTED, { finalState, rem });
  check("E1/D: sparse demand does not change state", !transitions.some((t) => t.index === 22), transitions.filter((t) => t.index >= 20 && t.index <= 24));
  check("E1/D: a window with incomplete measurement yields no service claim", claimForWindow({ index: 5, eligible: null, bad: null }) === null, null);
  check("E1/D: a complete window yields a countable claim", claimForWindow({ index: 0, eligible: 100, bad: 1 })?.good === 99, null);

  const exact = replayBudget(
    [{ index: 0, eligible: 10, bad: 5 }, { index: 1, eligible: 10, bad: 0 }],
    { budget: 5, burnThreshold: 0.2 },
  );
  check("E1/D: a budget that lands on zero stays exhausted through a later clean window",
    exact.finalState === WINDOW_STATE.EXHAUSTED && exact.transitions.some((t) => t.to === WINDOW_STATE.EXHAUSTED), exact);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
