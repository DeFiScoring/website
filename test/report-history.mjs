// Export history and user deletion (#234): the owner's report list (filters,
// status banners, newest-first cursor) and deletion that leaves a tombstone
// with no content, after which reads, regeneration and public verification
// no longer find the report.
//
// In-memory store only. Every user, subject and report is invented.
import { MemoryReviewerStore } from "../worker/lib/reviewer-store.js";
import { listReports, deleteReport, parseReportQuery } from "../worker/lib/report-history.js";
import { readReport, verifyReportPublic, regenerateReport } from "../worker/lib/reviewer-api.js";
import { buildReportRecord } from "../worker/lib/report-record.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const NOW = Date.parse("2026-12-15T12:00:00Z");
const exp = NOW + 3600_000;
const S = {
  alice: { user_id: "u_alice", role: "user", expires_at: exp },
  bob: { user_id: "u_bob", role: "user", expires_at: exp },
  reviewer: { user_id: "u_rev", role: "reviewer", expires_at: exp, scope: { all: true } },
  revoked: { user_id: "u_alice", role: "user", revoked: true, expires_at: exp },
  expired: { user_id: "u_alice", role: "user", expires_at: NOW - 1 },
};

let seed = 0;
const rand = () => { const b = new Uint8Array(16); seed++; for (let i = 0; i < 16; i++) b[i] = (seed * 97 + i * 31) & 255; return b; };
const snapshot = (tag) => ({ schema_version: "exposure-report/1", status: "complete", generated_at: "2026-12-01T00:00:00.000Z",
  subject: { kind: "wallet", id: tag }, holdings: { total_usd: "100", rows: [] } });
function make(owner, type, subjectId, createdAt, inputs) {
  const r = buildReportRecord({ type, subject: { type: "wallet", id: subjectId }, requested_by: owner,
    created_at: createdAt, inputs, snapshot: snapshot(subjectId) }, { random: rand });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.record;
}
const STD = (snap) => ({ snapshot_ids: [snap], model_versions: ["m1"], registry_version: "reg-1" });
const R = {
  a1: make("u_alice", "asset", "ast_one", "2026-12-10T10:00:00.000Z", STD("snap_a1")),
  a2: make("u_alice", "portfolio_exposure", "w_alice", "2026-12-12T10:00:00.000Z", STD("snap_a2")),
  a3: make("u_alice", "incident", "ast_two", "2026-12-12T10:00:00.000Z", { incident_id: "inc_7", snapshot_ids: ["snap_a3"], model_versions: ["m1"] }),
  a4: make("u_alice", "asset", "ast_one", "2026-12-14T10:00:00.000Z", STD("snap_gone")),
  b1: make("u_bob", "asset", "ast_one", "2026-12-13T10:00:00.000Z", STD("snap_b1")),
};
const CHANGES = [{ snapshot_id: "snap_a1", kind: "superseded", at: "2026-12-11T00:00:00.000Z", changelog_url: "/changelog/#x" }];
const retained = (id) => id !== "snap_gone";

async function fresh(hooks) {
  const s = new MemoryReviewerStore({ hooks });
  for (const r of Object.values(R)) await s.insertReport(r);
  return s;
}
const list = (s, params, session = S.alice) => listReports(s, { params: new URLSearchParams(params), session, now: NOW, retained, changes: CHANGES });

/* ---------- list ---------- */
{
  const s = await fresh();
  const all = await list(s, "");
  const tie = [R.a2.id, R.a3.id].sort();
  check("list: the owner's reports only, newest first, id breaking the tie",
    all.status === 200 && all.body.matched === 4 &&
    all.body.reports.map((r) => r.id).join() === [R.a4.id, ...tie, R.a1.id].join(), all.body.reports.map((r) => r.id));
  check("list: another user's report is not listed", !all.body.reports.some((r) => r.id === R.b1.id));
  const row = (id) => all.body.reports.find((r) => r.id === id);
  check("list: a later supersession shows its banner", row(R.a1.id).status === "superseded" && row(R.a1.id).banner.changelog_url === "/changelog/#x");
  check("list: inputs not retained disables regeneration with the reason",
    row(R.a4.id).status === "inputs_not_retained" && row(R.a4.id).can_regenerate === false && /snap_gone/.test(row(R.a4.id).regenerate_disabled_reason));
  check("list: an incident report carries its incident id", row(R.a3.id).incident_id === "inc_7");
  check("list rows carry metadata, not content", all.body.reports.every((r) => !("snapshot" in r) && !("inputs" in r) && /^sha256:/.test(r.content_hash)));
  const ids = async (p) => (await list(s, p)).body.reports.map((r) => r.id).join();
  check("list filters: type", (await ids("type=asset")) === [R.a4.id, R.a1.id].join());
  check("list filters: subject", (await ids("subject=w_alice")) === R.a2.id);
  check("list filters: incident", (await ids("incident=inc_7")) === R.a3.id);
  check("list filters: status", (await ids("status=superseded,inputs_not_retained")) === [R.a4.id, R.a1.id].join());
  check("list filters: no match is an empty list", (await list(s, "type=scenario_run")).body.reports.length === 0);

  const p1 = await list(s, "limit=2");
  const p2 = await list(s, `limit=2&cursor=${p1.body.next_cursor}`);
  check("list cursor: two pages cover the list once, in order",
    [...p1.body.reports, ...p2.body.reports].map((r) => r.id).join() === all.body.reports.map((r) => r.id).join() && p2.body.next_cursor === null);
  await s.insertReport(make("u_alice", "asset", "ast_new", "2026-12-15T09:00:00.000Z", STD("snap_new")));
  const p2b = await list(s, `limit=2&cursor=${p1.body.next_cursor}`);
  check("list cursor: a new report between pages does not shift page two",
    p2b.body.reports.map((r) => r.id).join() === p2.body.reports.map((r) => r.id).join());

  const e = async (p) => { const r = await list(s, p); return `${r.status}:${r.body.error}:${r.body.field}`; };
  check("list query: unknown, repeated and bad parameters are 400",
    (await e("tpye=asset")) === "400:unknown_parameter:tpye" && (await e("type=asset&type=incident")) === "400:repeated_parameter:type" &&
    (await e("type=memo")) === "400:invalid_parameter:type" && (await e("limit=0")) === "400:invalid_parameter:limit" &&
    (await e("cursor=@@")) === "400:invalid_cursor:cursor");
  check("list: revoked and expired sessions are 401 with no rows",
    (await list(s, "", S.revoked)).status === 401 && (await list(s, "", S.expired)).status === 401 && !("reports" in (await list(s, "", S.expired)).body));
  check("list: a plain object of parameters is accepted too", parseReportQuery({ type: "asset" }).ok);
}

/* ---------- delete ---------- */
{
  const s = await fresh();
  const target = R.a2;
  const verifyBefore = verifyReportPublic(s, { id: target.id, hash: target.content_hash });
  check("before delete: public verification knows the report", verifyBefore.body.known === true);

  const notMine = await deleteReport(s, { report_id: target.id, session: S.bob, now: NOW });
  const missing = await deleteReport(s, { report_id: "rpt_" + "2".repeat(26), session: S.alice, now: NOW });
  check("delete: another user's report and a missing one answer the same 404",
    notMine.status === 404 && missing.status === 404 && JSON.stringify(notMine.body) === JSON.stringify(missing.body));
  check("delete: a reviewer cannot delete a user's report", (await deleteReport(s, { report_id: target.id, session: S.reviewer, now: NOW })).status === 404);
  check("delete: revoked session is 401", (await deleteReport(s, { report_id: target.id, session: S.revoked, now: NOW })).status === 401);

  const d = await deleteReport(s, { report_id: target.id, session: S.alice, now: NOW });
  check("delete: the owner deletes (200 with the time)", d.status === 200 && d.body.deleted && d.body.deleted_at === "2026-12-15T12:00:00.000Z", d);
  const t = await s.getReport(target.id);
  check("delete: only a tombstone stays (no snapshot, inputs, subject or hash)",
    t.deleted_at && ["snapshot", "inputs", "subject", "content_hash"].every((k) => !(k in t)), t);
  check("delete: no longer listed", !(await list(s, "")).body.reports.some((r) => r.id === target.id));
  const again = await deleteReport(s, { report_id: target.id, session: S.alice, now: NOW + 1 });
  check("delete: a second delete is 410 with the first deletion time", again.status === 410 && again.body.deleted_at === d.body.deleted_at, again);

  const ownerRead = await readReport(s, { report_id: target.id, session: S.alice, now: NOW, retained, changes: [] });
  const otherRead = await readReport(s, { report_id: target.id, session: S.bob, now: NOW, retained, changes: [] });
  const revRead = await readReport(s, { report_id: target.id, session: S.reviewer, now: NOW, retained, changes: [] });
  check("after delete: the owner's read is 410 deleted with no content",
    ownerRead.status === 410 && ownerRead.body.error === "deleted" && !("report" in ownerRead.body), ownerRead);
  check("after delete: anyone else's read is the usual 404", otherRead.status === 404 && revRead.status === 404);
  const regen = await regenerateReport(s, { report_id: target.id, session: S.reviewer, now: NOW, retained,
    regenerate: async () => { throw new Error("must not be called"); } });
  check("after delete: regeneration is 404 and never runs", regen.status === 404, regen);
  const verifyAfter = verifyReportPublic(s, { id: target.id, hash: target.content_hash });
  check("after delete: public verification no longer knows the hash", verifyAfter.status === 200 && verifyAfter.body.known === false);
  check("after delete: the id cannot be reused", (await s.insertReport(target)).error === "exists");

  const h = await s.history(`report:${target.id}`);
  const del = h.find((e) => e.entry.action === "delete");
  check("delete: the history entry names the report and actor, not its hash or subject",
    del && del.entry.actor === "u_alice" && !JSON.stringify(del.entry).includes(target.content_hash) && !JSON.stringify(del.entry).includes("w_alice"), h);
  check("delete: chain still verifies", (await s.verifyChain()).ok);
  check("delete: other reports are untouched", (await s.getReport(R.a1.id)).snapshot && verifyReportPublic(s, { id: R.a1.id, hash: R.a1.content_hash }).body.known);
}

/* ---------- failure paths ---------- */
{
  const s = await fresh({ failAppend: (e) => e.action === "delete" });
  const r = await deleteReport(s, { report_id: R.a1.id, session: S.alice, now: NOW });
  check("delete: if the history append fails, nothing is deleted", r.status === 500 && (await s.getReport(R.a1.id)).snapshot, r);

  // Two deletes race: both load the live record, one store delete wins.
  const s2 = await fresh();
  const racing = Object.create(s2);
  const live = await s2.getReport(R.a1.id);
  racing.getReport = async () => live;
  const first = await deleteReport(racing, { report_id: R.a1.id, session: S.alice, now: NOW });
  const second = await deleteReport(racing, { report_id: R.a1.id, session: S.alice, now: NOW + 5 });
  check("delete race: the loser gets 410 and a not_applied entry",
    first.status === 200 && second.status === 410 &&
    (await s2.history(`report:${R.a1.id}`)).map((e) => e.entry.action).join() === "delete,delete,not_applied", { first, second });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
