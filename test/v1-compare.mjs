/* Peers and comparison, GET /api/v1/assets/{id}/peers and /api/v1/compare (#219).
 *
 * Over one synthetic database (test/lib/research-live-world.mjs) with labels added here:
 *  - a peer group is the same primary class and sub-class at the date asked for, and nothing else;
 *  - every compared value equals the one the asset's own public routes give;
 *  - each comparability check fails on its own cause, and one that cannot be made has failed;
 *  - an outage in any read answers 503, never a verdict on part of the assets;
 *  - the research pages' live source passes the server's verdict on unchanged.
 * Synthetic and offline. Standalone: `node test/v1-compare.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { buildLiveWorld, answer, NOW, AS_OF } from "./lib/research-live-world.mjs";
import { buildSnapshot, persistSnapshot } from "../worker/lib/rank-snapshot.js";
import { assertLabel } from "../worker/lib/classification.js";
import { peerGroupOf, comparability, handleV1Compare, MAX_SPREAD_HOURS } from "../worker/handlers/v1/compare.js";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { handleV1Evidence } from "../worker/handlers/v1/evidence.js";
import { handleV1Ratings } from "../worker/handlers/v1/ratings.js";
import { ratingsInForce, ratingOf } from "../worker/lib/ratings-in-force.js";
import { buildTimelineWorld, T, NOW as TNOW } from "./lib/timeline-world.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 900)));
}
const w = await buildLiveWorld();
const get = async (p) => { const res = await answer(w, p); const b = await res.json(); return { status: res.status, headers: res.headers, body: b, data: b.data }; };
const DAY = 86400000, LABELLED = Date.parse("2026-11-10T00:00:00Z");
let k = 0;
const label = async (id, l, sub, at = LABELLED) => {
  const r = await assertLabel(w.db, { subjectId: id, label: l, subLabel: sub, primary: true, effectiveAt: at },
    { sourceRef: "steward", observedAt: at, recordedAt: at + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:compare#${++k}`, evidenceHash: null }, { reason: "compare fixture" });
  if (r.status !== "applied") throw new Error(JSON.stringify(r));
};

// ── the group rule ───────────────────────────────────────────────────────────
const L = (l, sub = null, more = {}) => ({ label: l, sub_label: sub, state: "asserted", is_primary: 0, ...more });
check("group: same class and sub-class, with its published definition", peerGroupOf([L("stablecoin", "fiat_backed")]).group.id === "stablecoin.fiat_backed" && /fixed value against a reference currency/.test(peerGroupOf([L("stablecoin", "fiat_backed")]).group.definition));
check("group: a class without sub-classes needs only the class", peerGroupOf([L("native_crypto")]).group.id === "native_crypto");
check("group: none without a class, without a sub-class, with two sub-classes, or on a disputed label",
  [[], [L("stablecoin")], [L("stablecoin", "fiat_backed"), L("stablecoin", "algorithmic")], [L("native_crypto", null, { state: "disputed" })]].every((x) => { const r = peerGroupOf(x); return r.group === null && r.reason; }));

// ── before any label ─────────────────────────────────────────────────────────
{
  const p = await get(`/api/v1/assets/${w.rated}/peers`);
  check("peers: an unclassified asset has no peer group, and nothing is suggested", p.status === 200 && p.data.status === "no_peer_group" && p.data.peer_group === null && !p.data.peers.length && p.data.others.length > 0, p.data);
  const c = await get(`/api/v1/compare?ids=${w.rated},${w.stale}`);
  check("compare: without a group the verdict is not comparable, and the values are still there", c.data.comparability.comparable === false && c.data.comparability.checks.find((x) => x.key === "peer_group").ok === false && c.data.subjects.every((s) => s.status === "ok"), c.data.comparability);
}
await label(w.rated, "protocol_token", "governance");
await label(w.stale, "protocol_token", "governance");
await label(w.unrated, "stablecoin", "fiat_backed");

// ── peers ────────────────────────────────────────────────────────────────────
{
  const p = await get(`/api/v1/assets/${w.rated}/peers`), d = p.data;
  check("peers: only the asset of the same group, never the asset itself", d.status === "ok" && d.peer_group.id === "protocol_token.governance" && d.peers.map((x) => x.asset_id).join() === w.stale && !d.others.some((x) => [w.rated, w.stale].includes(x.asset_id)), d);
  check("peers: an asset outside the group is listed with the group it is in", d.others.find((x) => x.asset_id === w.unrated).peer_group_name === "Stablecoins: fiat backed" && d.others.some((x) => x.peer_group_id === null));
  const ranked = (await get("/api/v1/rankings/fungible?include=all")).data, by = new Map(ranked.map((r) => [r.subject.subject_id, r]));
  check("peers: ranks are the published ranks", [...d.peers, ...d.others].every((x) => x.rank === by.get(x.asset_id).rank));
  const ev = (await get(`/api/v1/assets/${w.stale}/evidence`)).data.snapshot, rs = d.peers[0].rating_summary;
  check("peers: the rating shown is the one on the peer's own record", rs.snapshot_id === ev.snapshot_id && rs.status === ev.rating.status && rs.value === ev.rating.value && rs.model_version === ev.model_version, { rs, ev: ev.rating });
  // #174: a severity travels with its quantity, direction and horizon on every surface, and the four agree.
  {
    const id = w.rated, one = (await get(`/api/v1/compare?ids=${w.rated},${w.stale}`)).data.subjects.find((x) => x.asset_id === id);
    const own = (await get(`/api/v1/assets/${id}/evidence`)).data.snapshot.rating, peer = (await get(`/api/v1/assets/${w.stale}/peers`)).data.peers.find((x) => x.asset_id === id).rating_summary;
    const list = (await (await handleV1Ratings(new Request("https://x.test/api/v1/ratings"), { HEALTH_DB: w.db }, { now: () => Date.parse(new Date(NOW).toISOString()) })).json()).data.find((x) => x.subject.subject_id === id);
    const said = [own, one.rating, peer, list].map((r) => [r.value, r.quantity, r.direction, r.horizon].join("|"));
    check("#174: evidence, compare, peers and ratings state one severity with quantity, direction and horizon", own.value != null && !!own.horizon && own.quantity === "risk_severity" && own.direction === "higher_is_more_risk" && new Set(said).size === 1, said);
    const cc = [(await get(`/api/v1/assets/${id}/evidence`)).data.snapshot, one, (await get(`/api/v1/assets/${w.stale}/peers`)).data.peers.find((x) => x.asset_id === id), list].map((x) => JSON.stringify(x.critical_condition));
    check("#525: the same four reads state one critical condition", !!JSON.parse(cc[0])?.state && new Set(cc).size === 1, cc);
    check("#174: a compared dimension states them too", one.dimensions.length > 0 && one.dimensions.every((x) => x.quantity === "risk_severity" && x.direction === "higher_is_more_risk" && x.horizon === own.horizon), one.dimensions);
  }
  check("peers: an asset without a rating says so, with no figure", d.others.find((x) => x.asset_id === w.unrated).rating_summary.status === "not_published" && d.others.find((x) => x.asset_id === w.unrated).rating_summary.value === null && d.others.find((x) => x.asset_id === w.unrated).critical_condition === null);
  const before = (await get(`/api/v1/assets/${w.rated}/peers?as_of=${new Date(LABELLED - DAY).toISOString()}`)).data;
  check("peers: a date before the labels has no group and no later rating", before.status === "no_peer_group" && before.others.length > 0 && before.others.every((x) => x.rating_summary.status === "not_published"), before);
  check("peers: unknown asset 404, malformed 400, bad date 400, no write", (await get("/api/v1/assets/ast_00000000000000000000000000/peers")).status === 404 && (await get("/api/v1/assets/nope/peers")).status === 400 &&
    (await get(`/api/v1/assets/${w.rated}/peers?as_of=soon`)).status === 400 && (await handleV1Compare(new Request("https://x.test/api/v1/compare", { method: "POST" }), { HEALTH_DB: w.db })).status === 405);
}

{
  // The asset's own ranking is used: here the one published ranking is served under the real-world name.
  const other = { ...w.db, batch: (b) => w.db.batch(b), prepare: (sql) => {
    const st = w.db.prepare(sql), out = (r) => (r && r.cohort_id === "fungible" ? { ...r, cohort_id: "rwa-distributed" } : r);
    const wrap = (x) => ({ bind: (...a) => wrap(x.bind(...a.map((v) => (v === "rwa-distributed" ? "fungible" : v)))), first: async (...a) => out(await x.first(...a)), all: async () => { const r = await x.all(); return { ...r, results: r.results.map(out) }; } });
    return /rank_snapshot/.test(sql) ? wrap(st) : st;
  } };
  const r = await (await handleV1(new Request(`https://x.test/api/v1/assets/${w.rated}/peers`), { HEALTH_DB: other }, { now: () => NOW })).json();
  check("peers: come from the ranking the asset is in", r.data.ranking_cohort === "rwa-distributed" && r.data.peers.map((x) => x.asset_id).join() === w.stale && (await get(`/api/v1/assets/${w.rated}/peers`)).data.ranking_cohort === "fungible", r.data);
}

{
  // A real-world asset is ranked in its own cohort (#171) and listed in the general one as excluded.
  // Its peers are in the ranking that ranks it, although the general one is read first and lists it too.
  const v = await buildLiveWorld(), at = Date.parse(NOW instanceof Date ? NOW.toISOString() : new Date(NOW).toISOString()) - 3600e3, iso = (ms) => new Date(ms).toISOString();
  for (const id of [v.rated, v.stale]) await assertLabel(v.db, { subjectId: id, label: "protocol_token", subLabel: "governance", primary: true, effectiveAt: LABELLED },
    { sourceRef: "steward", observedAt: LABELLED, recordedAt: LABELLED + 1000, recordedBy: "steward:fixture", evidenceLocator: "fixture:compare-rwa", evidenceHash: null }, { reason: "compare fixture" });
  const S = (id) => ({ subject_type: "asset", subject_id: id });
  const publish = async (cohort_id, members) => persistSnapshot(v.db, await buildSnapshot({ cohort_id, snapshot_at: iso(at), max_observation_age_s: 86400, policies: { inclusion: "fixture-1", source: "fixture-1", netting: "fixture-1" }, crawl: { complete: true }, members }), { now: iso(at + 60e3), reconcile: false });
  const stored = [await publish("fungible", [v.rated, v.stale].map((id) => ({ ...S(id), decision: "excluded", reason: "separate-rwa-cohort" }))),
    await publish("rwa-distributed", [v.rated, v.stale].map((id, i) => ({ ...S(id), decision: "eligible", price: { amount: "1", currency: "USD", observed_at: iso(at - 3600e3) }, supply: { base: String(200 - i), decimals: 0, observed_at: iso(at - 3600e3) } })))];
  const d = (await (await answer(v, `/api/v1/assets/${v.rated}/peers`)).json()).data;
  check("peers: an asset excluded from the general ranking has its peers in the cohort that ranks it", stored.every((x) => x.status === "published") && d.ranking_cohort === "rwa-distributed" && d.peers.map((x) => x.asset_id).join() === v.stale && d.peers[0].rank === 2 && d.members_not_ranked === 0, { stored, d });
}

{
  // One rule for "the rating in force": the list and the asset's own evidence read never disagree.
  // In this world `input` is left out of day 4, so its rating then is still the one of day 3.
  const tw = await buildTimelineWorld(), bad = [];
  let held = 0;
  for (const at of [null, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const list = await ratingsInForce(tw.db, at == null ? null : Date.parse(T(at, 13)));
    for (const id of Object.values(tw.ids)) {
      const r = await (await handleV1Evidence(new Request(`https://x.test/api/v1/assets/${id}/evidence${at == null ? "" : `?as_of=${T(at, 13)}`}`), { HEALTH_DB: tw.db }, { now: () => TNOW })).json();
      const s = r.data.snapshot, mine = list.has(id) ? ratingOf(list.get(id)) : null;
      if ((mine?.snapshot_id ?? null) !== (s?.snapshot_id ?? null) || (s && (mine.status !== s.rating.status || mine.value !== s.rating.value || mine.band !== s.rating.band || mine.coverage !== s.rating.coverage))) bad.push([at, id, mine, s?.rating]);
      if (at === 4 && id === tw.ids.input && mine?.snapshot_id === tw.snapshots[3]) held++;
    }
  }
  check("ratings in force: every asset on every day has the rating its evidence read gives, also when a snapshot left it out", !bad.length && held === 1, { bad: bad.slice(0, 2), held });
}

// ── compare: values equal the single-asset reads ─────────────────────────────
{
  const c = await get(`/api/v1/compare?ids=${w.stale},${w.rated},${w.stale}`), [a, b] = c.data.subjects;
  check("compare: order kept, a repeated id counted once", c.data.subjects.length === 2 && a.asset_id === w.stale && b.asset_id === w.rated && !c.data.trimmed.length);
  for (const s of c.data.subjects) {
    const [cap, ev] = [(await get(`/api/v1/assets/${s.asset_id}/capitalization`)).data, (await get(`/api/v1/assets/${s.asset_id}/evidence`)).data.snapshot];
    check(`compare: ${s.symbol} has the rank, cap, rating and severities of its own page`, s.rank === cap.rank && s.cap_usd === cap.circulating_market_cap.value && s.rating.value === ev.rating.value && s.rating.as_of === ev.rating.as_of &&
      s.model_version === ev.model_version && s.dimensions.length === ev.dimensions.length && s.dimensions.every((x, i) => x.key === ev.dimensions[i].key && x.value === ev.dimensions[i].severity && x.status === ev.dimensions[i].status && x.unit && x.direction), { s, cap });
  }
  check("compare: two peers rated together under one model pass every check", c.data.comparability.comparable === true && c.data.comparability.checks.length === 4 && !c.data.comparability.warnings.length, c.data.comparability);
  check("compare: a rating without an overall value gives its reason and no figure", c.data.subjects.filter((s) => s.rating.value == null).every((s) => s.rating.withheld_reason && s.rating.band == null) && c.data.subjects.some((s) => s.rating.value == null));
  check("compare: no word declares a winner", !/\b(winner|best|safest|better|recommended)\b/i.test(JSON.stringify(c.body)));
  check("compare: cached for a minute at most, with an ETag", /max-age=60/.test(c.headers.get("cache-control")) && !!c.headers.get("etag"));
}

// ── compare: problem subjects ────────────────────────────────────────────────
{
  const c = (await get(`/api/v1/compare?ids=${w.rated},${w.unrated}`)).data, v = Object.fromEntries(c.comparability.checks.map((x) => [x.key, x]));
  check("compare: another group fails 'same peer group' and names both groups", !v.peer_group.ok && /Protocol tokens: governance/.test(v.peer_group.detail) && /Stablecoins: fiat backed/.test(v.peer_group.detail), v.peer_group);
  check("compare: an unrated asset fails the model and date checks, by name, instead of passing them", !v.model_version.ok && /No published rating for/.test(v.model_version.detail) && !v.as_of_spread.ok && /Not dated/.test(v.as_of_spread.detail), v);
  const listed = (await get("/api/v1/assets?limit=100")).data;
  const all = (await get(`/api/v1/compare?ids=${w.rated},ast_00000000000000000000000000,nonsense`)).data;
  check("compare: unknown and malformed identifiers are named as not found; one asset left makes no verdict", all.subjects.slice(1).every((s) => s.status === "not_found" && s.message) && all.comparability.comparable === false && !all.comparability.checks.length, all);
  const five = listed.map((x) => x.id).slice(0, 5), cut = (await get(`/api/v1/compare?ids=${five.join(",")}`)).data;
  check("compare: a fifth asset is left out and named", cut.subjects.length === 4 && cut.trimmed.join() === five[4] && cut.max === 4);
  check("compare: no ids, or more than twenty, is a 400", (await get("/api/v1/compare")).status === 400 && (await get("/api/v1/compare?ids=,,")).status === 400 && (await get("/api/v1/compare?ids=" + Array.from({ length: 21 }, (_, i) => "a" + i).join(","))).status === 400);
  const past = (await get(`/api/v1/compare?ids=${w.rated},${w.stale}&as_of=${new Date(LABELLED - DAY).toISOString()}`)).data;
  check("compare: a date before the rating shows no rating, never today's", past.subjects.every((s) => s.status === "ok" && s.rating.status === "not_published" && s.rating.value === null && !s.dimensions.length && s.rank != null) && !past.comparability.comparable, past);
}
{
  // Every subject the registry ever held; the retired ones answer the directory with a tombstone.
  const ids = w.db.db.prepare("SELECT DISTINCT id FROM registry_assets ORDER BY id").all().map((r) => r.id), retired = [];
  for (const id of ids) { const own = (await get(`/api/v1/assets/${id}`)).data; if (own && own.status === "tombstoned") retired.push([id, own.tombstone]); }
  const s = retired.length ? (await get(`/api/v1/compare?ids=${w.rated},${retired[0][0]}`)).data.subjects[1] : null;
  check("compare: a retired identifier says so and names its successor, with no figures", s && s.status === "tombstoned" && s.lifecycle.successor_id === (retired[0][1].successor ?? null) && !("rating" in s) && !("rank" in s), { retired, s });
}

// ── each check on its own cause ──────────────────────────────────────────────
{
  const g = { id: "native_crypto", name: "Native chain assets" };
  const s = (o = {}) => ({ status: "ok", asset_id: "a", symbol: "AAA", subject_type: "asset", peer_group: g, model_version: "m1", rating: { value: 10, as_of: "2026-12-01T00:00:00Z" }, ...o });
  const bad = (o) => comparability([s(), s({ symbol: "BBB", ...o })]).checks.filter((c) => !c.ok).map((c) => c.key).join();
  check("checks: peers under one model on one date pass", bad({}) === "" && comparability([s(), s()]).comparable);
  check("checks: another group, model, date or subject type each fails only its own check", bad({ peer_group: { id: "x", name: "X" } }) === "peer_group" && bad({ model_version: "m2" }) === "model_version" &&
    bad({ rating: { value: 10, as_of: "2026-12-03T00:00:00Z" } }) === "as_of_spread" && bad({ subject_type: "nft_collection" }) === "subject_type");
  const at = (h) => ({ rating: { value: 10, as_of: new Date(Date.parse("2026-12-01T00:00:00Z") + h * 3600000).toISOString() } });
  check("checks: the date limit is inclusive", bad(at(MAX_SPREAD_HOURS)) === "" && bad(at(MAX_SPREAD_HOURS + 0.01)) === "as_of_spread");
  check("checks: two collections, two assets without a group, or one asset alone are never comparable", !comparability([s({ subject_type: "nft_collection" }), s({ subject_type: "nft_collection" })]).comparable && !comparability([s({ peer_group: null }), s({ peer_group: null })]).comparable && !comparability([s()]).comparable);
  check("checks: an asset with no overall rating is named", /No overall rating for BBB/.test(comparability([s(), s({ symbol: "BBB", rating: { value: null, as_of: "2026-12-01T00:00:00Z" } })]).checks[2].detail));
}

// ── an outage is never a verdict ─────────────────────────────────────────────
{
  const broken = (re) => ({ prepare: (sql) => { if (re.test(sql)) throw new Error("synthetic D1 failure"); return w.db.prepare(sql); }, batch: (s) => w.db.batch(s) });
  const err = console.error; console.error = () => {};
  const ask = async (db, p) => { const r = await handleV1(new Request("https://x.test" + p), { HEALTH_DB: db }, { now: () => NOW }); return { status: r.status, cache: r.headers.get("cache-control"), body: await r.json() }; };
  const out = [];
  for (const re of [/registry_labels/, /registry_assets/, /rank_snapshot/, /risk_snapshot/]) out.push(await ask(broken(re), `/api/v1/compare?ids=${w.rated},${w.stale}`));
  out.push(await ask(undefined, `/api/v1/compare?ids=${w.rated},${w.stale}`));
  check("compare: any failed read is a 503 that is not cached and holds no subject", out.every((o) => o.status === 503 && o.cache === "no-store" && !o.body.data.subjects), out.map((o) => [o.status, o.cache]));
  const p = await ask(broken(/risk_snapshot/), `/api/v1/assets/${w.rated}/peers`);
  check("peers: with ratings unreadable the peers stay, the ratings are null and the answer is partial", p.status === 200 && p.body.status === "partial" && p.body.data.ratings_status === "unavailable" && p.body.data.peers.length === 1 && p.body.data.peers[0].rating_summary === null, p.body);
  console.error = err;
}

// ── the pages' live source ───────────────────────────────────────────────────
{
  const calls = [];
  const ctx = vm.createContext({ URLSearchParams, URL, AbortController, setTimeout, clearTimeout, console });
  ctx.window = ctx;
  ctx.fetch = async (u) => { calls.push(String(u)); return answer(w, String(u)); };
  for (const f of ["api-client.js", "research-live.js"]) vm.runInContext(fs.readFileSync(path.join(root, "assets/js", f), "utf8"), ctx);
  const S = ctx.DefiResearchLive.create({ api: ctx.DefiApi.create({ mode: "live", base: "", fetch: ctx.fetch }), toolkit: { page: () => ({}) } });
  const c = await S.compare([w.rated, w.unrated], null), raw = (await get(`/api/v1/compare?ids=${w.rated},${w.unrated}`)).data;
  check("page source: the verdict is the server's, unchanged", c.ok && !c.demo && JSON.stringify(c.comparability) === JSON.stringify(raw.comparability), c);
  check("page source: every subject has a name to show", c.subjects.every((x) => x.name));
  const p = await S.peers(w.rated, AS_OF.slice(0, 10));
  check("page source: a dated peers read covers the whole day", p.ok && p.peers.length === 1 && calls.some((u) => /peers\?as_of=2026-12-01T23%3A59%3A59/.test(u)), calls);
}
suiteResult(checked - failed, failed);
