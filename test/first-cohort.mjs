/* First-25 cohort, end to end on synthetic data (#169).
 *
 * registry (#152) → inclusion (#153) → observations (#160) → selection
 * (cohort-selection.js) → snapshot (#165) → coverage (#167) → public reads
 * (#166) → worksheet → independent recompute from public responses only.
 * No feed, no network: synthetic candidates only. Standalone:
 * `node test/first-cohort.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { applyEvent, mintRegistryId } from "../worker/lib/registry-lifecycle.js";
import { recordDecision, evaluate, decisionAt, inclusionQueue } from "../worker/lib/inclusion.js";
import { appendPrice, appendSupply, latestPrice, latestSupply } from "../worker/lib/observations.js";
import { selectCohort, buildWorksheet, reconcileSnapshot, explainShadowDiff, SELECTION_VERSION } from "../worker/lib/cohort-selection.js";
import { buildSnapshot, persistSnapshot, replaySnapshot } from "../worker/lib/rank-snapshot.js";
import { computeCoverage, persistCoverage, ALL_CHAINS } from "../worker/lib/coverage.js";
import { handleV1Rankings, MEASURE_KEY } from "../worker/handlers/v1/rankings.js";
import { handleV1Coverage } from "../worker/handlers/v1/coverage.js";
import { licenceForTest } from "./lib/test-licences.mjs";

licenceForTest("src:fixture");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIG = path.join(root, "migrations");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const iso = (t) => new Date(t).toISOString();
const H = 3600000, DAY = 24 * H;
const T = Date.parse("2026-11-02T00:00:00Z");
const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
const E18 = "000000000000000000";
const S = (id) => ({ subject_type: "asset", subject_id: id });
const prov = (t, k) => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:first-cohort#${k}`, evidenceHash: null });

// Five largest candidates are ineligible, one way each.
const INELIGIBLE = [
  { tag: "unresolved-identity", facts: { identity: "unresolved" }, expect: ["excluded", "identity-unresolved"] },
  { tag: "no-attributable-supply", facts: { supply_attributable: false }, expect: ["excluded", "unranked:supply-not-attributable"] },
  { tag: "conflicting-price", flags: { conflictingSources: true }, expect: ["withheld", "conflicting-sources"] },
  { tag: "duplicate-representation", facts: { duplicate_of: "ast_dup" }, expect: ["excluded", "duplicate-representation"] },
  { tag: "licence-restricted", flags: { licenceRestricted: true }, expect: ["withheld", "licence-restricted"] },
];
const good = (o = {}) => ({ identity: "resolved", class: "protocol_token", independent_sources: 3, supply_attributable: true,
  data_age_s: 3600, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token", ...o });

async function world() {
  const db = new D1(MIG);
  const cands = [];
  for (let i = 0; i < 40; i++) {
    // Seeded per candidate, so the cohort's ids are the same on every run and
    // can be frozen for other sessions (S04-N40). Production mints randomly.
    const id = await mintRegistryId(db, "asset", { random: () => new Uint8Array(createHash("sha256").update(`first-cohort:candidate:${i}`).digest().subarray(0, 16)) });
    const r = await applyEvent(db, { eventKey: `fc:create:${i}`, op: "create-asset", reason: "first-cohort candidate", args: { id, effectiveAt: T - 30 * DAY }, prov: prov(T - 30 * DAY, `c${i}`) });
    if (r.status !== "applied") throw new Error(JSON.stringify(r));
    // Candidate i has price 40-i (so 0 is the largest), supply 1,000,000 tokens.
    const bad = INELIGIBLE[i];
    await recordDecision(db, { subject: S(id), result: evaluate(good(bad?.facts)), decided_at: T - DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:1"] });
    const ev = (k) => ({ subject: S(id), source_id: bad?.flags?.licenceRestricted ? "src:unlicensed" : "src:fixture", evidence_locator: `fixture:first-cohort#${k}${i}`, observed_at: T - H, ingested_at: T - H + 1000, status: "observed" });
    await appendPrice(db, { ...ev("p"), quote_currency: "USD", price: String(40 - i) + ".25", source_kind: "aggregator" });
    await appendSupply(db, { ...ev("s"), definition: "circulating", amount_base: "1000000" + E18, decimals: 18, units: "token", attribution: "third_party_computed", methodology_ref: "fixture" });
    cands.push({ id, i, bad });
  }
  return { db, cands };
}

// What a scheduled builder (session 07) would gather per candidate from D1.
async function gather(db, cands, at) {
  const out = [];
  for (const { id, bad } of cands) {
    const d = await decisionAt(db, S(id), at);
    const p = await latestPrice(db, S(id), { asOf: at });
    const s = await latestSupply(db, S(id), "circulating", { asOf: at });
    out.push({
      subject: S(id), inclusion: { decision: d.decision, reasons: d.reasons },
      price: p.obs_id ? { amount: p.price, currency: p.quote_currency, observed_at: iso(p.observed_at) } : null,
      supply: s.obs_id ? { base: s.amount_base, decimals: s.decimals, observed_at: iso(s.observed_at) } : null,
      flags: bad?.flags || {},
      inputs: { price_obs_id: p.obs_id ?? null, supply_obs_id: s.obs_id ?? null, source_verdict: bad?.flags?.conflictingSources ? "conflicting" : "agreed" },
    });
  }
  return out;
}
async function obsMaps(db) {
  const m = async (t) => new Map((await db.prepare(`SELECT * FROM ${t}`).all()).results.map((r) => [r.obs_id, r]));
  return { price: await m("price_observations"), supply: await m("supply_observations"), fx: new Map() };
}
async function get(db, url, now = T + DAY) {
  const req = new Request("https://defiscoring.test" + url);
  const res = (await handleV1Rankings(req, { HEALTH_DB: db }, { now: () => now })) || (await handleV1Coverage(req, { HEALTH_DB: db }, { now: () => now }));
  return { status: res.status, body: JSON.parse(await res.text()) };
}

/* ------------------------------------------------------------------- run */
const { db, cands } = await world();
const byTag = Object.fromEntries(cands.filter((c) => c.bad).map((c) => [c.bad.tag, c.id]));

// Before any publication: none-yet, never placeholder rows.
{
  const r = await get(db, "/api/v1/rankings/fungible");
  check("before publication: none-yet with no rows", r.status === 200 && r.body.status === "none-yet" && r.body.data.length === 0);
}

const candidates = await gather(db, cands, T);
const sel = selectCohort(candidates, { size: 25 });
check("selection: 25 selected, none short", sel.selected.length === 25 && sel.short === 0, sel);
check("selection: the five larger ineligible candidates are skipped", INELIGIBLE.every((b) => !sel.selected.includes(byTag[b.tag])));
check("selection: the 25 are candidates 5..29 (largest eligible)", sel.selected.every((id) => { const c = cands.find((x) => x.id === id); return c.i >= 5 && c.i <= 29; }));
check("queue: each larger ineligible candidate listed with its reason", INELIGIBLE.every((b) => {
  const q = sel.queue.find((x) => x.subject_id === byTag[b.tag]);
  return q && q.row_status === b.expect[0] && q.reason === b.expect[1];
}), sel.queue);
check("queue: nothing smaller than the cut-off is listed", sel.queue.length === 5, sel.queue.length);
check("cut-off is the 25th cap", sel.cutoff === "11250000.000000", sel.cutoff);

// Shadow: an incomplete crawl stores a snapshot that is never public.
{
  const shadow = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T), max_observation_age_s: 86400, policies: POL, crawl: { complete: false, reason: "shadow" }, members: sel.members });
  const p = await persistSnapshot(db, shadow, { now: iso(T + H) });
  check("shadow build stored as incomplete", p.status === "incomplete", p);
  const r = await get(db, "/api/v1/rankings/fungible");
  check("shadow build is not public: still none-yet", r.body.status === "none-yet");
}

const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: sel.members });
const pub = await persistSnapshot(db, built, { now: iso(T + 2 * H) });
check("published as a revision after the shadow attempt", pub.result === "applied" && pub.status === "published" && pub.snapshot_id.endsWith(":r2"), pub);
const header = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(pub.snapshot_id).first();
check("header: universe denominator and tie policy stated", header.n_ranked === 25 && header.n_catalogued === 40 && header.n_withheld === 2 && header.n_eligible === 27 && JSON.parse(header.tie_policy).tiebreak, header);

// Coverage, published with the snapshot. No licensed reference total yet.
const rows = (await db.prepare("SELECT * FROM rank_snapshot_rows WHERE snapshot_id = ?").bind(pub.snapshot_id).all()).results;
const chains = new Map(cands.map((c) => [c.id, ["eip155:1"]]));
const legs = new Map(rows.filter((r) => r.row_status === "ranked").map((r) => [r.subject_id, [{ chain: "eip155:1", leg: "native", counted: true, supply: { base: "1000000" + E18, decimals: 18 } }]]));
const cov = computeCoverage({ header, rows, chains, legs });
await persistCoverage(db, header, cov, { now: iso(T + 2 * H) });
// Owner decision (#169, 2026-12-10): the 10 eligible candidates cut by cohort size count in the eligible
// denominator: 40 catalogued − 3 excluded for other reasons = 37 = 25 ranked + 2 withheld + 10 cut.
check("coverage: 25/37 eligible (size cut counted), 25/40 catalogued", cov.metrics.find((m) => m.chain === ALL_CHAINS && m.metric === "entity").ratio === "0.675675" &&
  cov.metrics.find((m) => m.chain === ALL_CHAINS && m.metric === "entity").remainder["excluded:outside-cohort-size"] === 10 && cov.metrics.find((m) => m.chain === ALL_CHAINS && m.metric === "entity_catalogued").denominator === "40");
check("coverage: cap-weighted not-available without a licensed reference", cov.metrics.find((m) => m.chain === ALL_CHAINS && m.metric === "cap_weighted").status === "not-available");

// Worksheet.
const ws = buildWorksheet({ header, rows, observations: await obsMaps(db), selection: sel });
check("worksheet: 25 of 25 ranked rows reconcile to dated observations", ws.summary.ranked === 25 && ws.summary.reconciled === 25, ws.summary);
check("worksheet: every other row carries an explicit exception", ws.rows.filter((r) => r.row_status !== "ranked").every((r) => typeof r.exception === "string" && r.exception), ws.rows.filter((r) => !r.reconciled && !r.exception));
check("worksheet cites the snapshot and selection version", ws.snapshot_id === pub.snapshot_id && ws.content_hash === header.content_hash && ws.selection.version === SELECTION_VERSION);
check("worksheet: prices and supplies have sources, definitions and ages", ws.rows.filter((r) => r.row_status === "ranked").every((r) => r.price.source_id && r.supply.definition === "circulating" && r.price.age_s === 3600));
const licRow = rows.find((r) => r.subject_id === byTag["licence-restricted"]);
check("source without a licence class: withheld licence-restricted, not published", licRow.row_status === "withheld" && licRow.reason === "licence-restricted" && licRow.cap_value === null, licRow);

// Publication precondition (#589): every ranked row reconciles with the
// observations it cites. A helper for the publishing job; nothing calls it yet.
{
  const observations = await obsMaps(db);
  const rec = reconcileSnapshot({ header, rows, observations });
  check("reconcile: the published cohort reconciles, 25 of 25, nothing unreconciled", rec.ok === true && rec.ranked === 25 && rec.reconciled === 25 && rec.unreconciled.length === 0 && rec.content_hash === header.content_hash, rec);
  check("reconcile: the builder's own rows (inputs as objects) give the same answer", reconcileSnapshot({ header: built.header, rows: built.rows, observations }).ok === true);

  // Six members built from the stored observations of candidates 5..10
  // (price 35.25 down to 30.25, supply 1,000,000 tokens each).
  const c = (i) => candidates.find((x) => x.subject.subject_id === cands[i].id);
  const el = (i, o = {}) => ({ ...S(cands[i].id), decision: "eligible", price: c(i).price, supply: c(i).supply, inputs: c(i).inputs, ...o });
  const members = [
    el(5),                                                                           // control
    el(6, { price: { ...c(6).price, amount: "8" } }),                                // declared price is not the cited one
    el(7, { price: c(8).price, supply: c(8).supply, inputs: c(8).inputs }),          // another subject's observations, value consistent
    el(8, { inputs: { ...c(8).inputs, netted: [{ representation: "wrapped", note: "fixture" }] } }),                    // netted, cited supply already net
    el(9, { supply: { ...c(9).supply, base: "600000" + E18 }, inputs: { ...c(9).inputs, netted: [{ representation: "wrapped", note: "fixture" }] } }), // netted, cited supply is gross
    el(10, { inputs: null }),                                                        // cites nothing
    { ...S(cands[11].id), decision: "eligible", price: c(11).price, inputs: c(11).inputs }, // withheld: not reconciled, not reported
  ];
  const probe = await buildSnapshot({ cohort_id: "fungible-probe", snapshot_at: iso(T), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members });
  check("reconcile probe: six rows ranked, one withheld", probe.header.n_ranked === 6 && probe.header.n_withheld === 1, probe.header);
  const r = reconcileSnapshot({ header: probe.header, rows: probe.rows, observations });
  const un = (i) => r.unreconciled.find((x) => x.subject_id === cands[i].id);
  check("reconcile: not ok; 2 of 6 ranked rows reconcile, 4 are reported", r.ok === false && r.ranked === 6 && r.reconciled === 2 && r.unreconciled.length === 4, r);
  check("reconcile: control row is not reported", !un(5));
  check("reconcile: declared price 8 against a cited price of 34.25 → value-mismatch, both values shown",
    un(6)?.reason === "value-mismatch" && un(6).cap_published === "8000000.000000" && un(6).cap_recomputed === "34250000.000000" && un(6).price_obs_id === c(6).inputs.price_obs_id && un(6).subject_type === "asset", un(6));
  check("reconcile: another subject's observations → foreign-subject even though the value agrees",
    un(7)?.reason === "foreign-subject" && un(7).cap_published === un(7).cap_recomputed && un(7).foreign.length === 2
      && un(7).foreign.every((f) => f.subject_id === cands[8].id && f.subject_type === "asset") && un(7).foreign.map((f) => f.input).join() === "price,supply", un(7));
  check("reconcile: netted row whose cited supply is the supply after netting reconciles", !un(8));
  check("reconcile: netted row whose cap is below its cited supply → value-mismatch, the netting list carried",
    un(9)?.reason === "value-mismatch" && un(9).cap_published === "18750000.000000" && un(9).cap_recomputed === "31250000.000000" && un(9).netting.length === 1 && un(9).netting[0].representation === "wrapped", un(9));
  check("reconcile: ranked row that cites nothing → observation-not-found", un(10)?.reason === "observation-not-found" && un(10).price_obs_id === null && un(10).cap_recomputed === null, un(10));
  check("reconcile: a withheld row is not reported", !un(11) && r.unreconciled.every((x) => x.rank !== null));
  // Same id string under another subject type is another subject.
  const retyped = { ...observations, price: new Map([...observations.price].map(([k, v]) => [k, v.obs_id === c(5).inputs.price_obs_id ? { ...v, subject_type: "deployment" } : v])) };
  const rt = reconcileSnapshot({ header: probe.header, rows: probe.rows, observations: retyped }).unreconciled.find((x) => x.subject_id === cands[5].id);
  check("reconcile: same id under another subject type → foreign-subject (price only)", rt?.reason === "foreign-subject" && rt.foreign.length === 1 && rt.foreign[0].input === "price" && rt.foreign[0].subject_type === "deployment", rt);
  // Rows as stored (inputs as a JSON string) behave the same.
  const stored = probe.rows.map((x) => ({ ...x, inputs: JSON.stringify(x.inputs) }));
  const rs = reconcileSnapshot({ header: probe.header, rows: stored, observations });
  check("reconcile: stored rows (inputs as JSON text) give the same report", JSON.stringify(rs.unreconciled) === JSON.stringify(r.unreconciled), rs);
}

// Queue reconciles with the inclusion queue.
{
  const iq = await inclusionQueue(db);
  const ids = new Set(iq.rows.map((x) => x.subject_id ?? x.subject?.subject_id));
  const fromInclusion = INELIGIBLE.filter((b) => b.facts).map((b) => byTag[b.tag]);
  check("queue entries from inclusion decisions are in the inclusion queue", fromInclusion.every((id) => ids.has(id)), [...ids]);
}

// Public reads only: an independent reviewer recomputes all 25 caps and the order.
{
  const r = await get(db, "/api/v1/rankings/fungible?limit=500");
  check("public ranking: 25 rows, status partial", r.body.data.length === 25 && r.body.status === "partial");
  const all = await get(db, "/api/v1/rankings/fungible?include=all&limit=500");
  check("public: all rows = n_catalogued and the queue is visible", all.body.data.length === 40 && INELIGIBLE.every((b) => all.body.data.some((x) => x.subject.subject_id === byTag[b.tag] && x.rank === null && x.reason === b.expect[1])));
  const recomputed = [];
  let mismatches = 0, leaks = 0;
  for (const row of r.body.data) {
    const c = (await get(db, `/api/v1/assets/${row.subject.subject_id}/capitalization`)).body.data;
    for (const k of Object.keys(c[MEASURE_KEY])) if (/fdv|tvl|fully/i.test(k)) leaks++;
    // reviewer's arithmetic: price × amount_base / 10^decimals, at 6 dp
    const [pi, pf = ""] = c.price.value.split(".");
    const pInt = BigInt(pi + pf), pScale = pf.length;
    const v = pInt * BigInt(c.supply.value); const scale = pScale + c.supply.decimals;
    const sixdp = scale >= 6 ? v / 10n ** BigInt(scale - 6) : v * 10n ** BigInt(6 - scale);
    const s = sixdp.toString().padStart(7, "0");
    const val = s.slice(0, -6) + "." + s.slice(-6);
    if (val !== row[MEASURE_KEY].value) mismatches++;
    recomputed.push({ id: row.subject.subject_id, v: sixdp });
  }
  recomputed.sort((a, b) => (a.v > b.v ? -1 : a.v < b.v ? 1 : a.id < b.id ? -1 : 1));
  check("reviewer: all 25 caps recomputed from public responses match", mismatches === 0, mismatches);
  check("reviewer: rank order matches the snapshot", recomputed.every((x, i) => r.body.data[i].subject.subject_id === x.id));
  check("no FDV or TVL under the capitalization field for the 25", leaks === 0);
  check("ranking cites snapshot date, tie policy and universe", r.body.meta.coverage.snapshot.snapshot_at === iso(T) && r.body.meta.coverage.snapshot.tie_policy.version && r.body.meta.coverage.catalogued === 40);
  const c = await get(db, `/api/v1/coverage?snapshot=${encodeURIComponent(pub.snapshot_id)}`);
  check("coverage published for the cohort with numerator and denominator", c.body.data.some((m) => m.metric === "entity" && m.numerator === "25" && m.denominator === "37"));
}

// Replay from archived inputs reproduces the hash.
{
  const rp = await replaySnapshot({ input: { cohort_id: "fungible", snapshot_at: iso(T), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: sel.members }, header: { content_hash: header.content_hash } });
  check("replay from archived inputs matches the content hash", rp.match, rp);
}

// Shadow comparison N → N+1: every rank change is explained by inputs.
{
  const T2 = T + DAY;
  const lift = cands.find((c) => c.i === 20); // moves up past several
  // Only the lifted asset has a new observation; the others keep theirs.
  await appendPrice(db, { subject: S(lift.id), source_id: "src:fixture", evidence_locator: "fixture:first-cohort#p2", observed_at: T2 - H, ingested_at: T2 - H + 1000, status: "observed", quote_currency: "USD", price: "33.75", source_kind: "aggregator" });
  const c2 = await gather(db, cands, T2);
  // Supply unchanged: reuse the same supply obs ids, as a builder would.
  const sel2 = selectCohort(c2, { size: 25 });
  const b2 = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T2), max_observation_age_s: 2 * 86400, policies: POL, crawl: { complete: true }, members: sel2.members });
  const d = explainShadowDiff({ rows: built.rows }, { rows: b2.rows });
  check("shadow N→N+1: rank changes exist and all are explained", d.changes.length > 0 && d.unexplained.length === 0, d);
  const moved = d.changes.find((x) => x.subject_id === lift.id);
  check("the lifted asset is explained by its own inputs", moved && moved.explained_by === "own-inputs" && moved.from === 16 && moved.to === 3, moved);
  const pushed = d.changes.filter((x) => x.subject_id !== lift.id);
  check("assets pushed down are explained by the lifted asset crossing them", pushed.length === 13 && pushed.every((x) => Array.isArray(x.explained_by) && x.explained_by.includes(lift.id) && x.to === x.from + 1), pushed);
  // A mutant: a rank change with no input change anywhere is flagged.
  const mutant = built.rows.map((r) => ({ ...r }));
  const a = mutant.find((r) => r.rank === 1), b = mutant.find((r) => r.rank === 2);
  [a.rank, b.rank] = [2, 1];
  const dm = explainShadowDiff({ rows: built.rows }, { rows: mutant });
  check("mutant: a rank swap without input changes is unexplained", dm.unexplained.length === 2, dm);
}

// Frozen subject manifest (S04-N40): the exact ids, ranks and queue of the
// first-25 cohort, for sessions that replay it (S05). Regenerate only on an
// intended change: `node test/first-cohort.mjs --write-manifest`.
{
  const MANIFEST = path.join(root, "test/fixtures/cohort/first-25-manifest.json");
  const manifest = {
    note: "Frozen first-25 cohort from test/first-cohort.mjs (synthetic, offline). Ids are seeded: sha256('first-cohort:candidate:<i>')[0..16).",
    selection_version: SELECTION_VERSION, cohort_id: "fungible", snapshot_at: iso(T), policies: POL,
    // content_hash is left out: it covers observation ids, which are minted
    // per run. Replay against one archive is checked above.
    snapshot_id: pub.snapshot_id,
    counts: { catalogued: header.n_catalogued, eligible: header.n_eligible, ranked: header.n_ranked, withheld: header.n_withheld },
    ranked: rows.filter((r) => r.row_status === "ranked").sort((a, b) => a.rank - b.rank)
      .map((r) => ({ rank: r.rank, subject_id: r.subject_id, candidate: cands.find((c) => c.id === r.subject_id).i })),
    not_ranked: sel.queue.map((q) => ({ subject_id: q.subject_id, candidate: cands.find((c) => c.id === q.subject_id)?.i ?? null, row_status: q.row_status, reason: q.reason })),
  };
  const text = JSON.stringify(manifest, null, 2) + "\n";
  if (process.argv.includes("--write-manifest")) { fs.mkdirSync(path.dirname(MANIFEST), { recursive: true }); fs.writeFileSync(MANIFEST, text); }
  const frozen = fs.existsSync(MANIFEST) ? fs.readFileSync(MANIFEST, "utf8") : null;
  check("frozen manifest: this run reproduces test/fixtures/cohort/first-25-manifest.json byte for byte", frozen === text,
    frozen ? "differs: an intended change needs --write-manifest and a note on #200" : "missing");
  check("frozen manifest: 25 ranked rows, ranks 1..25, distinct canonical ids", manifest.ranked.length === 25 &&
    manifest.ranked.every((r, k) => r.rank === k + 1) && new Set(manifest.ranked.map((r) => r.subject_id)).size === 25);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} first-cohort checks passed`);
process.exit(failed.length ? 1 : 0);
