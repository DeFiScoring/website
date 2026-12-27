// #802: D1 store for qualified-review telemetry over migration 0055. Synthetic events, node:sqlite D1 shim.
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { D1ReviewTelemetryStore, REVIEW_TELEMETRY_RETENTION_DAYS } from "../worker/lib/risk/review-telemetry-d1.js";
import { project } from "../worker/lib/risk/review-telemetry.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 300)));
}
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
const base = { workspace: "ws_AAAA1", review: "rv_0001" };
const disp = (id, decision, at, extra = {}) => ({ ...base, event_id: id, type: "disposition", decision, at, scope_hash: "sh_0001", manifest: "mf_0001", manifest_permitted: true, manifest_items: 3, disposition: "action_taken", ...extra });
// Same synthetic journey as test/risk-review-telemetry.mjs: one completed and
// retrievable review, a duplicate, a retry, an acknowledgement, a visit, a
// blank export, a correction and a withdrawn decision.
const A = [
  { ...base, event_id: "e1", type: "scope_selected", at: T(7, 9) },
  { ...base, event_id: "e2", type: "change_observed", at: T(7, 10) },
  { ...base, event_id: "e3", type: "evidence_attached", at: T(7, 11) },
  disp("e4", "dc_0001", T(7, 12)),
  disp("e4", "dc_0001", T(7, 12)),
  { ...base, event_id: "e5", type: "export", at: T(7, 13), manifest: "mf_0001" },
  { ...base, event_id: "e5b", type: "export", at: T(7, 13), manifest: "mf_0001" },
  { ...base, event_id: "e6", type: "retrieval_verified", at: T(8, 9), manifest: "mf_0001" },
  { ...base, event_id: "e7", type: "acknowledged", at: T(8, 10) },
  { ...base, event_id: "e8", type: "dashboard_visit", at: T(8, 11) },
  disp("e9", "dc_0002", T(8, 12), { manifest: "mf_0002", manifest_items: 0 }),
  { ...base, event_id: "e10", type: "correction", decision: "dc_0003", revises: "dc_0001", at: T(9, 9) },
  disp("e11", "dc_0004", T(9, 12), { manifest: "mf_0004" }),
  { ...base, event_id: "e12", type: "withdrawn", decision: "dc_0004", at: T(10, 9) },
];
const B = [{ workspace: "ws_BBBB1", review: "rv_0009", event_id: "b1", type: "disposition", decision: "dc_0009", at: T(7, 12), scope_hash: "sh_0009", manifest: "mf_0009", manifest_permitted: true, manifest_items: 2, disposition: "no_change" }];

const fresh = (clockMs = Date.parse(T(12))) => { const db = new D1(MIGRATIONS); return { db, store: new D1ReviewTelemetryStore(db, { clock: () => clockMs }) }; };

{
  const { store } = fresh();
  const r = await store.record("ten_AAAA", A);
  check("record: 13 stored, the duplicate delivery is a no-op", r.ok && r.stored === 13 && r.duplicates === 1 && r.refused.length === 0, r);
  const again = await store.record("ten_AAAA", A);
  check("replaying the whole stream stores nothing new", again.stored === 0 && again.duplicates === 14);
  const sum = await store.rebuild("ten_AAAA");
  const pure = project(A.map((e) => ({ ...e, tenant: "ten_AAAA" })), { tenant: "ten_AAAA" });
  check("rebuild counts equal the pure fold: 1 completed, 1 retrievable, 1 withdrawn",
    sum.completed === pure.completed.length && sum.retrievable === pure.retrievable.length && sum.withdrawn === pure.withdrawn.length && sum.completed === 1 && sum.retrievable === 1 && sum.withdrawn === 1, { sum });
  const rows = await store.decisions("ten_AAAA");
  check("the correction keeps the original decision id and links one revision", rows.find((d) => d.decision === "dc_0001").revision_count === 1 && !rows.some((d) => d.decision === "dc_0003"));
  check("the withdrawn decision stays in history, not counted", rows.find((d) => d.decision === "dc_0004").withdrawn === 1);
  const before = JSON.stringify(rows);
  await store.rebuild("ten_AAAA");
  check("rebuilding again from the same events gives identical rows", JSON.stringify(await store.decisions("ten_AAAA")) === before);

  const { store: s2 } = fresh();
  for (const e of [...A].reverse()) await s2.record("ten_AAAA", [e]);
  await s2.rebuild("ten_AAAA");
  check("out-of-order delivery (reversed, one at a time) gives identical rows", JSON.stringify(await s2.decisions("ten_AAAA")) === before);

  const weeks = await store.workspaceWeeks("ten_AAAA", [{ workspace: "ws_AAAA1", week: "2026-W50", observed: true }, { workspace: "ws_AAAA1", week: "2026-W51", observed: false }, { workspace: "ws_AAAA1", week: "2026-W49", observed: true }]);
  check("workspace-weeks: completed and retrievable separately; unobserved week disclosed; zero weeks have no rate",
    weeks[0].completed === 1 && weeks[0].retrievable === 1 && weeks[1].state === "unobserved" && weeks[1].completed === null && weeks[2].completed === 0 && weeks[2].retrievable_rate === null, weeks);
}
{
  const { db, store } = fresh();
  await store.record("ten_AAAA", A);
  await store.record("ten_BBBB", B);
  await store.rebuild("ten_AAAA"); await store.rebuild("ten_BBBB");
  check("second tenant: each tenant sees only its own events and decisions",
    (await store.events("ten_BBBB")).length === 1 && (await store.decisions("ten_BBBB")).map((d) => d.decision).join() === "dc_0009" && !(await store.decisions("ten_AAAA")).some((d) => d.decision === "dc_0009"));
  const cross = await store.record("ten_AAAA", [{ ...B[0], event_id: "b2", tenant: "ten_BBBB" }]);
  check("an event naming another tenant is refused", cross.stored === 0 && cross.refused[0].error === "tenant_mismatch");
  await store.rebuild("ten_AAAA");
  check("rebuilding one tenant leaves the other's projection untouched", (await store.decisions("ten_BBBB")).length === 1);
  const del = await store.deleteWorkspace("ten_AAAA", "ws_AAAA1");
  check("deleting a pseudonymous workspace removes its events and its decisions", del.deleted === 14 - 1 && (await store.decisions("ten_AAAA")).length === 0 && (await store.events("ten_AAAA")).length === 0, del);
  check("…and only that tenant's", (await store.events("ten_BBBB")).length === 1);
  const raw = JSON.stringify(db.db.prepare("SELECT * FROM review_events").all());
  check("stored rows carry no address, balance or free text", !/0x[0-9a-f]{40}|holds|ETH|USDC/i.test(raw));
}
{
  const { store } = fresh(Date.parse(T(12)));
  await store.record("ten_AAAA", A);
  await store.rebuild("ten_AAAA");
  const r = await store.applyRetention("ten_AAAA", { days: 4 });
  const left = await store.events("ten_AAAA");
  check("retention: events older than the window are deleted and the projection is rebuilt", // clock 12 Dec, 4 days → cut at 8 Dec 00:00: e1–e5b (7 Dec) go, e6–e12 stay.
    r.deleted === 6 && left.every((e) => e.at >= T(8)) && left.length === 7, { r, left: left.map((e) => e.event_id) });
  const d = await store.decisions("ten_AAAA");
  check("…the decision whose disposition expired is no longer counted", !d.some((x) => x.decision === "dc_0001") && d.some((x) => x.decision === "dc_0004"));
  const refused = [];
  for (const days of [0, -1, 1.5, "180", null, NaN]) { try { await store.applyRetention("ten_AAAA", { days }); refused.push(days); } catch { /* expected */ } }
  check("a period that is not a whole number of days is refused, and nothing is deleted", refused.length === 0 && (await store.events("ten_AAAA")).length === 7, refused);
}
{ // The owner's answer of 26 December 2026: 180 days.
  const DAY = 864e5, now = Date.parse(T(12)), { store } = fresh(now);
  const at = (days) => new Date(now - days * DAY).toISOString();
  const event = (n, days, tenant) => ({ ...A[3], event_id: "r" + n, decision: "dc_090" + n, at: at(days), ...(tenant ? { tenant } : {}) });
  const ours = await store.record("ten_AAAA", [event(1, 181), event(2, 180), event(3, 179)]);
  const theirs = await store.record("ten_BBBB", [event(4, 400, "ten_BBBB")]);
  const r = await store.applyRetention("ten_AAAA");
  const left = (await store.events("ten_AAAA")).map((e) => e.event_id).join();
  check("without a period given, 180 days apply: day 181 goes, days 180 and 179 stay", REVIEW_TELEMETRY_RETENTION_DAYS === 180 && ours.stored === 3 && r.deleted === 1 && left === "r2,r3", { ours, r, left });
  check("…and the projection keeps only what is left", (await store.decisions("ten_AAAA")).map((d) => d.decision).join() === "dc_0902,dc_0903");
  check("…and another tenant's older events are untouched", theirs.stored === 1 && (await store.events("ten_BBBB")).length === 1, theirs);
  check("a second run deletes nothing", (await store.applyRetention("ten_AAAA")).deleted === 0);
}
{
  const { db, store } = fresh();
  const leaky = await store.record("ten_AAAA", [
    { ...A[3], event_id: "x1", decision: "dc_0101", disposition: "Client holds 40 ETH" },
    { ...A[3], event_id: "x2", decision: "dc_0102", scope_hash: "vitalik.eth" },
    { ...A[3], event_id: "x3", decision: "dc_0103", note: "free text" },
  ]);
  check("the store refuses free text, an ENS name and an unknown field before writing", leaky.stored === 0 && leaky.refused.map((r) => r.error).join() === "free_text_disposition,address_like_value,field_not_allowed", leaky.refused);
  const direct = (sql) => { try { db.db.exec(sql); return "stored"; } catch { return "refused"; } };
  const now = T(12);
  check("the table refuses free text in a disposition even when written directly",
    direct(`INSERT INTO review_events (tenant,event_id,type,decision,disposition,at,recorded_at) VALUES ('ten_AAAA','y1','disposition','dc_0201','Client holds 40 ETH','${now}','${now}')`) === "refused");
  check("the table refuses a non-opaque workspace id (an address) written directly",
    direct(`INSERT INTO review_events (tenant,event_id,type,workspace,at,recorded_at) VALUES ('ten_AAAA','y2','export','0x${"a".repeat(40)}','${now}','${now}')`) === "refused");
  check("the table refuses an unknown event type written directly",
    direct(`INSERT INTO review_events (tenant,event_id,type,at,recorded_at) VALUES ('ten_AAAA','y3','page_view','${now}','${now}')`) === "refused");
  let bad = false;
  try { await store.events("Acme Corp"); } catch { bad = true; }
  check("a tenant that is not an opaque id is refused", bad);
  check("record is bounded at 50 events per call", (await store.record("ten_AAAA", Array.from({ length: 51 }, (_, i) => ({ ...A[0], event_id: "z" + i })))).error === "batch_size");
}

{
  const now = Date.parse(T(12)), { store } = fresh(now), old = new Date(now - 181 * 864e5).toISOString();
  for (const [tenant, e] of [["ten_AAAA", A[3]], ["ten_BBBB", B[0]]]) {
    await store.record(tenant, [e, { ...e, event_id: "old1", decision: "dc_0999", at: old }]);
    await store.rebuild(tenant);
  }
  const r = await store.expireAll();
  check("the daily expiry covers every tenant and removes the decision with its event", r.deleted === 2 && (await store.decisions("ten_AAAA")).length === 1 && (await store.decisions("ten_BBBB")).length === 1, r);
  const before = JSON.stringify(await store.decisions("ten_AAAA"));
  await store.rebuild("ten_AAAA");
  check("…which is what a rebuild gives", JSON.stringify(await store.decisions("ten_AAAA")) === before);
  const w = (await store.workspaceWeeks("ten_AAAA", [{ workspace: "ws_AAAA1", week: "2026-W50", observed: true }]))[0];
  check("the stored weeks carry the unfinished reviews too", w.completed === 1 && w.unfinished && w.completed_rate === 1, w);
}

{
  const now = Date.parse(T(12)), { store, db } = fresh(now), old = new Date(now - 181 * 864e5).toISOString();
  await store.record("ten_AAAA", [1, 2, 3].map((n) => ({ ...A[3], event_id: "old" + n, decision: "dc_099" + n, at: old })));
  await store.rebuild("ten_AAAA");
  const first = await store.expireAll({ limits: { block: 1, cap: 2 } }), second = await store.expireAll({ limits: { block: 1, cap: 2 } });
  check("an expiry that reaches its limit says so, and the next run finishes", first.deleted === 2 && first.more === true && second.deleted === 1 && second.more === false &&
    (await store.events("ten_AAAA")).length === 0 && (await store.decisions("ten_AAAA")).length === 0, [first, second]);
  const broken = new D1ReviewTelemetryStore({ prepare() { throw new Error("database down"); } }, { clock: () => now });
  check("an expiry that fails is not reported as done", await broken.expireAll().then(() => "", (e) => e.message) === "database down");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
