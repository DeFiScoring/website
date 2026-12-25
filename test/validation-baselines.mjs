// #251 baselines: liquidity, volatility and market cap as versioned,
// as-of-only, abstaining "models". Pure and offline; SYNTHETIC DATA ONLY.
// The correlations below check planted fixture orderings; they are not
// performance figures and support no conclusion about real assets.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { admit, buildArchive } from "../validation/lib/pit-archive.js";
import {
  BASELINES, DESCRIPTORS, descriptorHash, rankCapResults, capSortKey, spearman,
} from "../validation/lib/baselines.js";
import { cardProblems } from "../worker/lib/class-gate.js";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import {
  generateScenario, SCENARIOS, SOURCES, UNIVERSE, DECISION_TIME,
} from "../validation/fixtures/baselines/generate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const MATCH = { size: "market_cap", volatility: "volatility", liquidity: "liquidity" };
const STRONG = 0.8; // planted ordering reproduced
const WEAK = 0.3;   // planted ordering not reproduced

const built = Object.fromEntries(SCENARIOS.map((sc) => {
  const f = generateScenario(sc);
  return [sc, { f, archive: buildArchive(f.deliveries.map((d) => admit(d, { licences: SOURCES }))) }];
}));
const rho = (res, outcome) => spearman(res.ranked.map((x) => -x.rank), res.ranked.map((x) => outcome[x.subject_id]));

// --- planted orderings --------------------------------------------------------
for (const sc of SCENARIOS) {
  const { f, archive } = built[sc];
  for (const [name, fn] of Object.entries(BASELINES)) {
    const res = fn(archive, { universe: UNIVERSE, decision_time: DECISION_TIME });
    const r = rho(res, f.outcome);
    if (MATCH[sc] === name) check(`${name} baseline reproduces the planted ordering in the ${sc} fixture (rho > ${STRONG})`, r > STRONG, r);
    else check(`${name} baseline does not reproduce the ${sc} fixture ordering (|rho| < ${WEAK})`, Math.abs(r) < WEAK, r);
  }
}
{
  // Composite: neither single baseline orders it, but the planted product of
  // the two as-of inputs does — the reason a multi-factor model can earn its keep.
  const { f, archive } = built.composite;
  const v = BASELINES.volatility(archive, { universe: UNIVERSE, decision_time: DECISION_TIME });
  const c = BASELINES.market_cap(archive, { universe: UNIVERSE, decision_time: DECISION_TIME });
  const capOf = Object.fromEntries(c.ranked.map((x) => [x.subject_id, -Math.log(Number(x.value))]));
  const both = v.ranked.filter((x) => x.subject_id in capOf);
  const zs = (xs) => { const m = xs.reduce((s, x) => s + x, 0) / xs.length; const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length); return xs.map((x) => (x - m) / sd); };
  const zv = zs(both.map((x) => x.value)), zc = zs(both.map((x) => capOf[x.subject_id]));
  const comp = both.map((_, i) => zv[i] * zc[i]);
  const r = spearman(comp, both.map((x) => f.outcome[x.subject_id]));
  check(`composite fixture: the planted composite of as-of inputs orders the outcome (rho > ${STRONG})`, r > STRONG, r);
}

// --- abstention, not last place ------------------------------------------------
const { f: fs0, archive: a0 } = built.size;
const cap = BASELINES.market_cap(a0, { universe: UNIVERSE, decision_time: DECISION_TIME });
const liq = BASELINES.liquidity(a0, { universe: UNIVERSE, decision_time: DECISION_TIME });
const vol = BASELINES.volatility(a0, { universe: UNIVERSE, decision_time: DECISION_TIME });
const reasonOf = (res, s) => (res.abstained.find((x) => x.subject_id === s) || {}).reason;
check("missing supply: subjects with no cap record abstain with no_record",
  fs0.defects.noSupply.every((s) => reasonOf(cap, s) === "no_record"), cap.abstained);
check("non-computed cap-math result abstains with its status (missing-fx), never ranked",
  fs0.defects.capNotComputed.every((s) => reasonOf(cap, s) === "not_computed:missing-fx"));
check("abstaining subjects never appear in the ranking (not ranked last)",
  [cap, liq, vol].every((res) => res.abstained.every((a) => !res.ranked.some((x) => x.subject_id === a.subject_id))));
check("stale depth (5 days old vs a 2-day budget) abstains as stale",
  fs0.defects.staleDepth.every((s) => reasonOf(liq, s) === "stale"), liq.abstained);
check("stale and missing subjects are absent from the ranking (no zero substitution)",
  fs0.defects.staleDepth.every((s) => !liq.ranked.some((x) => x.subject_id === s))
  && [...fs0.defects.noSupply, ...fs0.defects.capNotComputed].every((s) => !cap.ranked.some((x) => x.subject_id === s)));
{
  // A feed that keeps reporting "unavailable" is no fresher than one that stopped (#251).
  const { deliveries } = generateScenario("volatility");
  const subject = deliveries.find((d) => d.dataset === "price_usd").subject_id;
  const series = deliveries.filter((d) => d.dataset === "price_usd" && d.subject_id === subject && d.ingested_at <= DECISION_TIME).sort((x, y) => (x.observed_at < y.observed_at ? -1 : 1));
  const outcome = (rows) => {
    const r = BASELINES.volatility(buildArchive(rows.map((d) => admit(d, { licences: SOURCES }))), { universe: UNIVERSE, decision_time: DECISION_TIME });
    return JSON.stringify(r.ranked.find((x) => x.subject_id === subject) ? "ranked" : r.abstained.find((x) => x.subject_id === subject));
  };
  for (const [n, want] of [[1, "ranked"], [3, { subject_id: subject, reason: "stale" }], [5, { subject_id: subject, reason: "stale" }]]) {
    const last = new Set(series.slice(-n));
    const gap = outcome(deliveries.map((d) => (last.has(d) ? { ...d, status: "unavailable", value: null, reason: "source_down" } : d)));
    const absent = outcome(deliveries.filter((d) => !last.has(d)));
    check(`volatility: the last ${n} prices recorded as unavailable read the same as ${n} prices not recorded (${JSON.stringify(want)})`, gap === JSON.stringify(want) && absent === gap, [gap, absent]);
  }
}
check("counts add up: ranked + abstained = decision-date universe (59)",
  [cap, liq, vol].every((res) => res.counts.universe === 59 && res.counts.ranked + res.counts.abstained === 59), [cap, liq, vol].map((r) => r.counts));
check("the subject delisted before the decision date is not in the universe; it is not silently ranked",
  [cap, liq, vol].every((res) => ![...res.ranked, ...res.abstained].some((x) => x.subject_id === fs0.defects.delisted)));

// --- as-of only: look-ahead guard applies unchanged ---------------------------
for (const [name, fn] of Object.entries(BASELINES)) {
  const reads = [];
  fn(built.composite.archive, { universe: UNIVERSE, decision_time: DECISION_TIME, onRead: (e, t) => reads.push([e, t]) });
  const bad = reads.filter(([e]) => e.ingested_at > DECISION_TIME);
  check(`${name}: every archive read goes through onRead and none was ingested after decision time`, reads.length > 0 && !bad.length, bad.slice(0, 1));
}
{
  // The planted leak is real: read past the decision time, the cap ranking
  // would track the outcome almost perfectly. As-of, it does not.
  const { f, archive } = built.composite;
  const leaked = BASELINES.market_cap(archive, { universe: UNIVERSE, decision_time: "2026-02-15T12:00:00.000Z" });
  const honest = BASELINES.market_cap(archive, { universe: UNIVERSE, decision_time: DECISION_TIME });
  check("planted leak: a read after its ingestion orders the outcome (proves the leak is live)", rho(leaked, f.outcome) > 0.95, rho(leaked, f.outcome));
  check("planted leak: the as-of read at decision time cannot reach it", Math.abs(rho(honest, f.outcome)) < WEAK, rho(honest, f.outcome));
}

// --- cap-math contract (#163 shape) --------------------------------------------
const rk = rankCapResults({
  ast_a: { status: "computed", exact: "1000000.000001" },
  ast_b: { status: "computed", exact: "1000000.000000" },
  ast_c: { status: "observed-zero", exact: "0" },
  ast_d: { status: "missing-fx" },
  ast_e: { status: "computed", exact: "999999.999999" },
  ast_f: null,
});
check("cap ranking orders exact decimals without floats (smaller = riskier)",
  rk.ranked.map((x) => x.subject_id).join() === "ast_c,ast_e,ast_b,ast_a", rk.ranked);
check("cap ranking abstains on non-computed and missing results",
  rk.abstained.map((x) => x.reason).join() === "not_computed:missing-fx,no_record", rk.abstained);
check("capSortKey matches the #163 layout (3-digit int length, int, 96-digit fraction)",
  capSortKey("12.5") === "00212" + "5".padEnd(96, "0") && capSortKey("1e5") === null && capSortKey("-1") === null);
check("values beyond float precision still order exactly",
  rankCapResults({ ast_x: { status: "computed", exact: "9007199254740993.000001" }, ast_y: { status: "computed", exact: "9007199254740993.000000" } }).ranked[0].subject_id === "ast_y");
check("equal caps share a rank (competition ranking) with a deterministic subject order",
  (() => { const r = rankCapResults({ ast_b: { status: "computed", exact: "5" }, ast_a: { status: "computed", exact: "5.000" }, ast_c: { status: "computed", exact: "6" } }).ranked; return r[0].rank === 1 && r[1].rank === 1 && r[2].rank === 3 && r[0].subject_id === "ast_a"; })());
check("baselines source contains no Number() conversion of cap values for ordering",
  !/key\s*=\s*Number|parseFloat\(r\.exact|Number\(r\.exact/.test(fs.readFileSync(path.join(root, "validation/lib/baselines.js"), "utf8")));

// --- versioned descriptors --------------------------------------------------------
const pinned = JSON.parse(fs.readFileSync(path.join(root, "validation/baselines/descriptors.json"), "utf8")).descriptors;
for (const d of Object.values(DESCRIPTORS)) {
  check(`${d.id}@${d.version}: descriptor hash matches the pinned entry (changing a window or trade size needs a new version)`,
    pinned[`${d.id}@${d.version}`] === descriptorHash(d), { pinned: pinned[`${d.id}@${d.version}`], now: descriptorHash(d) });
}
{
  const changed = { ...DESCRIPTORS.volatility, input: { ...DESCRIPTORS.volatility.input, window_days: 60 } };
  check("a changed window produces a different descriptor hash", descriptorHash(changed) !== descriptorHash(DESCRIPTORS.volatility));
  const res = BASELINES.volatility(built.volatility.archive, { universe: UNIVERSE, decision_time: DECISION_TIME, descriptor: changed });
  check("output carries the id, version and descriptor hash it was computed with",
    res.baseline === "baseline.volatility" && res.descriptor_hash === descriptorHash(changed) && res.version === DESCRIPTORS.volatility.version);
  check("a 60-day window over 45 days of history abstains (insufficient_returns) rather than ranking on less",
    res.counts.ranked === 0 && res.abstained.every((a) => a.reason === "insufficient_returns"), res.counts);
}

// --- inputs that look usable and are not (version 2) --------------------------------
{
  const D = "2026-02-14T00:00:00.000Z";
  const iso = (back) => new Date(Date.parse(D) - back * 86400000).toISOString();
  const id = (c) => "ast_" + c.repeat(26);
  const run = (name, rows) => {
    const dataset = DESCRIPTORS[name].input.dataset;
    const subjects = [...new Set(rows.map((r) => r.s))];
    const entries = [
      ...subjects.map((s) => ({ kind: "membership", universe: "u", subject_id: id(s), valid_from: "2026-01-01", valid_to: null, end_reason: null, ingested_at: iso(40) })),
      ...rows.map(({ s, back = 0, src = "a", unit = "USD", status = "observed", value }) => ({ kind: "observation", subject_id: id(s), source: src, dataset, observed_at: iso(back),
        effective_date: iso(back).slice(0, 10), unit, status, reason: status === "observed" ? null : "source_down", value: status === "observed" ? value : null, ingested_at: iso(back) })),
    ];
    const r = BASELINES[name](buildArchive(entries.map((e) => admit(e, { licences: { a: "full", b: "full", h: "hash_only" } }))), { universe: "u", decision_time: D });
    return Object.fromEntries([...r.ranked.map((x) => [x.subject_id[4], x.value]), ...r.abstained.map((x) => [x.subject_id[4], x.reason])]);
  };
  const same = (got, want) => JSON.stringify(got) === JSON.stringify(want);
  const expect = (name, got, want) => check(name, same(got, want), got);

  expect("liquidity: a negative depth abstains; a depth of 0 is ranked", run("liquidity", [{ s: "a", value: -5 }, { s: "b", value: 0 }]), { b: 0, a: "negative" });
  for (const [name, one, other] of [["liquidity", 5, 5000], ["market_cap", "7", "9000"]]) {
    expect(`${name}: two sources that disagree at the latest time abstain, in either order`,
      [run(name, [{ s: "a", value: one }, { s: "a", src: "b", value: other }]), run(name, [{ s: "a", src: "b", value: one }, { s: "a", value: other }])], [{ a: "conflicting_sources" }, { a: "conflicting_sources" }]);
    expect(`${name}: two sources that agree are one value`, run(name, [{ s: "a", value: one }, { s: "a", src: "b", value: one }]), { a: one });
    expect(`${name}: an older value that differs is not a disagreement`, run(name, [{ s: "a", back: 1, value: other }, { s: "a", src: "b", value: one }]), { a: one });
    expect(`${name}: a gap from one source does not hide the other source's value`, run(name, [{ s: "a", src: "b", value: one }, { s: "a", status: "unavailable" }]), { a: one });
    expect(`${name}: a source whose value may not be stored still counts as disagreeing`, run(name, [{ s: "a", value: one }, { s: "a", src: "h", value: other }]), { a: "conflicting_sources" });
    expect(`${name}: a value in another unit abstains`, run(name, [{ s: "a", unit: "EUR", value: one }]), { a: "unit_mismatch" });
  }
  expect("market_cap: one cap written two ways is not a disagreement", run("market_cap", [{ s: "a", value: "5" }, { s: "a", src: "b", value: "5.000" }]), { a: "5" });
  expect("market_cap: a cap that is not a plain decimal abstains", run("market_cap", [{ s: "a", value: "-5" }]), { a: "non_numeric" });

  const series = (over = () => ({})) => Array.from({ length: 31 }, (_, back) => ({ s: "a", back, value: 100, ...over(back) }));
  expect("volatility: a flat price has volatility 0", run("volatility", series()), { a: 0 });
  // Source a is flat at 100, source b flat at 110, and the feed changes over halfway: no price ever moved.
  expect("volatility: a change of source is not a price move", run("volatility", series((back) => (back < 15 ? { src: "b", value: 110 } : {}))), { a: 0 });
  expect("volatility: two sources that disagree inside the window abstain", run("volatility", [...series(), { s: "a", src: "b", back: 12, value: 101 }]), { a: "conflicting_sources" });
  expect("volatility: a price in another unit inside the window abstains", run("volatility", series((back) => (back === 12 ? { unit: "EUR" } : {}))), { a: "unit_mismatch" });
  expect("volatility: prices stored as text are not used", run("volatility", series(() => ({ value: "100" }))), { a: "insufficient_returns" });
  // 30 daily returns are possible, so 24 are needed. Each price missing inside the window removes two, and the first price removes one.
  const without = (n) => series().filter((r) => ![5, 8, 11].slice(0, n).includes(r.back));
  expect("volatility: exactly 80% of the returns is enough (24 of 30), one fewer is not (23)", [run("volatility", without(3)), run("volatility", without(3).filter((r) => r.back !== 30))], [{ a: 0 }, { a: "insufficient_returns" }]);
  expect("freshness: a depth exactly 2 days old is used, one 3 days old is not", run("liquidity", [{ s: "a", back: 2, value: 5 }, { s: "b", back: 3, value: 5 }]), { a: 5, b: "stale" });
}

// --- register and cards ---------------------------------------------------------------
{
  const register = JSON.parse(fs.readFileSync(path.join(root, "validation/baselines/registry.json"), "utf8"));
  const rows = register.baselines;
  const cardOf = (r) => fs.readFileSync(path.join(root, r.card), "utf8");
  check("register: one row per pinned descriptor, with the pinned hash", JSON.stringify(Object.fromEntries(rows.map((r) => [r.id, r.descriptor_hash]))) !== "{}"
    && rows.length === Object.keys(pinned).length && rows.every((r) => pinned[r.id] === r.descriptor_hash), rows.map((r) => r.id));
  for (const d of Object.values(DESCRIPTORS)) {
    const id = `${d.id}@${d.version}`;
    const current = rows.filter((r) => r.state === "current" && r.id.startsWith(`${d.id}@`));
    check(`register: ${id} is the only current version of ${d.id}`, current.length === 1 && current[0].id === id, current);
    const md = cardOf(current[0]);
    check(`card: ${id} is named in its title and has every required section`, md.split("\n", 1)[0].endsWith(` · ${id}`) && cardProblems({ markdown: md }).length === 0, cardProblems({ markdown: md }));
    check(`card: ${id} names its direction and dataset or measure`, md.includes(`\`${d.direction}\``) && (md.includes(d.input.dataset) || md.includes("circulating market cap")));
  }
  check("register: a superseded version names the current one, and only a current version has a card",
    rows.every((r) => (r.state === "superseded" ? rows.some((x) => x.id === r.superseded_by && x.state === "current") && r.card === null : r.state === "current" && r.superseded_by === null && !!r.card)));
  check("register: every baseline card belongs to a registered version",
    fs.readdirSync(path.join(root, "docs/models/cards/baselines")).every((f) => rows.some((r) => r.card === `docs/models/cards/baselines/${f}`)));
  check("a baseline is never a served model: it is not in the model registry", register.served === false && !LEGACY_MODELS.some((m) => m.family.family_id.startsWith("baseline")));
}

// --- determinism ------------------------------------------------------------------
check("same archive and descriptor give byte-identical output",
  JSON.stringify(BASELINES.volatility(built.size.archive, { universe: UNIVERSE, decision_time: DECISION_TIME }))
  === JSON.stringify(BASELINES.volatility(buildArchive(generateScenario("size").deliveries.reverse().map((d) => admit(d, { licences: SOURCES }))), { universe: UNIVERSE, decision_time: DECISION_TIME })));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
