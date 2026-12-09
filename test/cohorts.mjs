/* Cohorts and last-complete-cohort preservation (#198), plus the as-of cache
 * envelope. Pure suite: fake KV with a real TTL clock and a fake D1 row map;
 * no worker boot, no network.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  COHORT_STATE, VIEW, REASON, newCohort, addItem, completeness, finalize, abandon,
  emptyPointer, promote, selectServed, serializeCohort, deserializeCohort, cohortHash,
} from "../worker/lib/cohorts.js";
import {
  CACHE_OUTCOME, FAILURE_MARKER_MAX_TTL_S, envelopeGet, envelopePut, envelopeProblem, failureMarker,
} from "../worker/lib/asof-cache.js";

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

// Evaluator with the #146 result shape: stale after 1 h, withheld after 24 h.
function evaluator(nowIso, { staleAfter = HOUR, withholdAfter = DAY } = {}) {
  return (asOf) => {
    const age = Date.parse(nowIso) - Date.parse(asOf);
    const f = age < staleAfter ? "fresh" : age < withholdAfter ? "stale" : "expired";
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
function makeStore() {
  const d1 = new Map();
  let pointer = emptyPointer("synthetic_price");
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
const doc = fs.readFileSync(path.join(root, "docs/data-contracts/cohorts.md"), "utf8");
for (const r of Object.values(REASON)) check(`doc defines reason ${r}`, doc.includes("`" + r + "`"), r);
for (const v of Object.values(VIEW)) check(`doc defines view ${v}`, doc.includes("`" + v + "`"), v);
for (const o of Object.values(CACHE_OUTCOME)) check(`doc defines cache outcome ${o}`, doc.includes("`" + o + "`"), o);

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
