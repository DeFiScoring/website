// Reviewer persistence and API contract (#232, #234, #235): attribution
// replay, content-hash verification on every read, permitted report reads,
// scoped dispositions, CAS on concurrent writers, append-only hash-chained
// history, and the UI payload examples for session 06.
//
// In-memory store only. Every user, subject, report and incident is invented.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryReviewerStore, checkReviewerStoreContract, GENESIS } from "../worker/lib/reviewer-store.js";
import {
  readReport, verifyReportPublic, regenerateReport, incidentAction, replayAttribution,
  itemAction, recordHistory, inScope, listIncidentQueue, bulkAcknowledge, listReviewItems, submitItem,
  assignIncident, attachReport, incidentReports, readIncident,
} from "../worker/lib/reviewer-api.js";
import { buildReportRecord } from "../worker/lib/report-record.js";
import { groupIncidents, attribute } from "../worker/lib/incidents.js";
import { createItem } from "../worker/lib/review-queue.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const GOLDEN = fileURLToPath(new URL("./fixtures/reviewer-api/payloads.golden.json", import.meta.url));
const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY_MS = 86400_000;
const examples = {};
// List, bulk and producer examples go to their own file: payloads.golden.json
// is pinned byte for byte by test/reviewer-incident.mjs.
const LIST_GOLDEN = fileURLToPath(new URL("./fixtures/reviewer-api/list-payloads.golden.json", import.meta.url));
const listExamples = {};

/* ---------- fixtures ---------- */
let seed = 0;
const rand = () => { const b = new Uint8Array(16); seed++; for (let i = 0; i < 16; i++) b[i] = (seed * 131 + i * 29) & 255; return b; };
const CREATED = "2026-12-01T10:00:00.000Z";
const INPUTS = { snapshot_ids: ["snap_a", "snap_b"], model_versions: ["custody-1"], registry_version: "reg-1" };
const snapshotFor = (inputs, { drift = false } = {}) => ({
  schema_version: "exposure-report/1", status: "partial", generated_at: CREATED,
  subject: { kind: "wallet", id: "w_fixture" },
  holdings: { total_usd: drift ? "1501" : "1500", unpriced_count: 1, rows: [
    { asset: "SYN-A", value_usd: "1000", status: "observed" },
    { asset: "SYN-B", value_usd: "500", status: "observed" },
    { asset: "SYN-C", value_usd: null, status: "unpriced", reason: "no_price" },
  ] },
  model_version: inputs.model_versions[0],
});
const REPORT = buildReportRecord({
  type: "portfolio_exposure", subject: { type: "wallet", id: "w_fixture" }, requested_by: "u_owner",
  created_at: CREATED, inputs: INPUTS, snapshot: snapshotFor(INPUTS),
}, { random: rand }).record;
const TAMPERED = { ...structuredClone(REPORT), id: "rpt_" + "1".repeat(26) };
TAMPERED.snapshot.holdings.total_usd = "9999";

const exp = NOW + 3600_000;
const S = {
  owner: { user_id: "u_owner", role: "user", expires_at: exp },
  stranger: { user_id: "u_other", role: "user", expires_at: exp },
  reviewer: { user_id: "u_rev", role: "reviewer", expires_at: exp, scope: { subjects: ["w_fixture", "ast_stab1"] } },
  reviewer2: { user_id: "u_rev2", role: "reviewer", expires_at: exp, scope: { all: true } },
  outScope: { user_id: "u_rev3", role: "reviewer", expires_at: exp, scope: { subjects: ["ast_other"] } },
  noScope: { user_id: "u_rev4", role: "reviewer", expires_at: exp },
  revoked: { user_id: "u_rev", role: "reviewer", revoked: true, expires_at: exp, scope: { all: true } },
  expired: { user_id: "u_rev", role: "reviewer", expires_at: NOW - 1, scope: { all: true } },
};

// Invented linear model, as in test/incidents.mjs.
const WEIGHTS = { m1: { a: 5, b: 3, c: 2 }, m2: { a: 6, b: 3, c: 2 } };
const DIM = { a: "liquidity", b: "oracle", c: "custody" };
function evaluate(model, inputs) {
  const w = WEIGHTS[model];
  if (!w) throw new Error(`unknown model ${model}`);
  const dimensions = {}; let rating = 300;
  for (const k of Object.keys(w)) { const v = (inputs[k] ?? 0) * w[k]; dimensions[DIM[k]] = v; rating += v; }
  return { rating, dimensions };
}
const obs = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? { value: null, status: "unavailable" } : { value: v, status: "observed" }]));
function snap(id, model, inputs) {
  const usable = Object.fromEntries(Object.entries(inputs).filter(([, v]) => v !== null));
  const { rating, dimensions } = evaluate(model, usable);
  return { snapshot_id: id, model_version: model, rating, dimensions, lineage: { inputs: obs(inputs) } };
}
const BEFORE = snap("snap_0", "m1", { a: 50, b: 40, c: 30 });
const AFTER = snap("snap_1", "m2", { a: 45, b: 40, c: null });
const [INC0] = groupIncidents([
  { id: "ast:rul_x:breached:1", type: "breached", subject: "ast_stab1", at: NOW - 600_000, severity: "warning" },
]);
const INCIDENT = { ...INC0, snapshots: { before: BEFORE, after: AFTER }, attribution: attribute(BEFORE, AFTER, evaluate) };

const authorize = (role, action, type) => role === "reviewer" && type !== "model_card_review_due";
const ITEM = createItem([], { type: "evidence_review_due", subject_id: "ast_stab1", cause_ref: "evd_1@2026-12-01",
  reason: "review-by date reached", source: "evidence", due_at: NOW + 86400_000 }, NOW - 1000).item;

async function freshStore(hooks) {
  const s = new MemoryReviewerStore({ hooks });
  await s.insertReport(REPORT);
  await s.insertIncident(INCIDENT);
  await s.insertItem(ITEM);
  return s;
}

/* ---------- store contract ---------- */
{
  const res = await checkReviewerStoreContract(() => new MemoryReviewerStore(), { validReport: REPORT, tamperedReport: TAMPERED });
  for (const r of res) check("store contract: " + r.name, r.ok, r.detail);
}

/* ---------- #234 permitted report read ---------- */
{
  const s = await freshStore();
  const own = await readReport(s, { report_id: REPORT.id, session: S.owner, now: NOW });
  check("owner reads the report with its verified hash", own.status === 200 && own.body.verification.matches && own.body.report.id === REPORT.id, own.status);
  examples.report_read_owner = own;
  const rev = await readReport(s, { report_id: REPORT.id, session: S.reviewer, now: NOW });
  check("in-scope reviewer reads it", rev.status === 200);
  const stranger = await readReport(s, { report_id: REPORT.id, session: S.stranger, now: NOW });
  const missing = await readReport(s, { report_id: "rpt_" + "2".repeat(26), session: S.stranger, now: NOW });
  check("another user gets 404, identical to a missing report", stranger.status === 404 && JSON.stringify(stranger) === JSON.stringify(missing), stranger);
  examples.report_read_not_permitted = stranger;
  const oos = await readReport(s, { report_id: REPORT.id, session: S.outScope, now: NOW });
  check("out-of-scope reviewer gets 404", oos.status === 404);
  for (const k of ["revoked", "expired"]) {
    const r = await readReport(s, { report_id: REPORT.id, session: S[k], now: NOW });
    check(`${k} session: 401 and no content`, r.status === 401 && !r.body.report, r);
  }
  check("no session: 401", (await readReport(s, { report_id: REPORT.id, session: null, now: NOW })).status === 401);
  const st = await readReport(s, { report_id: REPORT.id, session: S.owner, now: NOW,
    changes: [{ snapshot_id: "snap_a", kind: "corrected", at: "2026-12-05T00:00:00Z", changelog_url: "/changelog#c1" }] });
  check("a later correction to an input shows as status corrected with a banner",
    st.body.status.status === "corrected" && st.body.status.banner.kind === "corrected", st.body.status);
  examples.report_read_corrected = { status: st.status, body: { status: st.body.status } };

  // Tamper with the stored copy behind the store's back.
  s.reports.get(REPORT.id).snapshot.holdings.total_usd = "1";
  const bad = await readReport(s, { report_id: REPORT.id, session: S.owner, now: NOW });
  check("stored content no longer matching its hash → 500, no content", bad.status === 500 && !bad.body.report && bad.body.error === "integrity_check_failed", bad);
  const h = await s.history(`report:${REPORT.id}`);
  check("the integrity failure is recorded in history", h.some((e) => e.entry.action === "integrity_failure"));
  examples.report_integrity_failure = bad;
}

/* ---------- #234 public verify and regeneration ---------- */
{
  const s = await freshStore();
  const yes = verifyReportPublic(s, { id: REPORT.id, hash: REPORT.content_hash });
  check("public verify: known with created_at, no content", yes.status === 200 && yes.body.known && yes.body.created_at === CREATED && Object.keys(yes.body).length === 2, yes);
  const wrongHash = verifyReportPublic(s, { id: REPORT.id, hash: "sha256:" + "a".repeat(64) });
  const unknownId = verifyReportPublic(s, { id: "rpt_" + "3".repeat(26), hash: REPORT.content_hash });
  check("wrong hash and unknown id answer identically", JSON.stringify(wrongHash) === JSON.stringify(unknownId) && wrongHash.body.known === false);
  check("malformed request → 400", verifyReportPublic(s, { id: "x", hash: "y" }).status === 400);
  examples.public_verify_known = yes;
  examples.public_verify_unknown = wrongHash;

  const same = await regenerateReport(s, { report_id: REPORT.id, session: S.reviewer, now: NOW, regenerate: (i) => snapshotFor(i) });
  check("regeneration from stored identifiers matches", same.status === 200 && same.body.matches && same.body.differences.length === 0, same.body);
  const drift = await regenerateReport(s, { report_id: REPORT.id, session: S.reviewer, now: NOW, regenerate: (i) => snapshotFor(i, { drift: true }) });
  check("drift is reported with a JSON-pointer path", drift.body.matches === false &&
    drift.body.differences.some((d) => d.path === "/holdings/total_usd" && d.stored === "1500" && d.regenerated === "1501"), drift.body);
  examples.regenerate_drift = drift;
  const owner = await regenerateReport(s, { report_id: REPORT.id, session: S.owner, now: NOW, regenerate: (i) => snapshotFor(i) });
  check("regeneration is reviewer-only (owner gets 404)", owner.status === 404);
  const gone = await regenerateReport(s, { report_id: REPORT.id, session: S.reviewer, now: NOW, regenerate: (i) => snapshotFor(i), retained: (id) => id !== "snap_b" });
  check("inputs not retained → 409 with the reason", gone.status === 409 && /snap_b/.test(gone.body.reason), gone);
  const hist = await s.history(`report:${REPORT.id}`);
  check("both regenerations are in history with their outcome", hist.filter((e) => e.entry.action === "regenerate").map((e) => e.entry.matches).join() === "true,false");
}

/* ---------- #232 scoped disposition ---------- */
{
  const s = await freshStore();
  const ack = await incidentAction(s, { incident_id: INCIDENT.id, action: { type: "acknowledge" }, session: S.reviewer, if_match: 1, now: NOW });
  check("in-scope reviewer acknowledges (version 2)", ack.status === 200 && ack.body.incident.version === 2, ack);
  const oos = await incidentAction(s, { incident_id: INCIDENT.id, action: { type: "disposition", code: "model_revision", reason: "m2" }, session: S.outScope, if_match: 2, now: NOW });
  check("out-of-scope reviewer → 403 out_of_scope, state unchanged", oos.status === 403 && oos.body.error === "out_of_scope" && (await s.getIncident(INCIDENT.id)).version === 2, oos);
  examples.incident_out_of_scope = oos;
  const ns = await incidentAction(s, { incident_id: INCIDENT.id, action: { type: "acknowledge" }, session: S.noScope, if_match: 2, now: NOW });
  check("a reviewer with no scope is refused, not defaulted to all", ns.status === 403);
  const user = await incidentAction(s, { incident_id: INCIDENT.id, action: { type: "acknowledge" }, session: S.owner, if_match: 2, now: NOW });
  check("a non-reviewer gets 404 (existence not disclosed)", user.status === 404);
  const noCode = await incidentAction(s, { incident_id: INCIDENT.id, action: { type: "disposition", reason: "x" }, session: S.reviewer, if_match: 2, now: NOW });
  check("disposition without a code → 422", noCode.status === 422 && noCode.body.error === "code_required");
  const stale = await incidentAction(s, { incident_id: INCIDENT.id, action: { type: "disposition", code: "model_revision", reason: "m2 weights" }, session: S.reviewer, if_match: 1, now: NOW });
  check("stale If-Match → 409 with the current version", stale.status === 409 && stale.body.current_version === 2, stale);
  const disp = await incidentAction(s, { incident_id: INCIDENT.id, action: { type: "disposition", code: "model_revision", reason: "m2 weights" }, session: S.reviewer, if_match: 2, now: NOW + 1 });
  check("disposition recorded (version 3, dispositioned)", disp.status === 200 && disp.body.incident.status === "dispositioned" && disp.body.incident.dispositions.length === 1, disp);
  examples.incident_dispositioned = disp;

  const h = await recordHistory(s, { ref: `incident:${INCIDENT.id}`, session: S.reviewer2, now: NOW });
  const acts = h.body.entries.map((e) => e.entry.refused ? `refused:${e.entry.refused}` : e.entry.action);
  check("history holds every change and every refusal, in order",
    acts.join() === "acknowledge,refused:out_of_scope,refused:out_of_scope,refused:not_found,refused:code_required,refused:stale_version,disposition", acts);
  check("history chain verifies", h.body.chain.ok && h.body.entries[0].prev_hash !== undefined);
  examples.incident_history = h;
  check("history is reviewer-only", (await recordHistory(s, { ref: `incident:${INCIDENT.id}`, session: S.owner, now: NOW })).status === 404);

  // Tampering with any stored entry breaks the chain at that entry.
  const i = s.log.findIndex((e) => e.entry.action === "acknowledge");
  s.log[i] = Object.freeze({ ...s.log[i], entry: { ...s.log[i].entry, actor: "u_someone_else" } });
  const v = await s.verifyChain();
  check("a rewritten history entry is detected", !v.ok && v.broken_at === s.log[i].seq, v);
}

/* ---------- #232 concurrent reviewers ---------- */
{
  let release; const gate = new Promise((r) => { release = r; });
  let first = true;
  const s = await freshStore({ beforeCas: async (kind) => { if (kind === "incident" && first) { first = false; await gate; } } });
  const pA = incidentAction(s, { incident_id: INCIDENT.id, action: { type: "acknowledge" }, session: S.reviewer, if_match: 1, now: NOW });
  await new Promise((r) => setImmediate(r));
  const b = await incidentAction(s, { incident_id: INCIDENT.id, action: { type: "disposition", code: "false_positive", reason: "duplicate rule" }, session: S.reviewer2, if_match: 1, now: NOW });
  release();
  const a = await pA;
  check("two reviewers on one version: exactly one wins", [a.status, b.status].sort().join() === "200,409", [a.status, b.status]);
  const h = await s.history(`incident:${INCIDENT.id}`);
  check("the loser's audit entry is followed by not_applied, never silently kept",
    h.some((e) => e.entry.action === "not_applied" && e.entry.reason === "concurrent_update"), h.map((e) => e.entry.action));
  check("stored incident is the winner's (version 2)", (await s.getIncident(INCIDENT.id)).version === 2);
}

/* ---------- #232 attribution replay ---------- */
{
  const s = await freshStore();
  const r = await replayAttribution(s, { incident_id: INCIDENT.id, session: S.reviewer, now: NOW, evaluate });
  check("attribution replays from stored snapshots and matches", r.status === 200 && r.body.matches === true, r.body);
  check("components sum to the total", r.body.replayed.model_delta + r.body.replayed.coverage_delta + r.body.replayed.input_delta === r.body.replayed.total_delta, r.body.replayed);
  examples.attribution_replay = r;
  WEIGHTS.m2.b = 3.5;   // the model changed after the incident was attributed
  const changed = await replayAttribution(s, { incident_id: INCIDENT.id, session: S.reviewer, now: NOW, evaluate });
  WEIGHTS.m2.b = 3;
  check("a changed model no longer reproduces: replay is unavailable, matches false",
    changed.body.matches === false && changed.body.replayed.status === "unavailable", changed.body.replayed);
  const s2 = new MemoryReviewerStore();
  await s2.insertIncident({ ...INC0 });
  const none = await replayAttribution(s2, { incident_id: INC0.id, session: S.reviewer, now: NOW, evaluate });
  check("no stored snapshots → unavailable with a reason, no numbers", none.body.status === "unavailable" && none.body.matches === null, none.body);
  check("replay is scoped", (await replayAttribution(s, { incident_id: INCIDENT.id, session: S.outScope, now: NOW, evaluate })).status === 404);
}

/* ---------- #235 review item through the store ---------- */
{
  const s = await freshStore();
  const claim = await itemAction(s, { item_id: ITEM.id, action: { type: "claim" }, session: S.reviewer, if_match: 1, now: NOW, authorize });
  check("claim commits version 2 with the holder", claim.status === 200 && claim.body.item.holder === "u_rev", claim);
  const other = await itemAction(s, { item_id: ITEM.id, action: { type: "resolve", resolved_by: { kind: "evidence", id: "evd_2" } }, session: S.reviewer2, if_match: 2, now: NOW, authorize });
  check("another reviewer cannot resolve a claimed item", other.status === 409 && other.body.error === "claimed_by_other", other);
  const noLink = await itemAction(s, { item_id: ITEM.id, action: { type: "resolve" }, session: S.reviewer, if_match: 2, now: NOW, authorize });
  check("resolve without a link → 422", noLink.status === 422);
  const done = await itemAction(s, { item_id: ITEM.id, action: { type: "resolve", resolved_by: { kind: "evidence", id: "evd_2" } }, session: S.reviewer, if_match: 2, now: NOW, authorize });
  check("holder resolves with a link", done.status === 200 && done.body.item.state === "resolved" && done.body.item.resolution.id === "evd_2", done);
  examples.item_resolved = done;
  const h = await s.history(`item:${ITEM.id}`);
  check("item history: claim, two refusals, resolve",
    h.map((e) => e.entry.refused ? "refused" : e.entry.action).join() === "claim,refused,refused,resolve", h.map((e) => e.entry));

  const failing = await freshStore({ failAppend: (e) => e.item_id && !e.refused });
  const r = await itemAction(failing, { item_id: ITEM.id, action: { type: "claim" }, session: S.reviewer, if_match: 1, now: NOW, authorize });
  check("if the history append fails, the change is refused and nothing is stored",
    r.status === 500 && (await failing.getItem(ITEM.id)).version === 1, r);
}

/* ---------- #232 incident queue: list, filter, sort, cursor ---------- */
{
  const H = 3600_000;
  const inc = (n, extra) => ({ id: `inc_${String(n).padStart(2, "0")}`, subject: "ast_stab1", kind: "rating", severity: "warning",
    opened_at: NOW - n * H, last_event_at: NOW - n * H, event_ids: [`ev_${n}`], status: "open", version: 1,
    history: [], dispositions: [], ...extra });
  const LIST = [
    inc(1, { severity: "critical", attribution: { status: "complete" }, class: "stablecoin" }),
    inc(2, { status: "acknowledged", assignee: "u_rev" }),
    inc(3, { subject: "w_fixture", attribution: { status: "unavailable" } }),
    inc(4, { subject: "dep_other", severity: "info" }),            // outside S.reviewer's scope
    inc(5, { opened_at: NOW - 1 * H, severity: "info" }),          // same opened_at as inc_01: id breaks the tie
    inc(6, { status: "dispositioned", event_ids: ["a", "b", "c"] }),
    inc(7, { subject: "ast_secret", severity: "critical" }),       // outside S.reviewer's scope
  ];
  const s = new MemoryReviewerStore();
  for (const i of LIST) await s.insertIncident(i);
  const q = (params, session = S.reviewer) => listIncidentQueue(s, { params: new URLSearchParams(params), session, now: NOW });

  check("incident list: ordinary user 403 with no rows; revoked and expired 401",
    (await q("", S.owner)).status === 403 && !("incidents" in (await q("", S.owner)).body) &&
    (await q("", S.revoked)).status === 401 && (await q("", S.expired)).status === 401);
  const all = await q("");
  check("incident list: only in-scope incidents are listed and counted",
    all.status === 200 && all.body.matched === 5 && !all.body.incidents.some((r) => ["inc_04", "inc_07"].includes(r.id)), all.body);
  check("incident list: default sort is newest first with the id breaking ties",
    all.body.incidents.map((r) => r.id).join() === "inc_01,inc_05,inc_02,inc_03,inc_06", all.body.incidents.map((r) => r.id));
  check("incident list rows carry no events, history or disposition text",
    all.body.incidents.every((r) => !("history" in r) && !("dispositions" in r) && !("event_ids" in r)) &&
    all.body.incidents.find((r) => r.id === "inc_06").event_count === 3);
  check("incident list: subject type comes from the id prefix; unknown prefixes are 'other'",
    all.body.incidents.find((r) => r.id === "inc_01").subject.type === "asset" &&
    all.body.incidents.find((r) => r.id === "inc_03").subject.type === "other");
  listExamples.incident_list = all;

  const ids = async (p, sess) => (await q(p, sess)).body.incidents.map((r) => r.id).join();
  check("incident filters: status", (await ids("status=open")) === "inc_01,inc_05,inc_03");
  check("incident filters: status list", (await ids("status=acknowledged,dispositioned")) === "inc_02,inc_06");
  check("incident filters: severity", (await ids("severity=critical")) === "inc_01");
  check("incident filters: attribution, with 'none' for no attribution",
    (await ids("attribution=unavailable")) === "inc_03" && (await ids("attribution=none")) === "inc_05,inc_02,inc_06");
  check("incident filters: assignee id and 'none'",
    (await ids("assignee=u_rev")) === "inc_02" && (await ids("assignee=none")) === "inc_01,inc_05,inc_03,inc_06");
  check("incident filters: class and subject type",
    (await ids("class=stablecoin")) === "inc_01" && (await ids("subject_type=other")) === "inc_03");
  check("incident filters: min age", (await ids(`min_age_ms=${3 * H}`)) === "inc_03,inc_06");
  check("incident filters: no match is an empty list, not an error",
    (await q("severity=critical&status=dispositioned")).status === 200 && (await ids("severity=critical&status=dispositioned")) === "");
  check("incident sort: -severity, then id", (await ids("sort=-severity")) === "inc_01,inc_02,inc_03,inc_06,inc_05");
  check("incident sort: oldest first", (await ids("sort=opened_at")) === "inc_06,inc_03,inc_02,inc_01,inc_05");

  const e = async (p) => { const r = await q(p); return `${r.status}:${r.body.error}:${r.body.field}`; };
  check("incident query: unknown parameter is 400 naming it", (await e("stauts=open")) === "400:unknown_parameter:stauts");
  check("incident query: bad value is 400", (await e("status=closed")) === "400:invalid_parameter:status");
  check("incident query: limit outside 1..100 is 400",
    (await e("limit=0")) === "400:invalid_parameter:limit" && (await e("limit=101")) === "400:invalid_parameter:limit");
  check("incident query: a repeated parameter is 400", (await e("status=open&status=acknowledged")) === "400:repeated_parameter:status");
  check("incident query: a cursor that does not decode is 400", (await e("cursor=%%%")) === "400:invalid_cursor:cursor");

  // Walk the queue two at a time.
  const walk = async (sort) => {
    const seen = []; let cursor = null; let pages = 0;
    do {
      const r = await q(`sort=${sort}&limit=2` + (cursor ? `&cursor=${cursor}` : ""));
      seen.push(...r.body.incidents.map((x) => x.id)); cursor = r.body.next_cursor; pages++;
    } while (cursor && pages < 10);
    return { seen: seen.join(), pages };
  };
  const w = await walk("-opened_at");
  check("incident cursor: pages of two give the full list once, in order", w.seen === "inc_01,inc_05,inc_02,inc_03,inc_06" && w.pages === 3, w);
  check("incident cursor: same for -severity", (await walk("-severity")).seen === "inc_01,inc_02,inc_03,inc_06,inc_05");
  const p1 = await q("limit=2");
  check("incident cursor: reused with another sort is 400",
    (await e(`sort=-severity&cursor=${p1.body.next_cursor}`)) === "400:cursor_sort_mismatch:cursor");
  await s.insertIncident(inc(0, { id: "inc_new", opened_at: NOW }));
  const p2 = await q(`limit=2&cursor=${p1.body.next_cursor}`);
  check("incident cursor: a newer incident arriving between pages does not shift page two",
    p2.body.incidents.map((r) => r.id).join() === "inc_02,inc_03", p2.body);
}

/* ---------- #232 bulk acknowledge ---------- */
{
  const s = new MemoryReviewerStore();
  const base = { kind: "rating", severity: "warning", opened_at: NOW - 3600_000, event_ids: ["e"], status: "open", version: 1, history: [], dispositions: [] };
  for (const [id, subject, extra] of [["inc_a", "ast_stab1", {}], ["inc_b", "ast_stab1", { version: 3 }], ["inc_c", "ast_hidden", {}], ["inc_d", "w_fixture", { status: "dispositioned" }]]) {
    await s.insertIncident({ ...base, id, subject, ...extra });
  }
  const bulk = (targets, session = S.reviewer) => bulkAcknowledge(s, { targets, session, now: NOW });
  const r = await bulk([{ id: "inc_a", if_match: 1 }, { id: "inc_b", if_match: 1 }, { id: "inc_c", if_match: 1 }, { id: "inc_d", if_match: 1 }, { id: "inc_zz", if_match: 1 }]);
  check("bulk acknowledge: each target is decided on its own (207 when some are refused)",
    r.status === 207 && r.body.applied === 1 && r.body.refused === 4 &&
    r.body.results.map((x) => `${x.id}:${x.status}:${x.error ?? x.incident_status}`).join() ===
      "inc_a:200:acknowledged,inc_b:409:stale_version,inc_c:403:out_of_scope,inc_d:409:invalid_transition,inc_zz:404:not_found", r.body);
  listExamples.bulk_acknowledge = r;
  check("bulk acknowledge: every target, applied or refused, has a history entry",
    (await s.history("incident:inc_a")).length === 1 && (await s.history("incident:inc_b")).length === 1 &&
    (await s.history("incident:inc_c")).length === 1 && (await s.history("incident:inc_zz")).length === 1);
  check("bulk acknowledge: refused targets are unchanged",
    (await s.getIncident("inc_b")).status === "open" && (await s.getIncident("inc_d")).status === "dispositioned");
  const before = (await s.verifyChain()).length;
  const dup = await bulk([{ id: "inc_b", if_match: 3 }, { id: "inc_b", if_match: 3 }]);
  check("bulk acknowledge: duplicate ids are 400 and nothing is applied",
    dup.status === 400 && (await s.getIncident("inc_b")).status === "open" && (await s.verifyChain()).length === before, dup);
  check("bulk acknowledge: empty, oversized and non-reviewer requests are refused",
    (await bulk([])).status === 422 &&
    (await bulk(Array.from({ length: 51 }, (_, i) => ({ id: `inc_${i}`, if_match: 1 })))).body.error === "too_many_targets" &&
    (await bulk([{ id: "inc_b", if_match: 3 }], S.owner)).status === 403 && (await s.getIncident("inc_b")).status === "open");
  const all = await bulk([{ id: "inc_b", if_match: 3 }]);
  check("bulk acknowledge: all applied is 200", all.status === 200 && all.body.applied === 1, all.body);
}

/* ---------- #235 review queue list ---------- */
{
  const DAY = 86400_000;
  const s = new MemoryReviewerStore();
  const mk = (n, type, extra = {}) => ({ id: `rqi_${n}`, type, subject_id: `ast_q${n}`, cause_key: `${type}|ast_q${n}|c${n}`,
    reason: "fixture", source: "fixture", links: {}, created_at: NOW - n * DAY, due_at: null, state: "open", holder: null,
    resolution: null, version: 1, ...extra });
  for (const it of [
    mk(1, "evidence_review_due", { due_at: NOW + DAY }),
    mk(2, "override_expiring", { due_at: NOW - DAY }),                        // overdue
    mk(3, "correction_request", { state: "claimed", holder: "u_rev" }),
    mk(4, "model_card_review_due", { due_at: NOW + 2 * DAY }),                // reviewer cannot act
    mk(5, "reconciliation_finding", { state: "resolved", resolution: { kind: "evidence", id: "evd_9" } }),
    mk(6, "withheld_missing_fact", { state: "claimed", holder: "u_rev2", due_at: NOW - 2 * DAY }),
  ]) await s.insertItem(it);
  const q = (params, session = S.reviewer) => listReviewItems(s, { params: new URLSearchParams(params), session, now: NOW, authorize });
  const ids = async (p, sess) => (await q(p, sess)).body.items.map((r) => r.id).join();

  check("item list: a role that can act on no item type gets 403; revoked 401",
    (await q("", S.owner)).status === 403 && (await q("", S.revoked)).status === 401);
  const def = await q("");
  check("item list: default is the active queue, oldest first",
    def.status === 200 && def.body.items.map((r) => r.id).join() === "rqi_6,rqi_4,rqi_3,rqi_2,rqi_1" && def.body.matched === 5, def.body);
  const mc = def.body.items.find((r) => r.id === "rqi_4");
  check("item list: an item the role cannot act on is shown, not actionable, with the reason",
    mc && mc.permissions.claim === false && /cannot act on model_card_review_due/.test(mc.permissions.reason));
  listExamples.item_list = def;
  const held = def.body.items.find((r) => r.id === "rqi_6"), mineRow = def.body.items.find((r) => r.id === "rqi_3");
  check("item list: an item another reviewer holds is not actionable, reason claimed_by_other with the holder; my own claim is",
    !held.permissions.actionable && held.permissions.actions.resolve.reason === "claimed_by_other" && held.permissions.actions.resolve.holder === "u_rev2" &&
    mineRow.permissions.actionable && mineRow.permissions.actions.resolve.allowed, [held.permissions, mineRow.permissions]);
  const withLookups = await listReviewItems(s, { params: new URLSearchParams("subject_id=ast_q1"), session: S.reviewer, now: NOW, authorize,
    registry: (id) => (id === "ast_q1" ? { status: "merged", merged_into: "ast_q9" } : null),
    evidenceLookup: () => ({ status: "superseded", superseded_by: "evd_2" }) });
  const lk = withLookups.body.items[0];
  check("item list: with the lookups injected, a row shows its merged subject; rows without lookups carry neither field",
    lk.subject.status === "merged" && lk.subject.merged_into === "ast_q9" && lk.linked_evidence === null &&
    !("subject" in def.body.items[0]) && !("linked_evidence" in def.body.items[0]), lk);
  check("item list: resolved items only when asked", (await ids("state=resolved")) === "rqi_5");
  check("item list: sort by due date puts items with no due date last",
    (await ids("sort=due")) === "rqi_6,rqi_2,rqi_1,rqi_4,rqi_3");
  check("item list: overdue", (await ids("overdue=true")) === "rqi_6,rqi_2" && (await ids("overdue=false")) === "rqi_4,rqi_3,rqi_1");
  check("item list: holder me, none and a named reviewer",
    (await ids("holder=me")) === "rqi_3" && (await ids("holder=none")) === "rqi_4,rqi_2,rqi_1" && (await ids("holder=u_rev2")) === "rqi_6");
  check("item list: type and subject filters",
    (await ids("type=override_expiring,correction_request")) === "rqi_3,rqi_2" && (await ids("subject_id=ast_q1")) === "rqi_1");
  const r1 = await q("limit=2");
  const r2 = await q(`limit=2&cursor=${r1.body.next_cursor}`);
  const r3 = await q(`limit=2&cursor=${r2.body.next_cursor}`);
  check("item list: cursor walks the queue without gaps or repeats",
    [...r1.body.items, ...r2.body.items, ...r3.body.items].map((r) => r.id).join() === "rqi_6,rqi_4,rqi_3,rqi_2,rqi_1" && r3.body.next_cursor === null);
  check("item list: bad parameters are 400",
    (await q("overdue=yes")).body.field === "overdue" && (await q("sort=priority")).body.error === "invalid_parameter" &&
    (await q(`sort=due&cursor=${r1.body.next_cursor}`)).body.error === "cursor_sort_mismatch");
}

/* ---------- #235 the one producer contract through the store ---------- */
{
  const s = await freshStore();
  const REQ = { type: "evidence_review_due", subject_id: "ast_p1", cause_ref: "evd_1@100", reason: "evidence reached its review-by date", source: "evidence", due_at: NOW };
  const a = await submitItem(s, { request: REQ, now: NOW });
  const b = await submitItem(s, { request: REQ, now: NOW + 60_000 });
  check("producer: first submission creates (201), a repeat of the cause returns the same item (200)",
    a.status === 201 && a.body.created && b.status === 200 && !b.body.created && b.body.item.id === a.body.item.id, { a, b });
  check("producer: the creation is in the item's history with the producer as actor",
    (await s.history(`item:${a.body.item.id}`)).map((e) => `${e.entry.action}:${e.entry.actor}`).join() === "create:producer:evidence");
  listExamples.item_submitted = a;

  // Two producers read the queue at the same moment: both see no item.
  let first = true;
  const racing = Object.create(s);
  racing.scanItems = async () => (first ? ((first = false), []) : s.scanItems());
  const c = await submitItem(racing, { request: REQ, now: NOW + 120_000 });
  const active = (await s.scanItems()).filter((i) => i.cause_key === a.body.item.cause_key && ["open", "claimed"].includes(i.state));
  check("producer: a producer that loses the insert race gets the winner's item; one active item remains",
    c.status === 200 && !c.body.created && c.body.item.id === a.body.item.id && active.length === 1, { c, active });
  check("producer: the lost insert is recorded as not applied",
    (await s.history(`item:${c.body.item.id}`)).length === 1 &&
    (await s.verifyChain()).length === 3 && s.log[2].entry.action === "not_applied");

  await itemAction(s, { item_id: a.body.item.id, action: { type: "claim" }, session: S.reviewer, if_match: 1, now: NOW, authorize });
  await itemAction(s, { item_id: a.body.item.id, action: { type: "resolve", resolved_by: { kind: "evidence", id: "evd_2" } }, session: S.reviewer, if_match: 2, now: NOW, authorize });
  const d = await submitItem(s, { request: REQ, now: NOW + DAY_MS });
  check("producer: once resolved, the same cause can open a new item", d.status === 201 && d.body.item.id !== a.body.item.id, d);
  check("producer: an invalid request is 422", (await submitItem(s, { request: { ...REQ, type: "gossip" }, now: NOW })).status === 422);
  const failing = await freshStore({ failAppend: (e) => e.action === "create" });
  const f = await submitItem(failing, { request: { ...REQ, subject_id: "ast_p9" }, now: NOW });
  check("producer: if the history append fails, nothing is inserted",
    f.status === 500 && !(await failing.scanItems()).some((i) => i.subject_id === "ast_p9"), f);
}

/* ---------- #232 incident detail read ---------- */
{
  const s = await freshStore();
  const r = await readIncident(s, { incident_id: INCIDENT.id, session: S.reviewer, now: NOW });
  check("detail read: an in-scope reviewer gets the incident with version, attribution, assignee (null) and reports ([])",
    r.status === 200 && r.body.incident.id === INCIDENT.id && r.body.incident.version === 1 && r.body.incident.assignee === null &&
    Array.isArray(r.body.incident.reports) && r.body.incident.attribution.status === INCIDENT.attribution.status, r);
  const denied = await Promise.all(["owner", "outScope", "noScope"].map((w) => readIncident(s, { incident_id: INCIDENT.id, session: S[w], now: NOW })));
  const missing = await readIncident(s, { incident_id: "inc_missing", session: S.reviewer, now: NOW });
  check("detail read: non-reviewer, out of scope and no scope get the same 404 as a missing id",
    denied.every((d) => d.status === 404 && JSON.stringify(d.body) === JSON.stringify(missing.body)), denied);
  check("detail read: revoked and expired sessions are 401",
    (await readIncident(s, { incident_id: INCIDENT.id, session: S.revoked, now: NOW })).status === 401 &&
    (await readIncident(s, { incident_id: INCIDENT.id, session: S.expired, now: NOW })).status === 401);
}

/* ---------- #232/#225 assignment through the store ---------- */
{
  const s = await freshStore();
  const id = INCIDENT.id;
  const a = await assignIncident(s, { incident_id: id, assignee: "u_rev", session: S.reviewer, if_match: 1, now: NOW });
  check("assign: an in-scope reviewer assigns themselves (default self_only); stored with CAS",
    a.status === 200 && (await s.getIncident(id)).assignee === "u_rev" && (await s.getIncident(id)).version === 2, a);
  const listed = await listIncidentQueue(s, { params: { assignee: "u_rev" }, session: S.reviewer, now: NOW });
  check("assign: the queue's assignee filter now finds it", listed.body.incidents.map((r) => r.id).join() === id, listed.body);
  const other = await assignIncident(s, { incident_id: id, assignee: "u_rev2", session: S.reviewer2, if_match: 2, now: NOW });
  check("assign (self_only): another reviewer cannot take it over (409 assigned_to_other)", other.status === 409 && other.body.error === "assigned_to_other", other);
  const stale = await assignIncident(s, { incident_id: id, assignee: null, session: S.reviewer, if_match: 1, now: NOW });
  check("assign: a stale If-Match is 409 stale_version", stale.status === 409 && stale.body.error === "stale_version", stale);
  for (const who of ["owner", "revoked", "expired", "outScope"]) {
    const r = await assignIncident(s, { incident_id: id, assignee: S[who].user_id, session: S[who], if_match: 2, now: NOW });
    check(`assign: ${who} session refused (${r.status}) with no incident data`, [401, 403, 404].includes(r.status) && !("incident" in r.body), r);
  }
  const h = await recordHistory(s, { ref: `incident:${id}`, session: S.reviewer, now: NOW });
  const actions = h.body.entries.map((e) => e.entry.action + (e.entry.refused ? ":" + e.entry.refused : ""));
  check("assign: the assignment and every refusal are in the hash-chained history",
    actions[0] === "assign" && actions.includes("assign:assigned_to_other") && actions.includes("assign:stale_version") && h.body.chain.ok, actions);
  // Two reviewers race under any_reviewer: one commit wins.
  const race = await freshStore({ beforeCas: async () => { race.hooks.beforeCas = null; await assignIncident(race, {
    incident_id: id, assignee: "u_rev2", session: S.reviewer2, if_match: 1, now: NOW, assign_policy: "any_reviewer", isAssignable: () => true }); } });
  const lost = await assignIncident(race, { incident_id: id, assignee: "u_rev", session: S.reviewer, if_match: 1, now: NOW,
    assign_policy: "any_reviewer", isAssignable: () => true });
  check("assign: concurrent assignment → one winner, the other 409 with a not_applied entry",
    lost.status === 409 && (await race.getIncident(id)).assignee === "u_rev2" &&
    (await race.history(`incident:${id}`)).some((e) => e.entry.action === "not_applied"), lost);
}

/* ---------- #232/#234 attaching a stored report to an incident ---------- */
{
  let n = 0;
  const rnd = () => { n++; const b = new Uint8Array(16); for (let i = 0; i < 16; i++) b[i] = (n * 61 + i * 17 + 7) & 255; return b; };
  const incInputs = { incident_id: INCIDENT.id, snapshot_ids: ["snap_0", "snap_1"], model_versions: ["m1", "m2"] };
  const mk = (over = {}) => buildReportRecord({ type: "incident", subject: { type: "asset", id: "ast_stab1" }, requested_by: "u_rev",
    created_at: CREATED, inputs: incInputs, snapshot: { schema_version: "incident-report/1", attribution: INCIDENT.attribution }, ...over }, { random: rnd }).record;
  const R1 = mk();
  const NOT_FOR = mk({ inputs: { ...incInputs, incident_id: "inc_elsewhere" } });
  const s = await freshStore();
  for (const r of [R1, NOT_FOR]) await s.insertReport(r);
  const id = INCIDENT.id;
  const ok = await attachReport(s, { incident_id: id, report_id: R1.id, session: S.reviewer, if_match: 1, now: NOW });
  const stored = await s.getIncident(id);
  check("attach: incident → report link stored with the report's content hash",
    ok.status === 200 && stored.version === 2 && stored.reports.length === 1 &&
    stored.reports[0].report_id === R1.id && stored.reports[0].content_hash === R1.content_hash, ok);
  const rh = await s.history(`report:${R1.id}`);
  check("attach: report → incident link: the report names the incident in its hashed inputs, and its history records the attachment",
    R1.inputs.incident_id === id && rh.some((e) => e.entry.action === "attach_to_incident" && e.entry.incident_id === id));
  const hist = await (await import("../worker/lib/report-history.js")).listReports(s, { params: { incident: id }, session: S.reviewer, now: NOW });
  check("attach: the report appears in its owner's export history under the incident id", hist.body.reports.map((r) => r.id).join() === R1.id, hist.body);
  check("attach: a report naming another incident is 422 report_not_for_incident",
    (await attachReport(s, { incident_id: id, report_id: NOT_FOR.id, session: S.reviewer, if_match: 2, now: NOW })).body.error === "report_not_for_incident");
  check("attach: the same report twice is 409 already_attached",
    (await attachReport(s, { incident_id: id, report_id: R1.id, session: S.reviewer, if_match: 2, now: NOW })).body.error === "already_attached");
  check("attach: a report the reviewer may not read reads as not found (portfolio report of another user, out of scope)",
    (await attachReport(s, { incident_id: id, report_id: REPORT.id, session: { ...S.reviewer, scope: { subjects: ["ast_stab1"] } }, if_match: 2, now: NOW })).body.error === "report_not_found");
  check("attach: ordinary, revoked and expired sessions are refused",
    (await Promise.all(["owner", "revoked", "expired"].map((w) => attachReport(s, { incident_id: id, report_id: R1.id, session: S[w], if_match: 2, now: NOW }))))
      .every((r) => [401, 404].includes(r.status) && !("incident" in r.body)));
  check("attach: a refused attach leaves a not_applied entry on the report side",
    (await s.history(`report:${NOT_FOR.id}`)).map((e) => e.entry.action).join() === "attach_to_incident,not_applied");

  // A tampered stored report is never attached.
  const t = await freshStore();
  const R2 = mk();
  await t.insertReport(R2);
  t.reports.get(R2.id).snapshot.attribution = { tampered: true };
  const bad = await attachReport(t, { incident_id: id, report_id: R2.id, session: S.reviewer, if_match: 1, now: NOW });
  check("attach: a stored report that fails its hash is refused (500 integrity_check_failed) and not linked",
    bad.status === 500 && bad.body.error === "integrity_check_failed" && !(await t.getIncident(id)).reports, bad);

  // Re-verified on every read.
  const v1 = await incidentReports(s, { incident_id: id, session: S.reviewer, now: NOW });
  check("incident reports: attached report verified against its attached hash", v1.status === 200 &&
    v1.body.reports.length === 1 && v1.body.reports[0].status === "verified" && v1.body.reports[0].created_at === CREATED, v1.body);
  s.reports.get(R1.id).snapshot.attribution = { tampered: true };
  check("incident reports: a stored report altered after attachment reads hash_mismatch",
    (await incidentReports(s, { incident_id: id, session: S.reviewer, now: NOW })).body.reports[0].status === "hash_mismatch");
  const d = await freshStore();
  const R3 = mk();
  await d.insertReport(R3);
  await attachReport(d, { incident_id: id, report_id: R3.id, session: S.reviewer, if_match: 1, now: NOW });
  const { deleteReport } = await import("../worker/lib/report-history.js");
  await deleteReport(d, { report_id: R3.id, session: { ...S.reviewer, scope: undefined }, now: NOW });
  const v3 = await incidentReports(d, { incident_id: id, session: S.reviewer, now: NOW });
  check("incident reports: a report its owner deleted reads 'deleted' (no silent dangling id, no content)",
    v3.body.reports[0].status === "deleted" && v3.body.reports[0].created_at === null, v3.body);
  check("incident reports: out-of-scope and non-reviewer reads are 404",
    (await incidentReports(s, { incident_id: id, session: S.outScope, now: NOW })).status === 404 &&
    (await incidentReports(s, { incident_id: id, session: S.owner, now: NOW })).status === 404);
}

/* ---------- helpers ---------- */
check("inScope: all, listed, unlisted, missing", inScope(S.reviewer2, "x") && inScope(S.reviewer, "ast_stab1") && !inScope(S.reviewer, "x") && !inScope(S.noScope, "x"));
check("genesis hash is fixed", GENESIS === "sha256:" + "0".repeat(64));

/* ---------- payload examples for session 06 ---------- */
{
  const text = JSON.stringify(examples, null, 2) + "\n";
  if (process.env.UPDATE_GOLDEN === "1") { mkdirSync(dirname(GOLDEN), { recursive: true }); writeFileSync(GOLDEN, text); }
  let golden = null;
  try { golden = readFileSync(GOLDEN, "utf8"); } catch {}
  check("UI payload examples match the committed file", golden === text, golden == null ? "missing: run with UPDATE_GOLDEN=1" : "differs");
}
{
  const text = JSON.stringify(listExamples, null, 2) + "\n";
  if (process.env.UPDATE_GOLDEN === "1") writeFileSync(LIST_GOLDEN, text);
  let golden = null;
  try { golden = readFileSync(LIST_GOLDEN, "utf8"); } catch {}
  check("list, bulk and producer payload examples match the committed file", golden === text, golden == null ? "missing: run with UPDATE_GOLDEN=1" : "differs");
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
