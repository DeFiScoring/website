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
import { buildSnapshot, persistSnapshot, restateSnapshot } from "../worker/lib/rank-snapshot.js";
import { appendPrice, appendSupply } from "../worker/lib/observations.js";
import { mintId } from "../worker/lib/ids.js";
import { LIST_STATUS } from "../worker/lib/read-envelope.js";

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
  check("snapshot id: long cache", before.headers.get("cache-control") === "public, max-age=86400");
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
      price: { amount: String(1 + (x % 5)), currency: "USD", observed_at: iso(T1) }, supply: { base: "1000" + E18, decimals: 18, observed_at: iso(T1) }, inputs: null }));
    const fwd = [...ids.keys()], rev = [...fwd].reverse(), shuf = [...fwd].sort((a, b) => ((a * 7919) % n) - ((b * 7919) % n));
    const builds = await Promise.all([fwd, rev, shuf].map((o) => buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T1), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: mk(o) })));
    measured[n] = { same_hash_across_input_orders: new Set(builds.map((b) => b.header.content_hash)).size === 1 };
    await persistSnapshot(mdb, builds[0], { now: iso(T1 + H) });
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

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
