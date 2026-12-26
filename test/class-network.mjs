/* Network as a subject (#514), research slice: applicability matrix, supported-network
 * classification, profile states and the inheritance rule. Synthetic networks only;
 * no real network is assessed. Standalone: `node test/class-network.mjs`
 * (UPDATE_FIXTURES=1 regenerates docs/models/classes/network/matrix.json).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cardProblems } from "../worker/lib/class-gate.js";
import { CHAINS } from "../worker/lib/chains.js";
import {
  PROFILE_VERSION, DIMENSIONS, MECHANISMS, FACTORS, FACTOR_STATES, NETWORK_CLASSIFICATION,
  applicabilityMatrix, evaluateNetwork, inheritNetworkDependency,
} from "../worker/lib/network-profile.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const AS_OF = "2026-12-01T00:00:00Z";
const PARAMS = { max_age_days: 30 }; // fixture value, not a proposal
const OPTS = { as_of: AS_OF, params: PARAMS };
const D = (days) => new Date(Date.parse(AS_OF) - days * 86400000).toISOString();
const ob = (factor, value, source = "doc-a", days = 2, extra = {}) => ({ factor, value, source, as_of: D(days), ...extra });

// Synthetic networks (names are fixtures, not real networks).
const BASE = { chain: "synth-base", mechanism: "pos", parent: null };
const CHILD = { chain: "synth-child", mechanism: "settles_elsewhere", parent: "synth-base" };

const baseObs = [
  ob("consensus_mechanism", "pos"), ob("stake_or_hash_participation", 0.91),
  ob("producer_concentration", { top1: 0.2, top3: 0.45, top5: 0.6 }), ob("finality", { type: "deterministic", seconds: 768 }),
  ob("recorded_halts", { count: 0, seconds: 0, window_days: 365 }),
];
const childObs = [
  ob("consensus_mechanism", "settles_elsewhere"), ob("proof_system", "fraud"), ob("proof_system_maturity", "permissioned"),
  ob("producer_concentration", { top1: 1, top3: 1, top5: 1 }),
  ob("upgrade_control", { holder: "eoa", delay_s: 0 }), ob("transaction_ordering", { operators: 1, rule: "single sequencer" }),
  ob("finality", { type: "deterministic", seconds: 604800 }), ob("challenge_window", 604800), ob("data_availability", "parent_chain"),
  ob("forced_exit", { available: true, delay_s: 86400 }), ob("recorded_halts", { count: 1, seconds: 3600, window_days: 365 }),
];
const dim = (p, k) => p.dimensions.find((d) => d.key === k);
const fac = (p, k) => p.dimensions.flatMap((d) => d.factors).find((f) => f.key === k);

// ── 1. frame and matrix ─────────────────────────────────────────────────────
check("five dimensions and three mechanisms", DIMENSIONS.length === 5 && MECHANISMS.join() === "pow,pos,settles_elsewhere");
check("every factor names question, unit, sources with licence class, availability, failure modes and a dimension in the frame",
  FACTORS.every((f) => f.question && f.unit && f.sources.length && f.sources.every((s) => s.name && s.licence_class) && f.availability && f.failure_modes.length && DIMENSIONS.includes(f.dimension)));
check("every dimension has at least one factor", DIMENSIONS.every((d) => FACTORS.some((f) => f.dimension === d)));
check("every not-applicable cell states its reason", FACTORS.every((f) => MECHANISMS.every((m) => f.applies[m].applies || (f.applies[m].reason || "").length > 5)));
check("every mechanism has a required factor in consensus_security and settlement_finality",
  MECHANISMS.every((m) => ["consensus_security", "settlement_finality"].every((d) => FACTORS.some((f) => f.dimension === d && f.required && f.applies[m].applies))));

const doc = {
  schema: "network-profile-matrix/1", version: PROFILE_VERSION, issue: 514, generated_from: "worker/lib/network-profile.js",
  dimensions: DIMENSIONS, mechanisms: MECHANISMS, matrix: applicabilityMatrix(),
  factors: FACTORS.map(({ applies, ...f }) => f), networks: NETWORK_CLASSIFICATION,
};
const MATRIX = "docs/models/classes/network/matrix.json";
const text = JSON.stringify(doc, null, 2) + "\n";
if (process.env.UPDATE_FIXTURES === "1") fs.writeFileSync(path.join(root, MATRIX), text);
check("matrix.json equals the generated matrix", fs.existsSync(path.join(root, MATRIX)) && read(MATRIX) === text, "rerun with UPDATE_FIXTURES=1");

// ── 2. classification of the supported networks ─────────────────────────────
const ids = CHAINS.map((c) => c.id).sort();
const classified = NETWORK_CLASSIFICATION.map((n) => n.chain).sort();
check(`every supported network (${ids.length}) is classified exactly once`, ids.join() === classified.join(), { ids, classified });
check("every classification has a mechanism, a documentation URL, and a parent only when it settles elsewhere",
  NETWORK_CLASSIFICATION.every((n) => MECHANISMS.includes(n.mechanism) && /^https:\/\//.test(n.doc) && (n.mechanism === "settles_elsewhere") === !!n.parent));
check("every parent is itself a classified network", NETWORK_CLASSIFICATION.filter((n) => n.parent).every((n) => classified.includes(n.parent)));
check("hybrid classifications carry a note", ["bnb", "polygon"].every((c) => NETWORK_CLASSIFICATION.find((n) => n.chain === c).note));

// ── 3. profiles ─────────────────────────────────────────────────────────────
const pBase = evaluateNetwork(BASE, baseObs, OPTS);
check("PoS base network: dimensions_only, required dimensions assessed", pBase.profile_state === "dimensions_only" &&
  ["consensus_security", "decentralisation_control", "settlement_finality", "operational_resilience"].every((k) => dim(pBase, k).state === "assessed"), pBase);
check("PoS base: parent-only factors are not_applicable with a reason", ["proof_system", "challenge_window", "forced_exit"].every((k) => fac(pBase, k).state === "not_applicable" && fac(pBase, k).reason));
check("optional external-only factors are later_first_party or insufficient, never assessed without first-party data",
  fac(evaluateNetwork(BASE, [...baseObs, ob("client_diversity", { a: 0.6 })], OPTS), "client_diversity").state === "later_first_party" &&
  fac(evaluateNetwork(BASE, [...baseObs, ob("client_diversity", { a: 0.6 }, "node", 1, { first_party: true })], OPTS), "client_diversity").state === "assessed" &&
  fac(pBase, "client_diversity").state === "insufficient");
check("an optional-only dimension never withholds the profile", dim(pBase, "economic_sustainability").has_required === false && pBase.profile_state === "dimensions_only");

const pChild = evaluateNetwork(CHILD, childObs, OPTS);
check("settling network with a single operator and an immediate upgrade key: the facts are reported, not scored",
  pChild.profile_state === "dimensions_only" && fac(pChild, "transaction_ordering").value.operators === 1 && fac(pChild, "upgrade_control").value.delay_s === 0, pChild);
check("settling network: own-security factors are not_applicable", fac(pChild, "stake_or_hash_participation").state === "not_applicable" && fac(pChild, "security_budget").state === "not_applicable");

const noProof = evaluateNetwork(CHILD, childObs.filter((o) => !o.factor.startsWith("proof_system")), OPTS);
check("proof-system facts missing → insufficient, profile withheld", fac(noProof, "proof_system").state === "insufficient" &&
  dim(noProof, "consensus_security").state === "insufficient" && noProof.profile_state === "withheld" && noProof.dimensions_not_assessed.includes("consensus_security"), noProof);

const a = ob("upgrade_control", { holder: "multisig", delay_s: 0 }, "doc-a"), b = ob("upgrade_control", { holder: "multisig", delay_s: 604800 }, "contract-read");
const rest = childObs.filter((o) => o.factor !== "upgrade_control");
const c1 = evaluateNetwork(CHILD, [...rest, a, b], OPTS), c2 = evaluateNetwork(CHILD, [...rest, b, a], OPTS);
check("two sources disagreeing on the upgrade delay → conflicting, in either order", fac(c1, "upgrade_control").state === "conflicting" &&
  JSON.stringify(c1) === JSON.stringify(c2) && c1.profile_state === "withheld", fac(c1, "upgrade_control"));
check("identical redelivery from a second source agrees", fac(evaluateNetwork(CHILD, [...rest, a, { ...a, source: "doc-b" }], OPTS), "upgrade_control").state === "assessed");
check("object values compare independent of key order", fac(evaluateNetwork(CHILD, [...rest, a, { source: "doc-b", factor: "upgrade_control", as_of: a.as_of, value: { delay_s: 0, holder: "multisig" } }], OPTS), "upgrade_control").state === "assessed");

const fut = evaluateNetwork(BASE, [...baseObs.filter((o) => o.factor !== "finality"), ob("finality", { type: "deterministic", seconds: 768 }, "doc-a", -1)], OPTS);
check("an observation after as_of is invisible", fac(fut, "finality").state === "insufficient" && fac(fut, "finality").reason === "observation_after_evaluation_time");
const stale = evaluateNetwork(BASE, [...baseObs.filter((o) => o.factor !== "finality"), ob("finality", { type: "deterministic", seconds: 768 }, "doc-a", 45)], OPTS);
check("an observation past the age budget is stale and withholds", fac(stale, "finality").state === "stale" && stale.profile_state === "withheld");
check("unsourced or valueless observations do not count", fac(evaluateNetwork(BASE, [{ factor: "finality", value: 1, as_of: D(1) }, { factor: "finality", value: null, source: "x", as_of: D(1) }], OPTS), "finality").state === "insufficient");
check("unset parameters withhold", evaluateNetwork(BASE, baseObs, { as_of: AS_OF }).reason === "parameters_unset");
check("unclassified mechanism withholds", evaluateNetwork({ chain: "x", mechanism: "dag" }, [], OPTS).reason === "mechanism_unclassified");
check("settles elsewhere with no parent withholds", evaluateNetwork({ chain: "x", mechanism: "settles_elsewhere", parent: null }, [], OPTS).reason === "parent_network_unknown");
check("states used are the declared factor states", [pBase, pChild, noProof, c1, stale].every((p) => p.dimensions.flatMap((d) => d.factors).every((f) => FACTOR_STATES.includes(f.state))));

// ── 4. inheritance ──────────────────────────────────────────────────────────
const okProfiles = { "synth-base": pBase, "synth-child": pChild };
const inh = inheritNetworkDependency("synth-child", okProfiles);
check("deployment on a settling network reads its own and its parent's profile", inh.state === "assessed" && inh.path.join() === "synth-child,synth-base" && inh.read.length === 2, inh);
const withheldParent = inheritNetworkDependency("synth-child", { "synth-base": stale, "synth-child": pChild });
check("deployment whose parent profile is withheld → insufficient (parent_profile_withheld)", withheldParent.state === "insufficient" && withheldParent.reason === "parent_profile_withheld" && withheldParent.withheld === "synth-base", withheldParent);
check("missing parent profile → insufficient, never a favourable default", inheritNetworkDependency("synth-child", { "synth-child": pChild }).reason === "parent_profile_missing");
check("a profile filed under another network's id is not used", inheritNetworkDependency("elsewhere", { elsewhere: pBase }).reason === "profile_for_other_network" && inheritNetworkDependency("synth-child", { ...okProfiles, "synth-base": { ...pBase, network: "other" } }).state === "insufficient");
{
  const only = (v, over) => fac(evaluateNetwork(BASE, [...baseObs.filter((o) => o.factor !== "finality"), { ...ob("finality", v), ...over }], OPTS), "finality");
  check("an unusable value says so", only({ type: "deterministic", seconds: NaN }).reason === "value_not_usable" && only("unknown").reason === "value_not_usable");
  check("another network's observation says so", only({ type: "deterministic", seconds: 768 }, { network: "elsewhere" }).reason === "observation_for_other_network");
}
check("every closed list is the one its unit states, and the matrix publishes it", FACTORS.filter((f) => /^enum: /.test(f.unit)).every((f) => f.unit === `enum: ${f.values.join(" | ")}`));
check("missing own profile → insufficient", inheritNetworkDependency("nowhere", okProfiles).reason === "network_profile_missing");
const lf = evaluateNetwork(BASE, [...baseObs.filter((o) => o.factor !== "producer_concentration")], OPTS);
check("the weakest state along the chain wins", inheritNetworkDependency("synth-child", { "synth-base": lf, "synth-child": pChild }).state === "insufficient");
const loopA = { ...pChild, network: "la", parent: "lb" }, loopB = { ...pChild, network: "lb", parent: "la" };
check("a cycle is unresolved_loop", inheritNetworkDependency("la", { la: loopA, lb: loopB }).state === "unresolved_loop");
const deep = Object.fromEntries(["d0", "d1", "d2", "d3", "d4", "d5"].map((k, i) => [k, { ...pChild, network: k, parent: `d${i + 1}` }]));
check("traversal is bounded", inheritNetworkDependency("d0", deep, { max_depth: 4 }).state === "unresolved_depth");

// ── 5. no rating anywhere ───────────────────────────────────────────────────
const keys = (o) => (o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => [k, ...keys(v)]) : []);
const BANNED_KEYS = /^(score|band|rank|ranking|severity|rating|grade|overall)$/i;
check("no score, band, rank or severity key in any profile or inheritance result",
  [pBase, pChild, noProof, c1, inh, withheldParent, doc].every((o) => !keys(o).some((k) => BANNED_KEYS.test(k))));
const src = read("worker/lib/network-profile.js").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
check("the module computes no score or band", !/\b(score|band|rank|severity)\s*[:=]/i.test(src));

// ── 6. card and site copy ───────────────────────────────────────────────────
const card = read("docs/models/cards/network-profile.md");
check("card passes the template gate", cardProblems({ markdown: card }).length === 0, cardProblems({ markdown: card }));
check("card owner line names the Session 05 lane and #514", /^Owner: .*Session 05 lane.*issue #514/m.test(card));
check("every row of the card's factor table has the same number of cells", card.split("\n").filter((l) => /^\| `[a-z_]+` \| .*\?/.test(l)).every((l, _, all) => l.split(/(?<!\\)\|/).length === all[0].split(/(?<!\\)\|/).length));
check("card lists every supported network and every factor", CHAINS.every((c) => card.includes("| `" + c.id + "` |")) && FACTORS.every((f) => card.includes(f.key)));
const html = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
  e.name === "node_modules" || e.name.startsWith(".") ? [] : e.isDirectory() ? html(path.join(dir, e.name)) : /\.(html|md)$/.test(e.name) && !dir.startsWith("docs") ? [path.join(dir, e.name)] : []);
const claims = html(".").filter((f) => /\bnetwork\s+(risk\s+)?(score|rating|rank(ing)?)s?\b/i.test(read(f)));
check("no site copy claims a network score, rating or rank", claims.length === 0, claims);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
