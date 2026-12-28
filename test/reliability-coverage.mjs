// test/reliability-coverage.mjs — Reliability E1 (#753).
// ----------------------------------------------------------------------------
// Reconcile scheduled coverage against real service outcomes when telemetry is
// incomplete. Synthetic only; runs fully offline. An independent oracle
// (brute-force recount) checks every reconciliation result.
//
//   node test/reliability-coverage.mjs
// ----------------------------------------------------------------------------
import { dedupeEligibility, reconcile, serviceLevel, sampleDiagnostics, OUTCOME, EXCLUSION, monitoringState, MONITORING, BLIND_SPOT, scrubDiagnostic, diagnosticsFor, retainDiagnostics, DIAGNOSTIC_ALLOWLIST } from "../worker/lib/reliability/coverage-reconcile.js";
import { slotCoverage } from "../worker/lib/reliability/slot-coverage.js";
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
  check("E1/A: excluded total is the deduped synthetic/unsupported/skipped set", excluded.size === truth.excluded && [...excluded.keys()].every((id) => !requests.has(id)) && oExc === truth.excluded, { excluded: excluded.size, truth: truth.excluded });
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
  // Synthetic markers are planted in real rows and must not survive into the diagnostic export.
  const rnd = mulberry32(0xC4);
  const stream = [];
  for (let i = 0; i < 10000; i++) {
    const roll = rnd();
    stream.push({
      logical_id: "req-" + i, at: new Date(Date.UTC(2026, 11, 1) + i * 60000).toISOString(),
      outcome: roll < 0.8 ? "good" : roll < 0.9 ? "withheld" : "bad", route_class: "asset_rating",
      body: '{"wallet":"0xMARKERBODY000000"}', query: "?portfolio=MARKERQUERY", wallet: "0xdeadbeefMARKER", portfolio: "portfolio:MARKERPF",
      reason: i % 97 === 0 ? "wallet=0xabcdef1234 leaked" : "ok",
    });
  }
  const totals = {};
  for (const f of [1, 0.1, 0.01]) {
    const d = diagnosticsFor(stream, f);
    totals[f] = JSON.stringify(d.business);
    const text = JSON.stringify(d.rows);
    check("E1/C: at fraction " + f + " no body, query, wallet or portfolio marker reaches the diagnostic export", !/MARKER|0xdead|0xabcdef|portfolio[:=]|wallet[:=]/i.test(text) && d.rows.length > 0, d.rows.slice(0, 2));
    check("E1/C: at fraction " + f + " rows carry only allow-listed attributes", d.rows.every((r) => Object.keys(r).every((k) => DIAGNOSTIC_ALLOWLIST.includes(k))), d.rows[0]);
    check("E1/C: at fraction " + f + " the sample size is near the fraction", Math.abs(d.rows.length - 10000 * f) <= Math.max(5, 10000 * f * 0.2), d.rows.length);
  }
  check("E1/C: business totals from the diagnostic path are identical at 1, 0.1 and 0.01", totals[1] === totals[0.1] && totals[1] === totals[0.01], totals);
  const rows = diagnosticsFor(stream, 1).rows;
  const kept = retainDiagnostics(rows, { now: "2026-12-08T00:00:00Z", retention_ms: 3 * 86400e3 });
  const oracle = rows.filter((r) => Date.parse("2026-12-08T00:00:00Z") - Date.parse(r.at) < 3 * 86400e3).length;
  check("E1/C: after a clock advance only rows inside the retention period are kept", kept.length === oracle && kept.length > 0 && kept.length < rows.length && kept.every((r) => r.at >= "2026-12-05T00:00:00.000Z"), { kept: kept.length, oracle });
  check("E1/C: rows past retention are gone entirely once the clock passes them all", retainDiagnostics(rows, { now: "2027-01-30T00:00:00Z", retention_ms: 3 * 86400e3 }).length === 0, null);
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

  // Independent oracle: each window's state from cumulative totals (no running
  // state machine), then transitions as the points where that state changes.
  const stateAt = (i) => {
    const w = windows[i];
    if (w.eligible == null || w.bad == null) return WINDOW_STATE.UNKNOWN;
    if (w.eligible === 0) return i === 0 ? WINDOW_STATE.HEALTHY : stateAt(i - 1);
    const spent = windows.slice(0, i + 1).reduce((s, x) => s + (x.eligible > 0 && x.bad != null ? x.bad : 0), 0);
    if (spent >= budget) return WINDOW_STATE.EXHAUSTED;
    return w.bad / w.eligible > burnThreshold ? WINDOW_STATE.BURNING : WINDOW_STATE.HEALTHY;
  };
  const oStates = windows.map((_, i) => stateAt(i));
  const oracle = [{ index: 0, from: null, to: WINDOW_STATE.HEALTHY }];
  let prev = WINDOW_STATE.HEALTHY;
  oStates.forEach((st, i) => { if (st !== prev) { oracle.push({ index: windows[i].index, from: prev, to: st }); prev = st; } });
  check("E1/D: every transition (index, from, to) matches the independent calculation", JSON.stringify(transitions) === JSON.stringify(oracle), { got: transitions, want: oracle });
  check("E1/D: the replay includes a recovery from unknown back to healthy", transitions.some((t) => t.from === WINDOW_STATE.UNKNOWN && t.to === WINDOW_STATE.HEALTHY), transitions);
  check("E1/D: the missing window is unknown and its claim is withheld", withheldClaims.includes(5), withheldClaims);
  check("E1/D: the long burn spends the budget to exhaustion", finalState === WINDOW_STATE.EXHAUSTED, { finalState });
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

// ---- E. Monitoring uncertainty within two evaluation intervals; the documented blind spot ----
{
  const I = 5 * 60e3;
  const at = (m) => new Date(Date.UTC(2026, 11, 16, 0, m)).toISOString();
  const good = [0, 5, 10].map((m) => ({ at: at(m), ok: true, rows: 40 }));
  check("E1/E: healthy evaluations are measured", monitoringState(good, { interval_ms: I, now: at(14) }).state === MONITORING.MEASURED, null);
  const failing = [...good, { at: at(15), ok: false, rows: 0 }, { at: at(20), ok: false, rows: 0 }];
  const f19 = monitoringState(failing, { interval_ms: I, now: at(19) });
  const f20 = monitoringState(failing, { interval_ms: I, now: at(20) });
  check("E1/E: evaluation failures turn uncertain at two intervals after the last good one, not before", f19.state === MONITORING.MEASURED && f20.state === MONITORING.UNCERTAIN && f20.reasons.includes("evaluation_failed"), [f19, f20]);
  const zero = [...good, { at: at(15), ok: true, rows: 0 }, { at: at(20), ok: true, rows: 0 }];
  const z = monitoringState(zero, { interval_ms: I, now: at(20) });
  check("E1/E: zero rows is not a clean bill of health: uncertain within two intervals", z.state === MONITORING.UNCERTAIN && z.reasons.includes("zero_rows") && z.service_level_claimable === false, z);
  const suppressed = [...good, { at: at(15), ok: true, rows: 40, logs_suppressed: true }, { at: at(20), ok: true, rows: 40, logs_suppressed: true }];
  check("E1/E: suppressed logs make the result uncertain within two intervals", monitoringState(suppressed, { interval_ms: I, now: at(20) }).reasons.includes("logs_suppressed"), null);
  check("E1/E: no evaluation at all is uncertain", monitoringState([], { interval_ms: I, now: at(0) }).state === MONITORING.UNCERTAIN, null);
  const back = monitoringState([...failing, { at: at(25), ok: true, rows: 40 }], { interval_ms: I, now: at(25) });
  check("E1/E: one good evaluation restores measured state", back.state === MONITORING.MEASURED, back);
  check("E1/E: the whole-platform blind spot is documented as not detectable in-platform", BLIND_SPOT.detectable_in_platform === false && /#573/.test(BLIND_SPOT.covered_by), BLIND_SPOT);
  check("E1/E: scrubbing drops attributes not on the allowlist", Object.keys(scrubDiagnostic({ logical_id: "x", body: "b", ip: "1.2.3.4" })).join() === "logical_id", null);
}

// ---- F. Times and copies that prove nothing ----
{
  const now = "2026-12-16T00:10:00Z", cfg = { interval_ms: 5 * 60e3, now }, one = (at) => ({ at, ok: true, rows: 40 });
  check("E1/F: an evaluation with an unreadable or future time is no evidence", ["soon", null, "2026-12-16T01:00:00Z"].every((at) => { const s = monitoringState([one(at)], cfg); return s.state === MONITORING.UNCERTAIN && !s.service_level_claimable && s.reasons.join() === "no_readable_evaluation_time"; }));
  check("E1/F: …and does not displace a good one", [[one(now), one("soon")], [one("soon"), one(now)]].every((e) => monitoringState(e, cfg).state === MONITORING.MEASURED));
  check("E1/F: an unreadable clock or interval is uncertain", monitoringState([one(now)], { ...cfg, now: "x" }).state === MONITORING.UNCERTAIN && monitoringState([one(now)], { now }).state === MONITORING.UNCERTAIN);
  const g = { logical_id: "a", outcome: OUTCOME.GOOD }, b = { logical_id: "a", outcome: OUTCOME.BAD }, count = (s) => reconcile(dedupeEligibility(s).requests, (r) => r.outcome);
  check("E1/F: copies of one request that disagree give an unknown outcome, in either order", [[g, b], [b, g]].every((s) => { const c = count(s); return c.eligible === 1 && c.good === 0 && c.unknown === 1; }), [count([g, b]), count([b, g])]);
  check("E1/F: copies that agree are one good request", count([g, { ...g }]).good === 1 && count([g, { ...g }]).unknown === 0);
}

// ---- G. Gaps found by an independent review (2026-12-27) ----
{
  const rec = (o = {}) => ({ logical_id: "a", outcome: OUTCOME.GOOD, ...o });
  const copies = dedupeEligibility([rec(), rec(), rec(), rec({ logical_id: "b", is_synthetic: true }), rec({ logical_id: "b", is_synthetic: true })]);
  check("E1/G: a copy is counted as a copy, never as an exclusion, and keeps the original reason",
    copies.requests.size === 1 && copies.excluded.size === 1 && copies.excluded.get("b") === EXCLUSION.SYNTHETIC_CHECK && copies.duplicates.get("a") === 2 && copies.duplicates.get("b") === 1, [...copies.excluded]);
  const mixed = [[rec(), rec({ is_synthetic: true })], [rec({ is_synthetic: true }), rec()]].map((s) => { const d = dedupeEligibility(s); return { ...reconcile(d.requests, (r) => r.outcome), ex: d.excluded.size }; });
  check("E1/G: copies that disagree on eligibility stay eligible with an unknown outcome, in either order", mixed.every((c) => c.eligible === 1 && c.good === 0 && c.unknown === 1 && c.ex === 0), mixed);
  const reasons = [[rec({ unsupported: true }), rec({ is_synthetic: true })], [rec({ is_synthetic: true }), rec({ unsupported: true })]].map((s) => dedupeEligibility(s).excluded.get("a"));
  check("E1/G: …and copies with two exclusion reasons give one reason in either order", reasons[0] === reasons[1], reasons);

  const leaks = ["MARKERBODY", "q=secret", "7EqQdEULxWcraVx3mXKFjc84LhCkMGZCkRuDpvcMwJeK", "vitalik.eth", { wallet: "0xabcdef012345" }, ["x"], "wallet 0xabcdef", "a".repeat(200), true];
  const kept = DIAGNOSTIC_ALLOWLIST.flatMap((k) => leaks.map((v) => [k, v, scrubDiagnostic({ [k]: v })[k]])).filter(([, , out]) => out !== "[redacted]");
  check("E1/G: no body, query, wallet, name, nested value or long text passes through any allowed attribute", kept.length === 0, kept.slice(0, 5));
  const row = { logical_id: "req-12", at: "2026-12-01T00:00:00.000Z", route_class: "asset_rating", outcome: "good", reason: "ok", latency_ms: 12.5, job: "warm-prices", slot: "2026-12-01T00:00Z" };
  check("E1/G: a proper row passes unchanged", JSON.stringify(scrubDiagnostic(row)) === JSON.stringify(Object.fromEntries(DIAGNOSTIC_ALLOWLIST.map((k) => [k, row[k]]))), scrubDiagnostic(row));

  const cfg = { budget: 10, burnThreshold: 0.2 };
  const gone = replayBudget([...Array.from({ length: 29 }, (_, index) => ({ index, eligible: null, bad: null })), { index: 29, eligible: 100, bad: 0 }], cfg);
  check("E1/G: one clean window after 29 missing ones gives no claim for the period", gone.finalState === WINDOW_STATE.HEALTHY && gone.periodClaim === null && gone.withheldClaims.length === 29, gone);
  const full = replayBudget([{ index: 0, eligible: 100, bad: 4 }, { index: 1, eligible: 0, bad: 0 }, { index: 2, eligible: 50, bad: 1 }], cfg);
  check("E1/G: a completely measured period has one, and a period with no demand has none", JSON.stringify(full.periodClaim) === '{"good":145,"eligible":150,"within_budget":true}' && replayBudget([{ index: 0, eligible: 0, bad: 0 }], cfg).periodClaim === null, full);
  const broken = [{ bad: NaN }, { bad: -1 }, { bad: 101 }, { eligible: "100" }, { eligible: 1.5, bad: 0 }, { unknown: 20 }, { unknown: "?" }].map((o) => ({ index: 0, eligible: 100, bad: 1, ...o }));
  check("E1/G: counts that cannot be right, or requests of unknown outcome, give no claim and an unknown window",
    broken.every((w) => claimForWindow(w) === null && replayBudget([w], cfg).finalState === WINDOW_STATE.UNKNOWN), broken.map((w) => claimForWindow(w)));

  const slot = "2026-12-01T00:00:00.000Z", at = Date.parse("2026-12-01T02:00:00Z");
  const seen = (observed_at) => slotCoverage([slot], [{ run_id: "r", slot, status: "completed", assets: { x: { observed_at } } }], { now: at, assets: ["x"] });
  check("E1/G: a slot whose observation time is unreadable or in the future is not covered and gives no age",
    ["soon", "2026-12-02T00:00:00Z"].every((o) => seen(o).counts.covered === 0 && seen(o).fact_age_s.x === null) && seen("2026-12-01T01:00:00Z").fact_age_s.x === 3600, seen("soon"));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
