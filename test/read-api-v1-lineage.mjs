/* #166 A2: every ranked row walks to its observation rows.
 *
 * For every ranked row of every published snapshot, the list read
 * (/api/v1/rankings/{cohort}), the capitalization detail read
 * (/api/v1/assets/{id}/capitalization) and the stored price and supply
 * observation rows must name the same observation ids, source ids and
 * observation times, and the read addressed by snapshot id must return the
 * same thing as the current read. Drives worker/handlers/v1/rankings.js
 * directly over #165 rank snapshots built from #160 observation rows
 * (synthetic fixtures; nothing here is live coverage).
 * Standalone: `node test/read-api-v1-lineage.mjs`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { handleV1Rankings, MEASURE_KEY } from "../worker/handlers/v1/rankings.js";
import { buildSnapshot, persistSnapshot } from "../worker/lib/rank-snapshot.js";
import { appendPrice, appendSupply } from "../worker/lib/observations.js";
import { mintId } from "../worker/lib/ids.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const H = 3600000, DAY = 24 * H;
const T1 = Date.parse("2026-11-01T00:00:00Z"), T2 = T1 + DAY;
const NOW = T1 + 3 * DAY;
const iso = (t) => new Date(t).toISOString();
const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
const E18 = "000000000000000000";

async function get(db, url, { now = NOW } = {}) {
  const res = await handleV1Rankings(new Request("https://defiscoring.test" + url), { HEALTH_DB: db }, { now: () => now });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

// Seven ranked subjects with distinct price and supply sources and
// observation times, plus one withheld (no supply) and one excluded subject.
const ids = Array.from({ length: 9 }, () => mintId("asset")).sort();
const RANKED = ids.slice(0, 7), WITHHELD = ids[7], EXCLUDED = ids[8];
const S = (x) => ({ subject_type: "asset", subject_id: x });

async function obs(db, subject, t, k, price, supply) {
  const ev = (src, off) => ({ source_id: src, evidence_locator: `fixture:lineage#${k}`, observed_at: t - off, ingested_at: t - off + 1000, status: "observed" });
  const p = await appendPrice(db, { subject: S(subject), ...ev(`src:price-${k % 3}`, (k + 1) * 60000), quote_currency: "USD", price, source_kind: "aggregator" });
  const s = supply == null ? null : await appendSupply(db, { subject: S(subject), ...ev(`src:supply-${k % 2}`, (k + 2) * 120000), definition: "circulating",
    amount_base: supply, decimals: 18, units: "token", attribution: "third_party_computed", methodology_ref: "fixture" });
  return { p, s };
}
function member(subject, t, price, supply, refs) {
  return { ...S(subject), decision: "eligible",
    price: { amount: price, currency: "USD", observed_at: iso(t) },
    supply: supply && { base: supply, decimals: 18, observed_at: iso(t) },
    inputs: { price_obs_id: refs.p?.obs_id ?? null, supply_obs_id: refs.s?.obs_id ?? null, source_verdict: "agreed" } };
}
async function publish(db, t, day) {
  const members = [];
  for (let k = 0; k < RANKED.length; k++) {
    const price = String(k + 1 + day), supply = String((k + 3) * 100 * (day + 1)) + E18;
    members.push(member(RANKED[k], t, price, supply, await obs(db, RANKED[k], t, k, price, supply)));
  }
  members.push(member(WITHHELD, t, "3", null, await obs(db, WITHHELD, t, 7, "3", null)));
  members.push({ ...S(EXCLUDED), decision: "excluded", reason: "inclusion-policy", inputs: null });
  const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(t), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members });
  return persistSnapshot(db, built, { now: iso(t + H) });
}

const db = new D1(path.join(root, "migrations"));
await publish(db, T1, 0);
await publish(db, T2, 1);
const T1ID = `rsn:fungible:${iso(T1)}:r1`, T2ID = `rsn:fungible:${iso(T2)}:r1`;

// Every ranked row of one list read, following `next` links.
async function rankedRows(query) {
  const rows = [];
  let url = `/api/v1/rankings/fungible?limit=3${query}`, meta = null;
  while (url) { const r = await get(db, url); meta ||= r.body.meta; rows.push(...r.body.data); url = r.body.links.next; }
  return { rows, meta };
}
const one = (table, id) => db.db.prepare(`SELECT * FROM ${table} WHERE obs_id = ?`).get(id);

// The walk for one ranked row; returns the list of mismatches (empty = ok).
function walkProblems(row, detail, snapshot) {
  const p = [];
  const sid = row.subject.subject_id;
  if (detail.subject.subject_id !== sid) p.push("detail subject");
  if (detail.snapshot_id !== snapshot.snapshot_id) p.push("detail snapshot_id");
  if (detail.effective_at !== snapshot.snapshot_at) p.push("detail effective_at");
  if (detail.rank !== row.rank || detail.rank_status !== row.rank_status) p.push("rank");
  if (detail[MEASURE_KEY].value !== row[MEASURE_KEY].value || detail[MEASURE_KEY].unit !== row[MEASURE_KEY].unit) p.push("cap value/unit");
  for (const [kind, table] of [["price", "price_observations"], ["supply", "supply_observations"]]) {
    const listId = row.inputs[`${kind}_obs_id`], d = detail[kind];
    if (!listId) { p.push(`${kind}: list row names no observation`); continue; }
    if (!d || d.obs_id !== listId) { p.push(`${kind}: detail obs_id ${d?.obs_id} != list ${listId}`); continue; }
    const o = one(table, listId);
    if (!o) { p.push(`${kind}: no observation row ${listId}`); continue; }
    if (o.subject_id !== sid) p.push(`${kind}: observation subject`);
    if (o.source_id !== d.source_id) p.push(`${kind}: source_id ${o.source_id} != ${d.source_id}`);
    if (iso(o.observed_at) !== d.observed_at) p.push(`${kind}: observed_at ${iso(o.observed_at)} != ${d.observed_at}`);
    if (iso(o.ingested_at) !== d.ingested_at) p.push(`${kind}: ingested_at`);
    if (o.observed_at > Date.parse(snapshot.snapshot_at)) p.push(`${kind}: observed after the snapshot`);
  }
  return p;
}

for (const [label, query, snapId, snapAt] of [["current read", "", T2ID, iso(T2)], ["T1 addressed by id", `&snapshot=${encodeURIComponent(T1ID)}`, T1ID, iso(T1)]]) {
  const { rows, meta } = await rankedRows(query);
  const snapshot = meta.coverage.snapshot;
  check(`${label}: names the snapshot ${snapId}`, snapshot.snapshot_id === snapId && snapshot.snapshot_at === snapAt, snapshot);
  check(`${label}: walks all ${RANKED.length} ranked rows`, rows.length === RANKED.length && rows.every((r) => r.rank_status === "ranked") &&
    new Set(rows.map((r) => r.subject.subject_id)).size === RANKED.length, rows.map((r) => [r.subject.subject_id, r.rank]));
  const bad = [];
  let distinctSources = new Set();
  for (const row of rows) {
    const d = await get(db, `/api/v1/assets/${row.subject.subject_id}/capitalization?snapshot=${encodeURIComponent(snapshot.snapshot_id)}`);
    const p = d.status === 200 ? walkProblems(row, d.body.data, snapshot) : [`detail status ${d.status}`];
    if (p.length) bad.push([row.subject.subject_id, p]);
    distinctSources.add(d.body.data.price?.source_id).add(d.body.data.supply?.source_id);
  }
  check(`${label}: every ranked row → detail → observation row agrees on obs ids, source_id and observed_at, observed at or before the snapshot`, bad.length === 0, bad);
  check(`${label}: the fixture uses several sources, so a source mix-up would show`, distinctSources.size >= 4, [...distinctSources]);
}

// The read addressed by the current snapshot's id returns the same rows and
// details as the current read.
{
  const cur = await rankedRows("");
  const addr = await rankedRows(`&snapshot=${encodeURIComponent(T2ID)}`);
  check("snapshot-addressed list returns the same ranked rows as the current list", JSON.stringify(cur.rows) === JSON.stringify(addr.rows));
  const differ = [];
  for (const row of cur.rows) {
    const a = (await get(db, `/api/v1/assets/${row.subject.subject_id}/capitalization`)).body.data;
    const b = (await get(db, `/api/v1/assets/${row.subject.subject_id}/capitalization?snapshot=${encodeURIComponent(T2ID)}`)).body.data;
    for (const k of ["snapshot_id", "effective_at", "rank", "rank_status", MEASURE_KEY, "price", "supply", "fx", "staleness"]) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) differ.push([row.subject.subject_id, k]);
    }
  }
  check("snapshot-addressed detail returns the same snapshot, rank, value and price/supply lineage as the current detail", differ.length === 0, differ);
  const asOf = await rankedRows(`&as_of=${encodeURIComponent(iso(T1 + H))}`);
  const t1 = await rankedRows(`&snapshot=${encodeURIComponent(T1ID)}`);
  check("an as_of between the snapshots selects T1 and returns the same rows as T1 addressed by id", asOf.meta.coverage.snapshot.snapshot_id === T1ID &&
    JSON.stringify(asOf.rows) === JSON.stringify(t1.rows));
}

// Control: the walk does find a mismatch. T1's details against T2's rows
// name different observations.
{
  const { rows, meta } = await rankedRows("");
  let caught = 0;
  for (const row of rows) {
    const d = (await get(db, `/api/v1/assets/${row.subject.subject_id}/capitalization?snapshot=${encodeURIComponent(T1ID)}`)).body.data;
    if (walkProblems(row, d, meta.coverage.snapshot).length) caught++;
  }
  check("control: a detail read of another snapshot fails the walk for every row", caught === rows.length, caught);
  const r0 = rows[0];
  const d0 = (await get(db, `/api/v1/assets/${r0.subject.subject_id}/capitalization?snapshot=${encodeURIComponent(T2ID)}`)).body.data;
  const swapped = { ...d0, price: { ...d0.price, source_id: "src:other" } };
  check("control: a detail whose source_id differs from the observation row fails the walk", walkProblems(r0, swapped, meta.coverage.snapshot).some((x) => /source_id/.test(x)));
}

// Rows that are not ranked carry no rank and are not walked as ranked.
{
  const all = (await get(db, "/api/v1/rankings/fungible?include=all")).body.data;
  const w = all.find((x) => x.subject.subject_id === WITHHELD), e = all.find((x) => x.subject.subject_id === EXCLUDED);
  check("withheld and excluded rows have rank null and are outside the ranked walk", w.rank === null && w.rank_status === "withheld" && e.rank === null && e.rank_status === "excluded", [w, e]);
  const d = (await get(db, `/api/v1/assets/${WITHHELD}/capitalization?snapshot=${encodeURIComponent(T2ID)}`)).body.data;
  check("the withheld row's detail still walks its price to an observation row and has no supply", d.price?.obs_id === w.inputs.price_obs_id &&
    one("price_observations", d.price.obs_id)?.source_id === d.price.source_id && d.supply === null && d.null_reasons.supply === "not-recorded", d);
}

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks passed`);
if (fails) process.exit(1);
