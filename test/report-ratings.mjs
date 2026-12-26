// Asset and comparison reports on published ratings (#234, #217, #219), through the /api/v1 dispatcher and the real
// stores: make, download in every format, rebuild, and say what happened to the ratings since. Synthetic assets; no network.
//   node --no-warnings test/report-ratings.mjs
import "./lib/net-guard.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { formatParity, parseRendered } from "../worker/lib/report-render.js";
import { D1ReportRecords } from "../worker/lib/report-records-d1.js";
import { reportAssets } from "../worker/lib/report-ratings-source.js";
import { transition } from "../worker/lib/model-registry.js";
import { buildTimelineWorld, T } from "./lib/timeline-world.mjs";
import { buildLiveWorld, NOW as LIVE_NOW } from "./lib/research-live-world.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 900)}`); };
const KEY = "test-session-key", FORMATS = ["json", "csv", "html", "pdf"];
const w = await buildTimelineWorld(), db = w.db, { input: I, model: M, thin: X } = w.ids;
// `thin` is rated by no ready model in a second list, so its newest rating is withheld outright.
await w.publish(9, { cohort_id: "timeline-withheld", subjects: [w.S.thin], contextFor: async () => ({ class: "rwa", coverage: 1, sources: 2, history_days: 60 }) });
const sql = (q, ...v) => db.db.prepare(q).run(...v);
for (const u of ["a", "b"]) {
  const wallet = "0x" + u.repeat(40);
  sql("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", "usr_" + u, wallet);
  sql("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, 1, ?, 1)", "ses_" + u, "usr_" + u, wallet, Date.parse(T(300)));
}
const CLEARED = { register_version: "synthetic@1", sources: { feed_a: { redistribution: "allowed", licence: "synthetic fixture licence" } } };
const ON = { REPORT_RECORDS_ENABLED: "true", REPORT_RETENTION_DAYS: "90" };
let clock = Date.parse(T(9, 13)), register = CLEARED, broken = null, k = 0;
const D = new Proxy(db, { get(t, p) { if (p === "prepare") return (q) => { if (broken?.test(q)) throw new Error("D1_ERROR"); return t.prepare(q); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });
async function call(method, path, body, { sid = "ses_a", env = ON, opts = {} } = {}) {
  const warn = console.error; console.error = () => {};
  try {
    const res = await handleV1(new Request("https://defiscoring.test/api/v1" + path, { method, body: body && JSON.stringify(body), headers: sid ? { cookie: "ds_session=" + signSessionToken(sid, KEY) } : {} }),
      { HEALTH_DB: D, SESSION_HMAC_KEY: KEY, ...env }, { now: () => clock, ...(register && { register }), ...opts });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
    return { status: res.status, body: json, text };
  } finally { console.error = warn; }
}
const make = (type, id, more = {}, o) => call("POST", "/reports", { request_key: `rate-${String(++k).padStart(5, "0")}`, type, subject: { type, id }, ...more }, o);
const ok = { accept_withheld: true };
const file = async (id, f) => (await call("GET", `/reports/${id}/download?format=${f}`)).text;
const verify = (id, body = {}) => call("POST", `/reports/${id}/verify`, body);
const record = (id) => new D1ReportRecords(db).get(id);
const status = async (id) => (await call("GET", `/reports/${id}`)).body;
const agree = async (id) => { const r = await record(id); return formatParity(r).agree && (await Promise.all(FORMATS.map((f) => file(id, f)))).every((b, i) => { const p = parseRendered(FORMATS[i], b); return p.report.report_id === id && p.report.content_hash === r.content_hash && p.fields.length > 10; }); };
const evidence = async (id, q = "") => (await call("GET", `/assets/${id}/evidence${q}`)).body.data;
const compare = async (ids, q = "") => (await call("GET", `/compare?ids=${ids}${q}`)).body.data;

// ── asset ───────────────────────────────────────────────────────────────────
const a = await make("asset", I), A = a.body.id, aSnap = (await record(A))?.snapshot, page = await evidence(I);
check("an asset report cites the snapshot in force, its model and the licence register", a.status === 201 && a.body.inputs.snapshot_ids.join() === w.snapshots[8] && a.body.inputs.model_versions.join() === w.v1 && a.body.inputs.registry_version === "synthetic@1", a.body);
check("its rating is the one on the asset's own page, with each risk dimension", Number(aSnap.rating.value.value) === page.snapshot.rating.value && aSnap.rating.band === page.snapshot.rating.band && aSnap.dimensions.length === page.snapshot.dimensions.length && aSnap.demo === false, aSnap?.rating);
check("asset: all four formats agree and carry the report id and hash", await agree(A));
const v1 = await verify(A), v2 = await verify(A);
check("asset: rebuilt twice from the stored snapshot, it is identical", v1.body.matches === true && v2.body.regenerated_hash === a.body.content_hash, v1.body);
check("asset: an altered copy is found", (await verify(A, { format: "csv", artifact: (await file(A, "csv")).replace(w.v1, "stablecoin-risk@9.9.9") })).body.matches === false);
const old = await make("asset", I, { as_of: "2026-12-04" });
check("a date takes the snapshot published by then, not today's", old.body.inputs.snapshot_ids.join() === w.snapshots[3], old.body);
check("a date before any rating, an unknown asset and a malformed one are not found", (await Promise.all([make("asset", I, { as_of: "2026-12-01" }), make("asset", "ast_" + "0".repeat(26)), make("asset", "ast_1")])).every((r) => r.status === 404));
register = { ...CLEARED, register_version: "synthetic@2" };
check("a report made under another register version cannot be rebuilt under this one, and still downloads", (await verify(A)).body.error === "inputs_not_retained" && (await call("GET", `/reports/${A}/download?format=json`)).status === 200);
register = CLEARED;

// ── comparison ──────────────────────────────────────────────────────────────
const pair = `${M}:${I}`, c = await make("comparison", pair), C = c.body.id, cSnap = (await record(C))?.snapshot, live = await compare(`${M},${I}`);
check("a comparison report keeps the order asked for and cites every snapshot compared", c.status === 201 && cSnap.subjects.map((s) => s.asset_id).join() === [M, I].join() && c.body.inputs.snapshot_ids.join() === w.snapshots[8] && c.body.inputs.as_of === new Date(clock).toISOString(), c.body);
const same = (x) => JSON.stringify([x.comparability, x.subjects.map(({ model_withdrawn, ...s }) => s)], (key, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((n) => [n, v[n]])) : v));
check("its figures and its verdict are the public comparison's own", same(cSnap) === same(live) && cSnap.comparability.checks.length === 4, cSnap?.comparability);
check("it names no winner", !/\b(winner|best|safest|better|recommended)\b/i.test(await file(C, "html")));
check("comparison: all four formats agree and carry the report id and hash", await agree(C));
check("comparison: rebuilt from what it cites, it is identical", (await verify(C)).body.matches === true && (await verify(C)).body.regenerated_hash === c.body.content_hash);
const past = await make("comparison", pair, { as_of: "2026-12-06" }), pastSnap = (await record(past.body.id))?.snapshot;
check("a dated comparison is about that date", past.status === 201 && pastSnap.as_of === T(6) && past.body.inputs.snapshot_ids.join() === w.snapshots[5], past.body);
check("one asset, a repeated one, five, a wrong separator or an unknown one is refused", (await Promise.all([I, `${I}:${I}`, `${I}:${M}:${X}:${I}:${M}`, `${I}.${M}`, `${I}:ast_${"0".repeat(26)}`].map((x) => make("comparison", x, ok)))).every((r) => [400, 404].includes(r.status)));
const four = [I, M, X, "ast_" + "1".repeat(26)].join(":");
check("four assets fit in a request and in the history filter", four.length === 123 && reportAssets({ type: "comparison", subject: { type: "comparison", id: four } }).length === 4 && (await make("comparison", four)).status === 404 && (await call("GET", `/reports?subject=${encodeURIComponent(four)}`)).status === 200);
check("a figure sent with the request is refused", (await make("comparison", pair, { comparability: { comparable: true } })).body.error === "unknown_field");

// ── who and when ────────────────────────────────────────────────────────────
check("another member and a visitor cannot read or rebuild it", (await call("GET", `/reports/${C}`, undefined, { sid: "ses_b" })).status === 404 && (await call("POST", `/reports/${C}/verify`, {}, { sid: "ses_b" })).status === 404 && (await call("GET", `/reports/${C}`, undefined, { sid: null })).status === 401);
check("with the feature off nothing is made", (await make("asset", I, {}, { env: { REPORT_RETENTION_DAYS: "90" } })).status === 404 && (await make("asset", I, {}, { env: { REPORT_RECORDS_ENABLED: "true" } })).body.error === "retention_not_set");
for (const [name, t] of [["snapshots", /FROM risk_snapshot_items/], ["model history", /FROM model_transitions/], ["labels", /FROM registry_labels/]]) {
  broken = t;
  const r = await make("comparison", pair);
  check(`${name} unreadable: 503, never a report with a gap`, r.status === 503, r.body);
}
broken = /FROM risk_snapshots o JOIN/;
check("a status that cannot be read is an error, not \"current\"", (await call("GET", `/reports/${A}`)).status === 503);
broken = null;

// ── what happened since ─────────────────────────────────────────────────────
const [s0, d0, o0] = [await status(A), await status(C), await status(old.body.id)];
check("a report on the rating in force is current", s0.status === "current" && s0.can_regenerate && d0.status === "current", [s0, d0]);
check("an older snapshot is not called superseded by one that was already out when the report was made", o0.status === "current", o0);
const bytes = await file(A, "json");
clock = Date.parse(T(10, 13));
await w.put(w.S.model, 10, "1.0000", "0.30"); await w.put(w.S.thin, 10, null, "0.30");
const day10 = await w.publish(10, { subjects: [w.S.model, w.S.thin] });
const [s1, d1] = [await status(A), await status(C)];
check("a newer rating of a compared asset supersedes the comparison, with the snapshot that did it", d1.status === "superseded" && d1.banner.replacement_snapshot_id === day10 && d1.banner.challenged_snapshot_id === w.snapshots[8], d1);
check("a newer snapshot that leaves the asset out does not supersede that asset's report", s1.status === "current", s1);
const both = Object.fromEntries((await call("GET", "/reports")).body.reports.map((r) => [r.id, r.status]));
check("in the history too, where both cite the same snapshot, only the comparison is superseded", both[C] === "superseded" && both[A] === "current", both);
check("the superseded comparison still rebuilds to the same bytes, and its file says so", (await verify(C)).body.matches === true && parseRendered("csv", await file(C, "csv")).report.status === "superseded");
const held = { as_of: "2026-12-10" };
const thin = await make("asset", X, held), thinOk = await make("asset", X, { ...ok, ...held });
check("a withheld rating needs consent, then the file gives the reason and no figure", thin.status === 422 && thin.body.error === "subject_withheld" && thin.body.reason_codes.length > 0 && thinOk.status === 201 && (await record(thinOk.body.id)).snapshot.rating.value === undefined, [thin.body, thinOk.body]);
check("a withheld rating among those compared needs consent", (await make("comparison", `${I}:${X}`, held)).body.error === "subject_withheld" && (await make("comparison", `${I}:${X}`, { ...ok, ...held })).status === 201);
clock = Date.parse(T(11, 13));
await w.put(w.S.input, 8, "1.0000", "0.95", 11.5); await w.put(w.S.model, 8, "1.0000", "0.30", 11.5); await w.put(w.S.thin, 8, null, "0.30", 11.5);
let rev = null, why = null;
try { rev = await w.publish(8, { published_at: T(11, 12), revision_of: w.snapshots[8], revision_reason: "fixture: holder share corrected", revision: { revision_kind: "data_correction", actor_role: "data_steward" } }); } catch (e) { why = String(e.message); }
const s2 = await status(A);
check("a corrected snapshot marks the report corrected and names the replacement", rev && s2.status === "corrected" && s2.banner.kind === "corrected" && s2.banner.replacement_snapshot_id === rev, [why, s2]);
const after = await verify(A);
check("the corrected report keeps its figures and still rebuilds: the correction came later", after.body.matches === true && JSON.stringify((await record(A)).snapshot) === JSON.stringify(aSnap) && (await file(A, "json")) !== bytes, after.body);
const list = (await call("GET", "/reports?status=corrected")).body, cur = (await call("GET", "/reports?status=current")).body;
check("the history filters by these statuses", list.reports.some((r) => r.id === A) && list.reports.every((r) => r.status === "corrected") && cur.reports.every((r) => r.status === "current"), list);

// ── a withdrawn model ───────────────────────────────────────────────────────
const wd = await make("comparison", pair, { as_of: "2026-12-07", ...ok }), wdSnap = (await record(wd.body.id))?.snapshot;
check("a past comparison under a model withdrawn since says so on each asset", wd.status === 201 && wdSnap.subjects.every((s) => s.model_version === w.v2 && s.model_withdrawn === true), [wd.body, wdSnap?.subjects?.map((s) => [s.model_version, s.model_withdrawn])]);
clock = Date.parse(T(12, 1));
await transition(db, w.v1, "rolled_back", { actor_role: "model_owner", reason: "fixture", at: T(12) });
const [w1, w2] = [await status(C), await status(past.body.id)]; // C was corrected on day 11 already: the first correction is the one named
check("reports made before the model was withdrawn are marked, with the date", w1.status === "corrected" && w2.status === "corrected" && w1.banner.at === T(11, 12) && w2.banner.at === T(12) && w2.banner.replacement_snapshot_id === null, [w1, w2]);
check("they still rebuild as they were made, without the later mark", (await verify(C)).body.matches === true && (await verify(A)).body.matches === true && (await record(C)).snapshot.subjects.every((s) => s.model_withdrawn === false), (await verify(C)).body);
const [n1, n2] = [await make("comparison", pair, ok), await make("asset", M, ok)];
check("no new report presents a withdrawn rating as the current one", n1.body.error === "rating_not_in_force" && n2.status === 404, [n1.body, n2.body]);

// ── licences, on a world whose ratings have named inputs ────────────────────
{
  const l = await buildLiveWorld(), run = (q, ...v) => l.db.db.prepare(q).run(...v);
  run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('usr_a', '0xa', 1, 1)");
  run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('ses_a', 'usr_a', '0xa', 1, ?, 1)", Date.now() + 9e9);
  const snap = async (opts) => {
    const res = await handleV1(new Request("https://defiscoring.test/api/v1/reports", { method: "POST", headers: { cookie: "ds_session=" + signSessionToken("ses_a", KEY) },
      body: JSON.stringify({ request_key: `lic-${++k}-000`, type: "asset", subject: { type: "asset", id: l.rated } }) }), { HEALTH_DB: l.db, SESSION_HMAC_KEY: KEY, ...ON }, { now: () => LIVE_NOW, ...opts });
    const b = await res.json(); return { b, inputs: (await new D1ReportRecords(l.db).get(b.id))?.snapshot.dimensions.flatMap((d) => d.inputs) ?? [] };
  };
  const sources = Object.fromEntries(["synthetic_indexer_a", "synthetic_indexer_b", "synthetic_market", "synthetic_curated"].map((x) => [x, { redistribution: "allowed", licence: "synthetic" }]));
  const shown = await snap({ register: { register_version: "synthetic", sources } }), shut = await snap({});
  check("inputs whose licence allows it are in the report", shown.inputs.some((x) => x.value != null) && !shown.inputs.some((x) => x.withheld_under_licence), shown.b);
  check("under the register as deployed, licensed inputs are named and left out", shut.inputs.some((x) => x.withheld_under_licence) && shut.inputs.every((x) => !(x.withheld_under_licence && x.value != null)) && /^source-licences\/1@/.test(shut.b.inputs.registry_version), shut);
}

console.log(`\nreport-ratings: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
