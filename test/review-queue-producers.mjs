/* Scheduled review-queue producers (#235): worker/lib/review-queue-producers.js
 * over the real migrations (through 0053) on the node:sqlite D1 shim, plus
 * the daily cron dispatch in worker/index.js. Synthetic rows and a fixed
 * clock only; nothing leaves the process.
 *
 * Standalone: `node test/review-queue-producers.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import {
  runReviewQueueProducers, collectRequests, d1QueueStore, verifyQueueChain, REVIEW_QUEUE_JOB, PRODUCER_SOURCE,
} from "../worker/lib/review-queue-producers.js";
import { JOB_CATALOG } from "../worker/lib/job-lag.js";
import { overrideState, listOverrides, toReviewQueueOverrides } from "../worker/lib/overrides.js";
import { overrideExpiryRequests } from "../worker/lib/review-queue.js";
import { subjectStatus } from "../worker/lib/loss-events.js";
import { d1LossEventStore } from "../worker/lib/loss-events-d1.js";
import { overrideRows, overrideRowState, OVERRIDE_NOTICE_MS } from "../worker/lib/review-queue-producers.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = path.join(root, "migrations");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 16, 3, 17);
const iso = (t) => new Date(t).toISOString();
const freshEnv = () => ({ HEALTH_DB: new D1(MIGRATIONS) });

async function decision(db, id, subject, { review_by = null, superseded = null } = {}) {
  await db.prepare(`INSERT INTO inclusion_decisions (decision_id, subject_type, subject_id, policy_version, decision, reasons, evidence, decided_at, decided_by_kind, decided_by, review_by)
                    VALUES (?, 'asset', ?, '1.0.0', 'included', '[]', '{}', ?, 'job', 'run_fx', ?)`).bind(id, subject, NOW - 90 * DAY, review_by).run();
  if (superseded) {
    await db.batch([
      db.prepare("UPDATE inclusion_decisions SET superseded_at = ?, superseded_by = ? WHERE decision_id = ?").bind(NOW - DAY, superseded, id),
      db.prepare(`INSERT INTO inclusion_decisions (decision_id, subject_type, subject_id, policy_version, decision, reasons, evidence, decided_at, decided_by_kind, decided_by, review_by)
                  VALUES (?, 'asset', ?, '1.0.0', 'included', '[]', '{}', ?, 'job', 'run_fx', NULL)`).bind(superseded, subject, NOW - DAY),
    ]);
  }
}
async function override(db, id, subject, { starts, expires, review_by, revoked = null }) {
  await db.batch([
    db.prepare(`INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at)
                VALUES (?, 'asset', ?, 'withhold', 'source_dispute', 'fixture', '["ev:fx"]', 'risk_steward', 'apr:fx', ?, ?, ?, ?)`).bind(id, subject, iso(starts), iso(expires), iso(review_by), iso(starts)),
    db.prepare("INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES (?, ?, 'risk_steward', ?)").bind(id, "a".repeat(64), iso(starts)),
  ]);
  if (revoked) await db.prepare("INSERT INTO risk_override_events (override_id, event, actor_role, reason, at) VALUES (?, 'revoked', 'risk_steward', 'fixture', ?)").bind(id, iso(revoked)).run();
}

/* ---------- wiring: catalog, cron dispatch, migration ---------- */
{
  check("the job is in the catalog on the daily cron, owned by #235",
    JOB_CATALOG[REVIEW_QUEUE_JOB]?.cron === "17 3 * * *" && JOB_CATALOG[REVIEW_QUEUE_JOB].owner_issue === "#235" && JOB_CATALOG[REVIEW_QUEUE_JOB].interval_ms === DAY, JOB_CATALOG[REVIEW_QUEUE_JOB]);
  const src = fs.readFileSync(path.join(root, "worker/index.js"), "utf8");
  const daily = src.slice(src.indexOf('event.cron === "17 3 * * *"'), src.indexOf('event.cron === "*/5 * * * *"'));
  check("the daily branch tracks the job through runScheduledJob (one job_runs row)", /track\("review-queue", \(\) => runReviewQueueProducers\(env\)\)/.test(daily), daily.slice(0, 400));
  const sql = fs.readFileSync(path.join(MIGRATIONS, "0053_review_queue.sql"), "utf8");
  check("migration 0053 creates the items and the append-only history", /CREATE TABLE IF NOT EXISTS review_queue_items/.test(sql) && /review_queue_history_no_update/.test(sql) && /review_queue_history_no_delete/.test(sql));
}

/* ---------- loss-event reviews (#507, migration 0052) ---------- */
{
  const db = new D1(MIGRATIONS);
  const review = (subject, reviewBy, recorded) => db.prepare(`INSERT INTO external_loss_event_reviews (subject_id, taxonomy_version, reviewer, reviewed_at, review_by, sources_searched, recorded_at, recorded_by)
    VALUES (?, '1', 'analyst:fx', ?, ?, '["fixture:index"]', ?, 'steward:fx')`).bind(subject, iso(recorded), iso(reviewBy), recorded).run();
  const DUE = "ast_00000000000000000000000001", RENEWED = "ast_00000000000000000000000002", LATER = "ast_00000000000000000000000003";
  await review(DUE, NOW - DAY, NOW - 90 * DAY);
  await review(RENEWED, NOW - DAY, NOW - 90 * DAY);
  await review(RENEWED, NOW + 60 * DAY, NOW - 10 * DAY);
  await review(LATER, NOW + DAY, NOW - 90 * DAY);
  const { requests } = await collectRequests(db, NOW);
  check("a loss-event review past its review-by date is queued; a renewed or future one is not",
    requests.length === 1 && requests[0].subject_id === DUE && requests[0].type === "evidence_review_due" && requests[0].due_at === NOW - DAY && requests[0].links.feed === "external_loss_event_reviews", requests);
  // A review carried out earlier but entered later must not replace the newer one: the
  // latest review is the one with the latest reviewed_at, as subjectStatus() reads it.
  const LATE_OLD = "ast_00000000000000000000000004", LATE_NEW = "ast_00000000000000000000000005", OFFSET = "ast_00000000000000000000000006", TIE = "ast_00000000000000000000000007", UNSEEN = "ast_00000000000000000000000008";
  const dated = (subject, reviewedAt, reviewBy, recorded) => db.prepare(`INSERT INTO external_loss_event_reviews (subject_id, taxonomy_version, reviewer, reviewed_at, review_by, sources_searched, recorded_at, recorded_by)
    VALUES (?, '1', 'analyst:fx', ?, ?, '["fixture:index"]', ?, 'steward:fx')`).bind(subject, reviewedAt, iso(reviewBy), recorded).run();
  await dated(LATE_OLD, iso(NOW - 10 * DAY), NOW + 60 * DAY, NOW - 10 * DAY);
  await dated(LATE_OLD, iso(NOW - 90 * DAY), NOW - DAY, NOW - 5 * DAY);
  await dated(LATE_NEW, iso(NOW - 10 * DAY), NOW - 2 * DAY, NOW - 10 * DAY);
  await dated(LATE_NEW, iso(NOW - 90 * DAY), NOW + 60 * DAY, NOW - 5 * DAY);
  // The same instants written with an offset: text order would pick the wrong one.
  const offset = (t) => iso(t + 14 * 3600e3).replace(/(\.\d+)?Z$/, "+14:00");
  await dated(OFFSET, offset(NOW - 10 * DAY - 3600e3), NOW - DAY, NOW - 9 * DAY);
  await dated(OFFSET, iso(NOW - 10 * DAY), NOW + 60 * DAY, NOW - 8 * DAY);
  await dated(TIE, iso(NOW - 10 * DAY), NOW + 60 * DAY, NOW - 9 * DAY);
  await dated(TIE, iso(NOW - 10 * DAY), NOW - DAY, NOW - 8 * DAY);
  await dated(UNSEEN, iso(NOW - 90 * DAY), NOW - DAY, NOW - 90 * DAY);
  await dated(UNSEEN, iso(NOW + DAY), NOW + 60 * DAY, NOW + 2 * DAY);
  const due = (await collectRequests(db, NOW)).requests.map((r) => r.subject_id);
  check("an older review entered late does not make a renewed subject due", !due.includes(LATE_OLD), due);
  check("an older review entered late does not hide a due one", due.includes(LATE_NEW), due);
  check("review dates are compared as times, not as text", !due.includes(OFFSET), due);
  check("of two reviews at the same time, the one that expires first counts", due.includes(TIE), due);
  check("a review recorded after now does not count yet", due.includes(UNSEEN), due);
  const store = d1LossEventStore(db);
  const status = {};
  for (const s of [DUE, RENEWED, LATER, LATE_OLD, LATE_NEW, OFFSET, UNSEEN]) status[s] = subjectStatus([], await store.reviewsFor(s, { as_of: iso(NOW) }), s, { as_of: iso(NOW) }).state;
  check("the queue names exactly the subjects whose own status is review_stale", Object.entries(status).every(([s, st]) => (st === "review_stale") === due.includes(s)), { status, due });
  db.exec("DROP TABLE external_loss_event_reviews;");
  const gone = await collectRequests(db, NOW);
  check("without the 0052 table the feed is named as unavailable and the others still run", gone.feeds_unavailable.join() === "external_loss_event_reviews" && gone.requests.length === 0, gone);
}

/* ---------- skipped without the tables; nothing written ---------- */
{
  const db = new D1(MIGRATIONS);
  db.exec("DROP TRIGGER review_queue_items_no_delete; DROP TABLE review_queue_items; DROP TABLE review_queue_history;");
  const r = await runReviewQueueProducers({ HEALTH_DB: db }, { now: NOW });
  check("without the 0053 tables the job is skipped with its reason", r.skipped === true && r.reason === "review_queue_tables_missing" && r.ok === true, r);
  check("no database → skipped, not failed", (await runReviewQueueProducers({}, { now: NOW })).reason === "no_database");
}

/* ---------- the producers, end to end ---------- */
{
  const env = freshEnv();
  const db = env.HEALTH_DB;
  await decision(db, "dec_due", "ast_due", { review_by: NOW - DAY });
  await decision(db, "dec_later", "ast_later", { review_by: NOW + 10 * DAY });
  await decision(db, "dec_old", "ast_old", { review_by: NOW - DAY, superseded: "dec_old_next" });
  await decision(db, "dec_undated", "ast_undated");
  // Override A: still applies, expires in 10 days, evidence review overdue.
  await override(db, "ovr_a", "ast_ovr_a", { starts: NOW - 30 * DAY, expires: NOW + 10 * DAY, review_by: NOW - 2 * DAY });
  // Override B: expires in 60 days, review in 20: nothing due.
  await override(db, "ovr_b", "ast_ovr_b", { starts: NOW - 5 * DAY, expires: NOW + 60 * DAY, review_by: NOW + 20 * DAY });
  // Override C: revoked: nothing queued.
  await override(db, "ovr_c", "ast_ovr_c", { starts: NOW - 30 * DAY, expires: NOW + 5 * DAY, review_by: NOW - DAY, revoked: NOW - 3 * DAY });

  const { requests, feeds_unavailable } = await collectRequests(db, NOW);
  const keys = requests.map((r) => `${r.type}|${r.subject_id}`).sort();
  check("due evidence: the decision past review-by and the override evidence past review-by; not future, superseded, undated or revoked",
    keys.join() === ["evidence_review_due|ast_due", "evidence_review_due|ast_ovr_a", "override_expiring|ast_ovr_a"].sort().join() && feeds_unavailable.length === 0, keys);
  const ev = requests.find((r) => r.subject_id === "ast_due");
  check("an evidence request names the rule, the date and the record it came from",
    ev.reason === "evidence reached its review-by date" && ev.due_at === NOW - DAY && ev.cause_ref === `dec_due@${NOW - DAY}` && ev.links.feed === "inclusion_decisions" && ev.source === PRODUCER_SOURCE, ev);
  const ex = requests.find((r) => r.type === "override_expiring");
  check("override A is queued 10 days before it expires, while it still applies",
    ex.reason === "override expires within the notice period" && ex.due_at === NOW + 10 * DAY && overrideState({ audited: true, recorded_at: iso(NOW - 30 * DAY), starts_at: iso(NOW - 30 * DAY), expires_at: iso(NOW + 10 * DAY), review_by: iso(NOW - 2 * DAY) }, iso(NOW)) === "active", ex);

  const first = await runReviewQueueProducers(env, { now: NOW });
  const store = d1QueueStore(db);
  const items = await store.scanItems();
  check("first run creates one open item per request", first.ok && first.created === 3 && items.length === 3 && items.every((i) => i.state === "open" && i.version === 1), first);
  const hist = await store.history();
  check("each item has its create entry in the hash-chained history", hist.length === 3 && verifyQueueChain(hist).ok
    && items.every((i) => hist.some((h) => h.ref === `item:${i.id}` && h.entry.action === "create" && h.entry.actor === `producer:${PRODUCER_SOURCE}`)), hist);

  const second = await runReviewQueueProducers(env, { now: NOW + DAY });
  check("the next day's run raises nothing new for the same causes", second.created === 0 && second.already_raised === 3 && (await store.scanItems()).length === 3, second);

  // A reviewer resolves the evidence item (through the reviewer API in practice).
  const res = items.find((i) => i.subject_id === "ast_due");
  await db.prepare("UPDATE review_queue_items SET state = 'resolved', version = 2 WHERE id = ?").bind(res.id).run();
  const third = await runReviewQueueProducers(env, { now: NOW + 2 * DAY });
  check("a resolved cause is not reopened by a later run", third.created === 0 && (await store.scanItems()).filter((i) => i.subject_id === "ast_due").length === 1, third);

  // Past expiry: the same cause (id@expires_at) already has an item, so nothing new.
  const after = await runReviewQueueProducers(env, { now: NOW + 11 * DAY });
  const afterItems = await store.scanItems();
  check("after override A expires its existing item stands; no second item for the same cause",
    afterItems.filter((i) => i.subject_id === "ast_ovr_a" && i.type === "override_expiring").length === 1, afterItems);
  check("by day 11 the decision whose review-by was day 10 has come due, and is the only new item",
    after.created === 1 && afterItems.some((i) => i.subject_id === "ast_later" && i.type === "evidence_review_due"), after);

  // A renewed review date is a new cause.
  await decision(db, "dec_due_2", "ast_due2", { review_by: NOW + DAY });
  const renewed = await runReviewQueueProducers(env, { now: NOW + 3 * DAY });
  check("a newly due record raises a new item", renewed.created === 1 && (await store.scanItems()).some((i) => i.subject_id === "ast_due2"), renewed);
  check("the history still verifies after every run", verifyQueueChain(await store.history()).ok);
}

/* ---------- parity: the producer's override rule equals overrides.js ---------- */
{
  const db = new D1(MIGRATIONS);
  await override(db, "ovr_p1", "ast_p1", { starts: NOW - 30 * DAY, expires: NOW + 10 * DAY, review_by: NOW - DAY });
  await override(db, "ovr_p2", "ast_p2", { starts: NOW + 2 * DAY, expires: NOW + 40 * DAY, review_by: NOW + 3 * DAY });
  await override(db, "ovr_p3", "ast_p3", { starts: NOW - 30 * DAY, expires: NOW + 5 * DAY, review_by: NOW - DAY, revoked: NOW + DAY });
  await override(db, "ovr_p4", "ast_p4", { starts: NOW - 60 * DAY, expires: NOW - 10 * DAY, review_by: NOW - 20 * DAY });
  const rows = await overrideRows(db);
  const times = [-40, -5, 0, 1, 2, 3, 5, 9, 10, 11, 30, 41].map((d) => NOW + d * DAY);
  const mismatches = [];
  for (const t of times) {
    const lib = Object.fromEntries((await listOverrides(db, { now: iso(t), soon_seconds: 0 })).map((o) => [o.override_id, o.state]));
    for (const r of rows) if (overrideRowState(r, t) !== lib[r.override_id]) mismatches.push({ t: iso(t), id: r.override_id, mine: overrideRowState(r, t), lib: lib[r.override_id] });
  }
  check("overrideRowState equals overrides.js overrideState for every fixture override at 12 instants", mismatches.length === 0 && rows.length === 4, mismatches);
  const diffs = [];
  for (const t of times) {
    const viaLib = overrideExpiryRequests(toReviewQueueOverrides(await listOverrides(db, { now: iso(t), soon_seconds: OVERRIDE_NOTICE_MS / 1000 })), t, OVERRIDE_NOTICE_MS).map(({ source, ...r }) => r);
    const mine = (await collectRequests(db, t, { feeds: [] })).requests.map(({ source, ...r }) => r);
    if (JSON.stringify(mine) !== JSON.stringify(viaLib)) diffs.push({ t: iso(t), mine, viaLib });
  }
  check("the producer's expiry requests equal the overrides.js path at every instant", diffs.length === 0, diffs);
}

/* ---------- races, append-only and caps ---------- */
{
  const env = freshEnv();
  const db = env.HEALTH_DB;
  await decision(db, "dec_r", "ast_r", { review_by: NOW - DAY });
  const [a, b] = await Promise.all([runReviewQueueProducers(env, { now: NOW }), runReviewQueueProducers(env, { now: NOW })]);
  const store = d1QueueStore(db);
  check("two runs racing on one cause leave one item", (await store.scanItems()).length === 1 && a.created + b.created === 1 && verifyQueueChain(await store.history()).ok, [a, b]);
  let updateRefused = false, deleteRefused = false, itemDeleteRefused = false;
  try { await db.prepare("UPDATE review_queue_history SET ref = 'x'").run(); } catch { updateRefused = true; }
  try { await db.prepare("DELETE FROM review_queue_history").run(); } catch { deleteRefused = true; }
  try { await db.prepare("DELETE FROM review_queue_items").run(); } catch { itemDeleteRefused = true; }
  check("history rows cannot be updated or deleted, and items cannot be deleted", updateRefused && deleteRefused && itemDeleteRefused);
  let dupRefused = false;
  try {
    await db.prepare(`INSERT INTO review_queue_items (id, type, subject_id, cause_key, reason, source, links_json, created_at, state, version)
                      SELECT 'rqi_dup', type, subject_id, cause_key, reason, source, links_json, created_at, 'open', 1 FROM review_queue_items LIMIT 1`).run();
  } catch { dupRefused = true; }
  check("the database itself refuses a second active item for a cause", dupRefused);

  const many = freshEnv();
  for (let i = 0; i < 5; i++) await decision(many.HEALTH_DB, `dec_m${i}`, `ast_m${i}`, { review_by: NOW - DAY });
  const capped = await runReviewQueueProducers(many, { now: NOW, maxNew: 2 });
  check("a run stops at its cap and reports capped (aborted), leaving the rest for the next tick",
    capped.created === 2 && capped.capped === true && capped.outcome === "aborted", capped);
  const rest = await runReviewQueueProducers(many, { now: NOW + DAY, maxNew: 2 });
  const last = await runReviewQueueProducers(many, { now: NOW + 2 * DAY, maxNew: 2 });
  check("later ticks finish the backlog", rest.created === 2 && last.created === 1 && !last.capped && (await d1QueueStore(many.HEALTH_DB).scanItems()).length === 5, [rest, last]);
}

/* ---------- bounded reads (#1732) ---------- */
{
  const env = freshEnv(), db = env.HEALTH_DB;
  for (let i = 0; i < 190; i++) await decision(db, `dec_b${i}`, `ast_b${i}`, { review_by: NOW - DAY });
  const first = await runReviewQueueProducers(env, { now: NOW });
  db.db.exec("UPDATE review_queue_items SET state = 'resolved', version = 2 WHERE subject_id IN ('ast_b0', 'ast_b95', 'ast_b189')");
  db.db.exec("INSERT INTO review_queue_items (id, type, subject_id, cause_key, reason, source, links_json, created_at, state, version) SELECT 'rqi_other', type, 'ast_other', 'other|cause|key', reason, source, links_json, created_at, 'open', 1 FROM review_queue_items LIMIT 1");
  const read = [], prepare = db.prepare.bind(db);
  db.prepare = (sql) => { if (/^SELECT[^(]* FROM review_queue_items/.test(sql) && !/LIMIT 1$/.test(sql)) read.push(sql); return prepare(sql); };
  const second = await runReviewQueueProducers(env, { now: NOW + DAY });
  db.prepare = prepare;
  check("190 causes, open and resolved, are found again in blocks and nothing new is raised", first.created === 190 && second.created === 0 && second.already_raised === 190, [first, second]);
  check("the run reads items by cause only, never the whole queue", read.length === 3 && read.every((s) => / WHERE cause_key IN \(/.test(s)), read.map((s) => s.slice(0, 80)));

  const whole = await d1QueueStore(db).history(), paged = await d1QueueStore(db, { rowsPerRead: 7 }).history();
  check("history read in pages is complete, in order and verifies", whole.length === 190 && JSON.stringify(paged) === JSON.stringify(whole) && verifyQueueChain(paged).ok, paged.length);
  const items = await d1QueueStore(db, { rowsPerRead: 7 }).scanItems();
  check("so are the items", items.length === 191 && JSON.stringify(items) === JSON.stringify(await d1QueueStore(db).scanItems()), items.length);
  // The database refuses this change; a copy without its trigger does not.
  db.db.exec("DROP TRIGGER review_queue_history_no_update");
  const at = whole[99].seq;
  db.db.prepare("UPDATE review_queue_history SET ref = 'item:changed' WHERE seq = ?").run(at);
  const broken = verifyQueueChain(await d1QueueStore(db, { rowsPerRead: 7 }).history());
  check("a changed history row is still reported at its position", broken.ok === false && broken.broken_at === at, { broken, at });
}

/* ---------- a missing feed table is reported, the others still run ---------- */
{
  const env = freshEnv();
  const db = env.HEALTH_DB;
  await override(db, "ovr_f", "ast_f", { starts: NOW - 30 * DAY, expires: NOW + 3 * DAY, review_by: NOW + DAY });
  db.exec("DROP TABLE inclusion_decisions");
  const r = await runReviewQueueProducers(env, { now: NOW });
  check("a feed whose table is missing is named, and the override feed still produces", r.feeds_unavailable.join() === "inclusion_decisions" && r.created === 1, r);
}

/* ---------- through the real scheduled() entry: one job_runs row ---------- */
{
  const env = { ...freshEnv(), RELEASE_SHA: "test-sha" };
  await decision(env.HEALTH_DB, "dec_cron", "ast_cron", { review_by: Date.now() - DAY });
  const waits = [];
  const { log } = console; console.log = () => {};
  try { await worker.scheduled({ cron: "17 3 * * *", scheduledTime: Date.now() }, env, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits); }
  finally { console.log = log; }
  const run = await env.HEALTH_DB.prepare("SELECT outcome, items_attempted FROM job_runs WHERE job = 'review-queue'").all();
  const items = await d1QueueStore(env.HEALTH_DB).scanItems();
  check("the daily cron records one ok review-queue run and creates the due item",
    run.results.length === 1 && run.results[0].outcome === "ok" && items.length === 1 && items[0].subject_id === "ast_cron", { run: run.results, items });
}

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
