/* Cohort assembly, independent reconstruction, historical replay and the
 * publication gate, from stored rows (#161, #164, #165, #167, #169, #170).
 * Synthetic catalogue: test/lib/cohort-world.mjs. No network, no live data.
 * Standalone: `node test/cohort-reconstruction.mjs`.
 *
 * The oracle uses the fixture's declared truth and its own BigInt arithmetic.
 * It imports no kernel: not cap-math, netting, source policy or selection.
 */
import { TERMS } from "./lib/test-licences.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { cohortWorld, FIXTURE_POLICY, T, PUB, MIN, H, DAY, S, prov } from "./lib/cohort-world.mjs";
import { readUniverse, assembleCohort } from "../worker/lib/cohort-assembly.js";
import { evaluatePublication, publishSnapshot, loadPublicationObservations, rankDigest, UNSET_NUMERIC_GATES, NUMERIC_GATES } from "../worker/lib/publication-gate.js";
import { buildSnapshot, persistSnapshot, loadSnapshot, loadCitedObservations, replaySnapshot, explainRankChanges } from "../worker/lib/rank-snapshot.js";
import { reconcileSnapshot, explainShadowDiff } from "../worker/lib/cohort-selection.js";
import { createControlRecord } from "../worker/lib/recovery-fence.js";
import { computeCoverage, coverageSeries, ALL_CHAINS } from "../worker/lib/coverage.js";
import { UNSET_GATES } from "../worker/lib/cohort-expansion.js";
import { SOURCE_POLICY_V1, uncalibrated } from "../worker/lib/source-policy.js";
import { recordDecision, evaluate } from "../worker/lib/inclusion.js";
import { applyEvent, mintRegistryId } from "../worker/lib/registry-lifecycle.js";
import { submitRequest, stewardAction } from "../worker/lib/corrections.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? String(v) : v))?.slice(0, 900)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iso = (t) => new Date(t).toISOString();

/* ------------------------------------------------------------------ oracle */
// price × base / 10^decimals at 6 dp, half to even, as a decimal string.
function capOf({ price, base, decimals }) {
  const [i, f = ""] = price.split(".");
  let v = BigInt(i + f) * BigInt(base); const scale = f.length + decimals;
  if (scale > 6) {
    const d = 10n ** BigInt(scale - 6), q = v / d, r = v % d;
    v = r * 2n > d || (r * 2n === d && q % 2n === 1n) ? q + 1n : q;
  } else v *= 10n ** BigInt(6 - scale);
  const s = v.toString().padStart(7, "0");
  return { v, s: `${s.slice(0, -6)}.${s.slice(-6)}` };
}
function oracle(truth, size) {
  const order = [...truth].filter(([, t]) => t.status === "ranked").map(([id, t]) => ({ id, ...capOf(t) }))
    .sort((a, b) => (a.v > b.v ? -1 : a.v < b.v ? 1 : a.id < b.id ? -1 : 1));
  return { top: order.slice(0, size), cut: order.slice(size).map((x) => x.id) };
}
const digestOf = (top) => createHash("sha256").update(top.map((x, i) => `${i + 1}\tasset\t${x.id}\t${x.s}\n`).join("")).digest("hex");
const ranked = (b) => b.rows.filter((r) => r.rank !== null).map((r) => ({ id: r.subject_id, s: r.cap_value }));

const control = createControlRecord(); // the recovery record a publication must pass (#755)
const w = await cohortWorld();
const { db, ids, truth, options } = w;
const assemble = async ({ at = T, knownAt = PUB, ...o } = {}) => {
  const a = assembleCohort(await readUniverse(db, { at, knownAt }), { ...options, ...o });
  return a.status === "assembled" ? { a, b: await buildSnapshot(a.input) } : { a };
};
const rowOf = (b, key) => b.rows.find((r) => r.subject_id === ids[key]);

/* ---------------------------------------------- first 25 and 100, rebuilt */
const c25 = await assemble(), c100 = await assemble({ size: 100 });
for (const [size, { b }] of [[25, c25], [100, c100]]) {
  const o = oracle(truth, size);
  check(`first ${size}: the oracle gives the same assets, order and caps`, ranked(b).length === size && same(ranked(b), o.top.map(({ id, s }) => ({ id, s }))),
    ranked(b).map((r, i) => [r, o.top[i]?.id, o.top[i]?.s]).filter(([r, id, s]) => r.id !== id || r.s !== s).slice(0, 3));
  check(`first ${size}: a digest computed outside the Worker code matches`, await rankDigest(b.rows) === digestOf(o.top));
  check(`first ${size}: rankable assets below the cut are kept as outside-cohort-size`,
    same(b.rows.filter((r) => r.reason === "outside-cohort-size").map((r) => r.subject_id).sort(), [...o.cut].sort()));
  const rec = reconcileSnapshot({ header: b.header, rows: b.rows, observations: await loadCitedObservations(db, b.rows) });
  check(`first ${size}: every ranked row recomputes from the stored rows it cites`, rec.ok && rec.reconciled === size, rec.unreconciled);
  check(`first ${size}: one row for every catalogued asset, none lost or doubled`, b.rows.length === truth.size && new Set(b.rows.map((r) => r.subject_id)).size === truth.size);
}
check("the first 25 of the 100 are the 25", same(ranked(c100.b).slice(0, 25), ranked(c25.b)));
check("equal caps get distinct ranks, lower id first", (() => {
  const [x, y] = [rowOf(c25.b, "tie-a"), rowOf(c25.b, "tie-b")].sort((p, q) => (p.subject_id < q.subject_id ? -1 : 1));
  return x.cap_value === y.cap_value && y.rank === x.rank + 1;
})());

/* ----------------------------------------------------- one defect per asset */
for (const [id, t] of truth) {
  if (t.status === "ranked") continue;
  const r = c25.b.rows.find((x) => x.subject_id === id);
  check(`${t.key}: ${t.status}, ${t.reason}, no rank and no cap`, r.row_status === t.status && r.reason === t.reason && r.rank === null && r.cap_value === null, r);
}
check("each larger asset that is not ranked is in the queue with its row's reason", [...truth].filter(([, t]) => t.status === "withheld")
  .every(([id, t]) => c25.a.selection.queue.find((q) => q.subject_id === id)?.reason === t.reason), c25.a.selection.queue);
{
  const cites = async (key, col, table) => db.prepare(`SELECT * FROM ${table} WHERE obs_id = ?`).bind(rowOf(c25.b, key).inputs[col]).first();
  check("future-dated price: not cited; the one before the snapshot is", (await cites("future-price", "price_obs_id", "price_observations")).price === "310.5");
  const r = await cites("restated", "price_obs_id", "price_observations");
  check("restated price: the replacement is cited, not the row it replaced", r.price === "289.5" && r.supersedes !== null, r);
  const both = (await db.prepare("SELECT obs_id FROM price_observations WHERE subject_id = ? ORDER BY obs_id").bind(ids.duplicated).all()).results;
  check("same value recorded twice: ranked once, citing the lower observation id", both.length === 2 && rowOf(c25.b, "duplicated").inputs.price_obs_id === both[0].obs_id);
  const br = rowOf(c25.b, "bridged").inputs.netted;
  check("bridged leg: subtracted once, with its own stored amount, chain and backing deployment", br.length === 1 && br[0].amount_base === w.whole(5_000_000) && br[0].chain === "eip155:10"
    && br[0].backed_by === w.deps["bridged@1"] && br[0].minted_obs_id === br[0].supply_obs_id && br[0].escrow_obs_ids.length === 2 && rowOf(c25.b, "bridged").cap_value === "5400000000.000000", br);
  check("two native legs add up; neither is treated as a duplicate", rowOf(c25.b, "two-native").cap_value === "5200000000.000000" && rowOf(c25.b, "two-native").inputs.netted.length === 0);
  check("a representation names what it is counted through", rowOf(c25.b, "wrapper").inputs.represents.of === ids["future-price"] && rowOf(c25.b, "receipt").inputs.represents.kind === "reserve-backed-receipt");
}
{
  const u = await readUniverse(db, { at: T, knownAt: PUB });
  const a = { b: await buildSnapshot(assembleCohort({ ...u, escrows: [] }, options).input) };
  check("no escrow figure: the bridged asset is withheld, not assumed to be backed", rowOf(a.b, "bridged").reason === "unreconciled-representation" && rowOf(a.b, "bridged").inputs.netting_reason.includes("escrow"), rowOf(a.b, "bridged"));
  const legs = (b, k) => rowOf(b, k).inputs.netted;
  check("a withheld asset still lists its excluded leg, with the reason and what backs it", legs(a.b, "bridged").length === 1 && legs(a.b, "bridged")[0].deployment_id === w.deps["bridged@10"] && legs(a.b, "bridged")[0].backed_by === w.deps["bridged@1"]
    && legs(c25.b, "escrow-short").length === 1 && legs(c25.b, "escrow-short")[0].reason === "bridged-representation-of-escrowed-supply", [legs(a.b, "bridged"), legs(c25.b, "escrow-short")]);
  check("…and publishes no amount for it: nothing was subtracted", [...legs(a.b, "bridged"), ...legs(c25.b, "escrow-short")].every((e) => !("supply_obs_id" in e) && !("amount_base" in e)));
}

/* --------------------------------------------------------- order and inputs */
{
  const u = await readUniverse(db, { at: T, knownAt: PUB });
  let seed = 7;
  const shuffle = (xs) => xs.map((x) => [(seed = (seed * 48271) % 2147483647), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  const hashes = new Set();
  for (let k = 0; k < 5; k++) {
    const v = Object.fromEntries(Object.entries(u).map(([key, x]) => [key, Array.isArray(x) ? shuffle(x) : x]));
    hashes.add((await buildSnapshot(assembleCohort(v, options).input)).header.content_hash);
  }
  check("row order does not change the snapshot: five shuffles, one content hash", hashes.size === 1 && hashes.has(c25.b.header.content_hash), [...hashes]);
  check("the published source policy, with unset thresholds, assembles nothing", (() => {
    const { sourcePolicy, ...rest } = options; const r = assembleCohort(u, rest);
    return r.status === "refused" && r.reason === "policy-not-calibrated" && same(r.missing, ["price.tolerance_bps", "supply.divergence_bps"]);
  })());
  check("before any inclusion policy was in force: refused", (await assemble({ at: Date.parse("2026-11-01T00:00:00Z") })).a.reason === "no-inclusion-policy-in-force");
  let threw = 0;
  for (const o of [{ max_observation_age_s: undefined }, { sources: undefined }]) try { assembleCohort(u, { ...options, ...o }); } catch { threw++; }
  check("no age budget or no source registry is an error, never a default", threw === 2);
  const broken = await readUniverse({ prepare() { throw new Error("no such table"); } }, { at: T, knownAt: PUB });
  check("registry unavailable: refused, not an empty cohort", broken.status === "refused" && assembleCohort(broken, options).reason === "registry-unavailable");
}

/* ------------------------------------------------------------------- gate */
const LIC = (source, o = {}) => ({ licence_id: `lic-${source}`, source, state: "active", redistribution: "api", attribution: null, upstreams: [source], effective: "2026-12-01", expires: null, decision_ref: "test-decision", terms: TERMS(), ...o });
const REG = { schema: "source-licences/1", reviewed_at: "2026-12-01", licences: ["src:venue", "src:agg", "src:chain"].map((s) => LIC(s)) };
// Thresholds that exist only to drive the function. Not proposals.
const GATES = Object.fromEntries(Object.entries({ entity_coverage: "0.1", withheld_rate: "0.9", unexplained_rank_changes: "0" }).map(([k, threshold]) => [k, { threshold, decision_ref: "test-decision" }]));
const NOW = iso(PUB);
const records = async (b, a, o = {}) => ({
  coverage: a.coverage, register: REG, gates: GATES,
  reconstruction: { content_hash: b.header.content_hash, rank_digest: await rankDigest(b.rows), reviewer_kind: "human", reviewer_role: "independent_reviewer", independent: true, completed_at: iso(T + 5 * MIN), evidence_ref: "test-record" },
  approval: { content_hash: b.header.content_hash, decision: "go", approver_role: "designated_owner", decided_at: iso(T + 6 * MIN), decision_ref: "test-decision" }, ...o });
const full = await records(c25.b, c25.a);
const obs = await loadPublicationObservations(db, c25.b.rows);
const gate = (o = {}) => evaluatePublication({ built: c25.b, observations: obs, previous: null, now: NOW, ...full, ...o });
const reasons = (g) => g.failing.map((f) => `${f.gate}:${f.reason}${f.metric ? `:${f.metric}` : ""}`);

{
  const g = await gate();
  check("gate: with every record present it allows, and reports what it measured", g.decision === "allowed" && g.failing.length === 0 && g.measured.entity_coverage !== null, g);
  const none = await gate({ register: null, gates: UNSET_NUMERIC_GATES, reconstruction: null, approval: null });
  check("gate: with no records it refuses and lists all four kinds at once", none.decision === "refused" && same([...new Set(none.failing.map((f) => f.gate))], ["source-rights", "numeric", "reconstruction", "owner-approval"])
    && none.failing.filter((f) => f.reason === "threshold-not-set").length === Object.keys(NUMERIC_GATES).length, none.failing);
  const real = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/source-licences.json"), "utf8"));
  check("gate: the repository's own licence register clears no source cited here", (await gate({ register: real })).failing.filter((f) => f.gate === "source-rights").length === 6);
}
const rec = full.reconstruction, app = full.approval, h0 = "0".repeat(64);
const one = [
  ["source under review", { register: { ...REG, licences: [LIC("src:venue", { state: "under_review" }), LIC("src:agg"), LIC("src:chain")] } }, "source-rights:licence_under_review"],
  ["licence expired by the time of publication", { register: { ...REG, licences: [LIC("src:venue", { expires: "2026-12-20" }), LIC("src:agg"), LIC("src:chain")] } }, "source-rights:licence_expired"],
  ["licence for pages but not the API", { register: { ...REG, licences: [LIC("src:venue", { redistribution: "display_only" }), LIC("src:agg"), LIC("src:chain")] } }, "source-rights:licence_display_only_excludes_api"],
  ["terms refuse a derived figure", { register: { ...REG, licences: [LIC("src:venue", { terms: TERMS({ derive: "refused" }) }), LIC("src:agg"), LIC("src:chain")] } }, "source-rights:right_derive_refused"],
  ["terms nobody read", { register: { ...REG, licences: [LIC("src:venue", { terms: undefined }), LIC("src:agg"), LIC("src:chain")] } }, "source-rights:right_derive_not_read"],
  ["cited source missing from the register", { register: { ...REG, licences: [LIC("src:venue"), LIC("src:agg")] } }, "source-rights:licence_unknown"],
  ["active licence with no owner decision", { register: { ...REG, licences: [LIC("src:venue", { decision_ref: null }), LIC("src:agg"), LIC("src:chain")] } }, "source-rights:register-invalid"],
  ["one threshold unset", { gates: { ...GATES, withheld_rate: null } }, "numeric:threshold-not-set:withheld_rate"],
  ["threshold with no decision behind it", { gates: { ...GATES, withheld_rate: { threshold: "0.9" } } }, "numeric:threshold-without-decision:withheld_rate"],
  ["threshold given as a float", { gates: { ...GATES, withheld_rate: { threshold: 0.9, decision_ref: "test-decision" } } }, "numeric:threshold-not-a-decimal-string:withheld_rate"],
  ["coverage below its threshold", { gates: { ...GATES, entity_coverage: { threshold: "0.99", decision_ref: "test-decision" } } }, "numeric:below-threshold:entity_coverage"],
  ["withheld rate above its threshold", { gates: { ...GATES, withheld_rate: { threshold: "0.01", decision_ref: "test-decision" } } }, "numeric:above-threshold:withheld_rate"],
  ["previous snapshot not stated", { previous: undefined }, "numeric:previous-snapshot-not-stated:unexplained_rank_changes"],
  ["reconstruction of another snapshot", { reconstruction: { ...rec, content_hash: h0 } }, "reconstruction:other-snapshot"],
  ["reconstruction reached other ranks", { reconstruction: { ...rec, rank_digest: h0 } }, "reconstruction:ranks-differ"],
  ["reconstruction by a model", { reconstruction: { ...rec, reviewer_kind: "model" } }, "reconstruction:reviewer-not-human"],
  ["reconstruction by the builder", { reconstruction: { ...rec, independent: false } }, "reconstruction:reviewer-not-independent"],
  ["reconstruction with no evidence", { reconstruction: { ...rec, evidence_ref: "" } }, "reconstruction:record-incomplete"],
  ["approval of another snapshot", { approval: { ...app, content_hash: h0 } }, "owner-approval:other-snapshot"],
  ["owner said no-go", { approval: { ...app, decision: "no-go" } }, "owner-approval:decision-is-not-go"],
  ["approval by someone else", { approval: { ...app, approver_role: "release_manager" } }, "owner-approval:approver-not-designated-owner"],
  ["approval dated after the attempt", { approval: { ...app, decided_at: iso(PUB + MIN) } }, "owner-approval:decided-at-invalid"],
  ["approval given before the reconstruction", { approval: { ...app, decided_at: iso(T + 4 * MIN) } }, "owner-approval:decided-before-reconstruction"],
];
for (const [name, o, want] of one) { const g = await gate(o); check(`gate: ${name} → refused for that alone`, g.decision === "refused" && [...new Set(reasons(g))].join() === want, reasons(g)); }
{
  const rows = structuredClone(c25.b.rows); rows[0].cap_value = "1.000000";
  const g = await gate({ built: { header: c25.b.header, rows } });
  check("gate: a cap changed after the build is refused as integrity and reconciliation", reasons(g).includes("integrity:content-hash-mismatch") && reasons(g).includes("reconciliation:ranked-rows-do-not-reconcile"), reasons(g));
  const shadow = await buildSnapshot({ ...c25.a.input, crawl: { complete: false, reason: "shadow" } });
  check("gate: a shadow build is refused even with records made for it", reasons(await evaluatePublication({ built: shadow, observations: obs, previous: null, now: NOW, ...(await records(shadow, c25.a)) })).includes("completeness:shadow"));
}
{
  const count = async () => (await db.prepare("SELECT COUNT(*) AS n FROM rank_snapshots").first()).n;
  const no = await publishSnapshot(db, c25.b, { ...full, approval: null }, { now: NOW, control });
  check("publish: refused without approval, nothing written", no.result === "refused-by-gate" && await count() === 0, no);
}
// Only the gate may write a snapshot from Worker code.
{
  const files = fs.readdirSync(path.join(root, "worker"), { recursive: true }).filter((f) => f.endsWith(".js"));
  const users = files.filter((f) => /\b(persistSnapshot|restateSnapshot)\b/.test(fs.readFileSync(path.join(root, "worker", f), "utf8"))).map((f) => f.replaceAll("\\", "/")).sort();
  const importing = users.filter((f) => /import[^;]*\b(persistSnapshot|restateSnapshot)\b[^;]*from/.test(fs.readFileSync(path.join(root, "worker", f), "utf8")));
  check("no Worker module but the gate imports the snapshot writers", same(importing, ["lib/publication-gate.js"]), importing);
}

/** Publishes the same build into a second copy of the world whose first coverage write fails. */
async function buildLost() {
  const w2 = await cohortWorld(), n = async (t) => (await w2.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n, counts = async () => ({ snaps: await n("rank_snapshots"), rows: await n("coverage_metrics") });
  const at = assembleCohort(await readUniverse(w2.db, { at: T, knownAt: PUB }), w2.options), b = await buildSnapshot(at.input), rec = await records(b, at);
  const broken = { prepare: (sql) => { if (/INSERT INTO coverage_metrics/.test(sql)) throw new Error("fixture: write refused"); return w2.db.prepare(sql); }, batch: (x) => w2.db.batch(x) };
  let threw = false;
  try { await publishSnapshot(broken, b, rec, { now: NOW, control }); } catch { threw = true; }
  const before = await counts(), again = await publishSnapshot(w2.db, b, rec, { now: NOW, control });
  return { threw, before, again: { result: again.result, coverage: again.coverage }, after: await counts() };
}

/* ------------------------------------- published, then history moves on */
const p1 = await publishSnapshot(db, c25.b, full, { now: NOW, control });
check("publish: with every record present the snapshot is stored as published", p1.result === "applied" && p1.status === "published", p1);
{
  const { a, b } = c25, stored = await loadSnapshot(db, p1.snapshot_id);
  const cov = computeCoverage({ header: stored.header, rows: stored.rows, chains: a.coverage.chains, legs: a.coverage.legs });
  const sum = oracle(truth, 25).top.reduce((s, x) => s + x.v, 0n);
  const e = cov.metrics.find((m) => m.chain === ALL_CHAINS && m.metric === "entity");
  const eligible = [...truth.values()].filter((t) => ["ranked", "withheld"].includes(t.status)).length;
  check("coverage: denominator counts ranked, withheld and size-cut assets", e.numerator === "25" && e.denominator === String(eligible), e);
  check("coverage: the cohort sum counts each asset once, and the chains add up to it", cov.invariants.chain_sum_exact && !cov.invariants.unattributed.length && cov.invariants.cohort_cap_sum.replace(".", "") === String(sum), cov.invariants);
  check("coverage: no capitalization share without a licensed reference total", cov.metrics.filter((m) => m.metric === "cap_weighted").every((m) => m.ratio === null));
  const kept = await coverageSeries(db, { snapshotId: p1.snapshot_id }), key = (m) => `${m.chain}|${m.metric}`;
  const matches = (m) => { const k = kept.find((x) => key(x) === key(m)); return !!k && ["status", "numerator", "denominator", "ratio"].every((f) => (k[f] ?? null) === (m[f] ?? null)); };
  check("publish: the coverage rows are stored with the snapshot, one per chain and measure", p1.coverage === "applied" && kept.length === cov.metrics.length && cov.metrics.every(matches)
    && new Set(kept.map((m) => m.chain)).size > 2, { stored: kept.length, computed: cov.metrics.length });
  // The review queue lists what may be larger than the cut-off; the size cut is counted from the rows.
  const reasonsOf = (xs) => { const o = {}; for (const x of xs) { const k = `${x.row_status}:${x.reason}`; o[k] = (o[k] || 0) + 1; } return Object.fromEntries(Object.entries(o).sort()); };
  const cut = b.rows.filter((r) => r.reason === "outside-cohort-size"), queued = a.selection.queue.filter((q) => q.row_status === "withheld");
  const left = Object.fromEntries(Object.entries(kept.find((m) => m.chain === ALL_CHAINS && m.metric === "entity").remainder).sort());
  check("coverage: the stored remainder is the size cut plus the withheld assets of the review queue, reason by reason", cut.length > 0 && queued.length > 0 && same(left, reasonsOf([...cut, ...queued])), { left, expected: reasonsOf([...cut, ...queued]) });
  // The write of the coverage rows failed after the snapshot was stored.
  const lost = await buildLost();
  check("publish: a failed coverage write is an error, and running it again stores only what is missing", lost.threw && lost.before.snaps === 1 && lost.before.rows === 0 && lost.again.result === "no-op"
    && lost.again.coverage === "applied" && lost.after.snaps === 1 && lost.after.rows === cov.metrics.length, lost);
  // The public read (#164): nothing that is not counted goes missing between the netting kernel and the reader.
  const answers = new Map();
  for (const id of truth.keys()) answers.set(id, (await handleV1Rankings(new Request(`https://x.test/api/v1/assets/${id}/capitalization?snapshot=${encodeURIComponent(p1.snapshot_id)}`), { HEALTH_DB: db }, { now: () => Date.parse(NOW) }).then((r) => r.json())).data);
  let legsSeen = 0, wrappersSeen = 0; const lost164 = [];
  for (const [id, ev] of Object.entries(a.evidence)) {
    const d = answers.get(id), shown = d?.representations_netted ?? [];
    for (const e of ev.netting.excluded) { legsSeen++; if (!shown.some((x) => x.deployment_id === e.deploymentId && x.reason === e.reason && x.reason)) lost164.push([truth.get(id).key, "leg", shown]); }
    if (shown.length !== ev.netting.excluded.length) lost164.push([truth.get(id).key, "count", shown]);
    const of = ev.netting.representation?.of ?? null;
    if (of) wrappersSeen++;
    if ((d?.represents?.of ?? null) !== of || (of && d.represents.kind !== ev.netting.representation.kind)) lost164.push([truth.get(id).key, "represents", d?.represents]);
  }
  check(`API: every excluded leg (${legsSeen}) is listed with its reason, and every wrapper or receipt (${wrappersSeen}) names what it is counted through`, legsSeen >= 3 && wrappersSeen >= 4 && lost164.length === 0, lost164);
  check("stored snapshot verifies and equals the build", stored.hash_verified && stored.header.content_hash === b.header.content_hash);
}

// What becomes known only after publication, about the same moment T.
const LATER = PUB + 3 * H, L = PUB + H;
const leadRow = c25.b.rows.find((r) => /^ord\d*[02468]$/.test(truth.get(r.subject_id).key)); // one price source, so its restatement contradicts nobody
const lead = leadRow.subject_id, leadKey = truth.get(lead).key;
const old = await db.prepare("SELECT * FROM price_observations WHERE obs_id = ?").bind(leadRow.inputs.price_obs_id).first();
await w.price(leadKey, "1.5", { observed_at: old.observed_at, ingested_at: L, supersedes: old.obs_id }); // a restated price
await w.price("no-price", "0.000000001", { ingested_at: L });                                           // a late first price
await w.supply("two-native", w.whole(21_000_000), { observed_at: T - 30 * MIN, ingested_at: L });          // a late, newer supply that its legs do not support
const NEW = await mintRegistryId(db, "asset", { random: () => new Uint8Array(16).fill(9) });
await applyEvent(db, { eventKey: "cw:late", op: "create-asset", reason: "fixture", args: { id: NEW, effectiveAt: T - DAY }, prov: prov(L, "late") }); // registered late, valid earlier
await applyEvent(db, { eventKey: "cw:delist2", op: "delist", reason: "fixture", args: { assetId: ids.duplicated, effectiveAt: T - H }, prov: prov(L, "delist2") });
await applyEvent(db, { eventKey: "cw:merge", op: "merge", reason: "fixture", args: { survivorId: ids["tie-a"], mergedId: ids["tie-b"], effectiveAt: T - H }, prov: prov(L, "merge") });
await recordDecision(db, { subject: S(ids["restated"]), decided_at: L, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:1"], result: evaluate({ identity: "unresolved" }) });
const q = await submitRequest(db, { subject_id: ids["future-price"], field: "supply", claimed_value: "1", evidence_links: ["https://evidence.example.invalid/1"] }, { now: L });
{
  const open = await assemble({ knownAt: LATER });
  check("an open correction request alone does not withhold an asset", rowOf(open.b, "future-price").row_status === "ranked", rowOf(open.b, "future-price"));
}
const st = await stewardAction(db, q.request_id, { actor: "steward:fixture", state: "under-review", disputed: true }, { now: L + MIN });
check("(fixture) the steward marks it disputed", st.status === "recorded", st);

{
  const as = await assemble();
  check("replay as published: rebuilt from today's tables at the old knowledge time, same content hash", as.b.header.content_hash === c25.b.header.content_hash,
    as.b.rows.filter((r, i) => !same(r, c25.b.rows[i])).slice(0, 2));
  const again = await assemble({ size: 100 });
  check("replay as published, first 100: same content hash", again.b.header.content_hash === c100.b.header.content_hash);
  const stored = await loadSnapshot(db, p1.snapshot_id);
  check("replay against the stored header and rows: both agree", (await replaySnapshot({ input: as.a.input, header: stored.header, rows: stored.rows })).match === true);
}
const now2 = await assemble({ knownAt: LATER });
{
  const r = (k) => rowOf(now2.b, k);
  check("corrected view differs from what was published", now2.b.header.content_hash !== c25.b.header.content_hash);
  check("corrected: an asset whose price was restated far down leaves the cohort", now2.b.rows.find((x) => x.subject_id === lead).rank === null);
  check("corrected: a delisting and a merge dated before the snapshot become tombstones", r("duplicated").reason === "delisted" && r("tie-b").reason === "merged" && r("tie-b").inputs.successor_id === ids["tie-a"], [r("duplicated"), r("tie-b")]);
  check("corrected: the receipt of a delisted asset is no longer counted through it", r("receipt").reason === "unreconciled-representation", r("receipt"));
  check("corrected: a supply its legs do not support is withheld", r("two-native").reason === "unreconciled-representation", r("two-native"));
  check("corrected: the disputed asset is withheld as under correction", r("future-price").reason === "under-correction", r("future-price"));
  check("corrected: an inclusion decision made after the snapshot does not reach back", r("restated").row_status === "ranked", r("restated"));
  check("corrected: an asset registered later but valid then is listed as pending", now2.b.rows.find((x) => x.subject_id === NEW)?.row_status === "pending");
  // The oracle, with its truth updated by hand.
  const t2 = new Map(truth);
  t2.set(lead, { ...truth.get(lead), price: "1.5" });
  t2.set(ids["no-price"], { status: "ranked", price: "0.000000001", base: w.whole(9_000_000_000), decimals: 18 });
  for (const k of ["duplicated", "tie-b", "two-native", "future-price"]) t2.set(ids[k], { status: "withheld" });
  const o = oracle(t2, 25);
  check("corrected: the oracle again gives the same 25 and caps", same(ranked(now2.b), o.top.map(({ id, s }) => ({ id, s }))), ranked(now2.b).slice(0, 3));
  const why = explainRankChanges(c25.b, now2.b);
  check("every rank change between the two views is attributed to an input", why.unattributed.length === 0 && why.changes.length > 0, why.unattributed);
}
{
  const NOW2 = iso(LATER);
  const over = await publishSnapshot(db, now2.b, await records(now2.b, now2.a), { now: NOW2, control });
  check("a different build cannot overwrite a published snapshot", over.result === "rejected-conflict", over);
  const stale = await publishSnapshot(db, now2.b, full, { now: NOW2, control, restates: p1.snapshot_id, note: "test-correction" });
  check("restatement: the first snapshot's approval and reconstruction do not carry over", stale.result === "refused-by-gate"
    && reasons(stale.gate).includes("owner-approval:other-snapshot") && reasons(stale.gate).includes("reconstruction:other-snapshot"), stale);
  const r = await publishSnapshot(db, now2.b, await records(now2.b, now2.a), { now: NOW2, control, restates: p1.snapshot_id, note: "test-correction" });
  check("restatement: the new revision has its own coverage rows, and the first keeps its own", r.coverage === "applied" && (await coverageSeries(db, { snapshotId: r.snapshot_id })).length > 0
    && (await coverageSeries(db, { snapshotId: p1.snapshot_id })).length > 0, r.coverage);
  check("restatement: published as a new revision with its own records", r.result === "applied" && r.supersedes === p1.snapshot_id, r);
  const first = await loadSnapshot(db, p1.snapshot_id), second = await loadSnapshot(db, r.snapshot_id);
  check("history: the original keeps its rows and hash, marked restated and linked", first.hash_verified && first.header.content_hash === c25.b.header.content_hash
    && first.header.status === "restated" && first.header.superseded_by === r.snapshot_id && second.header.supersedes === p1.snapshot_id && second.header.restatement_note === "test-correction");
  const re = await assemble({ knownAt: LATER });
  check("history: both revisions still replay from the tables, each at its own knowledge time",
    re.b.header.content_hash === second.header.content_hash && (await assemble()).b.header.content_hash === first.header.content_hash);
}

/* ------------------------------------------ the next day's snapshot */
{
  const T2 = T + DAY, P2 = T2 + 10 * MIN;
  const seen = new Set();
  for (const r of (await db.prepare("SELECT subject_id, price FROM price_observations WHERE source_id = 'src:venue' AND ingested_at <= ? ORDER BY observed_at DESC").bind(LATER).all()).results) {
    if (seen.has(r.subject_id)) continue; seen.add(r.subject_id);
    const key = truth.get(r.subject_id).key;
    if (/^ord|^restated$|^tie-a$/.test(key)) await w.price(key, r.price, { observed_at: T2 - 5 * MIN, ingested_at: T2 - 4 * MIN });
  }
  const next = await assemble({ at: T2, knownAt: P2, max_observation_age_s: 2 * 86400 });
  const d = explainShadowDiff(now2.b, next.b);
  check("next day: ranks still come out, and every change since the restated snapshot is explained", next.b.header.n_ranked === 25 && d.unexplained.length === 0, { n: next.b.header.n_ranked, d: d.unexplained });
  check("next day: an asset with no new price is withheld as stale, not carried forward", rowOf(next.b, "bridged").reason === "stale-input", rowOf(next.b, "bridged"));
  check("next day: the later inclusion decision now applies", rowOf(next.b, "restated").row_status === "excluded");
  check("cited netting leg changes count as an input change", (() => {
    const row = (leg, rank, cap) => ({ subject_id: "a", rank, cap_value: cap, row_status: "ranked", inputs: { price_obs_id: "p", supply_obs_id: "s", netted: [{ supply_obs_id: leg }] } });
    const x = explainShadowDiff({ rows: [row("l1", 1, "2")] }, { rows: [row("l2", 2, "1")] });
    return x.unexplained.length === 0 && x.changes[0].explained_by === "own-inputs";
  })());
}
// The decision packet states what is open; it must stay true of the code and register.
{
  const doc = fs.readFileSync(path.join(root, "docs/validation/cohort-publication-decision-packet.md"), "utf8");
  const reg = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/source-licences.json"), "utf8"));
  const gates = [...Object.keys(NUMERIC_GATES), ...Object.keys(UNSET_GATES)];
  check("decision packet: names every unset gate and source-policy threshold", gates.every((g) => doc.includes(`\`${g}\``)) && Object.values(UNSET_NUMERIC_GATES).every((v) => v === null)
    && uncalibrated(SOURCE_POLICY_V1).every((x) => doc.includes(`\`${x}\``)), gates.filter((g) => !doc.includes(`\`${g}\``)));
  check("decision packet: no licence is active and no circulating-supply source is listed, as it says", reg.licences.every((l) => l.state === "under_review" && l.redistribution === "none") && reg.m1_fields.circulating_supply.length === 0);
}
check("the fixture policy is labelled as one", FIXTURE_POLICY.version.endsWith("-fixture"));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
