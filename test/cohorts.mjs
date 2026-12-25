/* Cohorts and last-complete-cohort preservation (#198), plus the as-of cache
 * envelope. Fake KV with a real TTL clock and a fake D1 row map for the pure
 * rules; the D1 store runs on node:sqlite over the real migrations. No worker
 * boot, no network.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  COHORT_STATE, VIEW, REASON, newCohort, addItem, completeness, finalize, abandon,
  emptyPointer, promote, selectServed, serializeCohort, deserializeCohort, cohortHash, readCachedCohort,
} from "../worker/lib/cohorts.js";
import {
  CACHE_OUTCOME, FAILURE_MARKER_MAX_TTL_S, envelopeGet, envelopePut, envelopeProblem, failureMarker,
} from "../worker/lib/asof-cache.js";
import { cohortsD1Checks } from "./lib/cohorts-d1-checks.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

/* ---------- synthetic 25-subject universe (fictional ids, #149 shape) ---------- */

const CROCK = "0123456789abcdefghjkmnpqrstvwxyz";
const SUBJECTS = Array.from({ length: 25 }, (_, i) => {
  const h = createHash("sha256").update(`cohort-fixture:${i}`).digest();
  return "ast_" + Array.from({ length: 26 }, (_, k) => CROCK[h[k] % 32]).join("");
});
const T0 = "2026-11-30T12:00:00Z";
const plus = (iso, ms) => new Date(Date.parse(iso) + ms).toISOString().replace(".000Z", "Z");
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// Evaluator with the #146 result shape (inclusive stale budget, #759): stale after 1 h, withheld after 24 h.
function evaluator(nowIso, { staleAfter = HOUR, withholdAfter = DAY } = {}) {
  return (asOf) => {
    const age = Date.parse(nowIso) - Date.parse(asOf);
    const f = age <= staleAfter ? "fresh" : age < withholdAfter ? "stale" : "expired";
    return { freshness: f, status: f === "fresh" ? null : f === "stale" ? "stale" : "unavailable", usable: f !== "expired", age_ms: age };
  };
}

function crawl(cohortId, asOf, { upTo = SUBJECTS.length, exceptions = {}, priceBump = 0 } = {}) {
  let c = newCohort({ dataset: "synthetic_price", cohort_id: cohortId, as_of: asOf, started_at: asOf });
  for (const [i, s] of SUBJECTS.slice(0, upTo).entries()) {
    const item = exceptions[s]
      ? { subject_id: s, status: exceptions[s], reason: "synthetic_exception" }
      : { subject_id: s, status: "observed", value: String(100 + i + priceBump) };
    const r = addItem(c, item);
    if (!r.ok) throw new Error(`addItem ${r.reason}`);
    c = r.cohort;
  }
  return c;
}

// Fake storage: D1 rows (canonical bytes) + pointer, and a KV copy.
function makeStore(dataset = "synthetic_price") {
  const d1 = new Map();
  let pointer = emptyPointer(dataset);
  return {
    d1,
    get pointer() { return pointer; },
    save(c) { d1.set(c.cohort_id, serializeCohort(c)); },
    get(id) { return d1.has(id) ? deserializeCohort(d1.get(id)) : null; },
    tryPromote(c, expectedVersion) {
      const current = pointer.current ? this.get(pointer.current) : null;
      const r = promote(pointer, c, { expectedVersion, current });
      if (r.ok) {
        pointer = r.pointer;
        this.save(r.promoted);
        if (r.superseded) this.save(r.superseded);
      } else if (r.cohort) this.save(r.cohort);
      return r;
    },
  };
}

const served = (store, nowIso, latest = null) =>
  selectServed({ pointer: store.pointer, getCohort: (id) => store.get(id), evaluate: evaluator(nowIso), latest });
const bytes = (v) => JSON.stringify(v);

/* ---------- no cohort yet ---------- */
{
  const store = makeStore();
  const s = served(store, T0);
  check("no completed cohort: unavailable, not an empty list with success",
    s.view === VIEW.UNAVAILABLE && s.reason === REASON.NO_COMPLETE_COHORT && s.items === null && s.status === "unavailable", s);
}

/* ---------- clean crawl, then a crawl failing after 10 of 25 ---------- */
const store = makeStore();
{
  const f = finalize(crawl("c1", T0), SUBJECTS, { completed_at: plus(T0, MIN) });
  check("clean crawl completes", f.ok && f.cohort.state === COHORT_STATE.COMPLETE && f.completeness.coverage === 1, f);
  const p = store.tryPromote(f.cohort, store.pointer.version);
  check("complete cohort is promoted by pointer switch", p.ok && store.pointer.current === "c1" && store.pointer.version === 1, p);
  const s = served(store, plus(T0, 5 * MIN));
  check("served fresh with its as_of and cohort_id", s.view === VIEW.FRESH && s.as_of === T0 && s.cohort_id === "c1" && s.status === "observed", s);
}
const before = served(store, plus(T0, 30 * MIN));
let failed;
{
  const partialCrawl = crawl("c2", plus(T0, HOUR), { upTo: 10, priceBump: 50 });
  const f = finalize(partialCrawl, SUBJECTS, { completed_at: plus(T0, HOUR + MIN) });
  failed = f.cohort;
  store.save(failed);
  check("crawl failing after 10 of 25 is not complete", !f.ok && f.reason === REASON.MISSING_SUBJECTS && f.completeness.missing.length === 15, f.reason);
  check("its cohort is abandoned, not promotable", failed.state === COHORT_STATE.ABANDONED && !store.tryPromote(failed, store.pointer.version).ok);
  check("the pointer did not move", store.pointer.current === "c1" && store.pointer.version === 1, store.pointer);
  const after = served(store, plus(T0, 30 * MIN), failed);
  const { refresh, ...afterBody } = after;
  const { refresh: _r, ...beforeBody } = before;
  check("after the failure the served cohort is byte-identical, same as_of", bytes(afterBody) === bytes(beforeBody) && after.as_of === T0, { after: after.as_of });
  check("the answer says why it is not fresher", refresh && refresh.cohort_id === "c2" && refresh.state === "abandoned" && refresh.reason === REASON.MISSING_SUBJECTS, refresh);
}

/* ---------- past budget: same cohort, stale; never replaced ---------- */
{
  const s1 = served(store, plus(T0, 2 * HOUR), failed);
  check("past the stale budget: same cohort, labelled stale, still usable",
    s1.view === VIEW.STALE && s1.reason === REASON.PAST_STALE_BUDGET && s1.usable && s1.status === "stale" && s1.cohort_id === "c1", s1);
  check("stale view carries identical items", bytes(s1.items) === bytes(before.items));
  const s2 = served(store, plus(T0, 3 * DAY), failed);
  check("past the withhold budget: same cohort shown, not usable, reason stated",
    s2.view === VIEW.STALE && s2.reason === REASON.PAST_WITHHOLD_BUDGET && !s2.usable && s2.status === "unavailable" && s2.cohort_id === "c1", s2);
  check("never replaced by an empty or partial cohort", bytes(s2.items) === bytes(before.items) && Object.keys(s2.items).length === 25);
  const unk = selectServed({ pointer: store.pointer, getCohort: (id) => store.get(id), evaluate: () => ({ freshness: "unknown-age", usable: false, age_ms: null }) });
  check("an unknown age is stale and unusable, never fresh", unk.view === VIEW.STALE && unk.reason === REASON.UNKNOWN_AGE && !unk.usable, unk);
}

/* ---------- one subject with an exception status ---------- */
{
  const c = crawl("c3", plus(T0, 2 * HOUR), { exceptions: { [SUBJECTS[3]]: "unavailable" } });
  const comp = completeness(c, SUBJECTS);
  const f = finalize(c, SUBJECTS);
  check("a subject with an explicit exception status still completes the cohort",
    f.ok && comp.exceptions.length === 1 && comp.missing.length === 0 && comp.coverage === 24 / 25, comp);
  const p = store.tryPromote(f.cohort, store.pointer.version);
  check("it is promoted; c1 is superseded, retained", p.ok && store.pointer.current === "c3" && store.get("c1").state === COHORT_STATE.SUPERSEDED, store.pointer);
  check("the exception item keeps its reason and no value", store.get("c3").items[SUBJECTS[3]].value === null && store.get("c3").items[SUBJECTS[3]].reason === "synthetic_exception");
}

/* ---------- two crawls racing to promote ---------- */
{
  const v = store.pointer.version;
  const a = finalize(crawl("race-a", plus(T0, 3 * HOUR)), SUBJECTS).cohort;
  const b = finalize(crawl("race-b", plus(T0, 3 * HOUR), { priceBump: 1 }), SUBJECTS).cohort;
  const ra = store.tryPromote(a, v);
  const rb = store.tryPromote(b, v);
  check("of two racing promotions exactly one wins", ra.ok !== rb.ok && store.pointer.current === "race-a", { ra: ra.ok, rb: rb.ok });
  check("the loser is recorded superseded with pointer_moved", store.get("race-b").state === COHORT_STATE.SUPERSEDED && store.get("race-b").reason === REASON.POINTER_MOVED, store.get("race-b").state);
  const older = finalize(crawl("late", plus(T0, 2 * HOUR + MIN)), SUBJECTS).cohort;
  const ro = store.tryPromote(older, store.pointer.version);
  check("a complete cohort older than the current one never replaces it", !ro.ok && ro.reason === REASON.OLDER_THAN_CURRENT && store.pointer.current === "race-a", ro.reason);
}

/* ---------- KV emptied after promotion: rebuild from D1, identical bytes ---------- */
{
  const kv = new Map();
  const promoted = store.get(store.pointer.current);
  kv.set("cohort:synthetic_price:current", serializeCohort(promoted));
  const h1 = await cohortHash(deserializeCohort(kv.get("cohort:synthetic_price:current")));
  kv.clear();
  const rebuilt = store.get(store.pointer.current);
  kv.set("cohort:synthetic_price:current", serializeCohort(rebuilt));
  const h2 = await cohortHash(deserializeCohort(kv.get("cohort:synthetic_price:current")));
  check("with KV emptied, the promoted cohort is rebuilt from D1 with identical bytes", h1 === h2 && serializeCohort(rebuilt) === serializeCohort(promoted), [h1, h2]);
}

/* ---------- a superseded or withdrawn cohort cached earlier is refused on read ---------- */
{
  const st = makeStore();
  const c1 = finalize(crawl("sup-1", T0), SUBJECTS, { completed_at: plus(T0, MIN) }).cohort;
  st.tryPromote(c1, st.pointer.version);
  const kvKey = "cohort:synthetic_price:current";
  const kv = new Map([[kvKey, serializeCohort(st.get("sup-1"))]]);
  const c3 = finalize(crawl("sup-3", plus(T0, HOUR), { priceBump: 5 }), SUBJECTS, { completed_at: plus(T0, HOUR + MIN) }).cohort;
  st.tryPromote(c3, st.pointer.version);
  // The KV copy still holds sup-1 under the fixed key; the pointer says sup-3.
  const r = readCachedCohort({ pointer: st.pointer, cachedText: kv.get(kvKey), getCohort: (id) => st.get(id) });
  check("a cached copy of a superseded cohort is refused; the current cohort is read from the store",
    r.refused === REASON.CACHED_NOT_CURRENT && r.source === "store" && r.cohort.cohort_id === "sup-3", { refused: r.refused, source: r.source });
  // A late cache warmer writes sup-1 again, with its own state flipped back to promoted: still refused.
  const forged = serializeCohort({ ...st.get("sup-1"), state: COHORT_STATE.PROMOTED });
  const r2 = readCachedCohort({ pointer: st.pointer, cachedText: forged, getCohort: (id) => st.get(id) });
  check("a cache warmer re-writing the old cohort cannot make it current", r2.refused === REASON.CACHED_NOT_CURRENT && r2.cohort.cohort_id === "sup-3", r2.refused);
  const ok = readCachedCohort({ pointer: st.pointer, cachedText: serializeCohort(st.get("sup-3")), getCohort: () => { throw new Error("store must not be read"); } });
  check("the current promoted cohort is served from the cache without a store read", ok.source === "cache" && ok.refused === null && ok.cohort.cohort_id === "sup-3", ok.source);
  const notPromoted = readCachedCohort({ pointer: st.pointer, cachedText: serializeCohort({ ...st.get("sup-3"), state: COHORT_STATE.COMPLETE }), getCohort: (id) => st.get(id) });
  check("a cached copy of the right id that is not promoted is refused", notPromoted.refused === REASON.CACHED_NOT_PROMOTED && notPromoted.source === "store", notPromoted.refused);
  const junk = readCachedCohort({ pointer: st.pointer, cachedText: "[]x", getCohort: (id) => st.get(id) });
  check("unreadable cache bytes are refused and the store answers", junk.refused === REASON.CACHED_UNREADABLE && junk.source === "store", junk.refused);
  const withdrawn = (id) => id === "sup-3";
  const w = readCachedCohort({ pointer: st.pointer, cachedText: serializeCohort(st.get("sup-3")), getCohort: (id) => st.get(id), withdrawn });
  check("a withdrawn current cohort is not served from the cache or the store", w.cohort === null && w.refused === REASON.WITHDRAWN, w);
  const sw = selectServed({ pointer: st.pointer, getCohort: (id) => st.get(id), evaluate: evaluator(plus(T0, HOUR + 2 * MIN)), withdrawn });
  check("selectServed answers a withdrawn publication with explicit unavailability, no items",
    sw.view === VIEW.UNAVAILABLE && sw.reason === REASON.WITHDRAWN && sw.items === null && sw.usable === false, sw);
  // Envelope cache: an envelope for another publication is not returned.
  const clock = { now: Date.parse(T0) };
  const ekv = fakeKv(clock);
  const env1 = { value: { usd: "1.0001" }, as_of: T0, ingested_at: T0, status: "observed", source: "synthetic_feed", cohort_id: "sup-1" };
  await envelopePut(ekv, "e", env1, { now: T0, softTtlMs: 60_000, hardTtlS: 600 });
  const nc = await envelopeGet(ekv, "e", { now: T0, expect: { cohort_id: "sup-3" } });
  check("envelopeGet with an expected publication refuses a stored superseded envelope (not_current, no value)",
    nc.outcome === CACHE_OUTCOME.NOT_CURRENT && nc.envelope === undefined && nc.stored.cohort_id === "sup-1", nc);
  check("envelopeGet with the matching publication is a hit", (await envelopeGet(ekv, "e", { now: T0, expect: { cohort_id: "sup-1" } })).outcome === CACHE_OUTCOME.HIT, null);
}

/* ---------- partial allowed only by explicit policy ---------- */
{
  const ps = makeStore();
  const c = crawl("p1", T0, { upTo: 20 });
  check("without policy a 20/25 crawl is abandoned", !finalize(c, SUBJECTS).ok);
  const f = finalize(c, SUBJECTS, { policy: { allowPartial: true, minCoverage: 0.75 } });
  ps.tryPromote(f.cohort, 0);
  const s = served(ps, plus(T0, MIN));
  check("with allowPartial the cohort is served as partial with coverage shown", s.view === VIEW.PARTIAL && s.reason === REASON.PARTIAL_BY_POLICY && s.coverage === 0.8 && s.status === "partial", s);
  check("minCoverage still applies under allowPartial", finalize(crawl("p2", T0, { upTo: 10 }), SUBJECTS, { policy: { allowPartial: true, minCoverage: 0.75 } }).reason === REASON.BELOW_MIN_COVERAGE);
  const sl = served(ps, plus(T0, 2 * HOUR));
  check("a partial cohort past budget is labelled stale", sl.view === VIEW.STALE, sl.view);
}

/* ---------- item rules ---------- */
{
  let c = newCohort({ dataset: "d", cohort_id: "x", as_of: T0, started_at: T0 });
  c = addItem(c, { subject_id: "s1", status: "observed", value: "1" }).cohort;
  check("replaying an identical item is a no-op", addItem(c, { subject_id: "s1", status: "observed", value: "1" }).replayed === true);
  check("a different item for the same subject is refused", addItem(c, { subject_id: "s1", status: "observed", value: "2" }).reason === REASON.DUPLICATE_SUBJECT);
  check("an unavailable item with a value is refused (no zero-fill)", addItem(c, { subject_id: "s2", status: "unavailable", value: 0, reason: "x" }).reason === REASON.VALUE_WITHOUT_OBSERVATION);
  check("an unknown status is refused", addItem(c, { subject_id: "s3", status: "ok" }).reason === REASON.BAD_STATUS);
  check("a crawl can be abandoned explicitly", abandon(newCohort({ dataset: "d", cohort_id: "y", as_of: T0, started_at: T0 })).cohort.reason === REASON.CRAWL_FAILED);
  check("a cohort for another dataset cannot be promoted", promote(emptyPointer("other"), finalize(c, ["s1"]).cohort, { expectedVersion: 0 }).reason === REASON.DATASET_MISMATCH);
  check("cohort objects are frozen", Object.isFrozen(c) && Object.isFrozen(c.items));
}

/* ---------- as-of cache envelope ---------- */

function fakeKv(clock) {
  const m = new Map();
  return {
    m,
    async get(k) { const e = m.get(k); if (!e) return null; if (clock.now >= e.exp) { m.delete(k); return null; } return e.v; },
    async put(k, v, { expirationTtl }) { m.set(k, { v, exp: clock.now + expirationTtl * 1000 }); },
  };
}
{
  const clock = { now: Date.parse(T0) };
  const iso = () => new Date(clock.now).toISOString();
  const kv = fakeKv(clock);
  const good = { value: { usd: "1.0001" }, as_of: T0, ingested_at: T0, status: "observed", source: "synthetic_feed" };
  check("put: a good envelope is stored", (await envelopePut(kv, "k", good, { now: iso(), softTtlMs: 60_000, hardTtlS: 600 })).ok);
  check("get: hit within soft expiry", (await envelopeGet(kv, "k", { now: iso() })).outcome === CACHE_OUTCOME.HIT);
  clock.now += 120_000;
  const se = await envelopeGet(kv, "k", { now: iso() });
  check("get: soft_expired after the freshness window, envelope still returned with its as_of", se.outcome === CACHE_OUTCOME.SOFT_EXPIRED && se.envelope.as_of === T0, se);
  clock.now += 600_000;
  check("get: miss once the real KV TTL elapses", (await envelopeGet(kv, "k", { now: iso() })).outcome === CACHE_OUTCOME.MISS);
  const broken = { get: async () => { throw new Error("kv down"); }, put: async () => { throw new Error("kv down"); } };
  const er = await envelopeGet(broken, "k", { now: iso() });
  check("get: a KV error is its own outcome, not a miss", er.outcome === CACHE_OUTCOME.ERROR && er.error.includes("kv down"), er);
  check("miss, soft_expired and error are three distinct outcomes", new Set([CACHE_OUTCOME.MISS, CACHE_OUTCOME.SOFT_EXPIRED, CACHE_OUTCOME.ERROR]).size === 3);
  kv.m.set("junk", { v: "[]", exp: Infinity });
  check("get: bare legacy bytes ([]) are an error, never data", (await envelopeGet(kv, "junk", { now: iso() })).outcome === CACHE_OUTCOME.ERROR);
  check("put: a KV write error is reported, not thrown", (await envelopePut(broken, "k", good, { now: iso(), softTtlMs: 60_000 })).reason === "kv_error");

  // Provider failure on a previously cached key.
  await envelopePut(kv, "p", good, { now: iso(), softTtlMs: 60_000, hardTtlS: 3600 });
  for (const [label, value] of [["[]", []], ["{}", {}], ["0", 0]]) {
    const r = await envelopePut(kv, "p", { ...good, value, ingested_at: iso() }, { now: iso(), softTtlMs: 60_000 });
    check(`a provider failure is never stored as ${label}`, !r.ok && r.reason === "empty_value_not_observed_zero", r);
  }
  check("the previously cached value survives those refused writes", (await envelopeGet(kv, "p", { now: iso() })).envelope.value.usd === "1.0001");
  const marker = failureMarker({ reason: "http_503", source: "synthetic_feed", now: iso() });
  const mr = await envelopePut(kv, "fail", marker, { now: iso(), softTtlMs: 3_600_000, hardTtlS: 86_400 });
  check("an explicit unavailable marker is storable", mr.ok, mr);
  check("the failure marker's lifetime is clamped", kv.m.get("fail").exp - clock.now <= FAILURE_MARKER_MAX_TTL_S * 1000, kv.m.get("fail").exp - clock.now);
  check("a verified empty answer is storable only as observed_zero",
    envelopeProblem({ ...good, value: [], status: "observed_zero" }) === null && envelopeProblem({ ...good, value: [] }) === "empty_value_not_observed_zero");
  check("a failure carrying a value is refused", envelopeProblem({ ...marker, value: 0 }) === "failure_with_value");
  check("demo data is never cached", envelopeProblem({ ...good, status: "demo" }) === "demo_not_cacheable");
}

/* ---------- #146 compatibility and documentation ---------- */

const fr = path.join(root, "worker/lib/freshness.js");
if (fs.existsSync(fr)) {
  const { freshness, DATASETS } = await import(pathToFileURL(fr).href);
  const ds = Object.keys(DATASETS)[0];
  const s = selectServed({ pointer: store.pointer, getCohort: (id) => store.get(id), evaluate: (asOf) => freshness(ds, asOf, Date.parse(plus(T0, 10 * DAY))) });
  check("works with the real #146 freshness() result shape", [VIEW.STALE, VIEW.FRESH].includes(s.view) && typeof s.usable === "boolean", s.view);
} else {
  console.log("SKIP  #146 compatibility: worker/lib/freshness.js not on this branch yet (PR #283)");
}
/* ---------- #332 recorded/synthetic datasets through the replay harness ---------- */
// The crawl below reads balances through createReplay(): no network, the
// dataset's own faults (timeout, 429) become explicit exceptions, never values.
{
  const { loadDataset, createReplay } = await import("./lib/replay.mjs");
  const tsIso = (s) => new Date(s * 1000).toISOString().replace(".000Z", "Z");
  async function replayCrawl(id, { cohortId = id, upTo = Infinity, asOf } = {}) {
    const ds = loadDataset(id);
    const rp = createReplay(ds);
    const reqs = ds.entries.map((e) => e.request).filter((r) => r.includes("action=balance&"));
    const subjects = reqs.map((r) => r.match(/address=(0x[0-9a-f]{40})/)[1]);
    let c = newCohort({ dataset: "replay_balance", cohort_id: cohortId, as_of: asOf, started_at: asOf });
    for (const [i, r] of reqs.entries()) {
      if (i >= upTo) break;
      let item;
      try {
        const res = await rp.fetch("https://" + r.slice(4));
        const body = await res.json().catch(() => null);
        if (res.status !== 200 || !body || body.status !== "1") item = { status: "unavailable", reason: `http_${res.status}` };
        else if (body.result === "0") item = { status: "observed_zero" };
        else item = { status: "observed", value: String(body.result) };
      } catch (e) {
        item = { status: "unavailable", reason: /timeout/i.test(String(e && e.message)) ? "timeout" : "fetch_failed" };
      }
      const a = addItem(c, { subject_id: subjects[i], ...item });
      if (!a.ok) throw new Error(`addItem ${a.reason}`);
      c = a.cohort;
    }
    const problems = rp.problems();
    rp.close();
    return { cohort: c, subjects, manifest: ds.manifest, problems };
  }
  const AS0 = "2026-12-01T00:00:00Z";
  const done = (c, subj, policy) => finalize(c, subj, { completed_at: plus(c.as_of, MIN), policy });

  // Clean 25: completes, promotes, and two independent replays hash identically.
  const store = makeStore("replay_balance");
  const a = await replayCrawl("clean-cohort-25", { cohortId: "rp-clean-1", asOf: AS0 });
  const b = await replayCrawl("clean-cohort-25", { cohortId: "rp-clean-1", asOf: AS0 });
  const fa = done(a.cohort, a.subjects), fb = done(b.cohort, b.subjects);
  check("replay clean-cohort-25: 25 subjects, complete, coverage 1", fa.ok && a.subjects.length === 25 && fa.cohort.coverage === 1, fa.reason);
  check("replay clean-cohort-25: cohortHash reproducible across independent replays",
    (await cohortHash(fa.cohort)) === (await cohortHash(fb.cohort)), null);
  check("replay clean-cohort-25: every request matched, none unmatched", a.problems.length === 0, a.problems);
  store.save(fa.cohort);
  check("replay clean-cohort-25: promotes", store.tryPromote(fa.cohort, store.pointer.version).ok, null);
  const goodBytes = store.d1.get("rp-clean-1");
  const goodItems = JSON.stringify(served(store, plus(AS0, 2 * MIN)).items);
  const servedOk = () => {
    const s = served(store, plus(AS0, 2 * MIN));
    return s.cohort_id === "rp-clean-1" && store.d1.get("rp-clean-1") === goodBytes && JSON.stringify(s.items) === goodItems;
  };

  // Total outage (every read times out): abandoned under the DEFAULT policy.
  const t = await replayCrawl("provider-timeout", { cohortId: "rp-timeout", asOf: plus(AS0, HOUR) });
  const ft = done(t.cohort, t.subjects);
  check("replay provider-timeout: all items unavailable/timeout, no value", Object.values(t.cohort.items).every((it) => it.status === "unavailable" && it.reason === "timeout" && it.value == null), t.cohort.items);
  check("replay provider-timeout: abandoned as no_observations (default policy)", !ft.ok && ft.reason === REASON.NO_OBSERVATIONS, ft.reason);
  check("replay provider-timeout: promote refused", !store.tryPromote(ft.cohort, store.pointer.version).ok, null);
  check("replay provider-timeout: served cohort byte-identical to last complete", servedOk(), null);

  // Partial (5 of 10 rate-limited): default policy completes with explicit
  // exceptions and no fabricated values; a coverage floor abandons it.
  const p = await replayCrawl("partial", { cohortId: "rp-partial", asOf: plus(AS0, 2 * HOUR) });
  const fp = done(p.cohort, p.subjects);
  const unavailable = Object.entries(p.cohort.items).filter(([, it]) => it.status === "unavailable").map(([s]) => s).sort();
  check("replay partial: unavailable set equals manifest expect.unavailable", JSON.stringify(unavailable) === JSON.stringify([...p.manifest.expect.unavailable].sort()), unavailable);
  check("replay partial: unavailable items carry no value", unavailable.every((s) => p.cohort.items[s].value == null), null);
  check("replay partial: default policy completes with coverage 0.5 and 5 exceptions", fp.ok && fp.cohort.coverage === 0.5 && fp.completeness.exceptions.length === 5, fp.reason);
  const fp9 = done(p.cohort, p.subjects, { minCoverage: 0.9 });
  check("replay partial: minCoverage 0.9 → below_min_coverage", !fp9.ok && fp9.reason === REASON.BELOW_MIN_COVERAGE, fp9.reason);
  check("replay partial: promote of abandoned refused, served unchanged", !store.tryPromote(fp9.cohort, store.pointer.version).ok && servedOk(), null);

  // Interrupted crawl: stopped after 10 of 25 → missing_subjects, nothing promoted.
  const i = await replayCrawl("clean-cohort-25", { cohortId: "rp-interrupted", upTo: 10, asOf: plus(AS0, 3 * HOUR) });
  const fi = done(i.cohort, i.subjects);
  check("replay interrupted crawl: missing_subjects (15 missing)", !fi.ok && fi.reason === REASON.MISSING_SUBJECTS && fi.completeness.missing.length === 15, fi.reason);
  check("replay interrupted crawl: promote refused, served byte-identical", !store.tryPromote(fi.cohort, store.pointer.version).ok && servedOk(), null);

  // Verified empty: observed_zero is an observation; the cohort completes.
  const z = await replayCrawl("verified-empty", { cohortId: "rp-empty", asOf: plus(AS0, 4 * HOUR) });
  const fz = done(z.cohort, z.subjects);
  check("replay verified-empty: observed_zero completes with coverage 1", fz.ok && fz.cohort.coverage === 1 && Object.values(z.cohort.items).every((it) => it.status === "observed_zero"), fz.reason);

  // Stale: as_of = the dataset's tip time, evaluated at the manifest clock (6 h later).
  const sd = loadDataset("stale");
  const tip = sd.entries.find((e) => e.request.includes("eth_getBlockByNumber")).responses[0].json.result.timestamp;
  const tipIso = tsIso(parseInt(tip, 16));
  const s = await replayCrawl("stale", { cohortId: "rp-stale", asOf: tipIso });
  const fs2 = done(s.cohort, s.subjects);
  const st = makeStore("replay_balance");
  st.tryPromote(fs2.cohort, st.pointer.version);
  const sv = served(st, tsIso(sd.manifest.expect.clock));
  check("replay stale: tip age equals manifest tip_age_seconds", Date.parse(tsIso(sd.manifest.expect.clock)) - Date.parse(tipIso) === sd.manifest.expect.tip_age_seconds * 1000, tipIso);
  check("replay stale: served as stale view, still usable", fs2.ok && sv.view === VIEW.STALE && sv.usable === true, sv.view);
}

const doc = fs.readFileSync(path.join(root, "docs/data-contracts/cohorts.md"), "utf8");
for (const r of Object.values(REASON)) check(`doc defines reason ${r}`, doc.includes("`" + r + "`"), r);
for (const v of Object.values(VIEW)) check(`doc defines view ${v}`, doc.includes("`" + v + "`"), v);
for (const o of Object.values(CACHE_OUTCOME)) check(`doc defines cache outcome ${o}`, doc.includes("`" + o + "`"), o);

// D1 storage (migration 0061, compare-and-swap, KV rebuild): test/lib/cohorts-d1-checks.mjs.
await cohortsD1Checks(check);

// ── the protocol catalog: a failed upstream read is not kept as a normal hour-long entry ──
{
  const { handleProtocols } = await import("../worker/handlers/protocols.js");
  const { KV } = await import("./d1.mjs");
  const realFetch = globalThis.fetch, realNow = Date.now;
  let clock = Date.UTC(2026, 11, 23), down = () => false, calls = 0;
  Date.now = () => clock;
  const env = { DEFI_CACHE: new KV({ now: () => clock }) };
  globalThis.fetch = async (u) => (calls++, down(String(u)) ? new Response("down", { status: 503 }) : Response.json(String(u).endsWith("/protocols") ? [] : 5));
  const read = async (q = "") => { const r = await handleProtocols(new Request("https://defiscoring.com/api/protocols" + q), env); return { cc: r.headers.get("cache-control"), b: await r.json() }; };
  try {
    down = () => true;
    const all = await read(), one = await read("?slug=aave-v3");
    check("catalog outage: every protocol is named as failed, with null figures and never 0 or {}", all.b.enrichment_failed?.length === all.b.count && all.b.protocols.every((p) => p.defillama === null), all.b.enrichment_failed);
    check("catalog outage: the answer may be kept for one minute only, here and for one protocol", all.cc === "public, max-age=60" && one.cc === "public, max-age=60" && one.b.protocol.defillama === null, [all.cc, one.cc, one.b]);
    down = () => false;
    const held = await read();
    clock += 61_000;
    const back = await read(), oneBack = await read("?slug=aave-v3");
    check("catalog recovery: the failure is reused inside the minute, then read again", held.b.cached === true && held.b.enrichment_failed && back.b.fetched_at === all.b.fetched_at && !("enrichment_failed" in back.b)
      && back.b.protocols.every((p) => p.defillama.tvlUsd === 5) && oneBack.b.protocol.defillama.tvlUsd === 5, back.b.enrichment_failed);
    calls = 0; clock += 3_000_000;
    check("catalog: a complete read is still cached for the hour", (await read()).b.cached === true && calls === 0 && back.cc === "public, max-age=600");
    clock += 600_000;
    const first = back.b.protocols[0].slug;
    down = (u) => u.endsWith("/" + first);
    const part = await read();
    check("catalog: one failed protocol is named; the others keep their figures", JSON.stringify(part.b.enrichment_failed) === JSON.stringify([first]) && part.b.protocols.filter((p) => p.defillama).length === part.b.count - 1, part.b.enrichment_failed);
    // A protocol that never answers costs one read a minute, not the whole catalog again.
    calls = 0;
    for (let i = 0; i < 10; i++) { clock += 60_000; await read(); }
    check("catalog: only the failed protocol is read again, once a minute", calls === 10, calls);
    clock += 3_000_000; calls = 0;
    const next = await read();
    check("catalog: the re-reads do not extend the hour of the other figures", next.b.cached === false && calls === next.b.count + 1, { calls, cached: next.b.cached });

    // Upstream at its real size: a long list, and a history per protocol that must never be read.
    const seen = [];
    let listDown = true;
    const row = (slug, i) => ({ slug, tvl: i, audits: "2", audit_links: ["https://audit.invalid/" + slug], url: "https://" + slug + ".invalid", chainTvls: { Ethereum: i }, description: "x".repeat(400) });
    globalThis.fetch = async (u) => {
      u = String(u); seen.push(u);
      if (u.endsWith("/protocols")) return listDown ? new Response("down", { status: 503 }) : Response.json([...Array.from({ length: 8000 }, (_, i) => row("other-" + i, i)), row("aave-v3", 7), { ...row("lido", 8), audits: undefined }]);
      if (u.includes("/tvl/")) return Response.json(u.endsWith("/gmx-v2") ? "Protocol is not in our database" : 1234.5);
      return Response.json({ tvl: [{ date: 1, totalLiquidityUSD: 5 }], chainTvls: { Ethereum: { tvl: [] } } });
    };
    env.DEFI_CACHE = new KV({ now: () => clock });
    const by = (r, slug) => r.b.protocols.find((p) => p.slug === slug).defillama;
    const noList = await read();
    check("catalog without the upstream list: TVL is served, audits are unknown (null, not 0), and the answer is kept one minute", by(noList, "aave-v3").tvlUsd === 1234.5 && by(noList, "aave-v3").audits === null
      && by(noList, "aave-v3").metadata === "unavailable" && !("enrichment_failed" in noList.b) && noList.cc === "public, max-age=60", [by(noList, "aave-v3"), noList.cc]);
    listDown = false; clock += 61_000; seen.length = 0;
    const full = await read();
    check("catalog: once the list answers, only the list is read again", seen.length === 1 && seen[0].endsWith("/protocols") && by(full, "aave-v3").audits === 2 && by(full, "aave-v3").tvlUsd === 1234.5 && full.cc === "public, max-age=600", seen);
    check("catalog: an absent audit count, an unlisted protocol and a TVL that is not a number stay unknown", by(full, "lido").audits === null && by(full, "lido").metadata === "read" && by(full, "makerdao").metadata === "not_listed"
      && by(full, "makerdao").audits === null && by(full, "gmx-v2").tvlUsd === null && by(full, "gmx-v2").missing.join() === "tvl", [by(full, "lido"), by(full, "gmx-v2")]);
    clock += 4_000_000; seen.length = 0;
    const cold = await read(), single = await read("?slug=aave-v3");
    check("catalog: a cold read is one list and one number per protocol, and never the per-protocol history", cold.b.cached === false && seen.filter((u) => u.endsWith("/protocols")).length === 1
      && seen.filter((u) => u.includes("/tvl/")).length === cold.b.count + 1 && !seen.some((u) => u.includes("/protocol/")), seen);
    check("catalog: the answer and every cache entry stay small", JSON.stringify(cold.b).length < 50_000 && JSON.stringify(single.b).length < 5_000 && single.b.protocol.defillama.chainTvls.Ethereum === 7, JSON.stringify(cold.b).length);
  } finally { globalThis.fetch = realFetch; Date.now = realNow; }
}

/* ---------- the plain cache: hit, miss, expired and error are told apart (#198) ---------- */
{
  const { cacheRead, cacheGet, cacheSet } = await import("../worker/lib/cache.js");
  const kv = (get) => ({ DEFI_CACHE: { get } }), warn = console.warn, realNow = Date.now, lines = [];
  console.warn = (...a) => lines.push(a.join(" "));
  try {
    const envs = { hit: kv(async () => '{"a":1}'), zero: kv(async () => "0"), miss: kv(async () => null), down: kv(async () => { throw new Error("KV down"); }), bad: kv(async () => "{") };
    const got = {}; for (const [k, e] of Object.entries(envs)) got[k] = await cacheRead(e, "px:0xabc");
    check("cache: a hit, a miss, a failed read and a damaged entry are four outcomes",
      got.hit.state === "hit" && got.hit.value.a === 1 && got.miss.state === "miss" && got.down.state === "error" && got.down.reason === "read_failed" && got.bad.state === "error" && got.bad.reason === "malformed", got);
    check("cache: a stored 0 is a value, not a miss", got.zero.state === "hit" && got.zero.value === 0 && await cacheGet(envs.zero, "k") === 0, got.zero);
    lines.length = 0;
    const values = [await cacheGet(envs.miss, "px:0xabc"), await cacheGet(envs.down, "px:0xabc")];
    check("cache: cacheGet gives null for both, but only the failure is logged, without the full key", values.every((v) => v === null) && lines.length === 1 && lines[0].includes("read_failed") && !lines[0].includes("0xabc"), lines);
    let now = realNow(); Date.now = () => now;
    await cacheSet({}, "soft:k", { v: 1 }, 60);
    const fresh = await cacheRead({}, "soft:k"); now += 61e3;
    const late = await cacheRead({}, "soft:k"), after = await cacheRead({}, "soft:k");
    check("cache: an entry past its lifetime reads as expired once, then as a miss", fresh.state === "hit" && late.state === "expired" && after.state === "miss", [fresh, late, after]);
  } finally { console.warn = warn; Date.now = realNow; }
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
