/* Capitalization, rank and history reads, /api/v1 (#166).
 *
 * Drives worker/handlers/v1/rankings.js directly (router registration is a
 * coordinated follow-up through #200) over frozen #165 rank snapshots built
 * from #160 observation rows. Standalone: `node test/read-api-v1-caps.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { handleV1Rankings, MEASURE_KEY } from "../worker/handlers/v1/rankings.js";
import { buildSnapshot, persistSnapshot, restateSnapshot as restateChecked } from "../worker/lib/rank-snapshot.js";
// The restatement fixtures declare a corrected value without storing a
// restated observation for it, so the #589 reconciliation precondition is
// switched off for them, explicitly. Publications stay checked.
const restateSnapshot = (db, id, b, o = {}) => restateChecked(db, id, b, { reconcile: false, ...o });
import { appendPrice, appendSupply, computeFdv as computeFdvAt } from "../worker/lib/observations.js";
// The fixtures simulate time: an FDV "recorded at R" is derived with the
// writer's clock at R (#587: the stored recorded_at is the writer's clock).
const computeFdv = (d, o, c) => computeFdvAt(d, o, c ?? { now: o?.recorded_at ?? Date.now() });
import { mintId } from "../worker/lib/ids.js";
import { createAsset, addDeployment } from "../worker/lib/registry.js";
import { applyEvent, mintRegistryId, withdrawDeployment } from "../worker/lib/registry-lifecycle.js";
import { NETTING_RULES_VERSION } from "../worker/lib/supply-netting.js";
import { assertLabel } from "../worker/lib/classification.js";
import { handleV1Coverage } from "../worker/handlers/v1/coverage.js";
import { computeCoverage, persistCoverage } from "../worker/lib/coverage.js";
import { LIST_STATUS } from "../worker/lib/read-envelope.js";
import { licenceForTest } from "./lib/test-licences.mjs";

licenceForTest("src:fixture");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const MIG = path.join(root, "migrations");
const SCHEMA = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/schemas/read-api-v1.schema.json"), "utf8"));
const H = 3600000, DAY = 24 * H;
const T1 = Date.parse("2026-11-01T00:00:00Z"), T2 = T1 + DAY, T3 = T1 + 2 * DAY;
const NOW = T1 + 3 * DAY;
const iso = (t) => new Date(t).toISOString();
const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };

async function get(db, url, { now = NOW, headers = {}, method = "GET", withheldFields, staleAfterSeconds, env } = {}) {
  const req = new Request("https://defiscoring.test" + url, { method, headers });
  const res = await handleV1Rankings(req, env || { HEALTH_DB: db }, { now: () => now, withheldFields, staleAfterSeconds });
  if (!res) return null;
  const text = res.status === 304 ? "" : await res.text();
  return { status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : null };
}

// Subjects: A, B, C ranked; D has no supply (withheld); E excluded; F tombstoned.
const id = () => mintId("asset");
const [A, B, C, D, E, F] = [id(), id(), id(), id(), id(), id()].sort();
const S = (x) => ({ subject_type: "asset", subject_id: x });

async function obs(db, subject, t, price, supplies) {
  const ev = (k) => ({ source_id: "src:fixture", evidence_locator: `fixture:caps#${k}`, observed_at: t, ingested_at: t + 1000, status: "observed" });
  const p = price == null ? null : await appendPrice(db, { subject: S(subject), ...ev("p"), quote_currency: "USD", price, source_kind: "aggregator" });
  const out = [];
  for (const [definition, amount, attribution = "third_party_computed", source = "src:fixture"] of supplies) {
    out.push(await appendSupply(db, { subject: S(subject), ...ev("s" + definition), source_id: source, definition, amount_base: amount, decimals: 18, units: "token", attribution, methodology_ref: "fixture" }));
  }
  return { p, s: out };
}

function member(subject, t, price, supplyBase, refs, extra = {}) {
  return {
    ...S(subject), decision: "eligible",
    price: price && { amount: price, currency: "USD", observed_at: iso(t) },
    supply: supplyBase && { base: supplyBase, decimals: 18, observed_at: iso(t) },
    inputs: { price_obs_id: refs?.p?.obs_id ?? null, supply_obs_id: refs?.s?.[0]?.obs_id ?? null, source_verdict: "agreed" },
    ...extra,
  };
}

async function snapshot(db, t, members, { publishAt = t + H } = {}) {
  const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(t), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members });
  return persistSnapshot(db, built, { now: iso(publishAt) });
}

const E18 = "000000000000000000";
async function seeded() {
  const db = new D1(MIG);
  // T1: A, B ranked, C ranked; D no supply; E excluded; F eligible.
  const a1 = await obs(db, A, T1, "2", [["circulating", "1000" + E18], ["total", "1200" + E18], ["max", "2000" + E18]]);
  const b1 = await obs(db, B, T1, "1", [["circulating", "500" + E18]]);
  const c1 = await obs(db, C, T1, "4", [["circulating", "100" + E18]]);
  const d1 = await obs(db, D, T1, "3", []);
  const f1 = await obs(db, F, T1, "1", [["circulating", "10" + E18]]);
  await snapshot(db, T1, [
    member(A, T1, "2", "1000" + E18, a1), member(B, T1, "1", "500" + E18, b1), member(C, T1, "4", "100" + E18, c1),
    member(D, T1, "3", null, d1), { ...S(E), decision: "excluded", reason: "inclusion-policy", inputs: null },
    member(F, T1, "1", "10" + E18, f1),
  ]);
  // T2: B overtakes A; C ties with A on value; F tombstoned (merged).
  const a2 = await obs(db, A, T2, "1", [["circulating", "1000" + E18]]);
  const b2 = await obs(db, B, T2, "3", [["circulating", "500" + E18]]);
  const c2 = await obs(db, C, T2, "10", [["circulating", "100" + E18]]);
  await snapshot(db, T2, [
    member(A, T2, "1", "1000" + E18, a2), member(B, T2, "3", "500" + E18, b2), member(C, T2, "10", "100" + E18, c2),
    member(D, T2, "3", null, d1), { ...S(E), decision: "excluded", reason: "inclusion-policy", inputs: null },
    { ...S(F), decision: "tombstoned", reason: "merged-into:" + A, inputs: null },
  ]);
  return { db, members2: { a2, b2, c2, d1 } };
}

const schemaOk = (b) => b && typeof b.meta === "object" && SCHEMA.$defs?.meta && LIST_STATUS.includes(b.status);

/* ------------------------------------------------------------------------- */

// none-yet is a 200, not an empty ranking or a 404.
{
  const db = new D1(MIG);
  const r = await get(db, "/api/v1/rankings/fungible");
  check("none-yet: 200 with status none-yet", r.status === 200 && r.body.status === "none-yet" && r.body.data.length === 0, r.body);
  const c = await get(db, `/api/v1/assets/${A}/capitalization`);
  check("none-yet: capitalization is null with a reason, never 0", c.status === 200 && c.body.data[MEASURE_KEY].value === null && c.body.data[MEASURE_KEY].reason === "not-in-a-published-snapshot", c.body);
  const s = await get(db, "/api/v1/rankings/fungible/snapshots");
  check("none-yet: snapshot list says none-yet", s.body.status === "none-yet" && s.body.data.length === 0, s.body);
  check("non-matching path returns null", (await get(db, "/api/v1/assets")) === null && (await get(db, "/api/v1/rankingsx")) === null);
}

const { db } = await seeded();
const T2ID = `rsn:fungible:${iso(T2)}:r1`, T1ID = `rsn:fungible:${iso(T1)}:r1`;

// Current ranking.
{
  const r = await get(db, "/api/v1/rankings/fungible");
  const d = r.body.data;
  check("current: latest snapshot", r.status === 200 && r.body.meta.coverage.snapshot.snapshot_id === T2ID, r.body.meta.coverage);
  check("current: envelope status in the list vocabulary", schemaOk(r.body), r.body.status);
  check("current: partial when rows are withheld", r.body.status === "partial", r.body.status);
  check("current: only ranked rows by default", d.length === 3 && d.every((x) => x.rank_status === "ranked"), d);
  const by = Object.fromEntries(d.map((x) => [x.subject.subject_id, x]));
  check("rank order B(1500) then A/C(1000)", by[B].rank === 1 && by[A].rank + by[C].rank === 5, d.map((x) => [x.subject.subject_id, x.rank]));
  check("tie flagged on equal published values", by[A].tie === true && by[C].tie === true && by[B].tie === false, d);
  check("tie broken by subject_id ascending", (A < C ? by[A].rank < by[C].rank : by[C].rank < by[A].rank), d);
  check("previous_rank from the T1 snapshot", by[A].previous_rank === 1 && by[B].previous_rank === 2 && by[C].previous_rank === 3, d);
  check("cap value is a decimal string with unit", by[B][MEASURE_KEY].value === "1500.000000" && by[B][MEASURE_KEY].unit === "USD", by[B][MEASURE_KEY]);
  check("no FDV or TVL under the ranking row", d.every((x) => !("fully_diluted_valuation" in x) && !("protocol_tvl" in x)));
  check("previous_snapshot_id points to T1", r.body.meta.coverage.snapshot.previous_snapshot_id === T1ID);
  check("current read: short revalidated cache", r.headers.get("cache-control") === "public, max-age=60, must-revalidate");
  // #166: every ranked row names snapshot time, cap value and unit, and the
  // price and supply source ids and observation times. Walk each cited id to
  // its stored observation row: same subject, same source, same time.
  const walk = [];
  for (const x of d) {
    for (const kind of ["price", "supply"]) {
      const id = x.inputs[`${kind}_obs_id`];
      const o = id ? db.db.prepare(`SELECT subject_id, source_id, observed_at FROM ${kind}_observations WHERE obs_id = ?`).get(id) : null;
      walk.push({ subject: x.subject.subject_id, kind, ok: !!o && o.subject_id === x.subject.subject_id && o.source_id === x.inputs[`${kind}_source_id`]
        && new Date(o.observed_at).toISOString() === x.inputs[`${kind}_observed_at`] });
    }
  }
  check("chain (#166): each ranked row's price and supply ids lead to stored observations with the same subject, source and time",
    walk.length === 2 * d.length && walk.every((w) => w.ok), walk.filter((w) => !w.ok));
  check("chain (#166): snapshot time, cap value and unit are on every ranked response",
    !!r.body.meta.coverage.snapshot.snapshot_at && d.every((x) => typeof x[MEASURE_KEY].value === "string" && x[MEASURE_KEY].unit === "USD"), r.body.meta.coverage.snapshot);
  const fxFree = d.filter((x) => x.inputs.fx_obs_id === null);
  check("chain (#166): no FX cited → fx source and time are null, never invented", fxFree.every((x) => x.inputs.fx_source_id === null && x.inputs.fx_observed_at === null));
}

// Withheld / excluded / tombstoned, and counts.
{
  const r = await get(db, "/api/v1/rankings/fungible?include=all");
  const by = Object.fromEntries(r.body.data.map((x) => [x.subject.subject_id, x]));
  check("missing supply: rank null, withheld with reason, never 0", by[D].rank === null && by[D].rank_status === "withheld" && by[D].reason === "no-attributable-supply" && by[D][MEASURE_KEY].value === null, by[D]);
  check("excluded row carries its reason", by[E].rank_status === "excluded" && by[E].reason === "inclusion-policy", by[E]);
  check("tombstoned row kept with successor reason", by[F].rank_status === "tombstoned" && by[F].reason === "merged-into:" + A && by[F].previous_rank === 4, by[F]);
  const u = r.body.meta.coverage;
  check("all-rows count equals n_catalogued", r.body.data.length === u.catalogued && u.catalogued === 6, u);
  check("universe wording scopes counts to the catalogue", /catalogued/.test(u.snapshot.universe.wording));
  const w = await get(db, "/api/v1/rankings/fungible?include=withheld");
  check("include=withheld adds only withheld rows", w.body.data.length === 4 && w.body.data.filter((x) => x.rank_status === "withheld").length === 1);
  const bad = await get(db, "/api/v1/rankings/fungible?include=everything");
  check("unknown include is a 400", bad.status === 400 && bad.body.data.error.code === "invalid_parameter");
  check("unknown cohort is a 404", (await get(db, "/api/v1/rankings/sports")).status === 404);
}

// Pagination pins the snapshot.
{
  const p1 = await get(db, "/api/v1/rankings/fungible?limit=2&include=all");
  check("page 1 has a next link pinned to the snapshot", p1.body.data.length === 2 && p1.body.links.next.includes("snapshot=" + encodeURIComponent(T2ID)), p1.body.links);
  const p2 = await get(db, p1.body.links.next);
  const p3 = await get(db, p2.body.links.next);
  const ids = [...p1.body.data, ...p2.body.data, ...p3.body.data].map((x) => x.subject.subject_id);
  check("pages walk every row once", ids.length === 6 && new Set(ids).size === 6 && p3.body.links.next === null, ids);
  check("bad cursor is a 400", (await get(db, "/api/v1/rankings/fungible?cursor=zzz")).status === 400);
  check("limit out of range is a 400", (await get(db, "/api/v1/rankings/fungible?limit=0")).status === 400);
}

// Snapshot-addressed reads are byte-identical across a newer publication.
{
  const before = await get(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}&include=all`, { now: NOW });
  const a3 = await obs(db, A, T3, "5", [["circulating", "1000" + E18]]);
  await snapshot(db, T3, [member(A, T3, "5", "1000" + E18, a3)]);
  const after = await get(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}&include=all`, { now: NOW + DAY });
  check("snapshot id: byte-identical body after a newer publication", before.text === after.text, [before.text.length, after.text.length]);
  check("snapshot id: identical strong ETag", before.headers.get("etag") === after.headers.get("etag") && !before.headers.get("etag").startsWith("W/"));
  check("snapshot id: cached for five minutes, no longer: its licence can end (#754)", before.headers.get("cache-control") === "public, max-age=300, must-revalidate");
  check("snapshot id: generated_at is the publication time", before.body.meta.generated_at === iso(T1 + H), before.body.meta);
  const nm = await get(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}&include=all`, { headers: { "if-none-match": before.headers.get("etag") } });
  check("snapshot id: If-None-Match gives 304", nm.status === 304);
  check("unknown snapshot id is a 404", (await get(db, "/api/v1/rankings/fungible?snapshot=rsn:fungible:x:r1")).status === 404);
  check("snapshot id of another cohort is a 404", (await get(db, `/api/v1/rankings/nft?snapshot=${encodeURIComponent(T1ID)}`)).status === 404);
  const cur = await get(db, "/api/v1/rankings/fungible", { now: NOW + DAY });
  check("current moves to the newer snapshot", cur.body.meta.coverage.snapshot.snapshot_at === iso(T3));
}

// as_of between two snapshots returns the earlier one; before any, none-yet.
{
  const r = await get(db, `/api/v1/rankings/fungible?as_of=${encodeURIComponent(iso(T2 - H))}`, { now: NOW + DAY });
  check("as_of between T1 and T2 returns T1", r.body.meta.coverage.snapshot.snapshot_id === T1ID, r.body.meta.coverage.snapshot);
  const r2 = await get(db, `/api/v1/rankings/fungible?as_of=${T2 + 30 * 60000}&known_at=${T2 + 30 * 60000}`, { now: NOW + DAY });
  check("as_of/known_at after T2 but before its publication returns T1", r2.body.meta.coverage.snapshot.snapshot_id === T1ID, r2.body.meta.coverage.snapshot);
  const r0 = await get(db, `/api/v1/rankings/fungible?as_of=${encodeURIComponent(iso(T1 - DAY))}`, { now: NOW + DAY });
  check("as_of before any snapshot is none-yet", r0.status === 200 && r0.body.status === "none-yet");
  check("bad as_of is a 400", (await get(db, "/api/v1/rankings/fungible?as_of=yesterday")).status === 400);
  check("bad known_at is a 400", (await get(db, "/api/v1/rankings/fungible?known_at=x")).status === 400);
}

// Restatement: a new revision; the original stays addressable and frozen.
{
  const before = await get(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}`);
  const { members } = { members: [member(A, T1, "2", "1000" + E18, null), member(B, T1, "1", "900" + E18, null)] };
  const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T1), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members });
  const res = await restateSnapshot(db, T1ID, built, { note: "correction crq_fixture: B supply", now: iso(NOW + 2 * DAY) });
  check("restatement applied", res.result === "applied", res);
  const after = await get(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}`, { now: NOW + 3 * DAY });
  const rowsSame = JSON.stringify(before.body.data) === JSON.stringify(after.body.data);
  check("restated original keeps its rows", rowsSame);
  check("restated original links forward", after.body.meta.coverage.snapshot.status === "restated" && after.body.meta.coverage.snapshot.superseded_by === res.snapshot_id, after.body.meta.coverage.snapshot);
  const asOfLater = await get(db, `/api/v1/rankings/fungible?as_of=${encodeURIComponent(iso(T2 - H))}`, { now: NOW + 3 * DAY });
  check("as_of after the restatement reads the new revision", asOfLater.body.meta.coverage.snapshot.snapshot_id === res.snapshot_id && asOfLater.body.meta.coverage.snapshot.restatement_note.includes("crq_fixture"));
  const asOfBefore = await get(db, `/api/v1/rankings/fungible?as_of=${encodeURIComponent(iso(T2 - H))}&known_at=${NOW}`, { now: NOW + 3 * DAY });
  check("known_at before the restatement was published reads the original", asOfBefore.body.meta.coverage.snapshot.snapshot_id === T1ID);
  const t2 = await get(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T2ID)}`, { now: NOW + 3 * DAY });
  check("T2 previous_rank stays on the revision live at T2's publication", t2.body.meta.coverage.snapshot.previous_snapshot_id === T1ID);
  const list = await get(db, "/api/v1/rankings/fungible/snapshots", { now: NOW + 3 * DAY });
  check("snapshot list shows every public revision newest first", list.body.data.length === 4 && list.body.data[0].snapshot_at === iso(T3) && list.body.data.some((s) => s.status === "restated"), list.body.data.map((s) => [s.snapshot_id, s.status]));
}

// Capitalization detail: inputs, divergent definitions, separate FDV/TVL keys.
{
  const fresh = (await seeded()).db;
  const r = await get(fresh, `/api/v1/assets/${A}/capitalization`);
  const d = r.body.data;
  check("cap detail: from the latest published snapshot", r.status === 200 && d.snapshot_id === T2ID && d[MEASURE_KEY].value === "1000.000000", d);
  check("cap detail: price and supply summaries walk to observation rows", d.price?.obs_id?.startsWith("pob_") && d.supply?.definition === "circulating" && d.supply.value === "1000" + E18, [d.price, d.supply]);
  check("cap detail: staleness in seconds", d.staleness.price_age_s === 0 && d.staleness.max_observation_age_s === 86400, d.staleness);
  const dv = d.divergent_definitions;
  check("three supply definitions: a divergence block with all three", dv.alternatives === 3 && ["circulating", "total", "max"].every((x) => dv.entries.some((e) => e.definition === x)), dv);
  check("divergence spread in bps (2000 vs 1000 = 10000)", dv.spread_bps === "10000", dv.spread_bps);
  check("detail status is divergent-definitions", d.status === "divergent-definitions", d.status);
  check("FDV and TVL under their own keys, never under capitalization", "fully_diluted_valuation" in d && d.protocol_tvl === null && d.null_reasons.protocol_tvl === "not-applicable" && !("fdv" in d[MEASURE_KEY]));
  const one = await get(fresh, `/api/v1/assets/${B}/capitalization`);
  check("one definition: no spread", one.body.data.divergent_definitions.alternatives === 1 && one.body.data.divergent_definitions.spread_bps === null && one.body.data.status === "computed", one.body.data.divergent_definitions);
  const wd = await get(fresh, `/api/v1/assets/${D}/capitalization`);
  check("withheld asset: null cap with reason, never 0", wd.body.data[MEASURE_KEY].value === null && wd.body.data.status === "withheld" && wd.body.data.reason === "no-attributable-supply" && wd.body.data.null_reasons.supply === "not-recorded", wd.body.data);
  const lic = await get(fresh, `/api/v1/assets/${A}/capitalization`, { withheldFields: ["price"] });
  check("licence-withheld field: price null with reason licence, obs id kept", lic.body.data.price.value === null && lic.body.data.price.null_reasons.value === "licence" && lic.body.data.price.obs_id === d.price.obs_id, lic.body.data.price);
  const lic2 = await get(fresh, `/api/v1/assets/${A}/capitalization`, { withheldFields: [MEASURE_KEY] });
  check("licence-withheld cap: null with reason licence", lic2.body.data[MEASURE_KEY].value === null && lic2.body.data[MEASURE_KEY].reason === "licence");
  const alias = await get(fresh, `/api/v1/assets/${A.toUpperCase()}/capitalization`);
  check("upper-case id alias reads the same subject", alias.status === 200 && alias.body.data.subject.subject_id === A, alias.body);
  check("malformed id is a 400", (await get(fresh, "/api/v1/assets/not-an-id/capitalization")).status === 400);

  const h = await get(fresh, `/api/v1/assets/${F}/capitalization/history`);
  const pts = h.body.data;
  check("history: one point per published snapshot, oldest first", pts.length === 2 && pts[0].snapshot_at === iso(T1), pts);
  check("history: tombstoned point keeps its reason, no cap", pts[1].rank_status === "tombstoned" && pts[1].rank === null && pts[1][MEASURE_KEY].value === null && pts[1][MEASURE_KEY].reason.startsWith("merged-into:"), pts[1]);
  const hn = await get(fresh, `/api/v1/assets/${mintId("asset")}/capitalization/history`);
  check("history of an uncatalogued subject marks each point not-catalogued", hn.body.data.every((x) => x.rank_status === "not-catalogued" && x[MEASURE_KEY].value === null));
}

// FDV at a snapshot (#587): a capitalization read addressed to a snapshot
// id, or to an explicit as_of and known_at, shows the FDV recorded by that
// snapshot's publication, and is byte-stable and day-cached like the rankings
// read. Corrections recorded later appear from the next publication on.
{
  const fdb = new D1(MIG);
  const [X, Y] = [id(), id()].sort();
  const Z = id(); // never in a snapshot
  const MIN = 60000;
  const S1 = Date.parse("2026-11-10T08:00:00Z"), P1 = S1 + 2 * MIN, FIX = S1 + 5 * H;
  const maxSupply = (subject, t, amount, extra = {}) => appendSupply(fdb, { subject: S(subject), source_id: "src:fixture", evidence_locator: "fixture:caps#smax",
    observed_at: t, ingested_at: t + 1000, status: "observed", definition: "max", amount_base: amount, decimals: 18, units: "token", attribution: "third_party_computed", methodology_ref: "fixture", ...extra });
  const x1 = await obs(fdb, X, S1, "3", [["circulating", "100" + E18]]);
  const y1 = await obs(fdb, Y, S1, "2", [["circulating", "50" + E18]]);
  const xMax = await maxSupply(X, S1, "1000" + E18), yMax = await maxSupply(Y, S1, "400" + E18);
  const fdv = (subject, p, s, recordedAt, supersedes) => computeFdv(fdb, { subject: S(subject), effective_at: S1, recorded_at: recordedAt,
    price_obs_id: p.obs_id, supply_obs_id: s.obs_id, max_age_ms: DAY, ...(supersedes ? { supersedes } : {}) });
  const f0 = await fdv(X, x1.p, xMax, S1 + MIN);
  const s1 = await snapshot(fdb, S1, [member(X, S1, "3", "100" + E18, x1), member(Y, S1, "2", "50" + E18, y1)], { publishAt: P1 });
  check("fdv fixture: FDV 3000 recorded before the snapshot is published", f0.status === "computed" && f0.value === "3000.000000" && s1.result === "applied", [f0, s1]);

  const g = (u, now, o = {}) => get(fdb, u, { now, ...o });
  const cap = (subject) => `/api/v1/assets/${subject}/capitalization`;
  const bySnap = (sid) => `?snapshot=${encodeURIComponent(sid)}`;
  const byPair = `?as_of=${S1}&known_at=${P1}`;
  const rank = `/api/v1/rankings/fungible${bySnap(s1.snapshot_id)}&include=all`;
  const fdvOf = (r) => r.body.data.fully_diluted_valuation;
  const LONG = "public, max-age=300, must-revalidate", SHORT = "public, max-age=60, must-revalidate";
  // Body, ETag and cache header of one response, compared together.
  const same = (a, b) => a.status === 200 && b.status === 200 && a.text === b.text && a.headers.get("etag") === b.headers.get("etag") &&
    !a.headers.get("etag").startsWith("W/") && a.headers.get("cache-control") === LONG && b.headers.get("cache-control") === LONG;
  const seen = (r) => [r.status, r.headers.get("etag"), r.headers.get("cache-control"), r.body?.meta.generated_at, r.body?.data.fully_diluted_valuation];
  const addressed = { "snapshot id": cap(X) + bySnap(s1.snapshot_id), "as_of + known_at": cap(X) + byPair,
    "subject without an FDV": cap(Y) + bySnap(s1.snapshot_id), "subject not in the snapshot": cap(Z) + bySnap(s1.snapshot_id),
    "subject not in the snapshot, as_of + known_at": cap(Z) + byPair };

  // Same request at two clock times, no data change in between.
  const first = {}, rk1 = await g(rank, S1 + 2 * H);
  for (const [name, u] of Object.entries(addressed)) {
    first[name] = await g(u, S1 + 2 * H);
    const again = await g(u, S1 + 3 * H);
    check(`fdv, ${name}: identical bytes, strong ETag and day cache at two clock times`, same(first[name], again), [seen(first[name]), seen(again)]);
    check(`fdv, ${name}: generated_at and known_at are the publication time`, first[name].body.meta.generated_at === iso(P1) && first[name].body.meta.known_at === iso(P1), first[name].body.meta);
  }
  check("fdv, snapshot id: the FDV recorded before publication", fdvOf(first["snapshot id"])?.value === "3000.000000" && fdvOf(first["snapshot id"]).fdv_id === f0.fdv_id, fdvOf(first["snapshot id"]));
  check("fdv, as_of + known_at: the same FDV row", fdvOf(first["as_of + known_at"])?.fdv_id === f0.fdv_id, fdvOf(first["as_of + known_at"]));
  check("fdv: no FDV recorded by publication reads null", fdvOf(first["subject without an FDV"]) === null, fdvOf(first["subject without an FDV"]));
  check("fdv: a null FDV names its reason, not-recorded (#157: null with a reason)",
    first["subject without an FDV"].body.data.null_reasons.fully_diluted_valuation === "not-recorded", first["subject without an FDV"].body.data.null_reasons);
  check("fdv: a recorded FDV has no null reason", !("fully_diluted_valuation" in first["snapshot id"].body.data.null_reasons), first["snapshot id"].body.data.null_reasons);
  check("fdv: a subject not in the snapshot is not-catalogued", first["subject not in the snapshot"].body.data.rank_status === "not-catalogued", first["subject not in the snapshot"].body.data);
  const nm = await g(cap(X) + bySnap(s1.snapshot_id), S1 + 3 * H, { headers: { "if-none-match": first["snapshot id"].headers.get("etag") } });
  check("fdv, snapshot id: If-None-Match gives 304", nm.status === 304);

  // A time after the request clock is read as now, so it addresses nothing:
  // what it selects moves with the next publication. However explicit the
  // pair looks, it is a current read on both routes. Fetched again at the end.
  const FUTURE = "2099-01-01T00:00:00Z";
  const sidOf = (r) => r.body.data.snapshot_id ?? r.body.meta.coverage.snapshot.snapshot_id;
  const current = (r, now, sid) => r.status === 200 && r.headers.get("cache-control") === SHORT && r.body.meta.generated_at === iso(now) && sidOf(r) === sid;
  const moving = { "capitalization, future known_at": `${cap(Y)}?as_of=${S1}&known_at=${FUTURE}`,
    "capitalization, future as_of and known_at": `${cap(Y)}?as_of=${FUTURE}&known_at=${FUTURE}`,
    "rankings, future known_at": `/api/v1/rankings/fungible?as_of=${S1}&known_at=${FUTURE}` };
  const early = {};
  for (const [name, u] of Object.entries(moving)) {
    early[name] = await g(u, S1 + 2 * H);
    check(`${name}: a current read (60 s cache, generated now), not a pinned one`, current(early[name], S1 + 2 * H, s1.snapshot_id), seen(early[name]));
  }
  const atClock = await g(`${cap(X)}?as_of=${S1}&known_at=${S1 + 2 * H}`, S1 + 2 * H), pastClock = await g(`${cap(X)}?as_of=${S1}&known_at=${S1 + 2 * H + 1}`, S1 + 2 * H);
  check("fdv, known_at equal to the request clock is still an address; one millisecond later is not",
    atClock.headers.get("cache-control") === LONG && atClock.body.meta.generated_at === iso(P1) && current(pastClock, S1 + 2 * H, s1.snapshot_id), [seen(atClock), seen(pastClock)]);

  // After publication: one millisecond later a first FDV for Y, five hours
  // later a restated max supply and an FDV superseding X's.
  const yLate = await fdv(Y, y1.p, yMax, P1 + 1);
  const xMax2 = await maxSupply(X, S1, "1500" + E18, { ingested_at: FIX, supersedes: xMax.obs_id });
  const f1 = await fdv(X, x1.p, xMax2, FIX, f0.fdv_id);
  check("fdv fixture: late first FDV 800 and superseding FDV 4500", yLate.value === "800.000000" && f1.value === "4500.000000", [yLate, f1]);
  const after = {};
  for (const [name, u] of Object.entries(addressed)) {
    after[name] = await g(u, S1 + 6 * H);
    check(`fdv, ${name}: body, ETag and cache header unchanged by the later FDV rows`, same(first[name], after[name]), [seen(first[name]), seen(after[name])]);
  }
  check("fdv, snapshot id: still the value recorded by publication", fdvOf(after["snapshot id"])?.value === "3000.000000" && fdvOf(after["snapshot id"]).fdv_id === f0.fdv_id, fdvOf(after["snapshot id"]));
  check("fdv, as_of + known_at: still the value recorded by publication", fdvOf(after["as_of + known_at"])?.value === "3000.000000", fdvOf(after["as_of + known_at"]));
  check("fdv: an FDV first recorded after publication stays null", fdvOf(after["subject without an FDV"]) === null, fdvOf(after["subject without an FDV"]));
  check("fdv: circulating_market_cap is unchanged", after["snapshot id"].body.data[MEASURE_KEY].value === "300.000000" && first["snapshot id"].body.data[MEASURE_KEY].value === "300.000000");
  const rk2 = await g(rank, S1 + 6 * H);
  check("fdv: the rankings bytes and ETag are unchanged", rk1.text === rk2.text && rk1.headers.get("etag") === rk2.headers.get("etag") && rk2.headers.get("cache-control") === LONG);

  // Trusted recording time (#587): an FDV written after the publication but
  // claiming to have been recorded before it. Before the clock check the
  // claimed stamp passed the recorded_at <= published_at cutoff and replaced
  // the pinned value. Now it is refused, nothing is stored, and every
  // addressed read keeps its bytes.
  const fdvRows = () => fdb.db.prepare("SELECT COUNT(*) AS n FROM fdv_observations").get().n;
  const nBack = fdvRows();
  let backErr = null;
  try {
    await computeFdvAt(fdb, { subject: S(X), effective_at: S1, recorded_at: P1 - MIN, price_obs_id: x1.p.obs_id, supply_obs_id: xMax2.obs_id,
      max_age_ms: DAY, supersedes: f0.fdv_id }, { now: FIX + 30 * MIN });
  } catch (e) { backErr = e; }
  check("fdv: a superseding FDV back-dated to before publication is refused, nothing stored",
    backErr instanceof TypeError && /cannot be back-dated/.test(backErr.message) && fdvRows() === nBack, String(backErr));
  let firstErr = null;
  try {
    await computeFdvAt(fdb, { subject: S(Y), effective_at: S1, recorded_at: P1 - 1, price_obs_id: y1.p.obs_id, supply_obs_id: yMax.obs_id, max_age_ms: DAY },
      { now: FIX + 30 * MIN });
  } catch (e) { firstErr = e; }
  check("fdv: a first FDV back-dated to before publication is refused, nothing stored", firstErr instanceof TypeError && fdvRows() === nBack, String(firstErr));
  for (const [name, u] of Object.entries(addressed)) {
    const r = await g(u, FIX + H);
    check(`fdv, ${name}: unchanged after the back-dated attempts`, same(first[name], r), [seen(first[name]), seen(r)]);
  }

  // Decided in #587: the cutoff is the selected revision's published_at, not the
  // requested known_at, so a later known_at alone does not show the correction.
  const laterK = await g(`${cap(X)}?as_of=${S1}&known_at=${FIX + H}`, FIX + 2 * H);
  check("fdv, as_of + a known_at after the correction: the same revision, so the same bytes", laterK.text === first["snapshot id"].text.replace(first["snapshot id"].body.links.self, laterK.body.links.self) &&
    fdvOf(laterK)?.value === "3000.000000" && laterK.body.meta.known_at === iso(P1) && laterK.headers.get("cache-control") === LONG, seen(laterK));

  // Owner decision (#587): the default read, which names no snapshot and no
  // (as_of, known_at) pair, shows the latest FDV on record, at once, as a
  // current read.
  for (const [name, u] of [["default read", cap(X)], ["as_of alone", `${cap(X)}?as_of=${S1}`], ["known_at alone", `${cap(X)}?known_at=${P1}`]]) {
    const d = await g(u, FIX + H);
    check(`fdv, ${name} (owner decision, #587): unchanged, the latest recorded FDV as a current read`, d.body.data.snapshot_id === s1.snapshot_id && fdvOf(d)?.value === "4500.000000" && fdvOf(d).fdv_id === f1.fdv_id &&
      d.headers.get("cache-control") === SHORT && d.body.meta.generated_at === iso(FIX + H) && d.body.meta.known_at === iso(P1), seen(d));
  }
  const dy = await g(cap(Y), FIX + H);
  check("fdv, default read (owner decision, #587): a late first FDV is shown at once", fdvOf(dy)?.value === "800.000000", fdvOf(dy));

  // The corrected value belongs to snapshots published at or after it was
  // recorded: here one published in the same millisecond.
  const S2 = S1 + 4 * H;
  const x2 = await obs(fdb, X, S2, "3", [["circulating", "100" + E18]]);
  const y2 = await obs(fdb, Y, S2, "2", [["circulating", "50" + E18]]);
  const s2 = await snapshot(fdb, S2, [member(X, S2, "3", "100" + E18, x2), member(Y, S2, "2", "50" + E18, y2)], { publishAt: FIX });
  const n1 = await g(cap(X) + bySnap(s2.snapshot_id), FIX + H), n2 = await g(cap(X) + bySnap(s2.snapshot_id), FIX + 2 * H);
  check("fdv: a snapshot published when the correction was recorded shows the corrected value", s2.result === "applied" && fdvOf(n1)?.value === "4500.000000" && fdvOf(n1).fdv_id === f1.fdv_id && same(n1, n2), seen(n1));
  const ny = await g(cap(Y) + bySnap(s2.snapshot_id), FIX + H);
  check("fdv: …and the FDV first recorded after the earlier publication", fdvOf(ny)?.value === "800.000000", fdvOf(ny));
  const pair2 = await g(`${cap(X)}?as_of=${S2}&known_at=${FIX}`, FIX + H);
  check("fdv: …also by its as_of and known_at", pair2.body.data.snapshot_id === s2.snapshot_id && fdvOf(pair2)?.value === "4500.000000" && pair2.headers.get("cache-control") === LONG, seen(pair2));

  // A restatement of the first snapshot time is a later publication too: the
  // new revision shows the corrected FDV, the original keeps its bytes.
  const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(S1), max_observation_age_s: 86400, policies: POL, crawl: { complete: true },
    members: [member(X, S1, "3", "100" + E18, x1), member(Y, S1, "2", "60" + E18, y1)] });
  const rs = await restateSnapshot(fdb, s1.snapshot_id, built, { note: "correction crq_fixture: Y supply", now: iso(FIX + 2 * H) });
  const end = FIX + 4 * H;
  const r2 = await g(cap(X) + bySnap(rs.snapshot_id), end);
  check("fdv: a restated revision published after the correction shows the corrected value", rs.result === "applied" && fdvOf(r2)?.value === "4500.000000" && r2.body.meta.known_at === iso(FIX + 2 * H), [rs, seen(r2)]);
  const pairK = await g(`${cap(X)}?as_of=${S1}&known_at=${FIX + 3 * H}`, end);
  check("fdv: as_of with a known_at after the restatement reads that revision", pairK.body.data.snapshot_id === rs.snapshot_id && fdvOf(pairK)?.value === "4500.000000", seen(pairK));
  for (const [name, u] of Object.entries(addressed)) {
    const last = await g(u, end);
    check(`fdv, ${name}: unchanged after a later snapshot and a restatement`, same(first[name], last), [seen(first[name]), seen(last)]);
  }

  // The reads with a future time now select what was published since: the
  // restated revision of S1, or the later snapshot. Never under the day cache.
  const lateSid = { "capitalization, future known_at": rs.snapshot_id, "capitalization, future as_of and known_at": s2.snapshot_id, "rankings, future known_at": rs.snapshot_id };
  for (const [name, u] of Object.entries(moving)) {
    const late = await g(u, end);
    check(`${name}: the same request reads the later publication, still as a current read`, current(late, end, lateSid[name]) && late.text !== early[name].text &&
      late.headers.get("etag") !== early[name].headers.get("etag"), [seen(early[name]), seen(late), sidOf(late)]);
  }
  const yEarly = early["capitalization, future known_at"].body.data[MEASURE_KEY].value, yLateCap = (await g(moving["capitalization, future known_at"], end)).body.data[MEASURE_KEY].value;
  check("capitalization, future known_at: the restated value replaced the original under one URL", yEarly === "100.000000" && yLateCap === "120.000000", [yEarly, yLateCap]);

  // Licence withholding still applies to the addressed value. It is applied
  // when the response is built, so it changes the pinned bytes: a copy cached
  // for the day keeps the earlier values until it expires or is purged.
  const lic = await g(cap(X) + bySnap(s1.snapshot_id), end, { withheldFields: ["fully_diluted_valuation"] });
  check("fdv, snapshot id: a licence-withheld value is null and keeps the row id", fdvOf(lic)?.value === null && fdvOf(lic).fdv_id === f0.fdv_id, fdvOf(lic));
  check("fdv, snapshot id: a licence-withheld value names reason licence", lic.body.data.null_reasons.fully_diluted_valuation === "licence", lic.body.data.null_reasons);
  const plain = await g(cap(X) + bySnap(s1.snapshot_id), end), held = await g(cap(X) + bySnap(s1.snapshot_id), end, { withheldFields: ["price", MEASURE_KEY] });
  const rkHeld = await g(rank, end, { withheldFields: ["price", MEASURE_KEY] }), rkPlain = await g(rank, end);
  check("licence: a restriction changes the pinned capitalization bytes and ETag under the day cache, and the rankings bytes and ETag with it",
    held.body.data.price.value === null && held.body.data[MEASURE_KEY].value === null && held.text !== plain.text && held.headers.get("etag") !== plain.headers.get("etag") &&
    held.headers.get("cache-control") === LONG && plain.headers.get("cache-control") === LONG && rkHeld.text !== rkPlain.text && rkHeld.headers.get("etag") !== rkPlain.headers.get("etag"), [seen(plain), seen(held)]);
  // Every route that serves the value withholds it, not only the detail (#114).
  const hist = `/api/v1/assets/${X}/capitalization/history`, histHeld = await g(hist, end, { withheldFields: [MEASURE_KEY] }), histPlain = await g(hist, end);
  const values = (b) => b.body.data.map((x) => x[MEASURE_KEY].value).filter((v) => v !== null);
  for (const [name, withheld, open] of [["ranking", rkHeld, rkPlain], ["history", histHeld, histPlain]]) {
    check(`licence: the ${name} serves no value, says why, and keeps every row and rank`,
      values(open).length > 0 && values(withheld).length === 0 && withheld.body.data.every((x) => x[MEASURE_KEY].reason === "licence") && values(open).every((v) => !withheld.text.includes(`"${v}"`)) &&
      JSON.stringify(withheld.body.data.map((x) => [x.snapshot_id, x.subject, x.rank])) === JSON.stringify(open.body.data.map((x) => [x.snapshot_id, x.subject, x.rank])), withheld.body.data[0]);
  }

  const contract = fs.readFileSync(path.join(root, "docs/data-contracts/read-api-v1.md"), "utf8");
  check("contract: the FDV cutoff rule is stated beside the byte-identity rule", /\*\*Snapshot-addressed reads are byte-identical\.\*\*[^\n]*\n- \*\*FDV at a snapshot \(#587\)\.\*\*[^\n]*recorded_at <= published_at/.test(contract));
  check("contract: owner selected latest default FDV and the revision publication cutoff", /\*\*Default FDV policy[^\n]*owner decision[^\n]*latest recorded FDV correction immediately/.test(contract) &&
    /\*\*Knowledge cutoff[^\n]*selected revision's `published_at`[^\n]*requested `known_at` is later/.test(contract));
  check("contract: a future time is not an address, recorded_at is the writer's clock, and a licence change alters pinned bytes",
    /\*\*A future time is not an address \(#587\)\.\*\*[^\n]*current read/.test(contract) &&
    /\*\*Recording time is the writer's clock \(#587\)\.\*\*[^\n]*`recorded_at`[^\n]*RECORDED_AT_SKEW_MS[^\n]*licensed backfill/.test(contract) &&
    /\*\*Licence restrictions and pinned bytes\.\*\*[^\n]*purge/.test(contract));
}

// FDV cutoff edges (#587), on a snapshot published at P: the bound on the
// superseding row is inclusive like the bound on the row itself; a future
// as_of is not an address either; and recorded_at cannot be back-dated.
{
  const edb = new D1(MIG);
  const [U, V, W] = [id(), id(), id()].sort();
  const MIN = 60000, S0 = Date.parse("2026-11-12T08:00:00Z"), P = S0 + 2 * MIN;
  const LONG = "public, max-age=300, must-revalidate", SHORT = "public, max-age=60, must-revalidate";
  const refs = {}, max = {}, fdv0 = {};
  for (const x of [U, V, W]) {
    refs[x] = await obs(edb, x, S0, "3", [["circulating", "100" + E18], ["max", "1000" + E18]]);
    max[x] = refs[x].s[1];
  }
  const fdv = (x, recordedAt, o = {}) => computeFdv(edb, { subject: S(x), effective_at: S0, recorded_at: recordedAt, price_obs_id: refs[x].p.obs_id, supply_obs_id: max[x].obs_id, max_age_ms: DAY, ...o });
  for (const x of [U, V]) fdv0[x] = await fdv(x, S0 + MIN);
  // The FDV is withdrawn: a withheld row (no price) supersedes it. For U in
  // the millisecond of publication, for V one millisecond after it.
  const wU = await fdv(U, P, { price_obs_id: undefined, supersedes: fdv0[U].fdv_id }), wV = await fdv(V, P + 1, { price_obs_id: undefined, supersedes: fdv0[V].fdv_id });
  const s0 = await snapshot(edb, S0, [U, V, W].map((x) => member(x, S0, "3", "100" + E18, refs[x])), { publishAt: P });
  check("fdv edges fixture: two FDVs of 3000, each superseded by a withheld row, one snapshot", fdv0[U].value === "3000.000000" && fdv0[V].value === "3000.000000" &&
    wU.status === "withheld" && wV.status === "withheld" && s0.result === "applied", [fdv0, wU, wV, s0]);
  const pin = (x) => `/api/v1/assets/${x}/capitalization?snapshot=${encodeURIComponent(s0.snapshot_id)}`;
  const u = await get(edb, pin(U), { now: P + H }), v = await get(edb, pin(V), { now: P + H });
  check("fdv: a row superseded in the millisecond of publication is not shown (inclusive bound)", u.status === 200 && u.body.data.fully_diluted_valuation === null && u.headers.get("cache-control") === LONG, u.body.data.fully_diluted_valuation);
  check("fdv: a row superseded one millisecond after publication is still shown", v.body.data.fully_diluted_valuation?.value === "3000.000000" && v.body.data.fully_diluted_valuation.fdv_id === fdv0[V].fdv_id, v.body.data.fully_diluted_valuation);

  // Closed in #587: recorded_at is the writer's clock. A row written an hour
  // after publication and claiming to be recorded before it (a backfill or a
  // replay) is refused; written without the claim it records at the clock and
  // stays out of the pinned read.
  const w1 = await get(edb, pin(W), { now: P + H });
  let backErr = null;
  try { await computeFdvAt(edb, { subject: S(W), effective_at: S0, recorded_at: S0 + MIN, price_obs_id: refs[W].p.obs_id, supply_obs_id: max[W].obs_id, max_age_ms: DAY }, { now: P + H }); }
  catch (e) { backErr = e; }
  const honest = await computeFdvAt(edb, { subject: S(W), effective_at: S0, price_obs_id: refs[W].p.obs_id, supply_obs_id: max[W].obs_id, max_age_ms: DAY }, { now: P + H });
  const w2 = await get(edb, pin(W), { now: P + 2 * H });
  check("fdv (#587): a row back-dated to before publication is refused; written at the clock it does not change the pinned read",
    w1.body.data.fully_diluted_valuation === null && backErr instanceof TypeError && honest.status === "computed" && w2.body.data.fully_diluted_valuation === null &&
    w1.text === w2.text && w1.headers.get("etag") === w2.headers.get("etag") && w2.headers.get("cache-control") === LONG, [String(backErr), w2.body.data.fully_diluted_valuation]);

  // A snapshot published before its own snapshot time is selected by a future
  // as_of only once the clock reaches it, although known_at is in the past.
  const S9 = S0 + 4 * H;
  const r9 = {};
  for (const x of [U, V, W]) r9[x] = await obs(edb, x, S9 - MIN, "5", [["circulating", "100" + E18]]);
  const s9 = await snapshot(edb, S9, [U, V, W].map((x) => member(x, S9 - MIN, "5", "100" + E18, r9[x])), { publishAt: S9 - 30000 });
  const ahead = `/api/v1/assets/${U}/capitalization?as_of=2099-01-01T00:00:00Z&known_at=${S9 - 20000}`;
  const before = await get(edb, ahead, { now: S9 - 10000 }), afterwards = await get(edb, ahead, { now: S9 + H });
  check("capitalization, future as_of with a past known_at: a current read, and it moves when the clock reaches the next snapshot time",
    s9.result === "applied" && before.body.data.snapshot_id === s0.snapshot_id && afterwards.body.data.snapshot_id === s9.snapshot_id &&
    before.headers.get("cache-control") === SHORT && afterwards.headers.get("cache-control") === SHORT && before.body.meta.generated_at === iso(S9 - 10000),
    [before.body.data.snapshot_id, before.headers.get("cache-control"), afterwards.body.data.snapshot_id, afterwards.headers.get("cache-control")]);
}

// Stale and unavailable.
{
  const fresh = (await seeded()).db;
  const st = await get(fresh, "/api/v1/rankings/fungible", { staleAfterSeconds: 3600 });
  check("stale: current snapshot older than the budget says stale", st.body.status === "stale" && st.body.meta.coverage.age_seconds > 3600, st.body.status);
  const bad = await get(null, "/api/v1/rankings/fungible", { env: { HEALTH_DB: { prepare() { throw new Error("D1 down"); } } } });
  check("D1 failure: 503 unavailable, not an empty ranking", bad.status === 503 && bad.body.status === "unavailable" && bad.headers.get("cache-control") === "no-store", bad.body);
  const nb = await get(null, `/api/v1/assets/${A}/capitalization`, { env: {} });
  check("no binding: 503", nb.status === 503);
  const post = await get(fresh, "/api/v1/rankings/fungible", { method: "POST" });
  check("non-GET is a 405", post.status === 405);
}


// Measured cost (#114) and permutation stability (#165/#166), on 25- and 100-row snapshots.
{
  const measured = {};
  for (const n of [25, 100]) {
    const mdb = new D1(MIG);
    const ids = Array.from({ length: n }, () => mintId("asset"));
    // Prices repeat every 5 so ranks contain exact ties broken by subject id.
    const mk = (order) => order.map((x, i) => ({ subject_type: "asset", subject_id: ids[x], decision: "eligible",
      price: { amount: String(1 + (x % 5)), currency: "USD", observed_at: iso(T1) }, supply: { base: "1000" + E18, decimals: 18, observed_at: iso(T1) }, inputs: { nft: { floor_source_id: "src:fixture", eligible_supply_source_id: "src:fixture" } } }));
    const fwd = [...ids.keys()], rev = [...fwd].reverse(), shuf = [...fwd].sort((a, b) => ((a * 7919) % n) - ((b * 7919) % n));
    const builds = await Promise.all([fwd, rev, shuf].map((o) => buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T1), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: mk(o) })));
    measured[n] = { same_hash_across_input_orders: new Set(builds.map((b) => b.header.content_hash)).size === 1 };
    await persistSnapshot(mdb, builds[0], { now: iso(T1 + H), reconcile: false }); // rows cite no stored observations (#589 precondition off)
    let statements = 0;
    const env = { HEALTH_DB: { prepare(sql) { statements++; return mdb.prepare(sql); }, batch: (x) => mdb.batch(x) } };
    const t0 = performance.now();
    const res = await handleV1Rankings(new Request(`https://x.test/api/v1/rankings/fungible?limit=${n}`), env, { now: () => NOW });
    const text = await res.text();
    measured[n].ms_node_sqlite = Math.round((performance.now() - t0) * 10) / 10;
    measured[n].statements = statements; measured[n].bytes = Buffer.byteLength(text);
    const rows = JSON.parse(text).data;
    measured[n].ties_by_id = rows.every((r, i) => i === 0 || BigInt(rows[i - 1][MEASURE_KEY].value.replace(".", "")) > BigInt(r[MEASURE_KEY].value.replace(".", ""))
      || (rows[i - 1][MEASURE_KEY].value === r[MEASURE_KEY].value && rows[i - 1].subject.subject_id < r.subject.subject_id));
    // Historical pages: walk a pinned snapshot 7 rows at a time.
    let next = `/api/v1/rankings/fungible?limit=7`, seen = [], pages = 0;
    while (next) { const p = JSON.parse(await (await handleV1Rankings(new Request("https://x.test" + next), { HEALTH_DB: mdb }, { now: () => NOW + pages })).text()); seen.push(...p.data.map((r) => r.rank)); next = p.links.next; pages++; }
    measured[n].cursor_walk_ok = seen.length === n && seen.every((r, i) => r === i + 1);
  }
  console.log("MEASURE rankings (#114)", JSON.stringify(measured));
  check("rankings read cost is constant in snapshot size", measured[25].statements === measured[100].statements && measured[100].statements <= 10, measured);
  check("snapshot hash is identical across input orderings (25 and 100)", measured[25].same_hash_across_input_orders && measured[100].same_hash_across_input_orders);
  check("exact ties are ordered by subject id, descending value otherwise", measured[25].ties_by_id && measured[100].ties_by_id);
  check("cursor walk over a snapshot visits every rank once, in order", measured[25].cursor_walk_ok && measured[100].cursor_walk_ok, measured);
}

/* ---------- rank acceptance over 12 daily snapshots (S04-062..068) ---------- */
{
  const db = new D1(MIG);
  const [P, Q, W] = [id(), id(), id()].sort();
  const D0 = Date.parse("2026-10-01T00:00:00Z");
  const day = (n) => D0 + n * DAY;
  const ids = [];
  const build = async (n, qSupply = "500" + E18) => {
    const t = day(n);
    const p = await obs(db, P, t, "2", [["circulating", "1000" + E18]]);
    const q = await obs(db, Q, t, "1", [["circulating", qSupply]]);
    const w = await obs(db, W, t, "5", []);
    // Q leaves eligibility from day 7 on.
    const qm = n >= 7 ? { ...S(Q), decision: "excluded", reason: "inclusion-policy", inputs: null } : member(Q, t, "1", qSupply, q);
    return buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(t), max_observation_age_s: 86400, policies: POL, crawl: { complete: true },
      members: [member(P, t, "2", "1000" + E18, p), qm, member(W, t, "5", null, w)] });
  };
  for (let n = 0; n < 12; n++) ids.push((await persistSnapshot(db, await build(n), { now: iso(day(n) + H) })).snapshot_id);
  const NOWA = day(12);
  const g = (u, o = {}) => get(db, u, { now: NOWA, ...o });

  // S04-062: every ranked row is read with its snapshot date, denominator and policy.
  const cur = await g("/api/v1/rankings/fungible?include=all");
  const snap = cur.body.meta.coverage.snapshot;
  check("S04-062: a published ranking cites snapshot date, universe denominator and policy versions",
    snap.snapshot_at === iso(day(11)) && snap.universe.eligible === 2 && snap.universe.catalogued === 3 &&
    snap.policy_versions.inclusion === "1.0.0" && cur.body.meta.policy_version && snap.tie_policy.tiebreak && /^[0-9a-f]{64}$/.test(snap.content_hash), snap);
  // S04-064: withheld rows carry a reason, never a rank.
  const wRow = cur.body.data.find((r) => r.subject.subject_id === W);
  check("S04-064: a withheld row has a reason and no rank or value", wRow && wRow.rank === null && wRow.rank_status === "withheld" && wRow.reason && wRow[MEASURE_KEY].value === null, wRow);
  check("S04-064: withheld rows are not in the default ranked list", !(await g("/api/v1/rankings/fungible")).body.data.some((r) => r.subject.subject_id === W));

  // S04-067: a request pinned to a snapshot from before Q left eligibility still shows Q ranked.
  const pinnedQ = await g(`/api/v1/rankings/fungible?snapshot=${encodeURIComponent(ids[3])}`);
  check("S04-067: pinned to an earlier snapshot, a now-excluded subject keeps its rank there",
    pinnedQ.body.data.some((r) => r.subject.subject_id === Q && r.rank === 2) && !cur.body.data.some((r) => r.subject.subject_id === Q && r.rank != null), pinnedQ.body.data);
  const capQ = await g(`/api/v1/assets/${Q}/capitalization?snapshot=${encodeURIComponent(ids[3])}`);
  check("S04-067: capitalization addressed by that snapshot shows the historical rank", capQ.status === 200 && capQ.body.data.rank === 2, capQ.body.data);

  // S04-063 / S04-066: restate day 3; the archived snapshot is still served, byte for byte.
  const before = await g(`/api/v1/rankings/fungible?snapshot=${encodeURIComponent(ids[3])}&include=all`);
  const rs = await restateSnapshot(db, ids[3], await build(3, "900" + E18), { note: "correction crq_fixture: Q supply", now: iso(NOWA + H) });
  check("restatement of day 3 applied as a new revision", rs.result === "applied" && rs.snapshot_id !== ids[3], rs);
  const after = await g(`/api/v1/rankings/fungible?snapshot=${encodeURIComponent(ids[3])}&include=all`, { now: NOWA + 2 * H });
  const strip = (b) => JSON.stringify({ ...b, meta: { ...b.meta, generated_at: null, coverage: { ...b.meta.coverage, age_seconds: null, snapshot: { ...b.meta.coverage.snapshot, status: null, superseded_by: null } } } });
  check("S04-063: the archived snapshot keeps its rows and hash after the correction", strip(after.body) === strip(before.body) &&
    after.body.meta.coverage.snapshot.content_hash === before.body.meta.coverage.snapshot.content_hash, { b: before.body.meta.coverage.snapshot, a: after.body.meta.coverage.snapshot });
  check("S04-063: …and is marked restated with a link to its successor", after.body.meta.coverage.snapshot.status === "restated" && after.body.meta.coverage.snapshot.superseded_by === rs.snapshot_id);
  check("S04-066: the addressed snapshot's rows are unchanged, so its ETag follows the frozen rows", before.headers.get("etag") && JSON.stringify(after.body.data) === JSON.stringify(before.body.data));

  // S04-065: an id that left the cohort (Q) still resolves its historical points.
  const hq = await g(`/api/v1/assets/${Q}/capitalization/history`, { now: NOWA + 2 * H });
  check("S04-065: history of a subject excluded later still has its ranked points", hq.body.data.filter((x) => x.rank_status === "ranked").length === 7 &&
    hq.body.data.filter((x) => x.rank_status === "excluded").length === 5, hq.body.data.map((x) => x.rank_status));
  check("history reads the restated revision for day 3", hq.body.data.find((x) => x.snapshot_at === iso(day(3))).snapshot_id === rs.snapshot_id);

  // #166 consistency: for every point in a subject's history, the same snapshot
  // read through /rankings?snapshot= and /capitalization?snapshot= gives the
  // same rank and rank status. Three routes, one frozen answer.
  {
    const mismatches = [];
    let compared = 0, ranked = 0;
    for (const subj of [P, Q]) {
      const hist = await g(`/api/v1/assets/${subj}/capitalization/history?limit=500`, { now: NOWA + 2 * H });
      for (const pt of hist.body.data) {
        const sid = encodeURIComponent(pt.snapshot_id);
        const list = await g(`/api/v1/rankings/fungible?snapshot=${sid}&include=all`, { now: NOWA + 2 * H });
        const row = list.body.data.find((r) => r.subject.subject_id === subj);
        const cap = await g(`/api/v1/assets/${subj}/capitalization?snapshot=${sid}`, { now: NOWA + 2 * H });
        compared++;
        const a = { h: [pt.rank ?? null, pt.rank_status], l: row ? [row.rank ?? null, row.rank_status] : null, c: cap.status === 200 ? [cap.body.data.rank ?? null, cap.body.data.rank_status] : cap.status };
        if (!pt.rank_status) mismatches.push({ subj, snapshot: pt.snapshot_id, why: "history point has no rank_status" });
        if (JSON.stringify(a.h) !== JSON.stringify(a.l) || JSON.stringify(a.h) !== JSON.stringify(a.c)) mismatches.push({ subj, snapshot: pt.snapshot_id, ...a });
        if (pt.rank != null) ranked++;
      }
    }
    check(`#166: history, rankings?snapshot= and capitalization?snapshot= agree on rank and status (${compared} points)`, compared >= 20 && ranked >= 10 && mismatches.length === 0, { ranked, mismatches: mismatches.slice(0, 3) });
  }

  // S04-068: history pages are stable across a snapshot and a restatement published mid-walk.
  const p1 = await g(`/api/v1/assets/${P}/capitalization/history?limit=5`, { now: NOWA + 2 * H });
  check("S04-068: page 1 has 5 points and a next link", p1.body.data.length === 5 && p1.body.links.next, p1.body.links);
  // Mid-walk: day 12 is published and day 8 is restated.
  await persistSnapshot(db, await build(12), { now: iso(NOWA + 3 * H) });
  const rs8 = await restateSnapshot(db, ids[8], await build(8, "700" + E18), { note: "correction crq_fixture: day 8", now: iso(NOWA + 3 * H) });
  const later = NOWA + 4 * H;
  const p2 = await g(p1.body.links.next, { now: later });
  const p3 = await g(p2.body.links.next, { now: later });
  const walk = [...p1.body.data, ...p2.body.data, ...p3.body.data];
  check("S04-068: the walk visits each of the 12 snapshot times exactly once, in order", walk.length === 12 && new Set(walk.map((x) => x.snapshot_at)).size === 12 &&
    walk.every((x, i) => i === 0 || walk[i - 1].snapshot_at < x.snapshot_at) && !p3.body.links.next, walk.map((x) => x.snapshot_at));
  check("S04-068: the walk reads as known when it started (no day 12, day 8 not yet restated)",
    !walk.some((x) => x.snapshot_at === iso(day(12))) && walk.find((x) => x.snapshot_at === iso(day(8))).snapshot_id === ids[8], walk.find((x) => x.snapshot_at === iso(day(8))));
  const fresh = await g(`/api/v1/assets/${P}/capitalization/history?limit=500`, { now: later });
  check("a fresh read sees day 12 and the day-8 restatement", fresh.body.data.length === 13 && fresh.body.data.find((x) => x.snapshot_at === iso(day(8))).snapshot_id === rs8.snapshot_id);
  const kat = await g(`/api/v1/assets/${P}/capitalization/history?limit=500&known_at=${encodeURIComponent(iso(NOWA))}`, { now: later });
  check("?known_at= reproduces history as it was public then", kat.body.data.length === 12 && kat.body.data.find((x) => x.snapshot_at === iso(day(3))).snapshot_id === ids[3]);
  check("history: bad limit and bad cursor are typed 400s",
    (await g(`/api/v1/assets/${P}/capitalization/history?limit=0`)).status === 400 && (await g(`/api/v1/assets/${P}/capitalization/history?cursor=zzz`)).status === 400);
}

// ── Display fields of a rankings row (#217) ─────────────────────────────────
{
  const { buildV1World, NOW: WNOW } = await import("./lib/v1-world.mjs");
  const { handleV1 } = await import("../worker/handlers/v1/index.js");
  const w = await buildV1World();
  let statements = 0;
  const counted = { prepare(sql) { statements++; return w.db.prepare(sql); }, batch: (x) => w.db.batch(x) };
  const api = async (url, opts = {}, db = w.db) => (await handleV1(new Request("https://defiscoring.test" + url), { HEALTH_DB: db }, { now: () => WNOW, ...opts })).text();
  const list = "/api/v1/rankings/fungible?include=all";
  const before = JSON.parse(await api(list, {}, counted)), used = statements;
  const row = (b, id) => b.data.find((r) => r.subject.subject_id === id);
  check("display fields: the registry ticker, and null with a reason for what is not recorded",
    row(before, w.ranked).ticker === "PL0" && row(before, w.ranked).display_name === null && row(before, w.ranked).null_reasons.display_name === "not-recorded" && !("ticker" in row(before, w.ranked).null_reasons), row(before, w.ranked));
  check("display fields: every null field has a reason and every reason belongs to a null field",
    before.data.length > 1 && before.data.every((r) => ["ticker", "display_name", "class", "chains"].every((f) => (r[f] === null) === (f in r.null_reasons))), before.data.map((r) => r.null_reasons));
  statements = 0; await api(list + "&limit=1", {}, counted);
  check("display fields: the statement count does not grow with the rows", statements === used, { one: statements, all: used });

  // A ticker recorded after publication: the snapshot-addressed body keeps its bytes; the directory shows the new name.
  const pinned = list + "&snapshot=" + encodeURIComponent(before.meta.coverage.snapshot.snapshot_id);
  const bytes = await api(pinned);
  const cur = w.db.db.prepare("SELECT * FROM registry_names WHERE subject_id = ? AND name_kind = 'ticker'").get(w.ranked);
  const published = Date.parse(before.meta.coverage.snapshot.published_at), cols = Object.keys(cur);
  const later = { ...cur, id: typeof cur.id === "number" ? cur.id + 100000 : cur.id + "x", value: "RENAMED", valid_from: Date.parse(before.meta.as_of) - 1000, recorded_at: published + 1000 };
  w.db.db.prepare(`INSERT INTO registry_names (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((c) => later[c]));
  check("display fields: a later name does not change an addressed snapshot", (await api(pinned)) === bytes);
  check("display fields: control, the directory shows the later name", JSON.parse(await api(`/api/v1/assets/${w.ranked}`)).data.ticker === "RENAMED");

  // Its only deployment is withdrawn after publication: the addressed snapshot, and its chain filter, keep what was known.
  const dep = await mintRegistryId(w.db, "deployment"), P = (t, k) => ({ sourceRef: "src:fixture", observedAt: t, recordedAt: t, recordedBy: "job:fixture", evidenceLocator: `fixture:chains#${k}` });
  const added = await applyEvent(w.db, { eventKey: "chains:add", op: "add-deployment", reason: "fixture", prov: P(published - 1000, "a"),
    args: { effectiveAt: Date.parse(before.meta.as_of) - DAY, deployment: { id: dep, assetId: w.ranked, chainNamespace: "eip155", chainReference: "424242", assetNamespace: "erc20", assetReference: "0x" + "3c".repeat(20), decimals: 18, finalized: true, firstSeenRef: "b1" } } });
  const chainRead = `${pinned}&chain=eip155:424242`, chainsOf = async () => row(JSON.parse(await api(pinned)), w.ranked).chains, was = [await api(pinned), await api(chainRead)];
  check("chains: (fixture) the deployment recorded before publication is listed", added.status === "applied" && (await chainsOf()).includes("eip155:424242") && JSON.parse(was[1]).data.length === 1, [added, await chainsOf()]);
  const gone = await withdrawDeployment(w.db, { deploymentId: dep, effectiveAt: published + 1000 }, P(published + 1000, "w"), { reason: "reorg", eventKey: "chains:w" });
  check("chains: a withdrawal recorded after publication changes neither the addressed snapshot nor its chain filter", gone.status === "applied" && (await api(pinned)) === was[0] && (await api(chainRead)) === was[1], [gone, await chainsOf()]);
  check("chains: control, the directory no longer lists it", !JSON.parse(await api(`/api/v1/assets/${w.ranked}`)).data.chains.includes("eip155:424242"));

  const lic = JSON.parse(await api(list, { withheldFields: ["ticker"] }));
  check("display fields: a licence-withheld ticker is null with reason licence", lic.data.every((r) => r.ticker === null && r.null_reasons.ticker === "licence"), lic.data[0]);
  const absent = { prepare(sql) { if (/registry_(names|labels)/.test(sql)) throw new Error("no such table: registry_names"); return w.db.prepare(sql); }, batch: (x) => w.db.batch(x) };
  const none = JSON.parse(await api(list, {}, absent));
  check("display fields: without the registry tables the ranking still answers, with reason not-available",
    none.data.length === before.data.length && none.data.every((r) => r.ticker === null && r.null_reasons.ticker === "not-available" && r.null_reasons.class === "not-available"), none.data?.[0] || none);
}

/* ---------- source licences on every figure (#114, #195) ---------- */
for (const anon of [false, true]) { // The second time with a row (D) whose value names no source.
  // A: a price and a supply of two sources. B: an observed zero. C: a supply netted with a leg of a third source.
  const w = new D1(MIG), PRICE = "src:lic-price", SUPPLY = "src:lic-supply", LEG = "src:lic-leg", ALL = [PRICE, SUPPLY, LEG];
  const at = (k) => ({ evidence_locator: `fixture:licence#${k}`, observed_at: T1, ingested_at: T1 + 1000, status: "observed" });
  const price = (x, v) => appendPrice(w, { subject: S(x), ...at("p" + x), source_id: PRICE, source_kind: "aggregator", price: v, quote_currency: "USD"});
  const supply = (x, source, base, definition = "circulating") => appendSupply(w, { subject: S(x), ...at("s" + x + source + definition), source_id: source, definition, amount_base: base, decimals: 18, units: "token", attribution: "third_party_computed", methodology_ref: "fixture", ...(base === "0" ? { status: "observed_zero" } : {}) });
  const id = async (r) => (await r).obs_id;
  const pa = await id(price(A, "2")), sa = await id(supply(A, SUPPLY, "1000" + E18)), pb = await id(price(B, "1")), sb = await id(supply(B, SUPPLY, "0")), pc = await id(price(C, "1")), sc = await id(supply(C, SUPPLY, "100" + E18)), leg = await id(supply(C, LEG, "30" + E18, "total"));
  const max = await id(supply(A, LEG, "7777" + E18, "max"));
  await computeFdv(w, { subject: S(A), effective_at: T1, price_obs_id: pa, supply_obs_id: max, recorded_at: T1 + 2000 });
  const m = (x, p, base, inputs) => ({ ...member(x, T1, p, base === "0" ? base : base + E18), inputs });
  const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T1), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: [
    m(A, "2", "1000", { price_obs_id: pa, supply_obs_id: sa }), m(B, "1", "0", { price_obs_id: pb, supply_obs_id: sb }),
    ...(anon ? [m(D, "5", "11", null)] : []), m(C, "1", "70", { price_obs_id: pc, supply_obs_id: sc, netted: [{ deployment_id: "fixture", reason: "bridge-representation", supply_obs_id: leg, amount_base: "30" + E18, decimals: 18 }] })] });
  const snap = await persistSnapshot(w, built, { now: iso(T1 + H), reconcile: false });
  await persistCoverage(w, { ...built.header, snapshot_id: snap.snapshot_id }, computeCoverage({ header: built.header, rows: built.rows, references: { "*": { total: "10000", source: "src:reference", as_of: iso(T1), licence: null, scope: "full" } } }), { now: iso(T1 + H) });
  const [list, detail, hist] = ["/api/v1/rankings/fungible?include=all", `/api/v1/assets/${A}/capitalization`, `/api/v1/assets/${A}/capitalization/history`];
  const all = async () => {
    const [l, d, h, z, zh, n] = await Promise.all([list, detail, hist, `/api/v1/assets/${B}/capitalization`, `/api/v1/assets/${B}/capitalization/history`, `/api/v1/assets/${C}/capitalization`].map((u) => get(w, u, { now: NOW })));
    const of = (x) => l.body.data.find((r) => r.subject.subject_id === x)[MEASURE_KEY];
    return { l, d: d.body.data, h: h.body.data[0][MEASURE_KEY], z: z.body.data, zh: zh.body.data[0][MEASURE_KEY], a: of(A), b: of(B), c: of(C), e: anon && of(D),
      sum: l.body.meta.coverage.snapshot.coverage_metrics.find((x) => x.metric === "cap_weighted"), cov: (await (await handleV1Coverage(new Request("https://x.test/api/v1/coverage?cohort=fungible&metric=cap_weighted"), { HEALTH_DB: w }, { now: () => NOW })).json()).data[0], text: [l, d, h, z, zh, n].map((r) => r.text).join("\n"), legs: n.body.data.representations_netted };
  };
  if (anon) {
    const undo = ALL.map((x) => licenceForTest(x)), x = await all(); undo.forEach((f) => f());
    check("licence: a value that names no source stays withheld, and so does a sum that holds it", x.e.value === null && x.e.reason === "licence" && x.a.value === "2000.000000" && [x.sum, x.cov].every((c) => c.numerator === null && c.reason === "licence"), [x.e, x.sum]);
    continue;
  }
  // Nothing licensed: what every real provider is today.
  const none = await all();
  check("licence, no grant: no value on the ranking, the detail or the history, each with reason licence", [none.a, none.b, none.c, none.h, none.zh, none.d[MEASURE_KEY], none.z[MEASURE_KEY]].every((x) => x.value === null && x.reason === "licence"), none.a);
  check("licence, no grant: an observed zero is not given away by a status", none.b.cap_status === null && none.z.status === "withheld" && none.z[MEASURE_KEY].cap_status === null && !none.text.includes("observed-zero"), none.z);
  check("licence, no grant: price, supply, alternatives, spread, FDV and the coverage sum are withheld too", none.d.price.value === null && none.d.supply.value === null && none.d.divergent_definitions.spread_bps === null && none.d.divergent_definitions.entries.length === 2
    && none.d.divergent_definitions.entries.every((x) => x.amount_base === null && x.null_reasons.amount_base === "licence") && none.d.fully_diluted_valuation.value === null && none.sum.numerator === null && none.sum.ratio === null && none.sum.reason === "licence", [none.d, none.sum]);
  check("licence, no grant: the coverage route withholds the same sum", none.cov.numerator === null && none.cov.ratio === null && none.cov.reason === "licence" && none.cov.denominator === none.sum.denominator, none.cov);
  check("licence, no grant: no raw amount appears anywhere in the answers", ![`1000${E18}`, `7777${E18}`, `30${E18}`, "2000.000000", "2070.000000"].some((v) => none.text.includes(v)));
  check("licence, no grant: rows, ranks and observation ids stay", none.l.body.data.length === 3 && none.l.body.data[0].rank === 1 && none.d.price.obs_id === pa && none.d.rank === 1);
  // Every source licensed.
  const drop = ALL.map((x) => licenceForTest(x)), full = await all();
  check("licence, all granted: the values are served, a zero as an observed zero", full.a.value === "2000.000000" && full.b.value === "0.000000" && full.b.cap_status === "observed-zero" && full.z[MEASURE_KEY].cap_status === "observed-zero" && full.c.value === "70.000000" && full.h.value === "2000.000000"
    && full.d.price.value === "2" && full.d.fully_diluted_valuation.value === "15554.000000", [full.a, full.b, full.c, full.d.fully_diluted_valuation]);
  check("licence, all granted: both routes serve the coverage sum, 2,070 of 10,000", [full.sum, full.cov].every((c) => c.numerator === "2070.000000" && c.ratio != null && c.reason === null), [full.sum, full.cov]);
  // One source at a time.
  check("licence, all granted: a netted leg shows its amount, as it was stored", full.legs.length === 1 && full.legs[0].amount_base === `30${E18}` && !("amount_reason" in full.legs[0]), full.legs);
  drop[2](); const noLeg = await all();
  check("licence, one source ends: its netted leg stays listed without the amount", noLeg.legs.length === 1 && noLeg.legs[0].amount_base === null && noLeg.legs[0].amount_reason === "licence" && noLeg.legs[0].source_id === LEG && noLeg.legs[0].supply_obs_id === leg, noLeg.legs);
  check("licence, one source ends: the sum is withheld on both routes, for a netted leg alone", [noLeg.sum, noLeg.cov].every((c) => c.numerator === null && c.reason === "licence"), [noLeg.sum, noLeg.cov]);
  check("licence, one source ends: only the figures made from it go, a netted leg included", noLeg.a.value === "2000.000000" && noLeg.c.value === null && noLeg.d.fully_diluted_valuation.value === null && noLeg.d.supply.value === `1000${E18}`
    && noLeg.d.divergent_definitions.spread_bps === null && noLeg.d.divergent_definitions.entries.filter((x) => x.amount_base === null).every((x) => x.source_id === LEG), noLeg.d);
  drop[0](); const gone = licenceForTest(PRICE, { state: "terminated" }), ended = await all(); gone();
  check("licence, terminated after publication: the published value is hidden again", ended.a.value === null && ended.h.value === null && ended.d.price.value === null && ended.d.supply.value === `1000${E18}`, ended.a);
  const old = licenceForTest(PRICE, { expires: iso(NOW - DAY).slice(0, 10) }), expired = await all(); old();
  check("licence, expired after publication: the same", expired.a.value === null && expired.a.reason === "licence", expired.a);
  const page = licenceForTest(PRICE, { redistribution: "display_only" }), shown = await all(); page();
  check("licence for a page only: not served by the API", shown.a.value === null && shown.d.price.value === null, shown.a);
  drop[1]();
}

/* ---------- row filters: class, backing, chain (#166, #170) ---------- */
{
  const { db } = await seeded();
  const prov = (t, k) => ({ sourceRef: "steward", observedAt: t, recordedAt: t, recordedBy: "steward:fixture", evidenceLocator: `fixture:filters#${k}`, evidenceHash: null });
  const ev = (k) => ({ reason: "fixture", eventKey: `flt:${k}` });
  const t0 = T1 - DAY;
  for (const [k, x] of Object.entries({ A, B, C, D })) await createAsset(db, { id: x, validFrom: t0 }, prov(t0, k), ev(k));
  const label = (x, l, sub, t, k) => assertLabel(db, { subjectId: x, label: l, subLabel: sub, primary: true, effectiveAt: t }, prov(t, k), ev(k));
  await label(A, "stablecoin", "fiat_backed", t0, "la"); await label(B, "stablecoin", "crypto_collateralized", t0, "lb");
  await label(D, "stablecoin", "fiat_backed", t0, "ld"); await label(C, "protocol_token", null, t0, "lc");
  const dep = (x, chain, k) => addDeployment(db, { id: mintId("deployment"), assetId: x, chainNamespace: "eip155", chainReference: chain, assetNamespace: "erc20", assetReference: "0x" + k.repeat(40), tokenStandard: "erc20", decimals: 18, validFrom: t0 }, prov(t0, `d${k}`), ev(`d${k}`));
  await dep(A, "1", "1"); await dep(B, "10", "2"); await dep(C, "1", "3");
  const g = (q) => get(db, `/api/v1/rankings/fungible?${q}`);
  const ids = (r) => r.body.data.map((x) => x.subject.subject_id).sort().join(), set = (...x) => x.sort().join();
  const whole = await g(""), fiat = await g("backing=fiat_backed");
  check("snapshot metadata links the counting rules, and the page states the version in force (#164)", whole.body.meta.coverage.snapshot.counting_rules_url === "/methodology/#counting-once"
    && fs.readFileSync(path.join(root, "methodology.md"), "utf8").includes(`Rules version ${NETTING_RULES_VERSION}`));
  check("backing filter: only the fiat-backed stablecoin, with its rank in the whole cohort", ids(fiat) === A && fiat.body.data[0].rank === whole.body.data.find((x) => x.subject.subject_id === A).rank && fiat.body.data[0].rank > 1, fiat.body.data);
  check("…the filter and its match count are stated; cohort counts are unchanged", fiat.body.meta.coverage.snapshot.filter.matched === 1 && fiat.body.meta.coverage.ranked === whole.body.meta.coverage.ranked && !("filter" in whole.body.meta.coverage.snapshot), fiat.body.meta.coverage);
  check("…with include=withheld the unranked peer is listed too", ids(await g("backing=fiat_backed&include=withheld")) === set(A, D));
  check("class filter: every stablecoin whatever its backing", ids(await g("class=stablecoin")) === set(A, B));
  // The page builds its chain filter from the rows (#217): both must select the same subjects.
  const every = (await g("include=all")).body.data;
  const agree = [];
  for (const chain of [...new Set(every.flatMap((x) => x.chains))]) agree.push([chain, ids(await g("include=all&chain=" + chain)) === set(...every.filter((x) => x.chains.includes(chain)).map((x) => x.subject.subject_id))]);
  check("each row's chains are the ones ?chain= selects it by", agree.length >= 2 && agree.every((x) => x[1]), agree);
  check("chain filter, alone and with a class", ids(await g("chain=eip155:1")) === set(A, C) && ids(await g("chain=eip155:1&class=stablecoin")) === A);
  const none = await g("backing=algorithmic");
  check("no match is an empty page of a published snapshot, not none-yet", none.status === 200 && none.body.data.length === 0 && none.body.status !== "none-yet", none.body.status);
  const codes = await Promise.all(["class=nope", "class=constructor", "backing=gold", "backing=fiat_backed&class=receipt", "chain=mainnet"].map(async (q) => (await g(q)).status));
  check("unknown class, backing or chain form, and backing with another class → 400", codes.every((c) => c === 400), codes);
  const p1 = await g("class=stablecoin&limit=1"), p2 = await get(db, p1.body.links.next);
  check("pages keep the filter: each match once", set(ids(p1), ids(p2)) === set(A, B) && p2.body.links.next === null, [p1.body.links, p2.body.links]);
  // The "does this table exist" check names the table (#157): D1 bills a read of
  // sqlite_master as a scan of the whole schema.
  const sql = [], spy = { prepare(q) { sql.push(q); return db.prepare(q); }, batch: (x) => db.batch(x) };
  const read = [];
  for (const u of ["/api/v1/rankings/fungible", "/api/v1/rankings/fungible?class=stablecoin", `/api/v1/assets/${A}/capitalization`, `/api/v1/assets/${A}/capitalization/history`]) read.push((await get(spy, u)).status);
  check("no public ranking read asks sqlite_master", read.every((x) => x === 200) && sql.length > 0 && !sql.some((q) => /sqlite_master|sqlite_schema/i.test(q)), { read, bad: sql.filter((q) => /sqlite_/i.test(q)) });
  const old = { prepare(q) { if (/\b(coverage_metrics|fdv_observations)\b/.test(q)) throw new Error("D1_ERROR: no such table: x"); return db.prepare(q); } };
  const down = { prepare(q) { if (/\bfdv_observations\b/.test(q)) throw new Error("D1_ERROR: Network connection lost."); return db.prepare(q); } };
  check("a table that a migration has not made yet is skipped; an outage is not mistaken for one",
    (await get(old, "/api/v1/rankings/fungible")).status === 200 && (await get(old, `/api/v1/assets/${A}/capitalization`)).status === 200 && (await get(down, `/api/v1/assets/${A}/capitalization`)).status === 503);
  // A label recorded after publication, dated back before it.
  const url = `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(whole.body.meta.coverage.snapshot.snapshot_id)}&class=receipt&include=all`;
  const before = await get(db, url);
  await assertLabel(db, { subjectId: E, label: "receipt", subLabel: null, primary: true, effectiveAt: t0 }, prov(T2 + 2 * H, "late"), ev("late"));
  const after = await get(db, url);
  check("a label recorded after publication does not change a snapshot-addressed page", before.body.data.length === 0 && before.text === after.text && before.headers.get("etag") === after.headers.get("etag"), after.body.data);
}

// ---- supply read from a chain says how old it is (#215, #209) ----
{
  const { buildV1World, T: WT } = await import("./lib/v1-world.mjs");
  const { publishChainSupply } = await import("./lib/chain-supply-world.mjs");
  const w = await buildV1World(), DAY = 86_400_000, read = WT + 10 * DAY, url = `/api/v1/assets/${w.ranked}/capitalization`;
  const before = await get(w.db, url, { now: read });
  check("supply not read from a chain: no marker, as before", before.body.status === "populated" && !("supply_freshness" in before.body.data), before.body.data.supply_freshness);
  const pub = await publishChainSupply(w.db, { id: w.ranked, supply: "5000000000", decimals: 6, chain: "eip155:1", block: { number: 77, hash: "0x" + "ab".repeat(32), time: read } });
  const at = (t, u = url, o = {}) => get(w.db, u, { now: read + t, ...o }), edge = await at(2 * DAY), over = await at(2 * DAY + 1), old = await at(30 * DAY);
  const mark = over.body.data.supply_freshness;
  check("exactly at the budget of two days: current; one millisecond later: stale", edge.body.data.supply_freshness.status === "current" && edge.body.status === "populated" && mark.status === "stale" && over.body.status === "stale", [edge.body.data.supply_freshness, mark]);
  check("the marker names the block, the chain, the block's time and that the budget is provisional", mark.block === "77/0x" + "ab".repeat(32) && mark.chain === "eip155:1" && mark.block_time === new Date(read).toISOString() && mark.budget === "provisional" && mark.stale_after_seconds === 172800, mark);
  check("a much older reading is still stale, with the published value", old.body.data.supply_freshness.status === "stale" && old.body.data.circulating_market_cap.value === edge.body.data.circulating_market_cap.value && Number(old.body.data.circulating_market_cap.value) === 12500, old.body.data.circulating_market_cap);
  check("the marker changes the ETag, and a stale answer is not confirmed by the earlier one", edge.headers.get("etag") !== over.headers.get("etag") && (await at(2 * DAY + 1, url, { headers: { "if-none-match": edge.headers.get("etag") } })).status === 200);
  for (const q of [`?snapshot=${encodeURIComponent(pub.snapshot_id)}`, `?as_of=${new Date(pub.at + 1000).toISOString()}&known_at=${new Date(pub.at + 1000).toISOString()}`, `?as_of=${new Date(pub.at + 1000).toISOString()}`]) {
    const a = await at(DAY, url + q), b = await at(20 * DAY, url + q);
    check(`a read of the past (${q.slice(0, 9)}…) has no marker`, a.status === 200 && !("supply_freshness" in a.body.data) && !("supply_freshness" in b.body.data) && b.body.status === "populated" && (q.startsWith("?as_of") && !q.includes("known_at") ? true : a.text === b.text), b.body.data.supply_freshness);
  }
  const rank = (await at(3 * DAY, "/api/v1/rankings/fungible")).body, pinned = (await at(3 * DAY, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(pub.snapshot_id)}`)).body;
  check("the ranking row carries the same marker on a current read, and none on a pinned one", rank.data[0].supply_freshness?.status === "stale" && !("supply_freshness" in pinned.data[0]), rank.data[0]);
  const held = (await at(3 * DAY, url, { withheldFields: ["supply"] })).body;
  check("a value withheld under a licence is not served as a stale value", held.data.circulating_market_cap.value === null || held.data.supply.value === null, held.data);
  const capHeld = (await at(3 * DAY, url, { withheldFields: ["circulating_market_cap"] })).body;
  check("with the value withheld the answer as a whole is not stale; the reading's age is still told", capHeld.data.circulating_market_cap.value === null && capHeld.status === "populated" && capHeld.data.supply_freshness.status === "stale", capHeld);
  const future = (await at(3 * DAY, url + "?as_of=2099-01-01T00:00:00Z")).body;
  check("a date in the future is a current read and has the marker", future.data.supply_freshness?.status === "stale", future.data.supply_freshness);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
