// Independent oracle for network profiles (#514). Every case runs through
// worker/lib/network-profile.js and scripts/oracle/network_oracle.py, a
// separate Python implementation of docs/models/oracles-network.md. Synthetic
// networks only. Implementation evidence, not validation against outcomes.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateNetwork, inheritNetworkDependency, resolveFact, FACTORS } from "../worker/lib/network-profile.js";
import { readNetworkFacts, haltsFromRecords, valueProblems, CONTROL_SHARE } from "../worker/lib/network-facts.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = Number(process.env.ORACLE_SEED || 20261223), N = Number(process.env.ORACLE_RANDOM || 600);
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log("PASS  " + name); }
  else { failed++; console.log("FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail).slice(0, 900) : "")); }
}
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rnd = mulberry32(SEED), pick = (xs) => xs[Math.floor(rnd() * xs.length)], chance = (p) => rnd() < p;
const shuffle = (xs) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const AS_OF = "2026-12-01T00:00:00.000Z", T = Date.parse(AS_OF), DAY = 86400e3, MAX_AGE = 30;
const at = (days) => new Date(T - days * DAY).toISOString();
const ob = (factor, value, source = "doc-a", days = 1, over = {}) => ({ factor, value, source, as_of: at(days), ...over });
// A value, the same value with its keys in another order, and values that differ from it only inside.
const V = [{ holder: "multisig", delay: { seconds: 0, bypass: ["council"] } }, { delay: { bypass: ["council"], seconds: 0 }, holder: "multisig" },
  { holder: "multisig", delay: { seconds: 172800, bypass: ["council"] } }, { holder: "multisig", delay: { seconds: 0, bypass: [] } }, 0, 1, "1", false, true, ["a", "b"], ["b", "a"]];
// A factor with a closed list of values gets one of them; the others take any value.
const full = (value = 1, mechanism = "pos") => FACTORS.map((f) => ob(f.key, f.key === "consensus_mechanism" ? mechanism : f.values ? f.values[0] : value));
const base = (over = {}) => ({ chain: "base", mechanism: "pos", parent: null, observations: full(), ...over });
const child = (over = {}) => ({ chain: "child", mechanism: "settles_elsewhere", parent: "base", observations: full(1, "settles_elsewhere"), ...over });
const withoutIn = (mechanism) => (key, ...more) => [...full(1, mechanism).filter((o) => o.factor !== key), ...more];
const without = withoutIn("pos"), childWithout = withoutIn("settles_elsewhere");

const cases = [];
const add = (id, networks, over = {}) => cases.push({ id, networks, start: networks[0].chain, as_of: AS_OF, max_age_days: MAX_AGE, max_depth: 4, ...over });
const up = (...obs) => [child({ observations: childWithout("upgrade_control", ...obs) }), base()];
add("complete", [child(), base()]);
add("nested-disagreement", up(ob("upgrade_control", V[0]), ob("upgrade_control", V[2], "doc-b")));
add("nested-list-disagreement", up(ob("upgrade_control", V[0]), ob("upgrade_control", V[3], "doc-b")));
add("nested-key-order", up(ob("upgrade_control", V[0]), ob("upgrade_control", V[1], "doc-b")));
add("one-source-two-values", up(ob("upgrade_control", 1), ob("upgrade_control", 2)));
add("one-source-two-values-reversed", up(ob("upgrade_control", 2), ob("upgrade_control", 1)));
add("own-older-value-replaced", up(ob("upgrade_control", 1, "doc-a", 9), ob("upgrade_control", 2, "doc-a", 3)));
add("types-differ", up(ob("upgrade_control", 1), ob("upgrade_control", "1", "doc-b")));
add("missing", up());
add("null-value", up(ob("upgrade_control", null)));
add("no-source", up(ob("upgrade_control", 1, "")));
add("no-date", up(ob("upgrade_control", 1, "doc-a", 1, { as_of: "undated" })));
add("future", up(ob("upgrade_control", 1, "doc-a", -1)));
add("dated-at-as-of", up(ob("upgrade_control", 1, "doc-a", 0)));
add("age-at-limit", up(ob("upgrade_control", 1, "doc-a", MAX_AGE)));
add("age-past-limit", up(ob("upgrade_control", 1, "doc-a", MAX_AGE + 1 / 86400)));
add("one-fresh-of-two", up(ob("upgrade_control", 1, "doc-a", 90), ob("upgrade_control", 1, "doc-b", 2)));
add("first-party", [base({ observations: without("client_diversity", ob("client_diversity", 1, "node", 1, { first_party: true })) })]);
add("repeat-first-party", [base({ observations: without("client_diversity", ob("client_diversity", 1), ob("client_diversity", 1, "doc-a", 1, { first_party: true })) })]);
add("repeat-first-party-reversed", [base({ observations: without("client_diversity", ob("client_diversity", 1, "doc-a", 1, { first_party: true }), ob("client_diversity", 1)) })]);
add("parent-withheld", [child(), base({ observations: without("finality") })]);
add("parent-missing", [child()]);
add("parent-unknown", [child({ parent: null }), base()]);
add("unclassified", [base({ mechanism: "dag" })]);
add("no-age-budget", [child(), base()], { max_age_days: null });
add("proof-of-work", [base({ mechanism: "pow", observations: full(1, "pow") })]);
// What does not state a value (#514): each alone, inside an object, and beside a good reading.
const UNSTATED = { empty: "", blank: "  ", unknown: "Unknown", nan: NaN, infinite: Infinity, "nan-text": "NaN", "empty-object": {}, "empty-list": [], negative: -5, "null-inside": { seconds: null }, "unknown-inside": { type: "deterministic", seconds: "unknown" }, "negative-inside": [1, -1], "not-applicable": "N/A", "not-disclosed": " Not disclosed ", dash: "-", "long-dash": "\u2014", "question-mark": "?", "empty-object-inside": { type: "deterministic", detail: {} } };
for (const [k, v] of Object.entries(UNSTATED)) {
  add(`unstated-${k}`, up(ob("upgrade_control", v)));
  add(`unstated-${k}-beside-stated`, up(ob("upgrade_control", v), ob("upgrade_control", 1, "doc-b")));
}
add("other-network", up(ob("upgrade_control", 1, "doc-a", 1, { network: "base" })));
add("own-network", up(ob("upgrade_control", 1, "doc-a", 1, { network: "child" })));
add("outside-the-list", [child({ observations: childWithout("proof_system", ob("proof_system", "banana")) }), base()]);
add("another-mechanism", [base({ observations: full(1, "pow") })]);
add("cycle", [child({ parent: "b" }), child({ chain: "b", parent: "child" })]);
add("self-parent", [child({ parent: "child" })]);
const ladder = (n) => [...Array.from({ length: n - 1 }, (_, i) => child({ chain: `l${i}`, parent: i === n - 2 ? "base" : `l${i + 1}` })), base()];
add("depth-at-limit", ladder(4));
add("depth-past-limit", ladder(5));
add("cycle-longer-than-limit", Array.from({ length: 5 }, (_, i) => child({ chain: `c${i}`, parent: `c${(i + 1) % 5}` })));
add("cycle-at-limit", Array.from({ length: 4 }, (_, i) => child({ chain: `c${i}`, parent: `c${(i + 1) % 4}` })));
const FIXED = cases.length;
for (let i = 0; i < N; i++) {
  const names = ["n0", "n1", "n2", "n3", "n4"].slice(0, 1 + Math.floor(rnd() * 5));
  const messy = chance(0.6);
  const nets = names.map((chain, k) => {
    const mechanism = chance(0.03) ? "dag" : k === names.length - 1 && chance(0.8) ? pick(["pos", "pow"]) : pick(["settles_elsewhere", "settles_elsewhere", "settles_elsewhere", "pos"]);
    const parent = mechanism !== "settles_elsewhere" ? null : chance(0.03) ? null : chance(0.85) ? names[k + 1] ?? pick(names) : pick([...names, "nowhere"]);
    const observations = full(pick(V), mechanism).flatMap((o) => {
      if (!messy || chance(0.93)) return [o];
      return Array.from({ length: Math.floor(rnd() * 4) }, () => ob(o.factor, chance(0.6) ? o.value : chance(0.2) ? pick(Object.values(UNSTATED)) : pick(V), pick(["doc-a", "doc-b"]), pick([-1, 0, 1, 1, 2, 29, 30, 31]), chance(0.2) ? { first_party: true } : {}));
    });
    return { chain, mechanism, parent, observations: shuffle(observations) };
  });
  add(`random-${i}`, nets, { max_depth: pick([1, 2, 4, 4, 4]) });
}

const matrix = JSON.parse(readFileSync(path.join(ROOT, "docs/models/classes/network/matrix.json"), "utf8"));
const py = spawnSync("python3", ["-I", path.join(ROOT, "scripts/oracle/network_oracle.py")], { input: JSON.stringify({ matrix, cases }), encoding: "utf8", maxBuffer: 1 << 28 });
check("the oracle runs (python3, standard library only)", py.status === 0, py.stderr);
const oracle = new Map((py.status === 0 ? JSON.parse(py.stdout) : []).map((o) => [o.id, o]));

function library(c, order = (x) => x) {
  const profiles = Object.fromEntries(c.networks.map((n) => [n.chain, evaluateNetwork(n, order(n.observations), { as_of: c.as_of, params: c.max_age_days === null ? undefined : { max_age_days: c.max_age_days } })]));
  const dep = inheritNetworkDependency(c.start, profiles, { max_depth: c.max_depth });
  return { dependency: dep.state, profiles: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, { profile_state: p.profile_state,
    dimensions: Object.fromEntries(p.dimensions.map((d) => [d.key, d.state])), factors: Object.fromEntries(p.dimensions.flatMap((d) => d.factors).map((f) => [f.key, f.state])) }])) };
}
const sorted = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const lib = new Map(cases.map((c) => [c.id, library(c)]));
const errors = [...oracle.values()].filter((o) => o.error);
check("no oracle error, and one answer per case", errors.length === 0 && oracle.size === cases.length, errors.slice(0, 3));
for (const part of ["factors", "dimensions", "profile_state", "dependency"]) {
  const of = (r) => (part === "dependency" ? r?.dependency : Object.fromEntries(Object.entries(r?.profiles || {}).map(([k, p]) => [k, p[part]])));
  const bad = cases.filter((c) => sorted(of(lib.get(c.id))) !== sorted(of(oracle.get(c.id))));
  check(`${part}: the library equals the oracle on ${cases.length - bad.length}/${cases.length} (${FIXED} fixed, ${N} random, seed ${SEED})`, bad.length === 0, bad.slice(0, 2).map((c) => ({ id: c.id, library: of(lib.get(c.id)), oracle: of(oracle.get(c.id)) })));
}
const moved = cases.filter((c) => JSON.stringify(library(c, shuffle)) !== JSON.stringify(library(c, (x) => [...x].reverse())));
check("no result depends on the order of the observations", moved.length === 0, moved.slice(0, 2).map((c) => c.id));

// The cases reach every outcome, so agreement is not agreement on one state.
const seen = (f) => new Set([...oracle.values()].flatMap(f));
const need = (name, got, want) => check(`the cases reach every ${name}`, want.every((w) => got.has(w)), [...got]);
need("factor state", seen((o) => Object.values(o.profiles).flatMap((p) => Object.values(p.factors))), ["assessed", "not_applicable", "insufficient", "stale", "conflicting", "later_first_party"]);
need("dependency state", seen((o) => [o.dependency]), ["assessed", "insufficient", "unresolved_loop", "unresolved_depth"]);

// Named expectations, written by hand.
const up1 = (id) => lib.get(id).profiles.child.factors.upgrade_control;
check("a delay that differs only inside the value is conflicting, and withholds the deployment's dependency", up1("nested-disagreement") === "conflicting" && up1("nested-list-disagreement") === "conflicting" && lib.get("nested-disagreement").dependency === "insufficient");
check("the same value with its nested keys in another order agrees", up1("nested-key-order") === "assessed" && lib.get("nested-key-order").dependency === "assessed");
check("one source with two values for one date is conflicting, in either order", up1("one-source-two-values") === "conflicting" && up1("one-source-two-values-reversed") === "conflicting");
check("what states no value is insufficient alone and ignored beside a stated value", Object.keys(UNSTATED).every((k) => up1(`unstated-${k}`) === "insufficient" && up1(`unstated-${k}-beside-stated`) === "assessed"));
check("an observation of another network is not borrowed", up1("other-network") === "insufficient" && up1("own-network") === "assessed");
check("a value outside a factor's closed list is insufficient", lib.get("outside-the-list").profiles.child.factors.proof_system === "insufficient");
check("evidence for another mechanism conflicts with the classification", lib.get("another-mechanism").profiles.base.factors.consensus_mechanism === "conflicting" && lib.get("another-mechanism").dependency === "insufficient");
check("a source's newer value replaces its older one", up1("own-older-value-replaced") === "assessed");
check("a withheld or missing parent gives insufficient, never a favourable state", ["parent-withheld", "parent-missing"].every((id) => lib.get(id).dependency === "insufficient"));
check("depth: the limit is allowed, one more is not; a cycle within the limit is a loop", lib.get("depth-at-limit").dependency === "assessed" && lib.get("depth-past-limit").dependency === "unresolved_depth" && lib.get("cycle-at-limit").dependency === "unresolved_loop" && lib.get("cycle-longer-than-limit").dependency === "unresolved_depth" && lib.get("cycle").dependency === "unresolved_loop");

// The research draft in the same file reads facts by the same rule.
const draft = (...obs) => resolveFact(obs, { as_of: AS_OF, max_age_days: MAX_AGE });
check("draft: what states no value is insufficient", Object.values(UNSTATED).every((v) => draft(ob("x", v)).state === "insufficient"));
const own = [draft(ob("x", 1), ob("x", 2)), draft(ob("x", 2), ob("x", 1))];
check("draft: one source with two values for one date is conflicting with no value, in either order", own.every((r) => r.state === "conflicting" && r.value === null && r.reason === "source_disagrees_with_itself") && JSON.stringify(own[0]) === JSON.stringify(own[1]), own);
check("draft: nested differences conflict, nested key order does not, a newer value replaces an older one", draft(ob("x", V[0]), ob("x", V[2], "doc-b")).state === "conflicting" && draft(ob("x", V[0]), ob("x", V[1], "doc-b")).state === "assessed" && draft(ob("x", 1, "doc-a", 5), ob("x", 2)).value === 2);

// ── typed facts (docs/models/network-facts.md) ──────────────────────────────
{
  const GRID = 120, typed = [], mine = [], int = (n) => Math.floor(rnd() * (n + 1));
  const read = (net, facts) => readNetworkFacts(net, Object.entries(facts).filter(([, v]) => v !== null).map(([k, v]) => ob(k, v)), { as_of: AS_OF, params: { max_age_days: MAX_AGE } });
  for (let i = 0; i < 500; i++) {
    // Even sums, so that an equal split of a pair is on the grid too.
    const top1 = 2 * int(GRID / 2), top3 = Math.min(GRID, top1 + 2 * int(Math.min(top1, 30))), top5 = Math.min(GRID, top3 + 2 * int(20)), unattributed = int(GRID - top5);
    const mechanism = pick(["pos", "pow"]), value = { top1: top1 / GRID, top3: top3 / GRID, top5: top5 / GRID, unattributed: unattributed / GRID };
    typed.push({ kind: "producers", tops: [top1, top3, top5], unattributed, limit: CONTROL_SHARE[mechanism], grid: GRID });
    const m = read({ chain: "n", mechanism, parent: null }, { producer_concentration: value }).measures.producers_to_control;
    mine.push(top1 === 0 || valueProblems("producer_concentration", value).length ? null : { at_least: m.at_least, at_most: m.at_most });
  }
  const HOUR = 3600e3, t0 = Date.parse("2026-01-01T00:00:00Z"), iso = (h) => new Date(t0 + h * HOUR).toISOString();
  for (let i = 0; i < 300; i++) {
    const span = () => { const a = int(110) - 10; return [a, a + 1 + int(25)]; };
    const halts = Array.from({ length: int(4) }, span), gaps = Array.from({ length: int(3) }, span);
    if (halts.length && chance(0.2)) halts[0][1] = null;
    typed.push({ kind: "halts", halts, gaps, start: 0, end: 96 });
    const at = ([a, b]) => ({ from: iso(a), to: b === null ? null : iso(b) }), v = haltsFromRecords(halts.map(at), gaps.map(at), { from: iso(0), to: iso(96) });
    mine.push({ count: v.count, halted: v.seconds / 3600, observed: Math.round(v.observed_days * 24e6) / 1e6 });
  }
  for (let i = 0; i < 1500; i++) {
    const some = (f) => (chance(0.12) ? null : f()), open = chance(0.75);
    const facts = { proof_system: some(() => pick(["fraud", "validity", "none"])), proof_system_maturity: some(() => pick(["not_live", "permissioned", "permissionless", "permissionless"])),
      challenge_window: some(() => pick([0, 3600, 604800])), data_availability: some(() => pick(["parent_chain", "parent_chain", "external_committee", "none"])),
      upgrade_control: some(() => ({ holder: pick(["eoa", "multisig", "timelock"]), delay_s: pick([0, 3600, 608400, 608401, 1209600]), ...pick([{}, { bypass: [] }, { bypass: ["council"] }]) })),
      forced_exit: some(() => (open ? { available: true, delay_s: pick([0, 3600, 86400]) } : { available: false })), transaction_ordering: some(() => ({ operators: pick([1, 1, 5]), rule: "fixture" })),
      recorded_halts: some(() => ({ ...pick([{ count: 0, seconds: 0 }, { count: 2, seconds: 60 }]), window_days: 30, ...pick([{}, { observed_days: 30 }, { observed_days: 29 }]) })) };
    typed.push({ kind: "layer", facts });
    const r = read({ chain: "n", mechanism: "settles_elsewhere", parent: "p" }, facts), m = r.measures.exit_margin;
    mine.push({ margin: m.state === "computed" ? { seconds: m.seconds } : null, critical: Object.fromEntries(r.critical.filter((c) => c.state !== "not_applicable").map((c) => [c.code, c.state])) });
  }
  const run = spawnSync("python3", ["-I", path.join(ROOT, "scripts/oracle/network_oracle.py")], { input: JSON.stringify({ typed }), encoding: "utf8", maxBuffer: 1 << 28 });
  const theirs = run.status === 0 ? JSON.parse(run.stdout) : [];
  check("typed facts: the oracle runs, one answer per case", theirs.length === typed.length, run.stderr);
  for (const kind of ["producers", "halts", "layer"]) {
    const at = typed.map((c, i) => i).filter((i) => typed[i].kind === kind), bad = at.filter((i) => sorted(mine[i]) !== sorted(theirs[i]));
    check(`typed facts, ${kind}: the library equals the oracle on ${at.length - bad.length}/${at.length}`, bad.length === 0, bad.slice(0, 2).map((i) => ({ c: typed[i], library: mine[i], oracle: theirs[i] })));
  }
  const states = (code) => new Set(theirs.filter((x) => x?.critical).map((x) => x.critical[code]));
  check("typed facts: the cases reach present, absent and not known for every critical fact, and refused share lists",
    ["invalid_state_not_rejected", "upgrade_before_users_can_leave", "one_operator_and_no_forced_exit", "data_not_on_parent", "halt_recorded"].every((c) => states(c).size === 3) && theirs.some((x) => x === null) && theirs.some((x) => x?.at_least > 1));
}

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
