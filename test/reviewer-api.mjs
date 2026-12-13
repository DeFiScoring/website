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
  itemAction, recordHistory, inScope,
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
const examples = {};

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

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
