// Independent oracle for the monitoring indicators (#526) and the dependency
// profiles (#521). Every case runs through worker/lib/model-monitoring.js or
// worker/lib/dependency-profiles.js and through scripts/oracle/monitoring_oracle.py,
// a separate Python implementation of docs/models/oracles-monitoring.md.
// Synthetic rows only. Implementation evidence, not validation against outcomes.
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeIndicators, evaluateIndicators } from "../worker/lib/model-monitoring.js";
import * as P from "../worker/lib/dependency-profiles.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = Number(process.env.ORACLE_SEED || 20261225), N = Number(process.env.ORACLE_RANDOM || 300);
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log("PASS  " + name); }
  else { failed++; console.log("FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail).slice(0, 900) : "")); }
}
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rnd = mulberry32(SEED), int = (n) => Math.floor(rnd() * n), pick = (xs) => xs[int(xs.length)], chance = (p) => rnd() < p;

// ── monitoring cases ───────────────────────────────────────────────────────
const day = (d) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString();
const CLASSES = { "a@1": "alpha", "a@2": "alpha", "b@1": "beta" };
const item = (subject, label, over = {}) => ({ subject, version: "a@2", state: label ? "rated" : "withheld", label: label ?? null, reason: label ? null : "stale_input", features: [], ...over });
const mon = [];
const addMon = (id, over = {}) => mon.push({ id, version: "a@2", classes: CLASSES, current: [], previous: null, history: [], window: null, feature_keys: [], limits: {}, ...over });
const some = (n, label, from = 0, over = {}) => Array.from({ length: n }, (_, i) => item(`s${from + i}`, label, over));
const lim = (indicator, side, value, source = "fixture") => ({ [indicator]: { [side]: value, source } });

addMon("no-items");
addMon("first-snapshot", { current: some(4, "low") });
addMon("no-change", { current: some(4, "low"), previous: some(4, "low", 0, { version: "a@1" }) });
addMon("every-band-changed", { current: some(4, "high"), previous: some(4, "low") });
addMon("other-class-before", { current: some(3, "low"), previous: [...some(3, "low"), ...some(9, "high", 10, { version: "b@1" })] });
addMon("all-withheld", { current: some(3, null), previous: some(3, "low") });
addMon("reason-gone", { current: some(3, "low"), previous: some(3, null) });
for (const [name, side, value] of [["at-limit", "max", "0.3"], ["just-under-the-value", "max", "0.29999999999999999999"], ["just-over-the-value", "max", "0.30000000000000000001"],
  ["min-at-limit", "min", "0.3"], ["min-just-over", "min", "0.30000000000000000001"], ["no-source", "max", "0.1", " "], ["not-a-number", "max", "0.1x"], ["negative", "max", "-1"]])
  addMon(`limit-${name}`, { current: [...some(3, "low"), ...some(7, null, 3)], limits: lim("coverage", side, value, name === "no-source" ? " " : "fixture") });
addMon("limit-both-sides", { current: some(3, "low"), limits: { coverage: { max: "1", min: "0", source: "fixture" } } });
const ft = (value, status = "ok", key = "depth") => ({ key, value, status });
const hist = (id, subject, value, d, supersedes = null) => ({ id, subject, key: "depth", value, computed_at: day(d), supersedes });
const W = { from: day(0), to: day(10) };
const shift = (values, history, over = {}) => ({ current: values.map((v, i) => item(`s${i}`, "low", { features: [ft(v)] })), history, window: W, feature_keys: ["depth"], ...over });
addMon("shift-none", shift(["1", "2"], [hist("h1", "s0", "1", 1), hist("h2", "s1", "2", 2)]));
addMon("shift-full", shift(["5", "6"], [hist("h1", "s0", "1", 1), hist("h2", "s1", "2", 2)]));
addMon("shift-no-window", shift(["5"], [hist("h1", "s0", "1", 1)], { window: null }));
addMon("shift-long-decimals", shift(["1.00000000000000000001"], [hist("h1", "s0", "1", 1)]));
addMon("shift-large-integers", shift(["9007199254740993"], [hist("h1", "s0", "9007199254740992", 1)]));
addMon("shift-text-value", shift(["paused", "2"], [hist("h1", "s0", "1", 1), hist("h2", "s1", "2", 1)]));
addMon("shift-window-edges", shift(["3"], [hist("h1", "s0", "1", 0), hist("h2", "s0", "3", 10), hist("h3", "s0", "9", 11)]));
addMon("shift-corrected-inside-window", shift(["3"], [hist("h1", "s0", "1", 1), hist("h2", "s0", "3", 2, "h1")]));
addMon("shift-corrected-after-window", shift(["3"], [hist("h1", "s0", "1", 1), hist("h2", "s0", "3", 20, "h1")]));
addMon("shift-other-subject", shift(["3"], [hist("h1", "s7", "1", 1)]));
const FIXED_MON = mon.length;
const LABELS = ["low", "moderate", "high"], REASONS = ["stale_input", "conflict", null];
const VALUES = ["-1.5", "0", "0.1", "0.10", "0.2", "1", "1.00000000000000000001", "2", "9007199254740992", "9007199254740993"];
for (let i = 0; i < N; i++) {
  const side = (max) => Array.from({ length: int(max) }, (_, k) => {
    const rated = chance(0.7);
    return { subject: `s${k}`, version: pick(["a@1", "a@2", "a@2", "a@2", "b@1"]), state: rated ? "rated" : pick(["withheld", "stale"]), label: rated ? pick(LABELS) : null, reason: rated ? null : pick(REASONS),
      features: Array.from({ length: int(3) }, () => ft(chance(0.1) ? null : pick(VALUES), pick(["ok", "ok", "stale", "conflicting", "missing"]), pick(["depth", "age"]))) };
  });
  const history = Array.from({ length: int(14) }, (_, k) => ({ id: `h${k}`, subject: `s${int(9)}`, key: pick(["depth", "age"]), value: chance(0.1) ? null : pick(VALUES), computed_at: day(int(16) - 2), supersedes: k && chance(0.3) ? `h${int(k)}` : null }));
  const limits = {};
  for (const name of ["coverage", "band_change_share", "band_distribution_shift", "abstention_rate:conflict", "feature_shift:depth"])
    if (chance(0.7)) limits[name] = { [pick(["max", "min"])]: pick(["0", "0.25", "0.3333333333333333333333", "0.5", "0.66666666666666666666", "1", "1.5"]), source: pick(["fixture", "fixture", ""]) };
  addMon(`random-${i}`, { current: side(12), previous: chance(0.8) ? side(12) : null, history, window: chance(0.8) ? W : null, feature_keys: ["depth", "age"], limits });
}

// The columns computeIndicators() reads, without the registry around them.
const SCHEMA = `CREATE TABLE risk_snapshots (snapshot_id TEXT, cohort_id TEXT, as_of TEXT, published_at TEXT, state TEXT);
CREATE TABLE risk_snapshot_items (snapshot_id TEXT, subject_type TEXT, subject_id TEXT, state TEXT, version_id TEXT, evaluation_id TEXT, item_json TEXT);
CREATE TABLE model_versions (version_id TEXT, class_label TEXT);
CREATE TABLE features (feature_id TEXT, subject_type TEXT, subject_id TEXT, feature_key TEXT, status TEXT, value_text TEXT, computed_at TEXT, supersedes_id TEXT);
CREATE TABLE evaluation_inputs (evaluation_id TEXT, feature_id TEXT);`;
async function library(c) {
  const sql = new DatabaseSync(":memory:");
  sql.exec(SCHEMA);
  const run = (table, ...v) => sql.prepare(`INSERT INTO ${table} VALUES (${v.map(() => "?").join(",")})`).run(...v);
  const db = { prepare: (q) => { let args = []; const s = { bind: (...a) => { args = a; return s; }, first: async () => sql.prepare(q).get(...args) ?? null, all: async () => ({ results: sql.prepare(q).all(...args) }) }; return s; } };
  for (const [v, k] of Object.entries(c.classes)) run("model_versions", v, k);
  for (const [snap, d, items] of [["prev", 90, c.previous], ["now", 100, c.current]]) {
    if (!items) continue;
    run("risk_snapshots", snap, "cohort", day(d), day(d), "published");
    items.forEach((i, n) => {
      run("risk_snapshot_items", snap, "asset", i.subject, i.state, i.version, `${snap}-${n}`, JSON.stringify({ label: i.label, reasons: i.reason ? [i.reason] : [] }));
      i.features.forEach((f, m) => { run("features", `${snap}-${n}-${m}`, "asset", i.subject, f.key, f.status, f.value, day(d), null); run("evaluation_inputs", `${snap}-${n}`, `${snap}-${n}-${m}`); });
    });
  }
  for (const h of c.history) run("features", h.id, "asset", h.subject, h.key, "ok", h.value, h.computed_at, h.supersedes);
  const got = evaluateIndicators(await computeIndicators(db, { snapshot_id: "now", version_id: c.version, reference_window: c.window, feature_keys: c.feature_keys }), c.limits);
  sql.close();
  return Object.fromEntries(got.map((i) => [i.indicator, { value: i.value === null ? null : [i.numerator, i.denominator], status: i.status }]));
}

// ── dependency cases ───────────────────────────────────────────────────────
const dep = [];
const addDep = (id, fn, c) => dep.push({ id, fn, ...c });
for (const [id, escrowed, minted] of [["equal", "10.0", "10"], ["short-by-a-hair", "9.999999999999999999", "10"], ["over", "11", "10"], ["zero", "0", "0"], ["negative", "-1", "0"], ["missing", null, "1"], ["text", "1e3", "1"]]) addDep(`backing-${id}`, "backing", { escrowed, minted });
for (const [id, updates, heartbeat_s] of [["at-rule", [0], 100], ["past-rule-by-1-ms", [-1], 100], ["later-update-ignored", [0, 100001], 50], ["none", [], 10], ["only-later", [100001], 10], ["no-rule", [0], null], ["zero-rule", [0], 0]]) addDep(`feed-age-${id}`, "feed_age", { updates, heartbeat_s, as_of: 100000 });
for (const [id, feed, market, corroborated = true] of [["third", "1", "3"], ["below", "0.97", "1"], ["zero-market", "1", "0"], ["alone", "1", "1", false], ["none", null, "1"], ["tie-to-even", "1.0000000000005", "1"], ["tie-to-odd", "1.0000000000015", "1"], ["tiny-market", "1", "0.000000000000000001"]]) addDep(`divergence-${id}`, "divergence", { feed, market, corroborated });
const cs = (id, series, h = "0.05", k = "0.01", target = "0") => addDep(`cusum-${id}`, "cusum", { series, h, k, target });
cs("at-limit", ["0.06"]); cs("past-limit", ["0.0600000000000000001"]); cs("down", ["-0.03", "-0.05"]); cs("resets", ["0.04", "-0.5", "0.04"], "0.6"); cs("empty", []); cs("no-h", ["1"], "0"); cs("negative-k", ["1"], "1", "-1"); cs("target", ["1", "1", "1"], "0.05", "0.01", "1");
const cap = (asset_id, value, as_of = 5) => ({ asset_id, value, as_of });
const ex = (id, assets, caps) => addDep(`exposure-${id}`, "exposure", { assets, caps, as_of: 10 });
ex("none", [], []); ex("repeated-edge", ["x", "x"], [cap("x", "5")]); ex("later-value", ["x"], [cap("x", "5"), cap("x", "9", 11)]); ex("conflict", ["x", "y"], [cap("x", "5"), cap("x", "6"), cap("y", "1")]);
ex("same-value-two-spellings", ["x"], [cap("x", "5"), cap("x", "5.0")]); ex("newest-has-no-value", ["x"], [cap("x", "5", 4), cap("x", null, 6)]); ex("negative", ["x", "y", "z"], [cap("x", "-5"), cap("y", "1")]);
const FIXED_DEP = dep.length;
const dec = (scale, digits) => `${chance(0.5) ? "-" : ""}${int(scale)}.${String(int(10 ** digits)).padStart(digits, "0")}`;
const pos = (scale, digits) => dec(scale, digits).replace("-", "");
for (let i = 0; i < N; i++) {
  addDep(`backing-random-${i}`, "backing", { escrowed: pos(3, 1), minted: pos(3, 1) });
  addDep(`feed-age-random-${i}`, "feed_age", { updates: Array.from({ length: int(5) }, () => int(120) * 1000 + int(3)), heartbeat_s: int(60), as_of: 100000 });
  addDep(`divergence-random-${i}`, "divergence", { feed: pos(5, 6), market: pos(5, 6), corroborated: chance(0.9) });
  cs(`random-${i}`, Array.from({ length: int(12) }, () => dec(1, 3)), pos(2, 2), pos(1, 2), dec(1, 1));
  ex(`random-${i}`, Array.from({ length: int(5) }, () => pick(["x", "y", "z"])), Array.from({ length: int(8) }, () => cap(pick(["x", "y", "z"]), pick([null, "1", "1.0", "2.5", "-1", "3"]), 5 + int(8))));
}
// Exact value of a decimal string, as "n/d" in lowest terms, the way Python prints a Fraction.
function frac(s) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  let n = BigInt(m[2] + (m[3] || "")), d = 10n ** BigInt((m[3] || "").length), a = n, b = d;
  while (b) [a, b] = [b, a % b];
  n /= a; d /= a;
  return `${m[1] && n ? "-" : ""}${n}${d === 1n ? "" : `/${d}`}`;
}
const LIB = {
  backing: (c) => { const r = P.reconcileBacking(c); return r.state === "unknown" ? { state: r.state } : { state: r.state, difference: frac(r.gap ?? r.surplus) }; },
  feed_age: (c) => { const r = P.feedAge(c.updates.map((at) => ({ at })), { heartbeat_s: c.heartbeat_s }, { as_of: c.as_of }); return r.state === "unknown" ? { state: r.state } : { state: r.state, age: frac(r.age_seconds), overdue: frac(r.overdue_seconds) }; },
  divergence: (c) => { const r = P.divergence(c.feed, { price: c.market, corroborated: c.corroborated }); return r.state === "unknown" ? { state: r.state } : { state: r.state, value: r.value }; },
  cusum: (c) => { const r = P.cusum(c.series, c); return !r.ok ? { ok: false } : r.flagged ? { ok: true, flagged: true, index: r.first_index, side: r.direction, statistic: frac(r.statistic) } : { ok: true, flagged: false }; },
  exposure: (c) => {
    const view = { edges: c.assets.map((from) => ({ state: "current", kind: "depends_on", dependency_type: "bridge", to: "bridge", from })) };
    const r = P.bridgeExposure(view, "bridge", c.caps.map((x, n) => ({ ...x, source: `src-${n}` })), { as_of: c.as_of });
    return { rows: Object.fromEntries(r.representations.map((x) => [x.asset_id, x.status])), total: frac(r.total_priced_value), unpriced_share: r.unpriced_share_by_count, state: r.state };
  },
};

// ── compare ────────────────────────────────────────────────────────────────
const py = spawnSync("python3", ["-I", path.join(ROOT, "scripts/oracle/monitoring_oracle.py")], { input: JSON.stringify({ monitoring: mon, dependencies: dep }), encoding: "utf8", maxBuffer: 1 << 28 });
if (py.status !== 0) { console.log("FAIL  the oracle ran  →  " + (py.stderr || py.error)); process.exit(1); }
const oracle = JSON.parse(py.stdout);
const sorted = (x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sorted(x[k])])) : x);
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
async function compare(kind, cases, fixed, answers, run) {
  const bad = [];
  const seen = new Set();
  for (const [i, c] of cases.entries()) {
    let got; try { got = await run(c); } catch (e) { got = { threw: String(e.message) }; }
    for (const v of Object.values(answers[i])) if (typeof v === "string") seen.add(v); else if (v?.status) seen.add(v.status);
    const ok = same(got, answers[i]);
    if (i < fixed) check(`${kind}: ${c.id}`, ok, { library: got, oracle: answers[i] });
    else if (!ok) bad.push({ id: c.id, library: got, oracle: answers[i] });
  }
  check(`${kind}: ${cases.length - fixed} random cases agree (seed ${SEED})`, bad.length === 0, { count: bad.length, first: bad[0] });
  return seen;
}
const states = await compare("monitoring", mon, FIXED_MON, oracle.monitoring, library);
check("the cases reach every indicator state", ["within_limits", "breached", "limit_not_set", "insufficient_history"].every((s) => states.has(s)), [...states]);
await compare("dependencies", dep, FIXED_DEP, oracle.dependencies, (c) => LIB[c.fn](c));

console.log(`${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
