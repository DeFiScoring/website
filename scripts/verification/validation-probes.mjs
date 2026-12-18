#!/usr/bin/env node
// Probes for the 50 residual validation checks across #246, #248–#254, #511,
// #748, #772, #773, #793, #794 and #801–#831 (S14 batch 6).
//
//   node scripts/verification/validation-probes.mjs [--root DIR] [--json]
//
// Two kinds of evidence, both recorded per check:
//   suite   the named suites are run in the tree under the network guard, and
//           every listed pattern must match a PASS line of that suite. The
//           check names are cited as evidence. A suite that exits non-zero
//           fails the probe.
//   direct  the probe calls the tree's own module with its own synthetic
//           inputs, independent of the suites.
// A probe ends as pass, finding (the property does not hold, or nothing in
// the tree shows it) or not_run (a module or suite the check needs is not in
// this tree; named in the evidence). No provider or network is called.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : path.join(here, "..", ".."));
const has = (rel) => existsSync(path.join(ROOT, rel));
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const env0 = { ...process.env, DEFI_NET_GUARD: "enforce" };
delete env0.GITHUB_STEP_SUMMARY;

const suiteCache = new Map();
function suite(name) {
  if (suiteCache.has(name)) return suiteCache.get(name);
  const file = `test/${name}.mjs`;
  let r;
  if (!has(file)) r = { missing: true, pass: [] };
  else {
    const pre = has("test/lib/net-guard.mjs") ? ["--no-warnings", "--import", path.join(ROOT, "test/lib/net-guard.mjs")] : ["--no-warnings"];
    const p = spawnSync(process.execPath, [...pre, file], { cwd: ROOT, env: env0, encoding: "utf8", timeout: 600_000, maxBuffer: 64 << 20 });
    const out = (p.stdout || "") + (p.stderr || "");
    r = { code: p.status, pass: out.split("\n").filter((l) => /^\s*(PASS\b|✓)/.test(l)).map((l) => l.replace(/^\s*(PASS|✓)\s+/, "").trim()) };
  }
  suiteCache.set(name, r);
  return r;
}
/** Every pattern must match a PASS line of its suite. Returns { status, evidence }. */
function traced(spec) {
  const cited = [], missing = [], notRun = [];
  for (const [name, patterns] of Object.entries(spec)) {
    const s = suite(name);
    if (s.missing) { notRun.push(`test/${name}.mjs`); continue; }
    if (s.code !== 0) { missing.push(`${name} exits ${s.code}`); continue; }
    for (const re of patterns) {
      const hit = s.pass.find((l) => re.test(l));
      if (hit) cited.push(`${name}: "${hit.slice(0, 110)}"`); else missing.push(`${name}: no passing check matches ${re}`);
    }
  }
  if (missing.length) return { status: "finding", evidence: missing.join("; ") + (cited.length ? ` | holds: ${cited.join("; ")}` : "") };
  if (notRun.length && !cited.length) return { status: "not_run", evidence: `not in this tree: ${notRun.join(", ")}` };
  return { status: "pass", evidence: cited.join("; ") + (notRun.length ? ` | not in this tree: ${notRun.join(", ")}` : "") };
}
const combine = (...rs) => {
  const st = rs.some((r) => r.status === "finding") ? "finding" : rs.every((r) => r.status === "not_run") ? "not_run" : "pass";
  return { status: st, evidence: rs.map((r) => r.evidence).join(" || ") };
};

const results = [];
async function probe(n, issue, title, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = { status: "finding", evidence: `probe threw: ${e.message}` }; }
  results.push({ n, issue, title, ...r });
  console.log(`${r.status.padEnd(7)} ${String(n).padStart(2)}  ${issue.padEnd(12)} ${title}\n          ${r.evidence}`);
}

// ── Cohorts (#748, #772, #794, #253) ─────────────────────────────────────────
await probe(1, "#748 #772", "each validation cohort has a frozen definition", () => traced({
  "outcome-cohort": [/sealed plan hash is stable/], "risk-rare-event": [/pre-registration is frozen and hashed/, /trimmed cohort are refused/],
  "validation-benchmark": [/frozen cohort: 30 subjects .* manifest hash/], "lending-pilot": [/#794 preregistration seals/],
}));
await probe(2, "#748", "inclusion decisions are made without outcome labels", () => traced({
  "outcome-cohort": [/registers every required field before predictions are first seen/, /registering after predictions were inspected is refused/, /reviewer packet carries no prediction, score, outcome/],
  "lending-pilot": [/#794 registering after labels mature is refused/],
}));
await probe(3, "#748 #794", "excluded cases keep their exclusion reasons", () => traced({
  "outcome-cohort": [/exclusion reasons are recorded per episode/, /every input episode appears exactly once/], "lending-pilot": [/#794 exclusions are reasoned/],
}));
await probe(4, "#748 #249", "missing outcomes stay censored, not relabelled", () => traced({
  "outcome-cohort": [/unknown outcomes never contribute confirmed non-events/, /horizon runs past the data end is censored/],
  "risk-rare-event": [/censored observation is never a clean non-event/], outcomes: [/censored, not a false alarm/], "lending-pilot": [/#794 unresolved is never success/],
}));
await probe(5, "#748", "closed positions are retained in cohort accounting", () => traced({
  "outcome-cohort": [/repaid, closed, unscored, unresolved, censored and delisted episodes all survive ingestion/, /ledger balances exactly/],
}));
await probe(6, "#748 #253 #794", "cohort membership can be reconstructed as of its freeze date", () => traced({
  "outcome-cohort": [/replay: rebuilding from the fixture reproduces the recorded cohort digest/],
  "validation-benchmark-rehearsal": [/restatement ingested after the freeze moves nothing/, /rerun reproduces lineage_hash/], "lending-pilot": [/#794 a second reader reproduces/],
}));

// ── Walk-forward and look-ahead (#248, #251, #511) ───────────────────────────
await probe(7, "#248 #772", "train and evaluation periods do not overlap", () => traced({
  "walk-forward": [/embargo shorter than the outcome horizon is refused/, /test window inside the embargo is refused/, /fit that reads past its fold's training end fails/],
  "risk-rare-event": [/event group overlapping folds/],
}));
await probe(8, "#248 #511 #772", "time-series features use only information available at prediction time", () => traced({
  "walk-forward": [/through the as-of interface the leak is unreachable/], "validation-tail-risk": [/every decision is computed from its own as-of view/],
  "risk-rare-event": [/known_at|feature.*(after|before).*prediction|prediction.time/i], "outcome-cohort": [/feature first known after the cutoff is not a predictor/],
}));
await probe(9, "#251 #248", "supply corrections do not introduce look-ahead bias", async () => {
  if (!has("validation/lib/pit-archive.js") || !has("validation/lib/baselines.js")) return { status: "not_run", evidence: "no archive or baselines module" };
  const { admit, buildArchive } = await imp("validation/lib/pit-archive.js");
  const { marketCapBaseline } = await imp("validation/lib/baselines.js");
  const ids = ["ast_0000000000000000000000000a", "ast_0000000000000000000000000b"];
  const obs = (subject_id, value, observed_at, ingested_at) => admit({ kind: "observation", subject_id, source: "src_probe", dataset: "circulating_market_cap_usd", observed_at, effective_date: observed_at.slice(0, 10), unit: "USD", value, status: "observed", storage_class: "full", ingested_at });
  const raw = [
    ...ids.map((s) => admit({ kind: "membership", universe: "probe", subject_id: s, valid_from: "2026-01-01", ingested_at: "2026-01-01T00:00:00.000Z" })),
    obs(ids[0], "300", "2026-01-11T00:00:00.000Z", "2026-01-11T01:00:00.000Z"),
    obs(ids[1], "200", "2026-01-11T00:00:00.000Z", "2026-01-11T01:00:00.000Z"),
    // A supply correction to the same observation, ingested after the decision: it cuts a's cap and flips the order.
    obs(ids[0], "100", "2026-01-11T00:00:00.000Z", "2026-01-12T00:00:00.000Z"),
  ];
  const archive = buildArchive(raw);
  const at = (t) => marketCapBaseline(archive, { universe: "probe", decision_time: t }).ranked.map((r) => r.subject_id);
  const before = at("2026-01-11T12:00:00.000Z"), after = at("2026-01-12T06:00:00.000Z");
  // The baseline ranks the smallest capitalisation first. As of the decision a
  // (300) ranks behind b (200); the correction (a = 100) applies only once ingested.
  const ok = before[0] === ids[1] && after[0] === ids[0];
  const t = traced({ "walk-forward": [/later restatement does not change what a decision before it saw/], "validation-tail-risk": [/restatement ingested after as_of does not change the result/] });
  return combine({ status: ok ? "pass" : "finding", evidence: `direct: a supply correction (a: 300 → 100) ingested after the decision leaves the decision-time ranking ${JSON.stringify(before.map((x) => x.slice(-1)))} unchanged and applies only from its ingestion ${JSON.stringify(after.map((x) => x.slice(-1)))}` }, t);
});
await probe(10, "#248 #253", "delisted assets remain in survivorship checks", () => traced({
  "walk-forward": [/includes the subjects that were later delisted/, /survivors-only run gives a visibly different result/],
  "validation-benchmark": [/frozen cohort includes the subject later delisted/], "risk-rare-event": [/survivorship|universe/i],
}));
await probe(11, "#248", "results are reported by class and regime", () => traced({
  "walk-forward": [/per-class and per-regime cells/, /both regimes occur/, /unfrozen regime definitions refuse to run/],
}));
await probe(12, "#511 #248", "short histories follow the defined rule", () => traced({
  "validation-tail-risk": [/short history \(30 returns\): full-model methods abstain/, /labelled fallback with low confidence/, /GARCH-family methods never fall back/],
  "walk-forward": [/cells below the minimum counts show insufficient/],
}));

// ── Warnings (#249, #772) ───────────────────────────────────────────────────
await probe(13, "#249", "warning events use a fixed outcome window", () => traced({
  outcomes: [/has source, threshold, horizon, classes and exclusions/, /no event inside the horizon is a false alarm/, /every metric carries its horizon and data range/],
}));
const denomProbe = async (which) => {
  if (!has("scripts/validation/outcomes.mjs")) return { status: "not_run", evidence: "no outcomes module" };
  const { warningMetrics } = await imp("scripts/validation/outcomes.mjs");
  const t = (d) => new Date(Date.UTC(2026, 0, 1) + d * 3600_000).toISOString();
  const m = warningMetrics({ warnings: [{ subject: "A", t: t(10) }, { subject: "B", t: t(20) }], events: [{ subject: "A", start: t(40) }, { subject: "C", start: t(60) }], abstentions: [], horizon_seconds: 7 * 86400, dedupe_seconds: 3600, data_range: { start: t(0), end: t(800) }, min_events: 1 });
  const d = m.denominators?.[which];
  const want = which === "missed_share" ? ["events", m.counts.events] : ["warnings", m.counts.warnings];
  const ok = d && d.denominator === want[0] && d.denominator_count === want[1] && m.rates[which] === m.counts[which === "missed_share" ? "missed" : "false_alarms"] / want[1];
  const direct = { status: ok ? "pass" : "finding", evidence: ok ? `direct: warningMetrics names ${which} = ${d.numerator}/${d.denominator} (${m.rates[which]} = ${m.counts[which === "missed_share" ? "missed" : "false_alarms"]}/${want[1]})` : `direct: warningMetrics rates ${JSON.stringify(m.rates)} carry no named denominator` };
  return combine(direct, traced({ "risk-rare-event": [/rates use fixed denominators/] }));
};
await probe(14, "#249 #772", "false-alarm rates name their denominator", () => denomProbe("false_alarm_share"));
await probe(15, "#249 #772", "missed-event rates name their denominator", () => denomProbe("missed_share"));
await probe(16, "#249 #772", "lead time is measured the same way for every case", () => traced({
  outcomes: [/3 days before an event gives a 72-hour lead/, /after the event starts counts as missed, not as a zero-lead success/, /lead time is a distribution/],
  "risk-rare-event": [/score made after its event is not a warning and has no lead time/],
}));

// ── Calibration, intervals, tail risk (#248, #251, #511) ─────────────────────
await probe(17, "#772 #248", "calibration rules are chosen before comparing challengers", async () => {
  if (!has("scripts/validation/rare-event.mjs")) return { status: "not_run", evidence: "no rare-event harness" };
  const RE = await imp("scripts/validation/rare-event.mjs");
  const base = { endpoint: "e", baseline: "b", challengers: ["c"], eligibility_version: "v", horizon_days: 30, decision_costs: {}, registered_at: "2026-12-01T00:00:00Z", cohort_ids: ["o1", "o2"] };
  let refused = false; try { RE.preRegister(base); } catch { refused = true; }
  if (!refused || !RE.registeredCalibration) return { status: "finding", evidence: "direct: preRegister accepts a registration with no calibration rule; calibration bins are chosen at comparison time" };
  const reg = RE.preRegister({ ...base, calibration_rule: { method: "equal_width_bins", bins: 4 } });
  const cal = RE.registeredCalibration(reg, [{ p: 0.2, y: 0 }, { p: 0.8, y: 1 }]);
  let swapped = ""; try { RE.decisionRecord({ registration: reg, results: { calibration: { ...cal, rule_hash: "sha256:x" } }, replay_hash: "r", decision: "collect_more_evidence", rationale: "Paired scores on the cohort.", cohort_ids: ["o1", "o2"] }); } catch (e) { swapped = e.message; }
  const ok = cal.bins.length === 4 && /calibration_rule_changed_after_registration/.test(swapped);
  return combine({ status: ok ? "pass" : "finding", evidence: `direct: a registration without a calibration rule is refused; calibration runs under the registered 4 bins; a result under another rule is refused (${ok})` },
    traced({ "outcome-cohort": [/calibration is blocked with descriptive bounds/], "validation-benchmark": [/changing a rule fixed before collection changes the table hash/] }));
});
await probe(18, "#251 #511", "uncertainty intervals use the stated method", () => traced({
  "baseline-comparison": [/interval states its method, level, resamples and seed/, /interval low ≤ point estimate ≤ high/],
  "validation-tail-risk": [/states both intervals and a verdict from the stated rule/, /95% interval contains it/],
}));
await probe(19, "#511", "Expected Shortfall states horizon and confidence level", () => traced({
  "validation-tail-risk": [/every emitted figure carries horizon, level, method, window and data range/, /figure without horizon or data range is rejected/, /ES ≥ VaR/],
}));
await probe(20, "#511", "tail-risk exceedances are tested out of sample", () => traced({
  "validation-tail-risk": [/backtest: 400 one-step decisions scored/, /every decision is computed from its own as-of view/, /Kupiec, Christoffersen and the McNeil–Frey ES test/, /below the minimum backtest length: counts only/],
}));
await probe(21, "#511", "conditional-volatility candidates use the same return series", async () => {
  if (!has("scripts/validation/tail-risk.mjs")) return { status: "not_run", evidence: "no tail-risk module" };
  const T = await imp("scripts/validation/tail-risk.mjs");
  const entries = T.toEntries("SYN-PROBE", T.simulate({ kind: "garch", omega: 2e-6, alpha: 0.08, beta: 0.9 }, 1300, 77));
  const last = entries.reduce((a, e) => (e.ingested_at > a ? e.ingested_at : a), "");
  const r = T.tailRiskAt(entries, { subject_id: "SYN-PROBE", as_of: new Date(Date.parse(last) + 12 * 3600_000).toISOString() });
  const figs = Object.entries(r.methods).filter(([, v]) => v.state === "assessed").flatMap(([m, v]) => (v.figures || []).map((f) => ({ m, w: f.window_days ?? f.window, d: JSON.stringify(f.data_range), h: f.horizon_days ?? f.horizon })));
  const keys = new Set(figs.map((f) => `${f.w}|${f.d}|${f.h}`));
  const methods = new Set(figs.map((f) => f.m));
  const ok = figs.length > 0 && keys.size === 1 && methods.size >= 3;
  return { status: ok ? "pass" : "finding", evidence: `direct: ${methods.size} assessed methods (${[...methods].join(", ")}) emit ${figs.length} figures over ${keys.size} distinct (window, data range, horizon) combination(s): ${[...keys][0]}` };
});
await probe(22, "#251 #773", "model baselines use comparable coverage", () => traced({
  "baseline-comparison": [/panels share subjects, dates and outcome labels/, /comparison is paired/, /abstentions are kept in the panel and excluded from the metric/],
  "risk-alert-bias": [/coverage is matched \(or flagged\) before comparing/],
}));
await probe(23, "#251 #511", "simple baselines stay available for challenger comparisons", () => traced({
  "validation-baselines": [/baseline\.liquidity@1/, /baseline\.volatility@1/, /baseline\.market_cap@1/, /same archive and descriptor give byte-identical output/],
  "baseline-comparison": [/beats all three baselines/], "validation-tail-risk": [/comparing the baseline with itself never claims improvement/],
}));

// ── Robustness (#250) ───────────────────────────────────────────────────────
await probe(24, "#250", "robustness tests include provider outage", () => traced({
  "validation-stability": [/outage: 4 inputs x 6 modes/, /six modes are timeout, error, empty, malformed, partial, conflicting/, /substitutes zeros is caught/],
}));
await probe(25, "#250", "robustness tests include stale-data quarantine", () => traced({
  "validation-stability": [/quarantine: inputs excluded exactly past budget/, /keeps using aged inputs is caught/],
}));
await probe(26, "#250", "cosmetic currency changes leave persisted risk unchanged", () => traced({
  "validation-stability": [/severity, band, rank and snapshot hash identical across USD\/EUR\/JPY/, /converts an input by display FX is caught/],
  currency: [/same holdings asked for in JPY score the same portfolio pillar/],
}));
await probe(27, "#250", "market shocks do not silently change cohort membership", async () => {
  if (!has("validation/lib/invariants.js")) return { status: "not_run", evidence: "no invariants module" };
  const I = await imp("validation/lib/invariants.js");
  if (!I.checkShockMembership) return { status: "finding", evidence: "direct: no membership check under shock; rankCohort() drops abstaining subjects without listing them, so a shock can shrink the ranked cohort silently" };
  const F = await imp("validation/fixtures/stability/toy-model.mjs");
  const gone = { status: "unavailable", value: null, reason: "provider_outage", source: "src_fixture" };
  const shocks = [...F.SHOCKS, { name: "inputs_unreported", apply: (i, m) => (m >= 0.5 ? { ...i, depth: gone, volatility: gone } : i) }];
  const good = I.checkShockMembership(F.model, F.COHORT, shocks, F.MAGNITUDES, { now: F.NOW });
  const silent = I.checkShockMembership(F.model, F.COHORT, shocks, F.MAGNITUDES, { now: F.NOW }, { rank: (m, c, ctx) => ({ ranked: I.rankCohort(m, c, ctx) }) });
  const ok = good.ok && !silent.ok;
  return { status: ok ? "pass" : "finding", evidence: `direct: across ${good.points.length} shock points every one of ${good.members} members is ranked or abstains with reasons (${good.ok}); a ranking that drops abstainers is caught at ${silent.failures.length} points (${!silent.ok})` };
});

// ── Release gates (#246) ────────────────────────────────────────────────────
const gateMod = async () => (has("scripts/release-gates.mjs") ? imp("scripts/release-gates.mjs") : null);
await probe(28, "#246", "release gates have measurable pass thresholds", async () => {
  const G = await gateMod(); if (!G?.GATE_POLICY) return { status: "not_run", evidence: "no gate policy" };
  const rows = Object.entries(G.GATE_POLICY).map(([k, v]) => [k, v.calibration]);
  const unset = rows.filter(([, c]) => !/exact/.test(String(c)));
  const t = traced({ "release-contract": [/every gate has a stage, calibration and maximum evidence age/] });
  return combine({ status: unset.length ? "finding" : "pass", evidence: `direct: ${rows.length - unset.length}/${rows.length} gates have an exact threshold; without a measured threshold: ${unset.map(([k, c]) => `${k} ("${c}")`).join(", ") || "none"}` }, t);
});
await probe(29, "#246", "each gate has a named evidence producer", async () => {
  const G = await gateMod(); if (!G?.GATE_POLICY) return { status: "not_run", evidence: "no gate policy" };
  const none = Object.entries(G.GATE_POLICY).filter(([, v]) => !v.cost?.runs || /no .*producer|not yet emitted/i.test(v.cost?.note || "")).map(([k, v]) => `${k} (${v.cost?.note || "no note"})`);
  const field = Object.values(G.GATE_POLICY).some((v) => "producer" in v);
  return { status: none.length ? "finding" : "pass", evidence: `direct: GATE_POLICY ${field ? "has" : "has no"} producer field; gates with no producer feeding evidence: ${none.join("; ") || "none"}` };
});
await probe(30, "#246", "each gate can fail on its own", async () => {
  const G = await gateMod(); if (!G?.evaluate || !has("test/fixtures/release-contract/pass.json")) return { status: "not_run", evidence: "no evaluator or pass fixture" };
  const pass = JSON.parse(read("test/fixtures/release-contract/pass.json"));
  const base = G.evaluate(pass);
  const rows = G.GATES.map((g) => g.key ?? g).map((k) => { const b = JSON.parse(JSON.stringify(pass)); b.gates[k] = {}; const r = G.evaluate(b); return [k, JSON.stringify(r.blocking) === JSON.stringify([k])]; });
  const ok = base.blocking.length === 0 && rows.every(([, v]) => v);
  return combine({ status: ok ? "pass" : "finding", evidence: `direct: from a passing bundle, emptying one gate's evidence blocks exactly that gate for ${rows.filter(([, v]) => v).length}/${rows.length} gates` },
    traced({ "release-contract": [/waiver: an expired waiver fails the gate/, /flag off: gate is not applicable, stated/] }));
});
await probe(31, "#246", "gate calibration is documented before deployment", async () => {
  const doc = has("docs/release-gates/evaluation-2026-12-14.md") ? read("docs/release-gates/evaluation-2026-12-14.md") : "";
  const ok = /\*\*Calibration:\*\* gates 1–4 are exact/.test(doc);
  const G = await gateMod();
  const all = G?.GATE_POLICY && Object.values(G.GATE_POLICY).every((v) => v.calibration && v.stage);
  return { status: ok && all ? "pass" : "finding", evidence: `the evaluation record states the calibration rule (gates 1–4 exact, 5–6 unset until a baseline): ${ok}; every gate in GATE_POLICY records its calibration and stage: ${!!all}; no gate is wired into deploy (report-only)` };
});

// ── Peer comparison and objectives (#253, #254) ─────────────────────────────
await probe(32, "#253", "peer-product claims use frozen, comparable features", () => traced({
  "validation-benchmark": [/frozen cohort: 30 subjects/, /reproduces the table hash/, /product order does not change the table/, /without a recorded terms review is not assessed/],
}));
await probe(33, "#253", "unsubstantiated comparisons are blocked from publication", () => traced({
  "validation-benchmark": [/site copy \(\d+ pages\): no comparative claim without a linked comparison record/, /no owner approval → internal_only/, /omitting an unfavourable cell/],
  "validation-benchmark-rehearsal": [/stays internal_only without owner approval/],
}));
await probe(34, "#254", "freshness targets derive from measured baselines", () => traced({
  "validation-ops-metrics": [/no new numeric service target without a linked baseline/],
  "health-baseline": [/thresholds are reported as in use and provisional, unchanged/, /null or not_yet_set objective never reads met/],
}));
await probe(35, "#254", "service objectives are separate from model-accuracy claims", async () => {
  const t = traced({ "health-baseline": [/objective's own on_miss applies/], outcomes: [/spec doc makes no forecast or accuracy claim/], "walk-forward": [/lint catches forward-looking and accuracy claims/] });
  if (!has("validation/lib/objectives.js")) return t;
  const O = await imp("validation/lib/objectives.js");
  const src = read("validation/lib/objectives.js");
  const accuracyMetric = /accuracy|brier|auc|precision|recall/i.test(src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""));
  return combine({ status: accuracyMetric ? "finding" : "pass", evidence: `direct: validation/lib/objectives.js (states ${(O.ATTAINMENT_STATES || []).join("/")}) defines no accuracy, precision or calibration metric: ${!accuracyMetric}` }, t);
});

// ── Qualification (#793, #794) ──────────────────────────────────────────────
await probe(36, "#793", "the cost model states traffic and retention assumptions", async () => {
  const f = "docs/architecture/pilot-cost-profiles.json";
  if (!has(f)) return { status: "not_run", evidence: `${f} is not in this tree (it is in #884)` };
  const j = JSON.parse(read(f));
  const traffic = j.profiles.every((p) => p.usage?.worker_requests && p.monthly_growth != null);
  const text = JSON.stringify(j);
  const retention = /\b(retention|retained|retention_days|ttl)\b|"(d1|r2)_storage_gb"/i.test(text);
  return { status: traffic && retention ? "pass" : "finding", evidence: `traffic per profile (monthly requests and growth): ${traffic}; retention period or stored GB per profile: ${retention}${retention ? "" : " (no retention assumption, so storage cost is absent from the totals)"}` };
});
await probe(37, "#794", "the historical cohort documents masked-loss limits", async () => {
  if (!has("worker/lib/lending/cohort-study.js")) return { status: "not_run", evidence: "no cohort-study module (it is in #955)" };
  const CS = await imp("worker/lib/lending/cohort-study.js");
  const doc = has("docs/data-contracts/lending-pilot-fixtures.md") ? read("docs/data-contracts/lending-pilot-fixtures.md") : "";
  if (!CS.maskedLossLimits) return { status: "finding", evidence: "direct: runStudy reports outcomes but no masked-loss bounds; the contract doc does not mention masked loss" };
  const fx = JSON.parse(read("test/fixtures/lending-pilot/cohort-slice.json"));
  const r = CS.runStudy(CS.preregister(fx.prereg), fx.slice);
  const m = r.masked_loss;
  const ok = m && m.amount === null && m.loss_positions.lower <= m.loss_positions.upper && /Masked-loss limits/.test(doc);
  return combine({ status: ok ? "pass" : "finding", evidence: `direct: loss-bearing positions bounded ${m?.loss_positions.lower}–${m?.loss_positions.upper}, amount ${m?.amount}, estimate ${m?.estimate}; contract doc has a masked-loss section: ${/Masked-loss limits/.test(doc)}` },
    traced({ "lending-pilot": [/#794 masked loss: no loss amount is inferred/] }));
});

// ── Studies (#801–#808) ─────────────────────────────────────────────────────
await probe(38, "#801", "completed use is distinguished from stated purchase intent", () => traced({
  "risk-wtp-study": [/stated willingness, accepted scope, payment and renewal stay distinct/, /claimed payment without a dated record counts as intent/, /proceed decision on intent alone says so/],
}));
await probe(39, "#802", "report retrieval is measured without collecting client holdings", () => traced({
  "risk-review-telemetry": [/address, balance field or free-text note is refused/, /holdings cannot ride in scope_hash/, /ENS, Bitcoin and base58 addresses are refused/, /completed and retrievable are measured separately/],
}));
await probe(40, "#803", "independent consumers receive identical correction history", () => traced({
  "risk-reconstruction": [/same current revisions in every delivery order/, /withdrawn revision restores the previous one and history is preserved/, /consumers import nothing from each other/, /zero critical mismatches/],
}));
await probe(41, "#804", "reviewers are independent of the evaluated explanation", () => traced({
  "risk-explanation-eval": [/rater packet hides arm, provider and cost/, /carries the arm is refused as unblinded/, /one rater twice is not two raters/, /rater cannot adjudicate their own disagreement/],
}));
await probe(42, "#805", "comprehension tasks measure handoff, not only preference", () => traced({
  "risk-mobile-study": [/four pairs reconstructing all six items pass/, /same person as analyst and reviewer does not count/, /incorrect apart from not attempted/, /handoff lost_correction blocks distribution/],
}));
await probe(43, "#806", "fallback is deterministic when AI is unavailable", () => traced({
  "risk-research-assistant": [/unavailable AI falls back without failing the report/, /never answers falls back to the template after the timeout/, /withdrawn consent: no provider call/, /Pro reporting stays functional with AI disabled/],
}));
await probe(44, "#808", "annex conclusions do not alter the base report rating", () => traced({
  "risk-diligence-annex": [/annex never changes the base report claims/, /cannot overwrite a core field/, /dated after the report cutoff is withheld/, /core Pro report is usable without the module/],
}));

// ── Pilot, assurance (#824–#826, #830, #831) ────────────────────────────────
await probe(45, "#830", "repeat-use evidence covers the full pilot period", () => traced({
  "risk-pilot-economics": [/two teams in 3 of 4 eligible weeks with a self-initiated review pass/, /totals, eligible weeks, reminders, retrievals and unsuccessful attempts are preserved/, /fewer than four eligible weeks stays incomplete/, /eligibility defined after observation does not count/],
}));
await probe(46, "#831", "renewal economics use observed use and cost evidence", () => traced({
  "risk-pilot-economics": [/cost per completed review/, /missing material cost blocks margin claims/, /zero completions give an undefined unit cost/, /paid, pending, refusal and unknown are distinguished/],
}));
await probe(47, "#824", "promotion cutoff sensitivity is measured across stated windows", () => traced({
  "risk-rating-stability": [/must state its data cutoff and sensitivity ranges/, /reports its cutoff and the score range across the registered sensitivity range/, /both sides and the exact point are probed/],
}));
await probe(48, "#825", "exit assumptions include operational delays", () => traced({
  "risk-exit-depth": [/keeper outage → unconfirmed, missed cash deadline/, /liveness delay → missed deadline/, /uncertain completion .* stays unconfirmed/, /assumptions grid fields published/],
}));
await probe(49, "#826", "replays use only evidence available at the historical decision time", () => traced({
  "risk-as-known-replay": [/as-known packet holds only records known by the decision time/, /unavailable record leaves an unresolved interval/, /changed input fails digest verification/, /independent recreation from the manifest alone/],
}));

// ── Reports (all) ───────────────────────────────────────────────────────────
await probe(50, "all", "validation reports state limitations and unverified claims", async () => {
  const f = "docs/verification/2026-12-16-validation.md";
  if (!has(f)) return { status: "finding", evidence: `${f} is missing` };
  const d = read(f);
  const sections = ["## Limitations", "## Unverified claims", "## Owner-only"].filter((h) => !d.includes(h));
  const rows = [...Array(50).keys()].map((i) => i + 1).filter((n) => !new RegExp(`^\\| ${n} \\|`, "m").test(d));
  return { status: sections.length || rows.length ? "finding" : "pass", evidence: `record ${f}: missing sections ${JSON.stringify(sections)}; checks without a row ${JSON.stringify(rows)}` };
});

const by = (s) => results.filter((r) => r.status === s).length;
if (args.includes("--json")) console.log(JSON.stringify({ root: ROOT, results }, null, 2));
console.log(`\nvalidation probes: ${by("pass")} pass, ${by("finding")} finding, ${by("not_run")} not_run (root ${path.relative(process.cwd(), ROOT) || "."})`);
process.exitCode = by("finding") ? 1 : 0;
