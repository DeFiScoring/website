// #250 robustness extended to the class drafts: stablecoin (#379), RWA (#383)
// and common dimensions (#395), and (#621 follow-up) native crypto (#187),
// protocol token (#188), NFT collection (#192) and derivative positions (#191).
// Metamorphic relations: order, redelivery, point in time, unit, monotone
// stress and clock.
//
// Part 1 always runs. It checks that each relation passes a correct toy
// function and catches a broken one.
// Part 2 runs each case set when its module is present: worker/lib/<name>.js,
// or a directory given in CLASS_ROBUSTNESS_MODULES, which is used for pinned
// runs against unmerged drafts. A failure listed in known-findings.json is
// reported as KNOWN; any other failure fails the suite, and so does a listed
// finding that now passes. Resolved findings are kept as named regressions.
// The four fixture-backed sets build their inputs from test/fixtures/class-*/.
// Part 3 runs the #250 invariant families (display currency, provider outage,
// stale quarantine) against each of the six class evaluators through a bridge
// to the #250 model interface (validation/fixtures/class-robustness/class-invariants.mjs).
//
// Part 4 blanks every input of every class fixture: missing or malformed
// evidence must never make a subject look safer.
//
// SYNTHETIC DATA ONLY. Nothing here rates a real asset.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import {
  checkRelation, checkPermutationInvariance, checkRedeliveryInvariance, checkFutureInvisible,
  checkScaleInvariance, checkMonotone, triage,
} from "../validation/lib/class-robustness.js";
import { stablecoinCases, rwaCases, commonCases, nativeCases, protocolTokenCases, nftCases, derivativeCases } from "../validation/fixtures/class-robustness/cases.mjs";
import {
  runFamilies, nativeSpec, protocolTokenSpec, nftSpec, derivativeSpec, stablecoinSpec, rwaSpec, leakyNativeSpec, classModel, inputsOf, DISPLAYS,
} from "../validation/fixtures/class-robustness/class-invariants.mjs";
import { ablate } from "../validation/lib/evidence-ablation.js";
import { ablationSets } from "../validation/fixtures/class-robustness/ablation-sets.mjs";
import { checkCurrencyInvariance } from "../validation/lib/invariants.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}

// ── Part 1: the harness on toy functions ─────────────────────────────────────
{
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
  const pts = [{ k: "a", v: 1 }, { k: "b", v: 5 }, { k: "c", v: 2 }, { k: "d", v: 9 }];
  const list = { get: (x) => x, set: (_, l) => l };
  const goodMedian = (l) => median([...new Map(l.map((p) => [p.k, p.v])).values()]);
  const firstWins = (l) => l[0].v;
  const naiveMedian = (l) => median(l.map((p) => p.v));

  const p1 = checkPermutationInvariance(goodMedian, pts, list);
  const p2 = checkPermutationInvariance(firstWins, pts, list);
  check("order: an order-free function passes and an order-dependent one is caught",
    p1.ok && !p2.ok && p2.failures[0].kind === "order_dependent", { p1: p1.failures, p2: p2.failures });
  const s1 = checkPermutationInvariance(firstWins, pts, { ...list, seed: 42 }), s2 = checkPermutationInvariance(firstWins, pts, { ...list, seed: 42 });
  check("order: shuffles are seeded and reproducible", JSON.stringify(s1) === JSON.stringify(s2) && s1.failures.some((f) => f.label.includes("seed42")));

  const r1 = checkRedeliveryInvariance(goodMedian, pts, list);
  const r2 = checkRedeliveryInvariance(naiveMedian, pts, list);
  check("redelivery: a de-duplicating median passes and a naive median is caught", r1.ok && !r2.ok, { r1: r1.failures, r2: r2.cells });

  const T = Date.parse("2026-01-10T00:00:00Z");
  const obs = [{ t: T - 2e3, v: 1 }, { t: T - 1e3, v: 3 }];
  const fut = [{ label: "late", input: [...obs, { t: T + 1e3, v: 100 }] }];
  const pit = (l) => Math.max(...l.filter((o) => o.t <= T).map((o) => o.v));
  const leaky = (l) => Math.max(...l.map((o) => o.v));
  check("point in time: a filter at as_of passes and a function without one is caught",
    checkFutureInvisible(pit, obs, fut).ok && checkFutureInvisible(leaky, obs, fut).failures[0]?.kind === "future_record_visible");

  const prices = [10, 12, 9, 11];
  const scale = (p, k) => p.map((x) => x * k);
  const logRet = (p) => p.slice(1).map((x, i) => Math.log(x / p[i]));
  const absDiff = (p) => p.slice(1).map((x, i) => x - p[i]);
  check("unit: a ratio passes within tolerance and an absolute difference is caught",
    checkScaleInvariance(logRet, prices, { scale }).ok && !checkScaleInvariance(absDiff, prices, { scale }).ok);

  const steps = [0, 1, 2, 3].map((s) => ({ label: `s${s}`, input: s }));
  const m1 = checkMonotone((s) => s * s, steps, { score: (x) => x });
  const m2 = checkMonotone((s) => (s === 2 ? 0 : s), steps, { score: (x) => x });
  check("monotone: a rising response passes and a dip is caught with its two steps named",
    m1.ok && !m2.ok && m2.failures[0].from === "s1" && m2.failures[0].to === "s2", m2.failures);

  const thrower = () => { throw new Error("boom"); };
  const t1 = checkRelation(thrower, 1, [{ label: "x", input: 2 }]);
  check("harness: an exception in the function under test is a failure, not a crash", !t1.ok && t1.failures[0].kind === "base_threw");

  const tri = triage({ a: { ok: true }, b: { ok: false, failures: [1] }, c: { ok: false, failures: [2] }, d: { ok: true } }, [{ id: "b" }, { id: "d" }, { id: "z" }]);
  check("triage: splits passed, known, resolved and unexpected",
    JSON.stringify(tri.passed) === '["a"]' && tri.known[0].id === "b" && tri.unexpected[0].id === "c" && tri.resolved.includes("d") && tri.resolved.some((x) => x.startsWith("z")), tri);
}

// ── Part 2: the class drafts, where present ──────────────────────────────────
const register = JSON.parse(readFileSync(path.join(here, "../validation/fixtures/class-robustness/known-findings.json"), "utf8"));
const known = register.findings, regressions = register.resolved_regressions || [];
const dir = process.env.CLASS_ROBUSTNESS_MODULES ? path.resolve(process.env.CLASS_ROBUSTNESS_MODULES) : path.join(here, "../worker/lib");
// [module, case builder, PR (or model issue for the fixture-backed sets), fixture module the builder reads]
const FX = (p) => path.join(here, "fixtures", p);
const sets = [["class-stablecoin", stablecoinCases, 379], ["class-rwa", rwaCases, 383], ["common-dimensions", commonCases, 395],
  ["class-native", nativeCases, 187, FX("class-native/networks.mjs")], ["class-protocol-token", protocolTokenCases, 188, FX("class-protocol-token/dossiers.mjs")],
  ["class-nft", nftCases, 192, FX("class-nft/collections.mjs")], ["class-derivative", derivativeCases, 191, FX("class-derivative/positions.mjs")]];
// Register entries name their case set (`set`); the first three sets predate that field and match by PR.
const ofSet = (name, pr) => (k) => (k.set ? k.set === name : k.pr === pr);
const modules = {};
let relationCount = 0;
for (const [name, build, pr, fixture] of sets) {
  const file = path.join(dir, `${name}.js`);
  if (!existsSync(file)) { console.log(`INFO  FIXTURE-ONLY: ${name}.js not present (#${pr} not merged); its ${name} cases were skipped`); continue; }
  const m = modules[name] = await import(pathToFileURL(file).href);
  const res = fixture ? build(m, await import(pathToFileURL(fixture).href)) : build(m);
  relationCount += Object.keys(res).length;
  const tri = triage(res, known.filter(ofSet(name, pr)));
  console.log(`INFO  ${name} (${process.env.CLASS_ROBUSTNESS_MODULES ? "pinned dir" : "worker/lib"}): ${Object.keys(res).length} relations; ` +
    `${tri.passed.length} hold, ${tri.known.length} known findings, ${tri.resolved.length} resolved`);
  for (const k of tri.known) console.log(`KNOWN ${k.id}  →  ${JSON.stringify(k.failures[0]).slice(0, 240)}`);
  check(`${name}: no relation fails outside known-findings.json`, tri.unexpected.length === 0, tri.unexpected);
  check(`${name}: no finding that now passes is still listed as KNOWN (remove it and keep it as a regression)`, tri.resolved.length === 0, tri.resolved);
  for (const r of regressions.filter(ofSet(name, pr))) check(`${name}: #621 regression ${r.id} holds`, res[r.id]?.ok === true, res[r.id]?.failures?.slice(0, 2) ?? "case not run");
  check(`${name}: every case ran (no exception escaped the harness)`, Object.values(res).every((r) => !r.failures.some((f) => f.kind === "base_threw" || f.kind === "threw")),
    Object.entries(res).filter(([, r]) => r.failures.some((f) => /threw/.test(f.kind))).map(([id]) => id));
}

console.log(`INFO  relations run across all class case sets: ${relationCount}`);

// ── Part 3: #250 invariant families on the six class evaluators ──────────────
// Each library is evaluated through its own evaluate*() → toDecideInput() → decide()
// on its own fixture (classModel in class-invariants.mjs). Where a family's
// contract cannot apply, the reason is asserted, not skipped.
{
  const specs = [["class-native", nativeSpec, "class-native/networks.mjs"], ["class-protocol-token", protocolTokenSpec, "class-protocol-token/dossiers.mjs"],
    ["class-nft", nftSpec, "class-nft/collections.mjs"], ["class-derivative", derivativeSpec, "class-derivative/positions.mjs"],
    ["class-stablecoin", stablecoinSpec, "class-stablecoin/dossiers.mjs"], ["class-rwa", rwaSpec, "class-rwa/dossiers.mjs"]];
  const invKnown = known.filter((k) => k.set === "class-invariants"), invRegressions = regressions.filter((r) => r.set === "class-invariants");
  const invRes = {};
  let ran = 0;
  for (const [name, build, fixture] of specs) {
    const m = modules[name];
    if (!m) { console.log(`INFO  FIXTURE-ONLY: ${name}.js not present; its invariant families were skipped`); continue; }
    const fx = await import(pathToFileURL(FX(fixture)).href);
    const spec = build(m, fx);
    const r = runFamilies(spec);
    ran++;
    const short = name.replace(/^class-/, "");
    invRes[`inv.${short}.currency`] = r.currency;
    invRes[`inv.${short}.outage`] = r.outage;
    invRes[`inv.${short}.stale`] = r.stale;
    const nInputs = Object.keys(spec.inputs).length, cohort = (spec.cohort || []).length;
    console.log(`INFO  invariants ${name}: currency over ${DISPLAYS.length} displays (cohort of ${cohort} rated fixtures; ${spec.currency_fields.length ? `re-denominated: ${spec.currency_fields.join(", ")}` : "no currency-denominated input"}), ` +
      `outage ${r.outage.cells.length} cells (${nInputs} inputs × 6 modes), stale quarantine over ${r.clock.length} clock steps`);
    check(`${name}: the fixture dossier is rated at as_of through decide(), so every family below starts from a rating`, r.base.status === "rated" && r.base.coverage === 1, r.base);
    check(`${name}: every applicable required dimension (${r.applicable.length}) is an input of the outage family`,
      JSON.stringify(Object.keys(spec.inputs).sort()) === JSON.stringify([...r.applicable].sort()), { inputs: Object.keys(spec.inputs), applicable: r.applicable });
    check(`${name}: currency cohort ranks at least two rated fixtures`, cohort >= 2 && r.currency.failures.every((f) => !f.fields.includes("rank")), cohort);
    if (!spec.currency_fields.length) {
      // Contract cannot bite: nothing to re-denominate. Assert it, so a later currency input is noticed.
      const probe = classModel(spec)(r.inputs, { fx: 1000, display_currency: "X" });
      check(`${name}: NOT APPLICABLE currency (no price or notional input; ratios and token units only): invariance holds by construction and only presentation moves`,
        probe.status === r.base.status && probe.severity === r.base.severity && probe.presentation.currency === "X", probe);
    }
    check(`${name}: outage family covers every input in all six modes`, r.outage.cells.length === nInputs * 6, r.outage.cells.length);
    const budgeted = Object.entries(spec.budgets).filter(([, b]) => b != null).map(([k]) => k);
    const reached = new Set(r.stale.steps.flatMap((s) => s.quarantined));
    const inClock = budgeted.filter((k) => Date.parse(r.inputs[k].as_of) + spec.budgets[k] + 1 <= Date.parse(r.clock.at(-1)));
    check(`${name}: stale clock quarantines every budgeted input it reaches (${inClock.length} of ${budgeted.length}), so the family is not vacuous`,
      inClock.length > 0 && inClock.every((k) => reached.has(k)), { inClock, reached: [...reached] });
    if (spec.edge_stop) {
      const o = r.model(r.inputs, { now: spec.edge_stop });
      check(`${name}: past the exchange-rate edge budget the whole position abstains as input_stale (per-input quarantine ends there by design)`,
        o.status === "abstained" && o.reasons.some((x) => x.includes("exchange_rate_stale")), o);
    }
    for (const o of r.optional) {
      // Absent stays out of the rating. Shown (#189 freeze_controls) it is insufficient, with a reason and no severity standing in for the fact.
      const dim = o.dimension;
      const notDefaulted = !dim || (dim.state === "insufficient" && !!dim.reason && dim.severity == null);
      check(`${name}: NOT APPLICABLE outage for optional ${o.name} (${o.note}): without it the subject is still rated and the dimension is absent or insufficient, never a default severity`,
        o.result.status === "rated" && notDefaulted, o);
    }
  }
  // Negative control: a bridge that re-denominates the ladder but not the reference size must be caught.
  if (modules["class-native"]) {
    const fx = await import(pathToFileURL(FX("class-native/networks.mjs")).href);
    const leaky = leakyNativeSpec(modules["class-native"], fx);
    const c = checkCurrencyInvariance(classModel(leaky), inputsOf(leaky), DISPLAYS, { now: leaky.as_of });
    check("invariants: a leaky native bridge (ladder in display currency, reference size not) is caught by the currency check", !c.ok && c.failures.length === DISPLAYS.length - 1, c.failures);
  }
  const tri = triage(invRes, invKnown);
  console.log(`INFO  invariant families on ${ran} class evaluators: ${Object.keys(invRes).length} checks; ${tri.passed.length} hold, ${tri.known.length} known findings, ${tri.resolved.length} resolved`);
  for (const k of tri.known) console.log(`KNOWN ${k.id}  →  ${JSON.stringify(k.failures[0]).slice(0, 240)}`);
  check("invariants: no family fails outside known-findings.json", tri.unexpected.length === 0, tri.unexpected);
  check("invariants: no finding that now passes is still listed as KNOWN", tri.resolved.length === 0, tri.resolved);
  for (const rg of invRegressions) check(`invariants: #621 regression ${rg.id} holds`, invRes[rg.id]?.ok === true, invRes[rg.id]?.failures?.slice(0, 2) ?? "case not run");
}

// ── Part 4: unknown inputs never look safer ──────────────────────────────────
// Each input of each fixture is blanked in turn (validation/lib/evidence-ablation.js).
{
  const toy = [{ id: "toy", dossier: { incidents: [{ date: "2026-01-01" }] } }];
  const read = (n) => ({ subject_state: "assessable", confidence_level: "High confidence", dimensions: [{ key: "x", state: "assessed", severity: n ? 90 : 10 }] });
  const drops = (d) => read((d.incidents || []).filter((i) => i?.date).length);
  const withholds = (d) => (Array.isArray(d.incidents) && d.incidents.every((i) => i?.date) ? read(d.incidents.length)
    : { ...read(0), dimensions: [{ key: "x", state: "insufficient" }] });
  check("unknown inputs: an evaluator that drops an undated incident is caught, and one that withholds passes",
    ablate(toy, drops).findings.some((f) => f.kind === "lower" && f.path === "incidents.[].date") && ablate(toy, withholds).findings.length === 0);
  check("unknown inputs: a severity that is not a number is caught",
    ablate(toy, () => ({ ...read(1), dimensions: [{ key: "x", state: "assessed", severity: NaN }] })).findings.some((f) => f.kind === "not_a_number"));
  // Named cases the sweep cannot reach by blanking one field.
  const [tk, sc, rw, tf, sf, rf] = await Promise.all([
    import("../worker/lib/class-protocol-token.js"), import("../worker/lib/class-stablecoin.js"), import("../worker/lib/class-rwa.js"),
    import("./fixtures/class-protocol-token/dossiers.mjs"), import("./fixtures/class-stablecoin/dossiers.mjs"), import("./fixtures/class-rwa/dossiers.mjs"),
  ]);
  const token = tk.evaluateProtocolToken(tf.healthy("undated", { incidents: { source: "synthetic_review", reviewed_as_of: tf.daysFrom(-10), items: [{ source: "synthetic_db", remediated: false }] } }), tf.FIXTURE_PARAMS, { as_of: tf.AS_OF });
  check("unknown inputs: an incident without a date is never published as \"No incident recorded\"",
    token.factors.exploit_history.state === "insufficient" && token.factors.exploit_history.reason === "incident_record_incomplete" && !JSON.stringify(token).includes("No incident recorded"), token.factors.exploit_history);
  const later = rf.complete("ast_later", {}, (list) => list.map((e) => (e.factor === "reserve_attestation" ? { ...e, finding: { ...e.finding, period_end: rf.daysBefore(-30) } } : e)));
  const att = rw.evaluateRwa(later, rf.FIXTURE_PARAMS, { as_of: rf.AS_OF }).dimensions.find((d) => d.key === "reserve_attestation");
  check("unknown inputs: an attestation period that ends after the evaluation time is insufficient, never fresh",
    att.state === "insufficient" && att.reason === "attestation_period_ends_after_evaluation_time" && att.attestation.age_days === null, att);
  for (const [group, path] of [["fiat_backed", ["freeze", "capability_severity"]], ["fiat_backed", ["redemption"]], ["crypto_collateralized", ["oracle"]], ["algorithmic", ["oracle", "severity_per_dependency"]]]) {
    const P = structuredClone(sf.FIXTURE_PARAMS);
    const parent = path.slice(0, -1).reduce((x, k) => x[k], P.groups[group]);
    delete parent[path.at(-1)];
    const f = sf.FIXTURES.find((x) => sf.GROUP_OF_FIXTURE(x) === group && x.kind === "positive");
    const ev = sc.evaluateStablecoin(f.dossier, P, { as_of: sf.AS_OF, hybrid_rules: sf.HYBRID_RULES });
    check(`unset threshold: ${group} without ${path.join(".")} withholds as class_model_not_ready`, ev.subject_state === "withheld" && ev.reason === "class_model_not_ready" && ev.unset.length === 1, ev);
  }
  for (const set of await ablationSets()) {
    const { cases, findings } = ablate(set.items, set.evaluate);
    const open = findings.filter((f) => !set.allowed.some((a) => a.path.test(f.path)));
    check(`unknown inputs: ${set.name}: ${cases} blanked inputs, none lowers a severity or turns a withheld dimension into an assessed one without lower confidence`,
      cases > 500 && open.length === 0, open.slice(0, 5));
    for (const a of set.allowed) check(`unknown inputs: ${set.name}: exception still needed: ${a.why}`, findings.some((f) => a.path.test(f.path)));
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
