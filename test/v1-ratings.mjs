/* Ratings in force, GET /api/v1/ratings (#217), and the asset index that shows them.
 *  - every row equals the rating the asset's own evidence read gives, now and on past days;
 *  - an asset never rated has no row, and a held rating has its reason and no figure;
 *  - pages cover every asset once and state the snapshots they were cut from;
 *  - an unreadable or altered snapshot is a 503, never a shorter list.
 * Synthetic and offline. Standalone: `node test/v1-ratings.mjs`.
 */
import { suiteResult } from "./lib/suite-result.mjs";
import { buildTimelineWorld, T, NOW } from "./lib/timeline-world.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { handleV1Ratings } from "../worker/handlers/v1/ratings.js";

let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 900)));
}
const w = await buildTimelineWorld();
const get = async (p, db = w.db, init) => { const res = await handleV1(new Request("https://x.test" + p, init), { HEALTH_DB: db }, { now: () => NOW }); const body = await res.json(); return { status: res.status, headers: res.headers, body, data: body.data }; };
const RAT = "/api/v1/ratings", ids = Object.values(w.ids).sort();

// ── equal to the asset's own record ──────────────────────────────────────────
{
  const bad = [];
  for (const at of ["", ...[1, 3, 4, 6, 8].map((d) => T(d, 13))]) {
    const q = at ? `?as_of=${at}` : "", list = await get(RAT + q);
    for (const id of ids) {
      const s = (await get(`/api/v1/assets/${id}/evidence${q}`)).data.snapshot, r = list.data.find((x) => x.subject.subject_id === id);
      const same = s ? r && r.snapshot_id === s.snapshot_id && r.model_version === s.model_version && JSON.stringify(r.critical_condition) === JSON.stringify(s.critical_condition) &&
        (s.rating.value == null || r.horizon === s.rating.horizon) && ["status", "value", "band", "withheld_reason", "confidence", "coverage", "as_of"].every((k) => (r[k] ?? null) === (s.rating[k] ?? null)) : !r;
      if (!same) bad.push([at, id, r, s?.rating]);
    }
  }
  check("every row is the rating on the asset's own record, now and on past days", !bad.length, bad.slice(0, 2));
}
const now = await get(RAT);
check("a rated row has a figure, a band, a direction and a date", now.data.some((r) => r.status === "rated" && r.value != null && r.band && r.direction === "higher_is_more_risk" && r.quantity === "risk_severity" && r.as_of && r.model_version), now.data);
{
  const thin = now.data.find((r) => r.subject.subject_id === w.ids.thin);
  check("an asset that could not be rated has its reason and no figure or band", thin && thin.status !== "rated" && thin.value === null && thin.band === null && thin.withheld_reason, thin);
  check("no row carries dimensions, reviewer text or evidence", now.data.every((r) => !("dimensions" in r) && !("evidence" in r) && !("overrides" in r)));
  const c = now.body.meta.coverage;
  check("the counts are of the rows, and the snapshots behind them are named", c.assets === ids.length && c.rated === now.data.filter((r) => r.value != null).length && c.snapshots.join() === [...new Set(now.data.map((r) => r.snapshot_id))].sort().join(), c);
}
{
  const before = await get(`${RAT}?as_of=${T(1, 13)}`);
  check("a date before the first rating has none, and says none yet", before.status === 200 && !before.data.length && before.body.status === "none-yet");
}

// ── pages and refusals ───────────────────────────────────────────────────────
{
  const seen = [], sets = new Set();
  for (let next = `${RAT}?limit=1`; next; ) { const p = await get(next); seen.push(...p.data.map((r) => r.subject.subject_id)); sets.add(p.body.meta.coverage.snapshots.join()); next = p.body.links.next; }
  check("pages hold every asset once, in identifier order, cut from one set of snapshots", seen.join() === ids.join() && sets.size === 1, seen);
  const st = async (q, init) => (await get(RAT + q, w.db, init)).status;
  check("a bad limit, date or cursor is a 400, and a write is refused", (await st("?limit=0")) === 400 && (await st("?limit=501")) === 400 && (await st("?as_of=soon")) === 400 && (await st("?cursor=x")) === 400 && (await st("", { method: "POST" })) === 405);
  const tag = now.headers.get("etag");
  check("an unchanged list answers 304", !!tag && (await handleV1(new Request("https://x.test" + RAT, { headers: { "if-none-match": tag } }), { HEALTH_DB: w.db }, { now: () => NOW })).status === 304);
  check("other paths are not claimed", (await handleV1Ratings(new Request("https://x.test/api/v1/ratings/abc"), {})) === null);
}

// ── failure ──────────────────────────────────────────────────────────────────
{
  const quiet = console.error; console.error = () => {};
  check("no database is a 503", (await get(RAT, null)).status === 503);
  const lie = { ...w.db, batch: (b) => w.db.batch(b), prepare: (sql) => {
    const wrap = (x) => ({ bind: (...a) => wrap(x.bind(...a)), first: (...a) => x.first(...a), all: async () => { const r = await x.all(); return { ...r, results: r.results.map((i) => (i.item_json ? { ...i, item_json: i.item_json.replace(/"severity":\d+/, '"severity":1') } : i)) }; } });
    return wrap(w.db.prepare(sql));
  } };
  const r = await get(RAT, lie);
  check("a stored rating that does not match its hash is a 503, and no row is served", r.status === 503 && !Array.isArray(r.data), r.data);
  console.error = quiet;
}

suiteResult(checked - failed, failed);
