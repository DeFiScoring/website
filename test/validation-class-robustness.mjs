// #250 robustness extended to the class drafts: stablecoin (#379), RWA (#383)
// and common dimensions (#395). Metamorphic relations: order, redelivery,
// point in time, unit, monotone stress and clock.
//
// Part 1 always runs. It checks that each relation passes a correct toy
// function and catches a broken one.
// Part 2 runs each case set when its module is present: worker/lib/<name>.js,
// or a directory given in CLASS_ROBUSTNESS_MODULES, which is used for pinned
// runs against unmerged drafts. A failure listed in known-findings.json is
// reported as KNOWN; any other failure fails the suite, and so does a listed
// finding that now passes. Resolved findings are kept as named regressions.
//
// SYNTHETIC DATA ONLY. Nothing here rates a real asset.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import {
  checkRelation, checkPermutationInvariance, checkRedeliveryInvariance, checkFutureInvisible,
  checkScaleInvariance, checkMonotone, triage,
} from "../validation/lib/class-robustness.js";
import { stablecoinCases, rwaCases, commonCases } from "../validation/fixtures/class-robustness/cases.mjs";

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
const sets = [["class-stablecoin", stablecoinCases, 379], ["class-rwa", rwaCases, 383], ["common-dimensions", commonCases, 395]];
for (const [name, build, pr] of sets) {
  const file = path.join(dir, `${name}.js`);
  if (!existsSync(file)) { console.log(`INFO  FIXTURE-ONLY: ${name}.js not present (#${pr} not merged); its ${name} cases were skipped`); continue; }
  const m = await import(pathToFileURL(file).href);
  const res = build(m);
  const tri = triage(res, known.filter((k) => k.pr === pr));
  console.log(`INFO  ${name} (${process.env.CLASS_ROBUSTNESS_MODULES ? "pinned dir" : "worker/lib"}): ${Object.keys(res).length} relations; ` +
    `${tri.passed.length} hold, ${tri.known.length} known findings, ${tri.resolved.length} resolved`);
  for (const k of tri.known) console.log(`KNOWN ${k.id}  →  ${JSON.stringify(k.failures[0]).slice(0, 240)}`);
  check(`${name}: no relation fails outside known-findings.json`, tri.unexpected.length === 0, tri.unexpected);
  check(`${name}: no finding that now passes is still listed as KNOWN (remove it and keep it as a regression)`, tri.resolved.length === 0, tri.resolved);
  for (const r of regressions.filter((x) => x.pr === pr)) check(`${name}: #621 regression ${r.id} holds`, res[r.id]?.ok === true, res[r.id]?.failures?.slice(0, 2) ?? "case not run");
  check(`${name}: every case ran (no exception escaped the harness)`, Object.values(res).every((r) => !r.failures.some((f) => f.kind === "base_threw" || f.kind === "threw")),
    Object.entries(res).filter(([, r]) => r.failures.some((f) => /threw/.test(f.kind))).map(([id]) => id));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
