/* Corrections intake, steward actions and public log (#158).
 *
 * Synthetic requests only, over the #152 lifecycle fixtures. Drives
 * worker/lib/corrections.js and worker/handlers/v1/corrections.js directly
 * (router registration goes through #200).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import {
  validateRequest, submitRequest, stewardAction, withdraw, currentState, subjectMarker, publicLog,
  requestTrace, metrics, stewardQueue, CorrectionsUnavailable, POLICY_URL, FIELDS, STATES,
} from "../worker/lib/corrections.js";
import { resolvePublished } from "./lib/published-url.mjs";
import { handleV1Corrections } from "../worker/handlers/v1/corrections.js";
import { respond, errorBody } from "../worker/lib/read-envelope.js";
import { handleV1Directory } from "../worker/handlers/v1/assets.js";
import { applyEvent, nameAt } from "../worker/lib/registry-lifecycle.js";
import { createEntity, addRelationship } from "../worker/lib/registry.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}
const FX = Object.fromEntries(["01-ticker-collision", "03-redenomination"].map((n) =>
  [n, JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/registry-lifecycle", `${n}.json`), "utf8"))]));
const DAY = 86400000, T0 = 1700000000000, NOW = T0 + 30 * DAY;
const CONTACT = "reporter-private@example.invalid";

const db = new D1(path.join(root, "migrations"));
for (const n of Object.keys(FX)) for (const e of FX[n].events) await applyEvent(db, e);
const A1 = FX["01-ticker-collision"].ids.A, B1 = FX["01-ticker-collision"].ids.B;
const TOMB = FX["03-redenomination"].ids.A;
const E = "ent_" + "4".repeat(26);
const prov = (t, tag) => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:corrections#${tag}` });
await createEntity(db, { id: E, kind: "issuer", validFrom: T0 }, prov(T0, "e"), { reason: "issuer", eventKey: "corr:e" });
await addRelationship(db, { kind: "issued_by", fromId: A1, toId: E, validFrom: T0 }, prov(T0, "r"), { reason: "issuer link", eventKey: "corr:r" });

const limiter = (blocked = false) => async () => (blocked ? new Response("slow down", { status: 429 }) : null);
async function call(method, url, { body, rateLimit = limiter(), env = { HEALTH_DB: db }, now = NOW } = {}) {
  const req = new Request("https://defiscoring.test" + url, { method, body: body == null ? undefined : typeof body === "string" ? body : JSON.stringify(body), headers: body ? { "content-type": "application/json" } : {} });
  const res = await handleV1Corrections(req, env, { now: () => now, rateLimit });
  if (!res) return null;
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : null };
}
const publicTexts = [];
const track = (r) => { if (r?.text) publicTexts.push(r.text); return r; };

/* ---------- validation ---------- */
check("a payload with an unknown field is invalid", !validateRequest({ subject_id: A1, field: "issuer", extra: 1 }).ok);
check("a non-canonical subject id is invalid", !validateRequest({ subject_id: "ABC", field: "ticker" }).ok);
check("a javascript: evidence link is invalid", !validateRequest({ subject_id: A1, field: "issuer", evidence_links: ["javascript:alert(1)"] }).ok);
check("a request for an id not in the registry is invalid, not stored",
  (await submitRequest(db, { subject_id: "ast_" + "7".repeat(26), field: "ticker" }, { now: NOW })).status === "invalid" &&
  db.db.prepare("SELECT COUNT(*) n FROM correction_requests").get().n === 0);

/* ---------- wrong issuer: stored, queued, marker ---------- */
const issuerReq = track(await call("POST", "/api/v1/corrections", { body: {
  subject_id: A1, field: "issuer", claimed_value: "The issuer is a different entity", reporter_kind: "self-declared-issuer",
  reporter_contact: CONTACT, evidence_links: ["https://issuer.example.invalid/filing.pdf"], note: "We are the real issuer.",
} }));
check("valid request → 202, recorded, state received", issuerReq.status === 202 && issuerReq.body.data.recorded === true && issuerReq.body.data.state === "received", issuerReq.body);
const RQ1 = issuerReq.body.data.request_id;
check("the request appears in the steward queue", (await stewardQueue(db)).some((q) => q.request_id === RQ1 && q.reporter_kind === "self-declared-issuer"));
check("the subject shows correction-open", (await subjectMarker(db, A1)) === "correction-open");
const detail = await handleV1Directory(new Request(`https://x.test/api/v1/assets/${A1}`), { HEALTH_DB: db }, { now: () => NOW });
const dbody = await detail.json(); publicTexts.push(JSON.stringify(dbody));
check("asset detail shows the marker and links the policy", dbody.data.corrections.marker === "correction-open" && dbody.data.corrections.policy_url === "/methodology/corrections/", dbody.data.corrections);
check("a self-declared issuer is recorded as evidence, not authority: same state as anyone", issuerReq.body.data.state === "received");

/* ---------- duplicates ---------- */
const dup = track(await call("POST", "/api/v1/corrections", { body: {
  subject_id: A1, field: "issuer", claimed_value: "  the issuer is a different ENTITY ", evidence_links: ["https://x.example.invalid/a"],
} }));
check("a duplicate of an open request is linked, not double-counted", dup.body.data.state === "duplicate" && dup.body.data.duplicate_of === RQ1, dup.body.data);
const m1 = await metrics(db);
check("…counts treat it as a duplicate, not a second open request", m1.counts.open === 1 && m1.counts.duplicate === 1, m1);
check("…and the steward queue lists the original once", (await stewardQueue(db)).filter((q) => q.subject_id === A1).length === 1);

/* ---------- tombstoned id ---------- */
const tomb = track(await call("POST", "/api/v1/corrections", { body: { subject_id: TOMB, field: "relationship", claimed_value: "wrong ratio", evidence_links: ["https://x.example.invalid/r"] } }));
check("a request against a tombstoned id is accepted and attached to it", tomb.status === 202 && (await subjectMarker(db, TOMB)) === "correction-open");

/* ---------- script content stored inert ---------- */
const evil = '<script>alert("x")</script><img src=x onerror=alert(1)>';
const xs = track(await call("POST", "/api/v1/corrections", { body: { subject_id: B1, field: "display_name", claimed_value: evil, note: evil } }));
const stored = db.db.prepare("SELECT claimed_value, note FROM correction_requests WHERE request_id = ?").get(xs.body.data.request_id);
check("script content is stored exactly, inert", stored.claimed_value === evil && stored.note === evil);
check("without evidence the request waits for it", xs.body.data.state === "needs-evidence");
check("responses are JSON with nosniff (never rendered as HTML)", xs.headers.get("content-type").startsWith("application/json") && xs.headers.get("x-content-type-options") === "nosniff");

/* ---------- intake failure modes ---------- */
{
  const before = db.db.prepare("SELECT COUNT(*) n FROM correction_requests").get().n;
  const broken = { prepare() { throw new Error("D1_ERROR: storage down"); }, batch() { throw new Error("D1_ERROR"); } };
  const r = await call("POST", "/api/v1/corrections", { body: { subject_id: A1, field: "ticker" }, env: { HEALTH_DB: broken } });
  check("storage failure → 503 and recorded:false, nothing reported as received", r.status === 503 && r.body.data.error.recorded === false && /NOT recorded/.test(r.body.data.error.message), r.body);
  let threw = false;
  try { await submitRequest(broken, { subject_id: A1, field: "ticker" }); } catch (e) { threw = e instanceof CorrectionsUnavailable; }
  check("the library raises CorrectionsUnavailable, never a silent success", threw);
  const rl = await call("POST", "/api/v1/corrections", { body: { subject_id: A1, field: "ticker" }, rateLimit: limiter(true) });
  check("rate-limited intake → 429, not recorded", rl.status === 429 && rl.body.data.error.recorded === false);
  const nolim = await call("POST", "/api/v1/corrections", { body: { subject_id: A1, field: "ticker" }, rateLimit: null });
  check("intake without a rate limiter is refused (fail closed)", nolim.status === 503 && nolim.body.data.error.recorded === false);
  const bad = await call("POST", "/api/v1/corrections", { body: "{not json" });
  check("invalid JSON → 400, not recorded", bad.status === 400 && bad.body.data.error.recorded === false);
  const big = await call("POST", "/api/v1/corrections", { body: JSON.stringify({ subject_id: A1, field: "other", note: "x".repeat(20000) }) });
  check("oversized payload → 413", big.status === 413);
  check("invalid and oversized intake answers are cache-control: no-store", [bad, big].every((x) => x.headers.get("cache-control") === "no-store"), [bad, big].map((x) => x.headers.get("cache-control")));
  check("no failed intake wrote a row", db.db.prepare("SELECT COUNT(*) n FROM correction_requests").get().n === before);
  // No intake answer may be stored by a shared cache: a receipt names one
  // reporter's request_id, and a refusal says nothing about the resource.
  // On its own database, so this receipt leaves the suite's subjects untouched.
  const own = new D1(path.join(root, "migrations"));
  for (const e of FX["01-ticker-collision"].events) await applyEvent(own, e);
  const ok = await call("POST", "/api/v1/corrections", { env: { HEALTH_DB: own }, body: { subject_id: A1, field: "ticker", claimed_value: "NOSTORE", evidence_links: ["https://x.example.invalid/ns"] } });
  check("intake receipt (202) is cache-control: no-store", ok.status === 202 && ok.headers.get("cache-control") === "no-store", [ok.status, ok.headers.get("cache-control")]);
  check("every refused intake (429, 503, 400, 413) is cache-control: no-store",
    [r, rl, nolim].every((x) => x.headers.get("cache-control") === "no-store"), [r, rl, nolim].map((x) => x.headers.get("cache-control")));
  // A 429 from any v1 route, including a GET under a read limiter (#881), is never cached.
  const r429 = await respond(errorBody("rate_limited", "slow down", { now: NOW, self: "/api/v1/assets" }), { httpStatus: 429 });
  check("respond(): a 429 on a GET route is cache-control: no-store", r429.headers.get("cache-control") === "no-store", r429.headers.get("cache-control"));
  const getLog = await call("GET", "/api/v1/corrections");
  check("the public log (GET) stays a cacheable hot read", getLog.status === 200 && /^public, max-age=60/.test(getLog.headers.get("cache-control")), getLog.headers.get("cache-control"));
  check("intake needs no cookie or account", !/cookie|session|authorization/i.test(fs.readFileSync(path.join(root, "worker/handlers/v1/corrections.js"), "utf8").replace(/\/\/.*$/gm, "")));
}

/* ---------- steward actions: accept through #152 only ---------- */
const tickerReq = await submitRequest(db, { subject_id: B1, field: "ticker", claimed_value: "ABD", evidence_links: ["https://x.example.invalid/listing"], reporter_contact: CONTACT }, { now: NOW });
const RQ2 = tickerReq.request_id;
check("a non-steward actor is refused", (await stewardAction(db, RQ2, { state: "under-review", actor: "user:42" })).status === "rejected");
check("rejecting without a reason category is refused", (await stewardAction(db, RQ2, { state: "rejected", actor: "steward:s1" })).status === "rejected");
check("accepting without a lifecycle event is refused", (await stewardAction(db, RQ2, { state: "accepted", actor: "steward:s1" })).status === "rejected");
check("steward moves it to under-review", (await stewardAction(db, RQ2, { state: "under-review", actor: "steward:s1" }, { now: NOW + 1000 })).status === "recorded");
const eventsBefore = db.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n;
const CORR_AT = NOW + 2 * DAY;
const acc = await stewardAction(db, RQ2, {
  state: "accepted", actor: "steward:s1", reason: "applied-as-requested", restatement_ref: "rsn_fixture_restated_after_ticker_fix",
  apply: { eventKey: "corr:ticker-fix", op: "correct", reason: "corrections #158", args: { subjectId: B1, nameKind: "ticker", value: "ABD" },
    prov: { sourceRef: "steward", observedAt: CORR_AT, recordedAt: CORR_AT, recordedBy: "steward:s1", evidenceLocator: "https://x.example.invalid/listing" } },
}, { now: CORR_AT });
check("acceptance applies the correction through a #152 operation", acc.status === "recorded" && acc.lifecycle_event_key === "corr:ticker-fix", acc);
const evAdded = db.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n - eventsBefore;
check("…writing lifecycle events (one operation, close + insert) and no in-place edit", evAdded === 2 &&
  db.db.prepare("SELECT COUNT(*) n FROM registry_events WHERE event_key LIKE 'corr:ticker-fix%'").get().n === 2);
check("the corrected ticker is current", (await nameAt(db, B1, "ticker", { asOf: CORR_AT + 1 })) === "ABD");
check("as known before the correction, the old value is unchanged", (await nameAt(db, B1, "ticker", { asOf: CORR_AT + 1, knownAt: CORR_AT - 1 })) === "abc");
let editBlocked = false;
try { db.db.prepare("UPDATE registry_events SET reason = 'x' WHERE event_key = 'corr:ticker-fix'").run(); } catch { editBlocked = true; }
check("registry history cannot be edited in place (the #152 trigger)", editBlocked);
let actEdit = false;
try { db.db.prepare("UPDATE correction_actions SET state = 'rejected'").run(); } catch { actEdit = true; }
check("the correction action log is append-only too", actEdit);
check("an accepted request is closed to further actions", (await stewardAction(db, RQ2, { state: "rejected", actor: "steward:s1", reason: "out-of-scope" })).status === "rejected");

/* ---------- end-to-end trace by id ---------- */
const trace = await requestTrace(db, RQ2);
check("trace: request → decision → lifecycle event → public log entry → restatement link",
  trace.request.request_id === RQ2 && trace.decision.state === "accepted" && trace.event?.event_key === "corr:ticker-fix" &&
  trace.log?.request_id === RQ2 && trace.log.old_value?.value === "abc" && trace.log.new_value?.value === "ABD" &&
  trace.restatement_ref === "rsn_fixture_restated_after_ticker_fix", trace);

/* ---------- rejection with reason, dispute marker, withdraw ---------- */
check("steward marks the issuer request under review as disputed", (await stewardAction(db, RQ1, { state: "under-review", actor: "steward:s2", disputed: true }, { now: NOW + DAY })).status === "recorded");
check("…and the subject marker is disputed while it is open", (await subjectMarker(db, A1)) === "disputed");
check("rejection records the reason category", (await stewardAction(db, RQ1, { state: "rejected", actor: "steward:s2", reason: "evidence-insufficient" }, { now: NOW + 3 * DAY })).status === "recorded");
check("…and the marker clears", (await subjectMarker(db, A1)) === "none");
const w = await withdraw(db, tomb.body.data.request_id, { now: NOW + DAY });
check("the reporter can withdraw an open request", w.status === "recorded" && (await currentState(db, tomb.body.data.request_id)) === "withdrawn");

/* ---------- public reads ---------- */
const subjLog = track(await call("GET", `/api/v1/assets/${B1}/corrections`));
check("per-subject log lists the accepted correction with old and new value", subjLog.body.data.entries.some((e) => e.request_id === RQ2 && e.state === "accepted" &&
  e.new_value.value === "ABD" && e.evidence_locator === "https://x.example.invalid/listing" && e.effective_at), subjLog.body.data);
const global = track(await call("GET", "/api/v1/corrections"));
check("global feed lists accepted and rejected decisions with reason categories", global.body.data.some((e) => e.request_id === RQ1 && e.state === "rejected" && e.reason_category === "evidence-insufficient") &&
  global.body.data.some((e) => e.request_id === RQ2));
const c = global.body.meta.coverage;
check("counts of open, accepted and rejected and a median handling time are published", c.accepted === 1 && c.rejected === 1 && Number.isInteger(c.median_handling_ms) && c.median_handling_ms > 0, c);
check("reporter contact appears in no public response", publicTexts.length >= 6 && publicTexts.every((t) => !t.includes(CONTACT)));
check("reporter notes and claimed values appear in no public response", publicTexts.every((t) => !t.includes("We are the real issuer") && !t.includes("<script>")));
const delGet = await call("DELETE", "/api/v1/corrections");
check("other methods → 405", delGet.status === 405);
check("other paths fall through (null)", (await call("GET", "/api/v1/assets")) === null);

/* ---------- concurrent steward updates: exactly one disposition (#158) ---------- */
{
  const cdb = new D1(path.join(root, "migrations"));
  for (const n of Object.keys(FX)) for (const e of FX[n].events) await applyEvent(cdb, e);
  const rows = (id) => cdb.db.prepare("SELECT state, actor FROM correction_actions WHERE request_id = ? ORDER BY action_id").all(id);
  const mk = async (field) => (await submitRequest(cdb, { subject_id: A1, field, evidence_links: ["https://x.example.invalid/race"] }, { now: NOW })).request_id;

  const r1 = await mk("ticker");
  const two = await Promise.all([
    stewardAction(cdb, r1, { state: "rejected", actor: "steward:a", reason: "out-of-scope" }, { now: NOW + 1 }),
    stewardAction(cdb, r1, { state: "rejected", actor: "steward:b", reason: "evidence-insufficient" }, { now: NOW + 1 }),
  ]);
  check("two concurrent rejections: exactly one is recorded, the other is a typed conflict",
    two.filter((x) => x.status === "recorded").length === 1 && two.filter((x) => x.status === "rejected-conflict").length === 1, two);
  check("…and the log holds exactly one terminal action", rows(r1).filter((x) => x.actor.startsWith("steward:")).length === 1, rows(r1));

  const r2 = await mk("display_name");
  const mixed = await Promise.all([
    stewardAction(cdb, r2, { state: "under-review", actor: "steward:a" }, { now: NOW + 1 }),
    stewardAction(cdb, r2, { state: "rejected", actor: "steward:b", reason: "out-of-scope" }, { now: NOW + 1 }),
    withdraw(cdb, r2, { now: NOW + 1 }),
  ]);
  check("review, rejection and withdrawal racing from one state: exactly one wins",
    mixed.filter((x) => x.status === "recorded").length === 1 && rows(r2).length === 2, { mixed, rows: rows(r2) });

  const r3 = await mk("legal_name");
  const evBefore = cdb.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n;
  const apply = { op: "correct", reason: "corrections #158", args: { subjectId: A1, nameKind: "ticker", value: "ZZQ" },
    prov: { sourceRef: "steward", observedAt: NOW, recordedAt: NOW + 5, recordedBy: "steward:fixture", evidenceLocator: "fixture:corrections#race" } };
  const accs = await Promise.all([
    stewardAction(cdb, r3, { state: "accepted", actor: "steward:a", reason: "applied-as-requested", apply }, { now: NOW + 10 }),
    stewardAction(cdb, r3, { state: "accepted", actor: "steward:b", reason: "applied-as-requested", apply }, { now: NOW + 10 }),
  ]);
  const evAddedRace = cdb.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n - evBefore;
  check("two concurrent acceptances: one recorded, one conflict, both on the request-scoped event key",
    accs.filter((x) => x.status === "recorded").length === 1 && accs.every((x) => x.lifecycle_event_key === `corr:${r3}`), accs);
  check("…and the correction is applied once (no duplicate lifecycle events)",
    evAddedRace === cdb.db.prepare("SELECT COUNT(*) n FROM registry_events WHERE event_key LIKE ?").get(`corr:${r3}%`).n && evAddedRace > 0 &&
    cdb.db.prepare("SELECT COUNT(DISTINCT event_key) n FROM registry_events WHERE event_key LIKE ?").get(`corr:${r3}%`).n === evAddedRace, { evAddedRace });
  check("a sequential action after the race sees the winner (terminal → refused)",
    (await stewardAction(cdb, r3, { state: "rejected", actor: "steward:c", reason: "out-of-scope" })).status === "rejected");
}

/* ---------- public effect of corrections, as seen through the directory (S04-031..039) ---------- */
{
  const pdb = new D1(path.join(root, "migrations"));
  for (const n of Object.keys(FX)) for (const e of FX[n].events) await applyEvent(pdb, e);
  const dir = async (u, now = NOW + 10 * DAY) => {
    const r = await handleV1Directory(new Request("https://defiscoring.test" + u), { HEALTH_DB: pdb }, { now: () => now });
    return r.json();
  };
  const pcall = (m, u, o = {}) => call(m, u, { env: { HEALTH_DB: pdb }, ...o });
  // The published record without the correction marker or generation times.
  const record = async (id, now) => { const b = await dir(`/api/v1/assets/${id}`, now); const { corrections, as_of, ...rest } = b.data; return JSON.stringify(rest); };
  const baseA = await record(A1), baseB = await record(B1);

  // S04-031: an intake changes no published value; only the marker shows.
  const rA = await pcall("POST", "/api/v1/corrections", { body: { subject_id: A1, field: "ticker", claimed_value: "NEW", evidence_links: ["https://x.example.invalid/031"] } });
  check("S04-031: a proposed correction changes no published value", rA.status === 202 && (await record(A1)) === baseA);
  check("S04-031: …the subject shows correction-open, and the public log has no entry yet",
    (await dir(`/api/v1/assets/${A1}`)).data.corrections.marker === "correction-open" &&
    !(await pcall("GET", "/api/v1/corrections")).body.data.some((e) => e.request_id === rA.body.data.request_id));

  // S04-033: rejected and withdrawn requests leave the directory as it was.
  await stewardAction(pdb, rA.body.data.request_id, { state: "rejected", actor: "steward:s1", reason: "evidence-insufficient" }, { now: NOW + DAY });
  const rB = await pcall("POST", "/api/v1/corrections", { body: { subject_id: B1, field: "ticker", claimed_value: "XYZ", evidence_links: ["https://x.example.invalid/033"] } });
  await withdraw(pdb, rB.body.data.request_id, { now: NOW + DAY });
  check("S04-033: after a rejection and a withdrawal the published records are unchanged", (await record(A1)) === baseA && (await record(B1)) === baseB);
  check("S04-033: …and both markers are clear", (await dir(`/api/v1/assets/${A1}`)).data.corrections.marker === "none" && (await dir(`/api/v1/assets/${B1}`)).data.corrections.marker === "none");
  check("S04-033: the withdrawn request is not in the public decision log", !(await pcall("GET", "/api/v1/corrections")).body.data.some((e) => e.request_id === rB.body.data.request_id));

  // S04-034: the value changes after the request was opened; acceptance replaces the value current at acceptance.
  const rC = await pcall("POST", "/api/v1/corrections", { body: { subject_id: B1, field: "ticker", claimed_value: "ABD", evidence_links: ["https://x.example.invalid/034"] } }, );
  const tRename = NOW + 2 * DAY;
  await applyEvent(pdb, { eventKey: "s04-034:rename", op: "rename", reason: "independent rename", args: { subjectId: B1, nameKind: "ticker", value: "abz", effectiveAt: tRename },
    prov: { sourceRef: "steward", observedAt: tRename, recordedAt: tRename + 1000, recordedBy: "steward:fixture", evidenceLocator: "fixture:corrections#034-rename" } });
  const tAcc = NOW + 4 * DAY;
  const acc = await stewardAction(pdb, rC.body.data.request_id, { state: "accepted", actor: "steward:s1", reason: "applied-as-requested",
    apply: { op: "correct", reason: "corrections #158", args: { subjectId: B1, nameKind: "ticker", value: "ABD" },
      prov: { sourceRef: "steward", observedAt: tAcc, recordedAt: tAcc + 1000, recordedBy: "steward:s1", evidenceLocator: "https://x.example.invalid/034" } } }, { now: tAcc + 2000 });
  const entry = (await pcall("GET", `/api/v1/assets/${B1}/corrections`, { now: tAcc + DAY })).body.data.entries.find((e) => e.request_id === rC.body.data.request_id);
  check("S04-034: acceptance after an intervening change records it as the old value", acc.status === "recorded" && entry?.old_value?.value === "abz" && entry?.new_value?.value === "ABD", entry);
  check("S04-034: the intervening value is still what was published before the correction was known",
    (await dir(`/api/v1/assets/${B1}?as_of=${tAcc}&known_at=${tAcc}`, tAcc + DAY)).data.ticker === "abz", await dir(`/api/v1/assets/${B1}?as_of=${tAcc}&known_at=${tAcc}`, tAcc + DAY));

  // S04-035: the entry's times give stable as-of URLs on either side of the correction.
  check("S04-035: an accepted entry states when the correction became known, with before/after record links",
    entry.known_at && entry.links?.before?.startsWith(`/api/v1/assets/${B1}?known_at=`) && entry.links?.after, entry);
  const b1 = (await dir(entry.links.before, tAcc + DAY)).data.ticker, a1 = (await dir(entry.links.after, tAcc + DAY)).data.ticker;
  const b2 = (await dir(entry.links.before, tAcc + 30 * DAY)).data.ticker, a2 = (await dir(entry.links.after, tAcc + 30 * DAY)).data.ticker;
  check("S04-035: the links resolve to the old and new value, and keep doing so later", b1 === "abz" && a1 === "ABD" && b2 === b1 && a2 === a1, { b1, a1, b2, a2 });
  const rej = (await pcall("GET", "/api/v1/corrections", { now: tAcc + DAY })).body.data.find((e) => e.request_id === rA.body.data.request_id);
  check("S04-035: a rejected entry changed nothing, so it has no known_at or links", rej && rej.known_at === null && rej.links === null, rej);

  // S04-038: an accepted entry names a published subject and a public registry event.
  const changes = (await dir(`/api/v1/registry/changes?limit=200`, tAcc + DAY)).data;
  check("S04-038: the accepted entry's subject and evidence match a public registry change",
    changes.some((c) => c.subject_id === B1 && c.evidence_locator === entry.evidence_locator && c.recorded_at === entry.known_at), { entry, changes: changes.filter((c) => c.subject_id === B1) });
  check("S04-038: intake refuses ids that are not published subjects",
    (await pcall("POST", "/api/v1/corrections", { body: { subject_id: "ast_" + "9".repeat(26), field: "ticker", evidence_links: ["https://x.example.invalid/x"] } })).status === 400 &&
    (await pcall("POST", "/api/v1/corrections", { body: { subject_id: "BTC", field: "ticker" } })).status === 400);

  // S04-039: no public route can act as a steward.
  const nActions = pdb.db.prepare("SELECT COUNT(*) n FROM correction_actions").get().n;
  const forged = await pcall("POST", "/api/v1/corrections", { body: { request_id: rA.body.data.request_id, state: "accepted", actor: "steward:evil", subject_id: A1, field: "ticker", evidence_links: ["https://x.example.invalid/039"] } });
  const after039 = pdb.db.prepare("SELECT state, actor FROM correction_actions WHERE request_id = ? ORDER BY action_id DESC LIMIT 1").get(rA.body.data.request_id);
  check("S04-039: a POST carrying steward fields is treated as a new intake, never a disposition",
    after039.state === "rejected" && after039.actor === "steward:s1" && (forged.status !== 202 || forged.body.data.request_id !== rA.body.data.request_id));
  check("S04-039: …it records at most the intake's own action, and no steward action", pdb.db.prepare("SELECT COUNT(*) n FROM correction_actions WHERE actor_kind = 'steward' AND actor = 'steward:evil'").get().n === 0 &&
    pdb.db.prepare("SELECT COUNT(*) n FROM correction_actions").get().n <= nActions + 1);
  for (const m of ["PUT", "PATCH", "DELETE"]) {
    const r = await pcall(m, `/api/v1/corrections`, { body: { state: "accepted" } });
    check(`S04-039: ${m} /api/v1/corrections → 405`, r.status === 405);
  }
  check("S04-039: the public log reads need no credential and set no cookie", !(await pcall("GET", "/api/v1/corrections")).headers.get("set-cookie"));
}

// ---- an issuer correction is accepted end to end (#158 through #152) -------
{
  const E2 = "ent_" + "5".repeat(26);
  const AT = NOW + 20 * DAY;
  await createEntity(db, { id: E2, kind: "issuer", validFrom: T0 }, prov(T0, "e2"), { reason: "second issuer", eventKey: "corr:e2" });
  const req = await submitRequest(db, { subject_id: A1, field: "issuer", claimed_value: E2, evidence_links: ["https://x.example.invalid/filing"], reporter_contact: CONTACT }, { now: AT - DAY });
  const r = await stewardAction(db, req.request_id, {
    state: "accepted", actor: "steward:s1", reason: "applied-as-requested",
    apply: { eventKey: "corr:issuer-fix", op: "repoint-relationship", reason: "issuer changed per filing",
      args: { kind: "issued_by", fromId: A1, oldToId: E, newToId: E2, effectiveAt: AT },
      prov: { sourceRef: "steward", observedAt: AT, recordedAt: AT, recordedBy: "steward:s1", evidenceLocator: "https://x.example.invalid/filing" } },
  }, { now: AT });
  check("issuer correction: accepted through the repoint-relationship operation", r.status === "recorded" && r.lifecycle_event_key === "corr:issuer-fix", r);
  const cur = db.db.prepare("SELECT to_id FROM registry_relationships WHERE kind = 'issued_by' AND from_id = ? AND valid_to IS NULL").all(A1).map((x) => x.to_id);
  check("issuer correction: the current issuer link points at the corrected issuer", JSON.stringify(cur) === JSON.stringify([E2]), cur);
  const old = db.db.prepare("SELECT to_id, valid_to FROM registry_relationships WHERE kind = 'issued_by' AND from_id = ? AND to_id = ?").get(A1, E);
  check("issuer correction: the old link is closed at the effective time, not deleted", old && old.valid_to === AT, old);
  check("issuer correction: the public log names the field and hides the contact", (() => {
    const t = JSON.stringify(db.db.prepare("SELECT * FROM correction_actions WHERE request_id = ?").all(req.request_id));
    return t.includes("corr:issuer-fix") && !t.includes(CONTACT);
  })());
}

// ---- an acceptance and its registry change are stored together (#158) ------
{
  const one = await submitRequest(db, { subject_id: B1, field: "display_name", claimed_value: "x", evidence_links: ["https://x.example.invalid/half"] }, { now: NOW + 30 * DAY });
  const AT = NOW + 31 * DAY, events = db.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n;
  const go = () => stewardAction(db, one.request_id, { state: "accepted", actor: "steward:s1", reason: "applied-as-requested", apply: { op: "rename", reason: "corrections #158", args: { subjectId: B1, nameKind: "display_name", value: "Half", effectiveAt: AT },
    prov: { sourceRef: "steward", observedAt: AT, recordedAt: AT, recordedBy: "steward:s1", evidenceLocator: "https://x.example.invalid/half" } } }, { now: AT }).then((r) => r.status, () => "threw");
  db.db.exec("CREATE TRIGGER fx_fail BEFORE INSERT ON correction_actions BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;");
  const failed = await go(), after = db.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n;
  db.db.exec("DROP TRIGGER fx_fail;");
  check("an acceptance that cannot be recorded changes nothing in the registry", failed !== "recorded" && after === events, { failed, events, after });
  check("…and the same acceptance succeeds afterwards", await go() === "recorded" && db.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n > events);
}

// ---- the policy link in API responses is a published page (#158) ----------
{
  const pub = resolvePublished(root, POLICY_URL);
  check("published policy: POLICY_URL resolves to a page the site builds (not under the excluded docs/)", !!pub && !pub.file.startsWith("docs/"), POLICY_URL);
  const t = pub ? pub.text : "";
  check("published policy: lists every correctable field", FIELDS.every((x) => t.includes(`\`${x}\``)), FIELDS.filter((x) => !t.includes(`\`${x}\``)));
  check("published policy: lists every request state", STATES.every((x) => t.includes(`\`${x}\``)), STATES.filter((x) => !t.includes(`\`${x}\``)));
  check("published policy: says contact details are never published and history is not edited", /contact details[^.]*never published/.test(t) && /never edited/.test(t));
  // The request a reader copies: a real one once the id and the link are filled in,
  // and refused as it stands, so that nobody records the sample.
  const sent = /```bash[^\n]*\ncurl https:\/\/defiscoring\.com\/api\/v1\/corrections [\s\S]*?-d '(\{[\s\S]*?\})'\n```/.exec(t);
  const sample = sent ? JSON.parse(sent[1]) : {};
  check("published policy: the request to copy is valid with an id and a source, and refused without them",
    validateRequest({ ...sample, subject_id: "ast_5nq739atpdgetmqt0shkh58pwb", evidence_links: ["https://issuer.example/notice"] }).ok && validateRequest(sample).ok === false, sample);
  check("published policy: sending a request comes before the evidence and the states, and links the API reference",
    t.indexOf("## Sending a request") > 0 && t.indexOf("## Sending a request") < t.indexOf("## Evidence") && t.includes("](/api/#submitting-a-correction)"));
  const meth = resolvePublished(root, "/methodology/#corrections");
  check("methodology: a #corrections section links the published policy", !!meth && meth.anchorOk && meth.text.includes(`](${POLICY_URL})`));
  const doc = fs.readFileSync(path.join(root, "docs/methodology/corrections.md"), "utf8");
  check("canonical doc: no stale gap about repoint-relationship (it exists, #152)", !/needs the `repoint-relationship`\s+operation in #419/.test(doc));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} corrections checks passed`);
process.exit(failed.length ? 1 : 0);
