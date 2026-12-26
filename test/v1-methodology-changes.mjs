/* The public methodology change log, GET /api/v1/methodology/changes (#220).
 * Over test/lib/timeline-world.mjs: one version put into use, one promoted, one rollback, and here a reissue.
 * Every entry comes from a record; nothing is made up for a type without a register.
 * Synthetic and offline. Standalone: `node test/v1-methodology-changes.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { D1 } from "./d1.mjs";
import { buildTimelineWorld, NOW, T } from "./lib/timeline-world.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { handleV1MethodologyChanges, CHANGE_TYPES } from "../worker/handlers/v1/methodology-changes.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 900)));
}
const w = await buildTimelineWorld();
await w.put(w.S.input, 8, "1.0000", "0.75", 11.5);
const reissued = await w.publish(8, { revision_of: w.snapshots[8], revision_reason: "A synthetic input was restated", revision: { revision_kind: "source_restatement", actor_role: "publisher" }, published_at: T(9, 3) });
const P = "/api/v1/methodology/changes";
const ask = async (q = "", { db = w.db, now = NOW } = {}) => { const r = await handleV1(new Request("https://x.test" + (q.startsWith("/") ? q : P + q)), { HEALTH_DB: db }, { now: () => now }); return { status: r.status, cache: r.headers.get("cache-control"), body: await r.json() }; };
const all = (await ask()).body.data.entries;

check("entries: newest first, each with a stable unique id, a date and an anchor on the changelog page", all.length === 4 && all.every((e, i) => !i || Date.parse(e.at) <= Date.parse(all[i - 1].at)) && new Set(all.map((e) => e.id)).size === 4 &&
  all.every((e) => /^\d{4}-\d\d-\d\d$/.test(e.date) && /^cl-[a-z]+-[0-9a-f]+$/.test(e.id) && e.url === "/research/changelog/#" + e.id), all);
const [re, back, promoted, first] = all;
check("model: a promoted version gives its change note, reason and expected effect", promoted.type === "model" && promoted.title === `${w.v2} replaced ${w.v1}` && /Redemption becomes required\. Why: Synthetic fixture\./.test(promoted.summary) && /not rated/.test(promoted.effect) && promoted.transition_id, promoted);
check("model: a rollback names the withdrawn and the restored version, once", back.title === `${w.v2} withdrawn` && back.summary.includes(w.v1) && all.filter((e) => e.model_versions.includes(w.v1) && e.type === "model").length === 2, all.map((e) => e.title));
check("model: a version without a change note says none was recorded", /No change note was recorded/.test(first.summary) && first.effect === null);
check("correction: a reissue names its snapshot, reason and the assets whose rating changed", re.type === "correction" && re.snapshot_id === reissued && /restated\. The original stays readable/.test(re.summary) && re.asset_ids.join() === w.ids.input && /for 1 asset\./.test(re.effect), re);
{
  // Acceptance: every version behind a published snapshot has an entry dated on or before its first snapshot.
  const rows = w.db.db.prepare("SELECT i.version_id, MIN(s.published_at) AS first FROM risk_snapshot_items i JOIN risk_snapshots s ON s.snapshot_id = i.snapshot_id GROUP BY i.version_id").all();
  check("coverage: every version that rated anything has an entry on or before its first snapshot", rows.length === 2 && rows.every((r) => all.some((e) => e.type === "model" && e.model_versions.includes(r.version_id) && Date.parse(e.at) <= Date.parse(r.first))), rows);
}
check("words: no accuracy, eligibility, compliance or suitability is claimed", !/\b(accurate|accuracy|eligible|compliant|suitable|recommend|safe)\b/i.test(JSON.stringify(all)));
check("roles: no actor role is served", !/model_owner|model_reviewer|risk_research/.test(JSON.stringify(all)));

{
  const by = Object.fromEntries(await Promise.all(CHANGE_TYPES.map(async (t) => [t, (await ask("?type=" + t)).body])));
  check("types: three model entries, one correction; types without a register are empty, and say which are recorded", by.model.data.entries.length === 3 && by.correction.data.entries.length === 1 && ["data-source", "coverage", "policy"].every((t) => by[t].status === "empty" && !by[t].data.entries.length && by[t].data.types_recorded.join() === "model,correction"), by);
  check("filters: since is inclusive; model takes a family or one version", (await ask("?since=" + back.at)).body.data.entries.length === 2 && (await ask("?model=" + w.v2)).body.data.entries.length === (all.filter((e) => e.model_versions.includes(w.v2)).length) &&
    (await ask("?model=stablecoin-risk")).body.data.entries.length === 4 && (await ask("?model=other")).body.data.entries.length === 0);
  const walked = [];
  for (let n = "?limit=1", i = 0; n && i < 9; i++) { const r = await ask(n); walked.push(...r.body.data.entries); n = r.body.links.next; }
  check("paging: one at a time gives every entry once, in order", JSON.stringify(walked) === JSON.stringify(all), walked.length);
  check("time: nothing later than now is listed", (await ask("", { now: Date.parse(T(5)) })).body.data.entries.map((e) => e.id).join() === first.id);
  const bad = ["?type=nope", "?since=soon", "?model=%27%3B--", "?limit=0", "?limit=201", "?cursor=zzz"];
  check("refusals: a bad filter, limit or cursor is a 400; a write is a 405", (await Promise.all(bad.map((q) => ask(q)))).every((r) => r.status === 400) && (await handleV1MethodologyChanges(new Request("https://x.test" + P, { method: "POST" }), {})).status === 405);
}
{
  const empty = await ask("", { db: new D1(path.join(root, "migrations")) });
  check("empty: with no record there is no entry", empty.status === 200 && empty.body.status === "empty");
  const err = console.error; console.error = () => {};
  const out = [await ask("", { db: null })];
  for (const re2 of [/model_transitions/, /model_promotions/, /model_rollbacks/, /risk_snapshots/]) out.push(await ask("", { db: { prepare: (s) => { if (re2.test(s)) throw new Error("synthetic D1 failure"); return w.db.prepare(s); } } }));
  check("outage: any unreadable record is a 503 that is not cached, never a shorter list", out.every((o) => o.status === 503 && o.cache === "no-store" && !o.body.data.entries), out.map((o) => o.status));
  console.error = err;
}
{
  const load = (over = () => null) => {
    const ctx = vm.createContext({ URLSearchParams, URL, AbortController, setTimeout, clearTimeout, console });
    ctx.window = ctx;
    const fetch = async (u) => over(String(u)) || handleV1(new Request("https://x.test" + u), { HEALTH_DB: w.db }, { now: () => NOW });
    for (const f of ["api-client.js", "research-live.js"]) vm.runInContext(fs.readFileSync(path.join(root, "assets/js", f), "utf8"), ctx);
    return ctx.DefiResearchLive.create({ api: ctx.DefiApi.create({ mode: "live", base: "", fetch }), toolkit: { page: () => ({}) } });
  };
  const S = load(), list = await S.changelog({ type: "model" });
  check("page source: the list, its total and the filter", list.ok && !list.demo && list.entries.length === 3 && list.total === 4);
  const r = await S.rating(w.ids.model, w.snapshots[7]);
  check("page source: a rating record lists the changes to its own model, not a reissue of other assets", r.ok && r.changelog_ok && r.changelog.length === 2 && r.changelog.every((e) => e.type === "model"), r.changelog);
  const mine = await S.rating(w.ids.input, reissued);
  check("page source: the reissued asset's record lists the reissue", mine.ok && mine.changelog.some((e) => e.snapshot_id === reissued), mine.changelog);
  const down = load((u) => (/methodology/.test(u) ? new Response("{}", { status: 503 }) : null)), d1 = await down.changelog({}), d2 = await down.rating(w.ids.model, w.snapshots[7]);
  check("page source: with the log down the list is unavailable, and a rating record still shows", !d1.ok && d1.reason === "unavailable" && d2.ok && d2.changelog_ok === false, [d1, d2.ok]);
}
suiteResult(checked - failed, failed);
