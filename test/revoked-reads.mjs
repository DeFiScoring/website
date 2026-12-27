/* A figure whose permission ended stays unreadable, however it is asked for
 * (#751, #754, #755, #195). Failure injection over one synthetic world, with a
 * fixed clock: a source licence is terminated, or runs out by date, or a model
 * is rolled back, and every public read of a stored figure is asked again
 *   - plainly;
 *   - with the validator (If-None-Match) handed out while it was permitted;
 *   - for a past date, and by snapshot id;
 *   - from a database restored to a copy made before the change;
 *   - through the whole Worker, and through Cloudflare Pages in front of it, HEAD included.
 * No answer may carry a withdrawn figure, be a 304, or be kept by a cache for
 * longer than REVOCABLE_MAX_AGE_S. Offline. `node test/revoked-reads.mjs`.
 */
import worker from "../worker/index.js";
import pages from "../functions-src/pages-router.js";
import { KV } from "./d1.mjs";
import { suiteResult } from "./lib/suite-result.mjs";
import { buildLiveWorld, NOW } from "./lib/research-live-world.mjs";
import { licenceForTest } from "./lib/test-licences.mjs";
import { handleV1, V1_ROUTES } from "../worker/handlers/v1/index.js";
import { REVOCABLE_MAX_AGE_S } from "../worker/lib/read-envelope.js";
import { licensedChain } from "../worker/lib/evidence.js";
import { fieldDecision } from "../worker/lib/licence-register.js";
import REGISTER from "../docs/data-contracts/source-licences.json" with { type: "json" };

let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

const w = await buildLiveWorld(), DAY = 86400000;
let clock = NOW, db = w.db;
const env = () => ({ HEALTH_DB: db });
// The three ways in: the v1 dispatcher, the whole Worker, and Cloudflare Pages in front of that Worker.
const whole = { fetch: (request) => worker.fetch(request, { ...env(), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: "https://defiscoring.test", RELEASE_SHA: "test" }, { waitUntil() {} }) };
const DOORS = {
  dispatcher: (request) => handleV1(request, env(), { now: () => clock }),
  Worker: whole.fetch,
  Pages: (request) => pages.fetch(request, { API: whole, ASSETS: { fetch: () => { throw new Error("a read must not be answered from the static site"); } } }),
};
let door = "dispatcher";
/** Runs `fn` with the reads going through `name`. The Worker reads the system clock, so it is set to the test's. */
async function through(name, fn) {
  const real = Date.now;
  door = name; Date.now = () => clock;
  try { return await fn(); } finally { door = "dispatcher"; Date.now = real; }
}
async function get(p, headers = {}, method = "GET") {
  const r = await DOORS[door](new Request("https://defiscoring.test" + p, { method, headers }));
  const text = r.status === 304 ? "" : await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* CSV, or a 304 */ }
  return { status: r.status, cc: r.headers.get("cache-control") || "", etag: r.headers.get("etag"), text, body };
}
const age = (cc) => (/no-store/.test(cc) ? 0 : Number(/max-age=(\d+)/.exec(cc)?.[1] ?? Infinity));

const RISK_SOURCES = ["synthetic_indexer_a", "synthetic_indexer_b", "synthetic_curated", "synthetic_market"], MARKET = "src:fixture";
const A = w.rated, OTHER = w.stale, day = (ms) => encodeURIComponent(new Date(ms).toISOString());
const rank = (await get("/api/v1/rankings/fungible")).body.meta.coverage.snapshot;
const item = `/api/v1/snapshots/${w.riskSnapshot}/items/asset/${A}`, pin = `as_of=${day(NOW - 60000)}`;

// Every read that repeats a source's own figure. `risk` figures come from RISK_SOURCES, the others from MARKET.
const FIGURES = {
  risk: {
    "evidence": `/api/v1/assets/${A}/evidence`,
    "evidence, past date": `/api/v1/assets/${A}/evidence?${pin}`,
    "evidence, by snapshot": `/api/v1/assets/${A}/evidence?snapshot=${w.riskSnapshot}`,
    "evidence, JSON file": `/api/v1/assets/${A}/evidence?snapshot=${w.riskSnapshot}&format=json`,
    "evidence, CSV file": `/api/v1/assets/${A}/evidence?snapshot=${w.riskSnapshot}&format=csv`,
    "reconstruction": `${item}/reconstruct`,
  },
  market: {
    // The evidence of an asset also carries its capitalization, price and supply (#222).
    "evidence": `/api/v1/assets/${A}/evidence`,
    "evidence, by snapshot": `/api/v1/assets/${A}/evidence?snapshot=${w.riskSnapshot}`,
    "evidence, JSON file": `/api/v1/assets/${A}/evidence?snapshot=${w.riskSnapshot}&format=json`,
    "evidence, CSV file": `/api/v1/assets/${A}/evidence?snapshot=${w.riskSnapshot}&format=csv`,
    "rankings": "/api/v1/rankings/fungible?include=all",
    "rankings, by snapshot": `/api/v1/rankings/fungible?include=all&snapshot=${encodeURIComponent(rank.snapshot_id)}`,
    "rankings, pinned past": `/api/v1/rankings/fungible?include=all&${pin}&known_at=${day(NOW - 60000)}`,
    "capitalization": `/api/v1/assets/${A}/capitalization`,
    "capitalization, by snapshot": `/api/v1/assets/${A}/capitalization?snapshot=${encodeURIComponent(rank.snapshot_id)}`,
    "capitalization history": `/api/v1/assets/${A}/capitalization/history`,
    "compare": `/api/v1/compare?ids=${A},${OTHER}`,
    "compare, past date": `/api/v1/compare?ids=${A},${OTHER}&${pin}`,
    "coverage, by snapshot": `/api/v1/coverage?snapshot=${encodeURIComponent(rank.snapshot_id)}`,
  },
};

// The figures themselves, from the tables: long enough not to be met by chance in an id or a count.
const rows = async (sql, ...b) => (await w.db.prepare(sql).bind(...b).all()).results.map((r) => String(r.v)).filter((v) => v.replace(/\D/g, "").length >= 4);
const secret = {
  risk: [...new Set([...await rows("SELECT value_text AS v FROM observations WHERE subject_id = ? AND value_text IS NOT NULL", A), ...await rows("SELECT value_text AS v FROM features WHERE subject_id = ? AND value_text IS NOT NULL", A)])],
  market: [...new Set([...await rows("SELECT cap_value AS v FROM rank_snapshot_rows WHERE cap_value IS NOT NULL"), ...await rows("SELECT amount_base AS v FROM supply_observations WHERE amount_base IS NOT NULL")])],
};
// A figure as a whole token, so 1000 is not found inside 10000 or a hash.
const has = (text, v) => new RegExp(`(?<![\\w.])${v.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w])(?!\\.\\d)`).test(text);
// The asset's supply in whole units, as evidence prints it, equals one risk figure of the fixture. It is a market figure.
const SUPPLY = "1000000";
secret.risk = secret.risk.filter((v) => v !== SUPPLY);
secret.market.push(SUPPLY);
const shown = (kind, text) => secret[kind].filter((v) => has(text, v));

async function readAll(kind, headersOf = () => ({})) {
  const out = {};
  for (const [name, p] of Object.entries(FIGURES[kind])) out[name] = await get(p, headersOf(name));
  return out;
}
/** Every read of a kind, plain and with the old validators: no figure, no 304, no long cache. */
async function blocked(when, kind, before) {
  const plain = await readAll(kind), conditional = await readAll(kind, (n) => (before[n].etag ? { "if-none-match": before[n].etag } : {}));
  for (const n of Object.keys(FIGURES[kind])) {
    const p = plain[n], c = conditional[n];
    check(`${when}: ${n} carries no withdrawn figure, asked plainly or with the validator from before`,
      p.status === 200 && c.status === 200 && shown(kind, p.text).length === 0 && c.text === p.text, { status: [p.status, c.status], shown: shown(kind, p.text).slice(0, 5) });
  }
  return plain;
}

// ── while the licences hold ─────────────────────────────────────────────────
let undo = RISK_SOURCES.map((s) => licenceForTest(s));
const restoreLicences = () => { undo.forEach((f) => f()); undo = []; };
const market = REGISTER.licences.find((l) => l.source === MARKET);
const open = { risk: await readAll("risk"), market: await readAll("market") };
for (const kind of ["risk", "market"]) {
  check(`fixture: every ${kind} read answers 200 with figures of its sources${kind === "market" ? ", or a sum of them" : ""}, so an empty result below means something`,
    Object.entries(open[kind]).every(([n, r]) => r.status === 200 && (n.startsWith("coverage") ? r.body.data.some((x) => x.metric === "cap_weighted") : shown(kind, r.text).length > 0)),
    Object.fromEntries(Object.entries(open[kind]).map(([n, r]) => [n, [r.status, shown(kind, r.text).length]])));
  check(`no ${kind} read may be cached for longer than ${REVOCABLE_MAX_AGE_S} seconds, a past date or a snapshot id included`,
    REVOCABLE_MAX_AGE_S <= 300 && Object.values(open[kind]).every((r) => age(r.cc) <= REVOCABLE_MAX_AGE_S), Object.fromEntries(Object.entries(open[kind]).map(([n, r]) => [n, r.cc])));
}
check("the same validator gives a 304 while nothing changed", (await get(FIGURES.risk.evidence, { "if-none-match": open.risk.evidence.etag })).status === 304
  && (await get(FIGURES.market["capitalization, by snapshot"], { "if-none-match": open.market["capitalization, by snapshot"].etag })).status === 304);
check("a reconstruction with every source cleared shows its inputs, and says nothing is withheld",
  open.risk.reconstruction.body.chain.features.some((f) => f.value_text != null) && !("values_withheld" in open.risk.reconstruction.body) && !!open.risk.reconstruction.etag, open.risk.reconstruction.body.chain.features[0]);

// ── terminated ──────────────────────────────────────────────────────────────
restoreLicences(); undo = RISK_SOURCES.map((s) => licenceForTest(s, { state: "terminated" }));
const ended = await blocked("licence terminated", "risk", open.risk);
{
  const r = ended.reconstruction, b = r.body, o = open.risk.reconstruction.body, f = b.chain.features, obs = f.flatMap((x) => x.observations);
  check("reconstruction: no-store without a validator, so nothing can confirm the earlier body", r.cc === "no-store" && r.etag === null, [r.cc, r.etag]);
  check("reconstruction: each value is null and says why; ids, times and hashes stay", b.values_withheld === true && f.every((x) => x.value_text === null && x.disagreement === null) && obs.every((x) => x.value_text === null && x.raw_pointer === null)
    && f.some((x) => x.withheld_under_licence && /terminated/.test(x.licence)) && obs.every((x) => x.observation_id && x.source_id && x.observed_at), f[0]);
  check("reconstruction: the recomputed rating, equal and the hashes do not depend on the licence", b.equal === o.equal && b.hash_equal === o.hash_equal && b.item_hash === o.item_hash && b.content_hash === o.content_hash
    && JSON.stringify(b.published) === JSON.stringify(o.published) && JSON.stringify(b.recomputed) === JSON.stringify(o.recomputed), [b.equal, o.equal]);
}
Object.assign(market, { state: "terminated" });
const endedMarket = await blocked("licence terminated", "market", open.market);
check("licence terminated: the coverage sum goes with its figures", endedMarket["coverage, by snapshot"].body.data.filter((x) => x.metric === "cap_weighted").every((x) => x.numerator === null && x.ratio === null), endedMarket["coverage, by snapshot"].body.data);

// ── one source of several ───────────────────────────────────────────────────
restoreLicences(); undo = RISK_SOURCES.map((s, i) => licenceForTest(s, i === 0 ? { state: "terminated" } : {}));
{
  const { chain } = (await get(FIGURES.risk.reconstruction)).body, gone = RISK_SOURCES[0];
  const stored = new Map(open.risk.reconstruction.body.chain.features.map((f) => [f.feature_id, f]));
  check("one source ends: its observations go, and every feature made with one, no other", chain.features.every((f) => {
    const uses = f.observations.some((o) => o.source_id === gone), was = stored.get(f.feature_id);
    return f.value_text === (uses ? null : was.value_text) && f.observations.every((o, i) => o.value_text === (o.source_id === gone ? null : was.observations[i].value_text));
  }) && chain.features.some((f) => f.observations.some((o) => o.source_id === gone)) && chain.features.some((f) => f.value_text != null), chain.features.map((f) => [f.feature_key, f.value_text]));
}

// ── not on the register at all, and an unreadable register ──────────────────
restoreLicences();
await blocked("no licence row", "risk", open.risk);
{
  const c = { features: [
    { feature_id: "f1", status: "conflicting", value_text: null, disagreement: { values: [{ source_id: "s1", value: "123.45" }] }, observations: [{ observation_id: "o1", source_id: "s1", status: "observed", value_text: "123.45", raw_pointer: "k" }] },
    { feature_id: "f2", status: "observed_zero", value_text: "0", disagreement: null, observations: [] },
  ] };
  const allow = { sources: { s1: { redistribution: "allowed", licence: "x" } } };
  for (const [name, reg] of [["no register", null], ["a source set to forbidden", { sources: { s1: { redistribution: "forbidden", licence: "x (expired)" } } }]]) {
    const r = licensedChain(c, reg);
    check(`${name}: a conflicting feature does not repeat its sources' values through the disagreement`, r.withheld && !JSON.stringify(r.chain).includes("123.45"), r.chain);
    check(`${name}: a value with no recorded source is withheld, and its status does not give a zero away`, r.chain.features[1].value_text === null && r.chain.features[1].status === "observed", r.chain.features[1]);
  }
  const ok = licensedChain(c, allow);
  check("a cleared source keeps its value and its disagreement", ok.chain.features[0].disagreement.values[0].value === "123.45" && ok.chain.features[0].observations[0].raw_pointer === "k");
  check("a chain with no stored evaluation passes through", licensedChain(null, null).chain === null && licensedChain(null, null).withheld === false);
}

// ── a clock that cannot be read ─────────────────────────────────────────────
for (const bad of [undefined, null, NaN, "", "2026-12-01T12:00:00.000Z"]) {
  const l = { licence_id: "l", source: "s", state: "active", effective: "2020-01-01", expires: "2021-01-01", redistribution: "api" };
  check(`a licence that has ended is not cleared when the time is ${JSON.stringify(bad) ?? "undefined"}`, fieldDecision({ licences: [l] }, "l", "api", bad).decision === "withheld");
}

// ── ended by its date alone: no deploy, no write, only the clock ─────────────
Object.assign(market, { state: "active", expires: new Date(NOW + DAY).toISOString().slice(0, 10) });
undo = RISK_SOURCES.map((s) => licenceForTest(s, { expires: new Date(NOW + DAY).toISOString().slice(0, 10) }));
const eve = { risk: await readAll("risk"), market: await readAll("market") };
check("the day before a licence ends its figures are still served", shown("risk", eve.risk.reconstruction.text).length > 0 && shown("market", eve.market.rankings.text).length > 0);
clock = NOW + 3 * DAY;
await blocked("licence ran out by date", "risk", eve.risk);
await blocked("licence ran out by date", "market", eve.market);
clock = NOW; restoreLicences(); Object.assign(market, { expires: null });

// ── a rolled-back model ─────────────────────────────────────────────────────
undo = RISK_SOURCES.map((s) => licenceForTest(s));
const copy = w.db.db.prepare("SELECT version_id, state FROM model_versions").all(); // what a backup made now holds
clock = NOW + 60000;
const value = (await get("/api/v1/ratings")).body.data.find((r) => r.subject.subject_id === A);
const RATINGS = {
  "peers": `/api/v1/assets/${OTHER}/peers`, "peers, past date": `/api/v1/assets/${OTHER}/peers?as_of=${day(NOW)}`,
  "ratings": "/api/v1/ratings", "ratings, past date": `/api/v1/ratings?as_of=${day(NOW)}`,
  "compare": `/api/v1/compare?ids=${A},${OTHER}`, "compare, past date": `/api/v1/compare?ids=${A},${OTHER}&as_of=${day(NOW)}`,
  "evidence": `/api/v1/assets/${A}/evidence`, "evidence, past date": `/api/v1/assets/${A}/evidence?as_of=${day(NOW)}`,
  "snapshot": `/api/v1/snapshots/${w.riskSnapshot}`, "snapshot item": item, "reconstruction": `${item}/reconstruct`,
};
/** Every object in a body that states A's rating, with whether the mark is on it or beside it. */
function ratingsIn(name, b) {
  const d = b?.data;
  if (name.startsWith("peers")) return [...d.peers, ...d.others].filter((r) => r.asset_id === A).map((r) => r.rating_summary);
  if (name.startsWith("ratings")) return d.filter((r) => r.subject.subject_id === A);
  if (name.startsWith("compare")) return d.subjects.filter((s) => s.asset_id === A).map((s) => s.rating);
  if (name.startsWith("evidence")) return d?.snapshot ? [{ ...d.snapshot.rating, model_withdrawn: d.snapshot.model_withdrawn }] : [];
  if (name === "snapshot") return b.items.filter((i) => i.subject.subject_id === A).map((i) => ({ value: i.overall?.severity ?? null, model_withdrawn: i.model_withdrawn }));
  if (name === "snapshot item") return [{ value: b.item.overall?.severity ?? null, model_withdrawn: b.item.model_withdrawn }];
  return [{ value: b.published.overall?.severity ?? null, model_withdrawn: b.model_withdrawn }];
}
const rated = {};
for (const [n, p] of Object.entries(RATINGS)) rated[n] = await get(p);
check("fixture: each read states the rating before the rollback, without a mark", value?.value != null && Object.entries(rated).every(([n, r]) => { const x = ratingsIn(n, r.body); return r.status === 200 && x.length === 1 && x[0].value === value.value && !x[0].model_withdrawn; }),
  Object.fromEntries(Object.entries(rated).map(([n, r]) => [n, [r.status, ratingsIn(n, r.body)]])));
const v = w.db.db;
v.exec("DROP TRIGGER model_versions_state_follows_transition");
v.prepare("UPDATE model_versions SET state = 'rolled_back' WHERE state = 'active'").run();
for (const [n, p] of Object.entries(RATINGS)) {
  const r = await get(p), c = await get(p, rated[n].etag ? { "if-none-match": rated[n].etag } : {}), again = r.etag ? await get(p, { "if-none-match": r.etag }) : r, x = ratingsIn(n, r.body);
  check(`model rolled back: ${n} states the rating marked withdrawn, or not at all, and the validator from before is refused`,
    x.every((y) => y.value === null || y.model_withdrawn === true) && c.status !== 304 && c.text === r.text, [r.status, x, c.status]);
  check(`model rolled back: ${n} ${/peers$|compare$/.test(n) ? "holds no withdrawn figure" : "is stored by no cache, and its own validator confirms nothing"}`,
    /peers$|compare$/.test(n) ? x.every((y) => y.value === null && y.status === "not_published") : r.cc === "no-store" && again.status !== 304, [r.cc, x, again.status]);
}

// ── restored to the copy from before the rollback ───────────────────────────
// Only the model state came back; the transition that ended it is newer than the
// copy, so nothing in this database says so. The licence register is part of the
// deployed Worker, not of D1: a restore cannot bring a licence back.
for (const m of copy) v.prepare("UPDATE model_versions SET state = ? WHERE version_id = ?").run(m.state, m.version_id);
restoreLicences(); undo = RISK_SOURCES.map((s) => licenceForTest(s, { state: "terminated" })); Object.assign(market, { state: "terminated" });
clock = NOW;
await blocked("database restored to a copy from before the termination", "risk", open.risk);
await blocked("database restored to a copy from before the termination", "market", open.market);
check("known limit: a restored database serves the rolled-back rating unmarked until the revocation ledger (#1509) is replayed", (await get(RATINGS.ratings)).body.data.find((r) => r.subject.subject_id === A).model_withdrawn === undefined);

// ── the same through the whole Worker, and through Pages (#754) ─────────────
/** HEAD carries no body, so its status and validator are what could still endorse the old answer. */
async function headsKept(paths, before) {
  const kept = [];
  for (const [n, p] of Object.entries(paths)) if (before[n].etag) {
    const r = await get(p, { "if-none-match": before[n].etag }, "HEAD");
    if (r.status === 304 || r.etag === before[n].etag) kept.push([n, r.status]);
  }
  return kept;
}
for (const name of ["Worker", "Pages"]) await through(name, async () => {
  restoreLicences(); undo = RISK_SOURCES.map((s) => licenceForTest(s)); Object.assign(market, { state: "active" }); clock = NOW;
  const before = { risk: await readAll("risk"), market: await readAll("market") };
  for (const kind of ["risk", "market"]) check(`${name}: every ${kind} read is the dispatcher's answer: same status, body, validator and cache rule`,
    Object.entries(before[kind]).every(([n, r]) => { const d = open[kind][n]; return r.status === 200 && r.text === d.text && r.etag === d.etag && r.cc === d.cc; }),
    Object.entries(before[kind]).filter(([n, r]) => r.text !== open[kind][n].text || r.cc !== open[kind][n].cc).map(([n, r]) => [n, r.status, r.cc, open[kind][n].cc]));
  const kept = await headsKept(FIGURES.risk, before.risk); // a reconstruction answers GET only
  check(`${name}: an unchanged, permitted read still revalidates`, (await get(FIGURES.risk.evidence, { "if-none-match": before.risk.evidence.etag })).status === 304 && kept.map(([n]) => n).join() === Object.keys(FIGURES.risk).filter((n) => n !== "reconstruction").join(), kept);
  restoreLicences(); undo = RISK_SOURCES.map((s) => licenceForTest(s, { state: "terminated" })); Object.assign(market, { state: "terminated" });
  await blocked(`${name}, licence terminated`, "risk", before.risk);
  await blocked(`${name}, licence terminated`, "market", before.market);
  for (const kind of ["risk", "market"]) { const kept = await headsKept(FIGURES[kind], before[kind]); check(`${name}, licence terminated: HEAD on a ${kind} read neither confirms the old validator nor repeats it`, kept.length === 0, kept); }

  restoreLicences(); undo = RISK_SOURCES.map((s) => licenceForTest(s)); Object.assign(market, { state: "active" }); clock = NOW + 60000;
  const rating = {};
  for (const [n, p] of Object.entries(RATINGS)) rating[n] = await get(p);
  v.prepare("UPDATE model_versions SET state = 'rolled_back' WHERE state = 'active'").run();
  const bad = [];
  for (const [n, p] of Object.entries(RATINGS)) for (const h of [{}, rating[n].etag ? { "if-none-match": rating[n].etag } : {}]) {
    const r = await get(p, h);
    // The current evidence of an asset whose model was rolled back is a 404 with that reason.
    if (r.status === 404 && r.body?.data?.error?.reason === "model_withdrawn" && r.cc === "no-store") continue;
    if (r.status !== 200 || !ratingsIn(n, r.body).every((y) => y.value === null || y.model_withdrawn === true)) bad.push([n, r.status]);
  }
  check(`${name}, model rolled back: all ${Object.keys(RATINGS).length} rating reads mark or drop the rating, with and without the old validator`, bad.length === 0, bad);
  check(`${name}, model rolled back: HEAD neither confirms the old validator nor repeats it`, (await headsKept(RATINGS, rating)).length === 0, await headsKept(RATINGS, rating));
  for (const m of copy) v.prepare("UPDATE model_versions SET state = ? WHERE version_id = ?").run(m.state, m.version_id);
  clock = NOW;
});
restoreLicences(); Object.assign(market, { state: "active" });

// ── a time after the request clock is the present ───────────────────────────
{
  const future = day(NOW + 30 * DAY);
  for (const p of [`/api/v1/ratings?as_of=${future}`, `/api/v1/assets/${A}?as_of=${future}&known_at=${future}`]) {
    const r = await get(p);
    check(`a future date is cached as a current read: ${p.split("?")[0].replace(A, "{id}")}`, r.status === 200 && r.cc === "public, max-age=60, must-revalidate", [r.status, r.cc]);
  }
}
restoreLicences(); Object.assign(market, { state: "active" });

// ── nothing left out ────────────────────────────────────────────────────────
{
  const asked = [...Object.values(FIGURES.risk), ...Object.values(FIGURES.market), ...Object.values(RATINGS)].map((p) => p.split("?")[0]);
  const re = (t) => new RegExp("^" + t.replace(/\{[^}]+\}/g, "[^/]+") + "$");
  // Routes that repeat no source's figure and no rating; dated logs of what was published (timeline, revisions, model and
  // coverage history), cached for a minute; and reads of one signed-in reader, tested with their own feature.
  const NONE = /^\/api\/v1\/(assets(\/\{[^}]+\})?|resolve|excluded|methodology.*|corrections.*|rankings\/\{[^}]+\}\/snapshots|snapshots\/latest|registry.*|status.*|portfolio.*|reports?.*|saved-views.*|account.*|entities.*|report-sections.*|models.*|coverage\/history|revisions|assets\/\{[^}]+\}\/(corrections|timeline))$/;
  const left = V1_ROUTES.filter((r) => r.method === "GET" && !asked.some((p) => re(r.path).test(p)) && !NONE.test(r.path)).map((r) => r.path);
  check("every public GET that repeats a figure or a rating is asked above; a new route must be added here or named as carrying none", left.length === 0, left);
}

suiteResult(checked - failed, failed);
process.exitCode = failed ? 1 : 0;
