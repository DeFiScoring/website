/* The dated history of one asset, GET /api/v1/assets/{id}/timeline (#218).
 *
 * Over test/lib/timeline-world.mjs: a rating moved by its inputs, one moved only by the model
 * version, a day left out of the snapshots, a rollback, a reissue and review measures.
 *  - a model-driven change is told apart from an input-driven one, by the stored attribution;
 *  - a day without the asset is a gap, never a flat line;
 *  - no score, reviewer text or role appears anywhere in the answer;
 *  - an unreadable or altered record is a 503, never a shorter history.
 * Synthetic and offline. Standalone: `node test/v1-timeline.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { buildTimelineWorld, NOW, T } from "./lib/timeline-world.mjs";
import { buildV1World, NOW as V1_NOW } from "./lib/v1-world.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { attributionOf, handleV1Timeline } from "../worker/handlers/v1/timeline.js";
import { createOverride, revokeOverride } from "../worker/lib/overrides.js";
import { repointCurrent } from "../worker/lib/snapshot.js";
import { ABSENT_LABEL } from "../worker/lib/asset-bands.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 900)));
}
const w = await buildTimelineWorld();
const ask = async (p, { db = w.db, now = NOW } = {}) => { const r = await handleV1(new Request("https://x.test" + p), { HEALTH_DB: db }, { now: () => now }); return { status: r.status, cache: r.headers.get("cache-control"), body: await r.json() }; };
const url = (id, q = "") => `/api/v1/assets/${id}/timeline${q}`;
const events = async (id, q, o) => (await ask(url(id, q), o)).body.data.events;
const on = (list, d, type) => list.find((e) => e.occurred_at.startsWith(`2026-12-0${d}`) && e.type === type);
const only = (a, k) => a && a[k] === true && Object.values(a).filter(Boolean).length === 1;

// ── what moved the rating ────────────────────────────────────────────────────
{
  const e = await events(w.ids.input, "");
  check("order: newest first, each with a unique id, a date it happened and a date it was recorded", e.every((x, i) => !i || Date.parse(x.occurred_at) <= Date.parse(e[i - 1].occurred_at)) && new Set(e.map((x) => x.id)).size === e.length && e.every((x) => x.occurred_at && x.recorded_at), e);
  check("inputs: a band moved by its inputs is input-driven, and names both bands", only(on(e, 3, "band_changed")?.attribution, "input_change") && /^High risk .* Before: Moderate risk\.$/.test(on(e, 3, "band_changed").summary), on(e, 3, "band_changed"));
  check("model: a rating withheld by a new model version is model-driven", only(on(e, 6, "rating_withheld")?.attribution, "model_change") && on(e, 6, "model_version_changed").model_version === w.v2, on(e, 6, "rating_withheld"));
  check("model: after the rollback the rating returns, model-driven", only(on(e, 7, "rating_published")?.attribution, "model_change"));
  check("inputs: a later move under one version is not blamed on the earlier rollback", only(on(e, 8, "band_changed")?.attribution, "input_change"), on(e, 8, "band_changed"));
  const m = await events(w.ids.model, "");
  check("model: with the same inputs every day nothing is input-driven", m.every((x) => !x.attribution || only(x.attribution, "model_change")) && m.filter((x) => x.attribution).length === 2, m.filter((x) => x.attribution));
  const thin = await events(w.ids.thin, "");
  check("never rated: every day is a withheld rating with its reason, and no change is claimed", thin.filter((x) => x.type === "rating_withheld").length === 7 && !thin.some((x) => x.attribution || /Before:|band_changed/.test(x.summary + x.type)), thin);
  check("each rating event names its snapshot, and only published ones", e.filter((x) => /^rating_|^band_/.test(x.type)).every((x) => Object.values(w.snapshots).includes(x.snapshot_id)));
  check("registry: the asset's creation is an identifier event", e.at(-1).type === "identifier_event" && /Added to the registry/.test(e.at(-1).summary));
}
{
  const item = (label, attribution = null) => ({ label, attribution, state: label === ABSENT_LABEL ? "withheld" : "rated", reasons: [] });
  const prev = (label, version_id = "v1") => ({ label, version_id, item: item(label) });
  const model = (previous_label) => ({ kind: "model_change", previous_label });
  check("both: the old model on the new inputs would also have moved it, so model and input", JSON.stringify(attributionOf(prev("Low risk"), item("High risk", model("Moderate risk")), "v2")) === JSON.stringify({ model_change: true, input_change: true, coverage_change: false }));
  check("both: inputs were also missing, so model and coverage", attributionOf(prev("Low risk"), item("High risk", model(ABSENT_LABEL)), "v2").coverage_change === true);
  check("nothing stored: no cause is given", attributionOf(prev("Low risk"), item("High risk"), "v2") === null);
}

// ── gaps ─────────────────────────────────────────────────────────────────────
{
  const d = (await ask(url(w.ids.input))).body.data;
  check("gap: the day without the asset is one gap with its start and end", d.coverage.gaps.length === 1 && d.coverage.gaps[0].from === T(4, 12) && d.coverage.gaps[0].to === T(5, 12), d.coverage);
  check("gap: leaving and coming back are both events, and no rating is shown for the day", on(d.events, 4, "coverage_lost") && on(d.events, 5, "coverage_restored") && !on(d.events, 4, "rating_published"));
  check("gap: an asset in every snapshot has none", !(await ask(url(w.ids.model))).body.data.coverage.gaps.length);
  const mid = (await ask(url(w.ids.input), { now: Date.parse(T(4, 20)) })).body.data;
  check("gap: while it lasts it has no end, and nothing later is known", mid.coverage.gaps.length === 1 && mid.coverage.gaps[0].to === null && mid.events.every((e) => Date.parse(e.occurred_at) <= Date.parse(T(4, 20))), mid);
}

// ── review measures, reissue, set back ───────────────────────────────────────
{
  const base = { subject_type: "asset", subject_id: w.ids.model, kind: "withhold", reason_code: "source_dispute", reason_text: "SECRET-REVIEW-TEXT", evidence_refs: ["evidence:synthetic"], actor_role: "risk_committee_secretary", approval_ref: "SECRET-APPROVAL" };
  const o = { max_seconds: 30 * 86400, evidence: async () => [] };
  const mk = (starts, ends, more = {}) => createOverride(w.db, { ...base, starts_at: starts, expires_at: ends, review_by: ends, ...more }, { ...o, at: starts });
  await mk(T(9), T(10));
  const b = await mk(T(9, 1), T(20), { kind: "cap_dimension", dimension_key: "peg", min_severity: 60, reason_code: "material_incident" });
  await revokeOverride(w.db, b.override_id, { actor_role: "risk_committee_secretary", reason: "SECRET-REVOKE", at: T(11) });
  await mk(T(11, 2), T(25));
  const r = await ask(url(w.ids.model)), e = r.body.data.events.filter((x) => /^override/.test(x.type));
  check("review: measures applied, expired and lifted early are listed; one still in force has no end", e.filter((x) => x.type === "override_applied").length === 3 && e.filter((x) => x.type === "override_expired").length === 2 && e.some((x) => /lifted early/.test(x.summary)) && e.some((x) => /expired/.test(x.summary)), e);
  check("review: the reason is the category in words; free text, roles and approvals are not served", e.some((x) => /source dispute/.test(x.summary)) && !/SECRET|risk_committee_secretary/.test(JSON.stringify(r.body)));

  await w.put(w.S.model, 8, "1.0000", "0.31", 11.5);
  const reissued = await w.publish(8, { revision_of: w.snapshots[8], revision_reason: "A synthetic input was restated.", revision: { revision_kind: "source_restatement", actor_role: "publisher" }, published_at: T(9, 3) });
  const c = (await events(w.ids.model, "?types=correction"));
  check("reissue: a correction that points at the rating it amends; both are kept", c.length === 1 && c[0].snapshot_id === reissued && c[0].amends === `rating:${w.snapshots[8]}` && /restated/.test(c[0].summary) && on(await events(w.ids.model, ""), 8, "rating_published"), c);
  await repointCurrent(w.db, w.cohort, w.snapshots[7], { reason: "fixture", actor_role: "publisher", at: T(10, 5) });
  const back = (await events(w.ids.model, "?types=correction")).find((x) => /^pointer:/.test(x.id));
  check("set back: the current rating returning to an earlier snapshot is recorded", back && back.snapshot_id === w.snapshots[7] && /2026-12-07/.test(back.summary) && back.occurred_at === T(10, 5), back);
  const all = JSON.stringify((await Promise.all(Object.values(w.ids).map((id) => ask(url(id))))).map((x) => x.body.data));
  check("no score: no severity or figure out of 100 anywhere in the answers", !/severity"|\/100|"overall"|\b\d+ of 100/.test(all));
}

// ── filters, paging, refusals ────────────────────────────────────────────────
{
  const id = w.ids.input, all = await events(id, "?limit=200"), walked = [];
  let next = url(id, "?limit=3");
  for (let i = 0; next && i < 20; i++) { const r = await ask(next); walked.push(...r.body.data.events); next = r.body.links.next; }
  check("paging: three at a time gives every event once, in the same order", JSON.stringify(walked.map((e) => e.id)) === JSON.stringify(all.map((e) => e.id)), [walked.length, all.length]);
  const first = await ask(url(id, "?limit=3"), { now: Date.parse(T(5, 20)) }), second = await ask(first.body.links.next);
  check("paging: later pages stay at the time the first was read", second.body.data.events.every((e) => Date.parse(e.recorded_at) <= Date.parse(T(5, 20))) && second.body.data.events.length > 0);
  const some = await events(id, `?types=band_changed,coverage_lost&from=${T(4)}&to=${T(8, 12)}`);
  check("filters: types and an inclusive date range", some.map((e) => e.type).join() === "band_changed,coverage_lost", some);
  const none = await ask(url(id, "?types=override_applied"));
  check("filters: nothing matching is an empty answer, not an error", none.status === 200 && none.body.status === "empty");
  const bad = ["?types=nope", "?types=,", "?limit=0", "?limit=201", "?limit=x", "?from=soon", `?from=${T(5)}&to=${T(4)}`, "?cursor=zzz"];
  const codes = await Promise.all(bad.map(async (q) => (await ask(url(id, q))).status));
  check("refusals: a bad type, limit, date, range or cursor is a 400", codes.every((c) => c === 400), codes);
  check("refusals: unknown asset 404, malformed 400, POST 405", (await ask(url("ast_00000000000000000000000000"))).status === 404 && (await ask(url("nope"))).status === 400 &&
    (await handleV1Timeline(new Request("https://x.test" + url(id), { method: "POST" }), { HEALTH_DB: w.db })).status === 405);
}

// ── registry history: retired asset, accepted and rejected corrections ───────
{
  const v = await buildV1World(), o = { db: v.db, now: V1_NOW };
  const t = await events(v.tomb, "", o);
  check("retired asset: its history is still served, with the replacement", t.some((e) => /new identifier replaces/.test(e.summary)) && t.some((e) => /Added to the registry/.test(e.summary)), t);
  const c = await events(v.B, "?types=correction", o);
  check("corrections: an accepted one is listed once, with the old and new value", c.length === 1 && /ticker.* corrected from .+ to “ABD”/.test(c[0].summary), c);
  const refused = v.db.db.prepare("SELECT q.request_id, q.subject_id FROM correction_requests q JOIN correction_actions a ON a.request_id = q.request_id WHERE a.state = 'rejected'").get();
  const a = await events(refused.subject_id, "", o);
  check("corrections: a rejected request is not listed", a.length > 0 && !a.some((e) => e.id.includes(refused.request_id)), a);
}

// ── a record that cannot be read ─────────────────────────────────────────────
{
  const err = console.error; console.error = () => {};
  const out = [];
  for (const re of [/FROM risk_snapshot_items/, /risk_snapshot_pointer_events/, /risk_overrides/, /registry_events WHERE/, /correction_requests/]) {
    const db = { prepare: (sql) => { if (re.test(sql)) throw new Error("synthetic D1 failure"); return w.db.prepare(sql); }, batch: (s) => w.db.batch(s) };
    out.push(await ask(url(w.ids.input), { db }));
  }
  out.push(await ask(url(w.ids.input), { db: null }));
  check("outage: any unreadable record is a 503 that is not cached, never a shorter history", out.every((o) => o.status === 503 && o.cache === "no-store" && !o.body.data.events), out.map((o) => o.status));
  const altered = { prepare: (sql) => { const s = w.db.prepare(sql); if (!/JOIN risk_snapshots s ON/.test(sql)) return s;
    return { bind: (...a) => ({ all: async () => { const r = await s.bind(...a).all(); return { ...r, results: r.results.map((x, i) => (i ? x : { ...x, item_json: x.item_json.replace("Moderate risk", "Low risk") })) }; } }) }; }, batch: (s) => w.db.batch(s) };
  check("altered: a stored rating that no longer matches its hash is refused", (await ask(url(w.ids.input), { db: altered })).status === 503);
  console.error = err;
}

// ── the asset page's live source ─────────────────────────────────────────────
{
  const calls = [];
  const load = (over = () => null) => {
    const ctx = vm.createContext({ URLSearchParams, URL, AbortController, setTimeout, clearTimeout, console });
    ctx.window = ctx;
    const fetch = async (u) => { calls.push(String(u)); return over(String(u)) || handleV1(new Request("https://x.test" + u), { HEALTH_DB: w.db }, { now: () => NOW }); };
    for (const f of ["api-client.js", "research-live.js"]) vm.runInContext(fs.readFileSync(path.join(root, "assets/js", f), "utf8"), ctx);
    return ctx.DefiResearchLive.create({ api: ctx.DefiApi.create({ mode: "live", base: "", fetch }), toolkit: { page: () => ({}) } });
  };
  const a = await load().asset(w.ids.input);
  check("page source: the timeline carries the events and the gap", a.ok && !a.timeline.unavailable && a.timeline.events.length > 8 && a.timeline.coverage.gaps.length === 1 && a.timeline.older === false, a);
  const down = await load((u) => (/timeline/.test(u) ? new Response("{}", { status: 503 }) : null)).asset(w.ids.input);
  check("page source: with the timeline down the asset still shows, and the timeline says so", down.ok && down.snapshot.snapshot_id && /did not answer|could not|unavailable/i.test(down.timeline.unavailable) && !down.timeline.events.length, down.timeline);
}
suiteResult(checked - failed, failed);
