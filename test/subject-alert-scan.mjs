// The scheduled job for subject alert rules (#227, #228, #811, #757):
// worker/handlers/subject-alerts.js on migration 0071.
//
// Published snapshots are made by the real publication job on the node:sqlite
// D1 shim, from the synthetic cohort of test/snapshot.mjs. Transports are
// recorded, never called; accounts, channels and addresses are synthetic.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, repointCurrent } from "../worker/lib/snapshot.js";
import { COHORT, SUBJECTS as ALL, PARAMS, evaluator, inputsFor, GATE_ARTIFACTS } from "./fixtures/snapshot-cohort-25.mjs";
import worker from "../worker/index.js";
import { scanSubjectAlerts, pruneSubjectAlerts, UNDELIVERED_WINDOW_MS, MIN_D1_BUDGET } from "../worker/handlers/subject-alerts.js";
import { handleAccountRiskV1 } from "../worker/handlers/account-risk-v1.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { D1RuleRepo } from "../worker/lib/alert-rules-store-d1.js";
import { D1AlertStore, SUBJECT_ALERT_TABLES } from "../worker/lib/alert-store-d1.js";
import { verifyReplay } from "../worker/lib/alert-pipeline.js";
import { toEvaluatorRule } from "../worker/lib/alert-rules-v1.js";
import { render, settle } from "../worker/lib/subject-alert-message.js";
import { eraseAccountRiskData } from "../worker/lib/account-delete.js";
import { collectAccountExport } from "../worker/lib/account-export.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const quiet = async (fn) => { const w = console.warn; const lines = []; console.warn = (...a) => lines.push(a.join(" ")); try { return [await fn(), lines]; } finally { console.warn = w; } };
const SUBJECTS = ALL.slice(0, 3).map((s, i) => ({ ...s, subject_id: "ast_" + String(i + 1).padStart(26, "0") }));
const [X, Y, Z] = SUBJECTS.map((s) => s.subject_id);
const MIN = 60_000, DAY = 86_400_000;
const day0 = Date.UTC(2026, 11, 1);
const T = (d, h = 0) => new Date(day0 + d * DAY + h * 3600_000).toISOString();
const at = (d, h = 13, m = 0) => day0 + d * DAY + h * 3600_000 + m * MIN;
const KEY = "test-session-key";

async function world() {
  const db = new D1(path.join(root, "migrations"));
  await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"],
    params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
  for (const s of ["shadow", "canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(db) });
  await recordGateEvent(db, "stablecoin", "passed", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES
      ('usr_a', '0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', 1, 1), ('usr_b', '0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2', 1, 1);
    INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('usr_a', 'plus', 'active', 1, 1), ('usr_b', 'pro', 'active', 1, 1);
    INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES
      ('ses_a', 'usr_a', '0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', ${Date.now()}, ${Date.now() + DAY}, ${Date.now()}),
      ('ses_b', 'usr_b', '0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2', ${Date.now()}, ${Date.now() + DAY}, ${Date.now()});
    INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, created_at, verified_at, secret) VALUES
      ('ch_mail', 'usr_a', 'email', 'secret-a@example.invalid', 'Work', 1, 1, 2, NULL),
      ('ch_hook', 'usr_a', 'webhook', 'https://hooks.example.com/tok_SECRET', NULL, 1, 1, 2, 'whsec_SECRET'),
      ('ch_new', 'usr_a', 'email', 'secret-new@example.invalid', NULL, 0, 1, NULL, NULL),
      ('ch_b', 'usr_b', 'email', 'secret-b@example.invalid', NULL, 1, 1, 2, NULL)`);
  const outbox = [];
  const w = {
    db, outbox, fail: null, n: 0, restated: 0,
    env: { HEALTH_DB: db, SUBJECT_ALERTS_ENABLED: "true", ACCOUNT_RISK_API_ENABLED: "true", SESSION_HMAC_KEY: KEY },
    async publish(d, coverage = {}, extra = {}) {
      for (let i = 0; i < SUBJECTS.length && !extra.revision_of; i++) {
        const S = SUBJECTS[i], inp = inputsFor(i, { day: d });
        const obs = [...inp.price.map(([src, val]) => ["price_usd", "USD", src, "market_feed", val]), ["top10_share", "ratio", "indexer_a", "indexer", inp.share]];
        for (const [metric_key, u, source_id, source_class, val] of obs) {
          await recordObservation(db, { ...S, metric_key, unit: u, source_id, source_class, evidence: syntheticEvidence(source_class), value_text: val,
            status: val == null ? "unavailable" : "observed", observed_at: T(d, 11), ingested_at: T(d, 11) });
        }
        for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
          const o = (await observationsAsOf(db, { ...S, metric_key: metric }, T(d, 12))).filter((x) => x.observed_at === T(d, 11));
          const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio",
            window_start: T(d, 11), window_end: T(d, 11), computed_at: T(d, 11), required_sources: sources, min_sources, tolerance: 0.01 }, o);
          await recordFeature(db, feature, input_observation_ids);
        }
      }
      if (extra.revision_of) {       // restate one input of X, as test/snapshot.mjs does
        const S = SUBJECTS[0], when = new Date(day0 + d * DAY + 11 * 3600_000 + ++w.restated * 15 * MIN).toISOString();
        await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: "feed_b", source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
          value_text: "0.99" + w.restated, status: "observed", observed_at: T(d, 11), ingested_at: when });
        const old = db.db.prepare("SELECT feature_id FROM features WHERE subject_id = ? AND feature_key = 'price_consensus' ORDER BY computed_at DESC").get(S.subject_id);
        const o = (await observationsAsOf(db, { ...S, metric_key: "price_usd" }, T(d, 12))).filter((x) => x.observed_at === T(d, 11));
        const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD",
          window_start: T(d, 11), window_end: T(d, 11), computed_at: when, required_sources: ["feed_a", "feed_b"], min_sources: 2, tolerance: 0.01 }, o);
        await recordFeature(db, { ...feature, supersedes_id: old.feature_id }, input_observation_ids);
      }
      const r = await runPublicationJob(db, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin", subjects: extra.subjects || SUBJECTS,
        as_of: T(d, 12), published_at: extra.published_at || T(d, 12), evaluators: { "stablecoin-risk": evaluator },
        contextFor: async (s) => ({ class: "stablecoin", coverage: coverage[s.subject_id] ?? 1, sources: 2, history_days: 60 }), ...(extra.revision_of ? { revision_of: extra.revision_of, revision_reason: extra.revision_reason, revision: { revision_kind: "data_correction", actor_role: "data_steward" } } : {}) });
      if (r.state !== "published") throw new Error("fixture did not publish: " + JSON.stringify(r));
      return r.snapshot_id;
    },
    async rule(o = {}) {
      const r = { id: "sar_" + String(++w.n).padStart(26, "0"), user_id: "usr_a", subject_type: "asset", subject_id: X, metric: "coverage", metric_label: "Evidence coverage", unit: "%",
        comparator: "below", trigger: 80, clear: 85, dwell: null, channels: ["ch_mail"], notify_coverage_loss: true, status: "active", version: 1, state: "armed", coverage: "ok",
        state_since: null, last_value: null, last_observed_at: null, last_tick_at: null, gap_since: null, last_reason: null, created_at: 1, updated_at: 1, ...o };
      await new D1RuleRepo(db).insert(r);
      return r.id;
    },
    scan: (now, opts = {}) => scanSubjectAlerts(w.env, null, { now, transports: w.transports, ...opts }),
    one: (sql, ...b) => db.db.prepare(sql).get(...b),
    all: (sql, ...b) => db.db.prepare(sql).all(...b),
    api: async (method, p, body, sid = "ses_a", headers = {}) => {
      const res = await handleAccountRiskV1(new Request("https://defiscoring.test" + p, { method, headers: { cookie: "ds_session=" + signSessionToken(sid, KEY), "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) }), w.env);
      const text = await res.text();
      return { status: res.status, text, body: text ? JSON.parse(text) : null };
    },
  };
  const t = (kind) => async (_env, m) => { if (w.fail) { const r = w.fail(kind, m); if (r) { if (r.throw) throw new Error(r.throw); if (!r.after) return r; outbox.push({ kind, ...m }); return r.after; } } outbox.push({ kind, ...m }); return { ok: true }; };
  w.transports = { email: t("email"), telegram: t("telegram"), webhook: t("webhook") };
  return w;
}
const deliveries = (w) => w.all("SELECT * FROM subject_alert_deliveries ORDER BY fired_at, id");
const events = (w) => w.all("SELECT * FROM subject_alert_events ORDER BY at, id").map((e) => ({ ...e, body: JSON.parse(e.event_json) }));
const secretFree = (t) => !/secret-|SECRET|hooks\.example/.test(t);

/* ---------- off by default ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  for (const v of [undefined, "false", "1", "TRUE"]) {
    const r = await scanSubjectAlerts({ ...w.env, SUBJECT_ALERTS_ENABLED: v }, null, { now: at(0), transports: w.transports });
    check(`flag ${JSON.stringify(v)}: skipped, nothing evaluated or sent`, r.skipped === "disabled" && events(w).length === 0 && w.outbox.length === 0, r);
  }
  const jobs = async (flag) => {
    const waits = [], log = console.log, warn = console.warn; console.log = console.warn = () => {};
    try { await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, { ...w.env, SUBJECT_ALERTS_ENABLED: flag }, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits); } finally { console.log = log; console.warn = warn; }
    return w.all("SELECT DISTINCT job FROM job_runs ORDER BY job").map((r) => r.job);
  };
  check("the */5 trigger starts only the wallet scan while the flag is unset", JSON.stringify(await jobs(undefined)) === '["alert-scan"]');
  check("with the flag the same trigger also records subject-alert-scan", (await jobs("true")).includes("subject-alert-scan"));
}

/* ---------- breach, repeat, clear ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.9 });
  const id = await w.rule({ channels: ["ch_mail", "ch_hook"] });
  let r = await w.scan(at(0));
  check("inside the limit: evaluated, no event, nothing sent", r.evaluated === 1 && r.events === 0 && w.outbox.length === 0 && events(w).length === 0, r);
  const snap = await w.publish(1, { [X]: 0.7 });
  r = await w.scan(at(1));
  check("a published crossing gives one event and one message per channel", r.events === 1 && r.sent === 2 && w.outbox.map((m) => m.kind).sort().join() === "email,webhook", { r, out: w.outbox });
  const c = events(w)[0].body.content;
  check("the event stores value, limit, as-of, model version, snapshot and permalink", c.value === 70 && c.trigger === 80 && c.as_of === T(1, 12) && c.snapshot_id === snap && !!c.model_version && c.permalink.includes(snap), c);
  const mail = w.outbox.find((m) => m.kind === "email"), hook = w.outbox.find((m) => m.kind === "webhook");
  check("the email names the asset, value, limit and as-of", mail.text.includes(X) && mail.text.includes("70%") && mail.text.includes("80%") && mail.text.includes("2026-12-02 12:00 UTC"), mail.text);
  check("no message calls the asset safe or low risk", !/\bsafe\b|low risk|guarantee/i.test(JSON.stringify(w.outbox)));
  check("the webhook carries the event id as its idempotency key", hook.deliveryId === events(w)[0].id && hook.payload.alerts[0].event_id === events(w)[0].id, hook);
  for (let i = 1; i <= 4; i++) await w.scan(at(1, 13, 5 * i));
  check("still past the limit on four more runs: no second event or message", events(w).length === 1 && w.outbox.length === 2, w.outbox.length);
  const row = w.one("SELECT state, coverage, last_value, version FROM subject_alert_rules WHERE id = ?", id);
  check("the rule row shows breached and the last value, and its version is unchanged", row.state === "breached" && row.last_value === 70 && row.version === 1, row);
  await w.publish(2, { [X]: 0.82 });
  await w.scan(at(2));
  check("between trigger and clear level: no event (no flapping)", events(w).length === 1);
  await w.publish(3, { [X]: 0.9 });
  await w.scan(at(3));
  check("past the clear level: one cleared event, sent", events(w).length === 2 && events(w)[1].type === "cleared" && w.outbox.length === 4, events(w));
  const store = new D1AlertStore(w.db, { tables: SUBJECT_ALERT_TABLES });
  const ev = await verifyReplay(store, toEvaluatorRule(await new D1RuleRepo(w.db).get("usr_a", id)));
  check("the stored log replays to the stored state and events", ev.consistent && ev.replayed_events === 2, ev);
}

/* ---------- uncertainty: gaps are not calm ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.7 });
  await w.rule(); const silent = await w.rule({ notify_coverage_loss: false });
  await w.scan(at(0));
  w.outbox.length = 0;
  await w.publish(1, {}, { subjects: SUBJECTS.slice(1) });          // X left the cohort
  await w.scan(at(1)); await w.scan(at(1, 13, 5)); await w.scan(at(1, 13, 10));
  check("no observation for ten minutes: no event yet, state still breached", events(w).filter((e) => e.type !== "breached").length === 0 && w.one("SELECT state, coverage FROM subject_alert_rules WHERE id = ?", silent).state === "breached");
  await w.scan(at(1, 13, 15));
  const lost = events(w).filter((e) => e.type === "coverage_lost");
  check("after the grace period both rules record lost coverage, and neither clears", lost.length === 2 && !events(w).some((e) => e.type === "cleared"), events(w).map((e) => e.type));
  check("only the rule that asked is told; the other keeps the record", w.outbox.length === 1 && lost.find((e) => e.rule_id === silent).body.notify === false && !deliveries(w).some((d) => d.rule_id === silent && d.event_id.includes("coverage")), w.outbox);
  check("the message says it cannot check, why, and that the last value was past the limit", /cannot check/.test(w.outbox[0].subject) && /not in current snapshot/.test(w.outbox[0].text) && /past your limit/.test(w.outbox[0].text), w.outbox[0]);
  await w.scan(at(1, 14));
  check("lost coverage is announced once", w.outbox.length === 1);
  await w.publish(2, { [X]: 0.7 });
  await w.scan(at(2));
  check("data back, still past the limit: restored, and no second breach", events(w).filter((e) => e.type === "breached").length === 2 && events(w).filter((e) => e.type === "coverage_restored").length === 2 && /can check/.test(w.outbox[1].subject), events(w).map((e) => e.type));
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.7 });
  const id = await w.rule();
  // The append-only trigger is dropped to simulate a row changed outside the Worker.
  w.db.db.exec("DROP TRIGGER IF EXISTS risk_snapshot_items_no_update");
  w.db.db.prepare("UPDATE risk_snapshot_items SET item_json = replace(item_json, '0.7', '0.1') WHERE subject_id = ?").run(X);
  await w.scan(at(0));
  const row = w.one("SELECT state, coverage, last_value, last_reason FROM subject_alert_rules WHERE id = ?", id);
  check("a snapshot that fails its integrity check gives no value and no breach", events(w).length === 0 && row.last_value === null && row.coverage === "gap" && row.last_reason === "integrity_error", row);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.7 });
  const id = await w.rule();
  await w.scan(at(0), { maxAgeSeconds: 600 });
  const row = w.one("SELECT coverage, last_reason FROM subject_alert_rules WHERE id = ?", id);
  check("a snapshot older than the configured age is a gap, not a value", events(w).length === 0 && row.coverage === "gap" && row.last_reason === "snapshot_too_old", row);
}

/* ---------- corrections ---------- */
{
  const w = await world();
  const a = await w.publish(0, { [X]: 0.6 });
  await w.rule();
  await w.scan(at(0));
  const b = await w.publish(0, { [X]: 0.75 }, { revision_of: a, revision_reason: "feed_b restated its price", published_at: T(0, 15) });
  await w.scan(at(0, 16)); await w.scan(at(0, 16, 5));
  const cor = events(w).filter((e) => e.type === "corrected");
  check("a revised figure still past the limit: one correction naming the first alert", cor.length === 1 && cor[0].body.previous_value === 60 && cor[0].body.value === 75 && cor[0].body.content.correction.corrects_event_id === events(w).find((e) => e.type === "breached").id, events(w).map((e) => e.body));
  check("the correction gives both values and the reason", w.outbox.length === 2 && /Correction/.test(w.outbox[1].subject) && /60%/.test(w.outbox[1].text) && /75%/.test(w.outbox[1].text) && /restated/.test(w.outbox[1].text), w.outbox[1]);
  await w.publish(0, { [X]: 0.95 }, { revision_of: b, revision_reason: "second restatement", published_at: T(0, 18) });
  await w.scan(at(0, 19));
  const last = events(w).at(-1);
  check("a revision back inside the limit clears, linked to the alert it corrects", last.type === "cleared" && last.body.content.correction?.revises === b && /revised/.test(w.outbox[2].text), last.body);
  check("the original event keeps its own time and value", events(w)[0].at === at(0) && events(w)[0].body.value === 60);
}
{
  const w = await world();
  const a = await w.publish(0, { [X]: 0.9 });
  await w.publish(1, { [X]: 0.6 });
  await w.rule();
  await w.scan(at(1));
  await repointCurrent(w.db, COHORT, a, { reason: "rollback", actor_role: "model_owner", at: T(1, 14) });
  await w.scan(at(1, 15));
  check("a rolled-back pointer is followed: the rule clears on the snapshot that is current", events(w).at(-1).type === "cleared" && events(w).at(-1).body.content.snapshot_id === a);
  check("…and the message says that an earlier figure was put back", /put back/.test(w.outbox.at(-1).text) && events(w).at(-1).body.content.published_as === "rolled_back", w.outbox.at(-1).text);
}
{
  const w = await world();
  const a = await w.publish(0, { [X]: 0.95 });
  await w.rule();
  await w.scan(at(0));
  await w.publish(0, { [X]: 0.6 }, { revision_of: a, revision_reason: "feed restated", published_at: T(0, 15) });
  await w.scan(at(0, 16));
  check("a first breach caused by a restatement says so, with the reason", /replaces one published earlier/.test(w.outbox.at(-1).text) && /feed restated/.test(w.outbox.at(-1).text), w.outbox.at(-1).text);
}

/* ---------- grouping, quiet hours, preferences ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5, [Y]: 0.5 });
  await w.rule(); await w.rule({ trigger: 60, clear: 65 }); await w.rule({ subject_id: Y }); await w.rule({ channels: ["ch_hook"] });
  await w.scan(at(0));
  const mails = w.outbox.filter((m) => m.kind === "email");
  check("two rules on one asset share a message; another asset gets its own", mails.length === 2 && mails.some((m) => /2 alerts/.test(m.subject)), mails.map((m) => m.subject));
  check("each rule reaches only the channels it names", w.outbox.filter((m) => m.kind === "webhook").length === 1 && w.outbox.find((m) => m.kind === "webhook").payload.alerts.length === 1);
}
{
  const w = await world();
  w.db.db.prepare("INSERT INTO alert_preferences (user_id, prefs_json, version, updated_at) VALUES ('usr_a', ?, 1, 1)")
    .run(JSON.stringify({ timezone: "Europe/Berlin", quiet_start: "22:00", quiet_end: "07:00", channels: { ch_hook: { quiet: false } } }));
  await w.publish(0, { [X]: 0.5, [Y]: 0.5 });
  await w.rule({ channels: ["ch_mail", "ch_hook"] }); await w.rule({ subject_id: Y });
  await w.scan(at(0, 22));   // 23:00 in Berlin
  check("quiet hours in the user's zone hold the email; the channel set to never be quiet is sent", w.outbox.length === 1 && w.outbox[0].kind === "webhook" && deliveries(w).filter((d) => d.status === "deferred" && d.reason === "quiet_period").length === 2, deliveries(w));
  check("the held alerts are already recorded with their own time", events(w).length === 2 && events(w).every((e) => e.at === at(0, 22)));
  await w.scan(at(1, 5, 55));
  check("06:55 in Berlin: still held", w.outbox.length === 1);
  await w.scan(at(1, 6));
  const digest = w.outbox[1];
  check("07:00 in Berlin: one digest with both, marked as held", w.outbox.length === 2 && /2 alerts held during your quiet hours/.test(digest.subject) && digest.text.includes(X) && digest.text.includes(Y), digest);
  await w.scan(at(1, 6, 5));
  check("the digest is sent once", w.outbox.length === 2);
}

/* ---------- durable claims and recovery ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  const [a, b] = await Promise.all([w.scan(at(0)), w.scan(at(0) + 7)]);
  check("two overlapping runs: one event, one message", events(w).length === 1 && w.outbox.length === 1, { a, b, n: w.outbox.length });
}
{
  // The run stops right after the event is committed, before any delivery row.
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  w.db.db.exec("CREATE TRIGGER stop_deliveries BEFORE INSERT ON subject_alert_deliveries BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const [r] = await quiet(() => w.scan(at(0)));
  check("delivery rows cannot be written: nothing is sent, the event is kept, the run is not ok", w.outbox.length === 0 && events(w).length === 1 && r.outcome === "partial", r);
  w.db.db.exec("DROP TRIGGER stop_deliveries");
  await w.scan(at(0, 13, 5));
  check("the next run sends the alert the first one left behind, once", w.outbox.length === 1 && deliveries(w)[0].status === "sent", deliveries(w));
  await w.scan(at(0, 13, 10));
  check("and not again", w.outbox.length === 1);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  w.db.db.exec("CREATE TRIGGER stop_deliveries BEFORE INSERT ON subject_alert_deliveries BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await quiet(() => w.scan(at(0)));
  w.db.db.exec("DROP TRIGGER stop_deliveries");
  await w.scan(at(0) + UNDELIVERED_WINDOW_MS + MIN);
  check("an alert more than a day late is not sent as if it were new; the record stays", w.outbox.length === 0 && events(w).length === 1);
}
{
  // The run stops between recording the rows and claiming them.
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  w.db.db.exec("CREATE TRIGGER no_claim BEFORE UPDATE ON subject_alert_deliveries WHEN NEW.status = 'sending' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await quiet(() => w.scan(at(0)));
  check("a refused claim sends nothing", w.outbox.length === 0 && deliveries(w)[0].status === "queued", deliveries(w));
  w.db.db.exec("DROP TRIGGER no_claim");
  await w.scan(at(0, 13, 5));
  check("a fresh queued row is left alone: another run may still hold it", w.outbox.length === 0);
  await w.scan(at(0, 13, 10));
  check("after the lease it is claimed and sent once", w.outbox.length === 1 && deliveries(w)[0].status === "sent", deliveries(w));
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  w.fail = () => ({ after: { ok: false, error: "timeout" } });   // delivered, then the answer was lost
  await w.scan(at(0));
  w.fail = null;
  for (let i = 1; i < 30; i++) await w.scan(at(0, 13, 5 * i));
  const d = deliveries(w)[0];
  check("an answer lost after sending is recorded as unknown and never sent again", w.outbox.length === 1 && d.status === "failed" && d.reason === "outcome_unknown", { d, n: w.outbox.length });
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule({ channels: ["ch_hook", "ch_mail"] });
  let tries = 0;
  w.fail = (kind) => (kind === "webhook" && ++tries < 3 ? { ok: false, status: 503, error: "http_503" } : null);
  await w.scan(at(0));
  check("a refusing receiver does not stop the other channel", w.outbox.length === 1 && w.outbox[0].kind === "email" && deliveries(w).some((d) => d.status === "retry_scheduled"));
  for (let i = 1; i <= 4; i++) await w.scan(at(0, 13, 5 * i));
  check("a 503 is retried with the same idempotency key until it is accepted, once", tries === 3 && w.outbox.filter((m) => m.kind === "webhook").length === 1 && w.outbox[1].deliveryId === events(w)[0].id, { tries, n: w.outbox.length });
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule({ channels: ["ch_hook"] });
  let tries = 0;
  w.fail = () => { tries++; return { ok: false, status: 410, error: "http_410:gone tok_SECRET" }; };
  await w.scan(at(0)); await w.scan(at(0, 14)); await w.scan(at(0, 18));
  check("a receiver that is gone is tried once and shown as failed, never sent", tries === 1 && deliveries(w)[0].status === "failed" && deliveries(w)[0].reason === "rejected");
  const e = await w.api("GET", "/api/v1/alerts/events");
  check("the account page shows the reason and not the receiver's own text", e.body.events[0].deliveries[0].status === "failed" && e.body.events[0].deliveries[0].reason === "rejected" && secretFree(e.text), e.text);
}
{
  const w = await world();
  w.db.db.prepare("INSERT INTO alert_preferences (user_id, prefs_json, version, updated_at) VALUES ('usr_a', ?, 1, 1)").run(JSON.stringify({ timezone: "UTC", quiet_start: "13:02", quiet_end: "15:00" }));
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  w.fail = () => ({ ok: false, error: "gmail_send_failed: 503 busy" });
  await w.scan(at(0));
  w.fail = null;
  await w.scan(at(0, 13, 5));
  check("a retry that falls into quiet hours waits", w.outbox.length === 0 && deliveries(w)[0].status === "deferred", deliveries(w));
  await w.scan(at(0, 15));
  check("and goes out when they end", w.outbox.length === 1 && deliveries(w)[0].status === "sent", deliveries(w));
}

/* ---------- who may be sent what ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule({ channels: ["ch_b"] });
  await w.rule({ channels: ["ch_new"] });
  await w.rule({ channels: [] });
  const r = await w.scan(at(0));
  check("another account's channel, an unverified channel and no channel all send nothing", w.outbox.length === 0 && r.sent === 0);
  check("each is recorded as not sent, with the reason", deliveries(w).length === 3 && deliveries(w).every((d) => d.status === "suppressed" && d.reason === "no_verified_channel" && d.user_id === "usr_a"), deliveries(w));
}
{
  const w = await world();
  w.db.db.prepare("INSERT INTO alert_preferences (user_id, prefs_json, version, updated_at) VALUES ('usr_a', ?, 1, 1)").run(JSON.stringify({ timezone: "UTC", quiet_start: "12:30", quiet_end: "15:00" }));
  await w.publish(0, { [X]: 0.5 });
  await w.rule({ channels: ["ch_mail", "ch_hook"] });
  await w.scan(at(0));
  w.db.db.exec("UPDATE alert_channels SET is_verified = 0 WHERE id = 'ch_mail'; DELETE FROM alert_channels WHERE id = 'ch_hook'");
  await w.scan(at(0, 15));
  check("a channel unverified or removed while an alert was held receives nothing", w.outbox.length === 0 && deliveries(w).every((d) => d.status === "failed" && d.reason === "rejected"), deliveries(w));
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  w.db.db.exec("UPDATE users SET suspended_at = 1 WHERE id = 'usr_a'");
  await w.scan(at(0));
  check("a suspended account is neither evaluated nor sent anything", events(w).length === 0 && w.outbox.length === 0);
  w.db.db.exec("UPDATE users SET suspended_at = NULL WHERE id = 'usr_a'");
  await w.scan(at(0, 13, 5));
  check("after the suspension ends its rules run again", w.outbox.length === 1);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.9, [Y]: 0.5, [Z]: 0.9 });
  const LIST = "awl_" + "b".repeat(26), MINE = "awl_" + "a".repeat(26);
  w.db.db.exec(`INSERT INTO asset_watchlists (id, user_id, name, created_at, updated_at) VALUES ('${LIST}', 'usr_b', 'Private', 1, 1), ('${MINE}', 'usr_a', 'Core', 1, 1);
    INSERT INTO asset_watchlist_items (list_id, asset_id, added_at) VALUES ('${LIST}', '${Y}', 1)`);
  const body = { subject_type: "asset_watchlist", metric: "coverage", comparator: "below", trigger: 80, clear: 85, channels: ["ch_mail"] };
  const foreign = await w.api("POST", "/api/v1/alerts/rules", { ...body, subject_id: LIST });
  const none = await w.api("POST", "/api/v1/alerts/rules", { ...body, subject_id: "awl_" + "z".repeat(26) });
  check("a rule on another account's watchlist is refused exactly like one that does not exist", foreign.status === 422 && foreign.text === none.text && w.one("SELECT COUNT(*) n FROM subject_alert_rules").n === 0, foreign);
  const dry = await w.api("POST", "/api/v1/alerts/rules/dry-run", { ...body, subject_id: LIST });
  check("so is a dry run on it", dry.status === 422 && dry.text === none.text, dry);
  check("a rule on the user's own list is accepted", (await w.api("POST", "/api/v1/alerts/rules", { ...body, subject_id: MINE })).status === 201);
  const id = await w.rule({ subject_type: "asset_watchlist", subject_id: LIST });   // a row written some other way
  await w.scan(at(0));
  const row = w.one("SELECT last_value, last_reason, coverage FROM subject_alert_rules WHERE id = ?", id);
  check("a stored rule that names it reads nothing from it", row.last_value === null && row.last_reason === "watchlist_not_found" && w.outbox.length === 0, row);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.9, [Y]: 0.5 });
  const L = "awl_" + "a".repeat(26);
  w.db.db.prepare("INSERT INTO asset_watchlists (id, user_id, name, created_at, updated_at) VALUES (?, 'usr_a', 'Core', 1, 1)").run(L);
  for (const a of [X, Y, "ast_unknown"]) w.db.db.prepare("INSERT INTO asset_watchlist_items (list_id, asset_id, added_at) VALUES (?, ?, 1)").run(L, a);
  await w.rule({ subject_type: "asset_watchlist", subject_id: L });
  await w.scan(at(0));
  const c = events(w)[0]?.body.content;
  check("a watchlist fires on its worst asset, names it, and says how many could be read", c?.value === 50 && c.subject_label === Y && c.members.usable === 2 && c.members.total === 3 && /2 of 3 assets/.test(w.outbox[0].text), { c, out: w.outbox[0] });
}

/* ---------- edited rules ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.7 });
  const id = await w.rule();
  await w.scan(at(0));
  let r = await w.api("PUT", `/api/v1/alerts/rules/${id}`, { trigger: 60, clear: 65 });
  await w.scan(at(0, 14));
  check("a lower limit re-arms the rule: 70 is inside 60, no message", r.status === 200 && r.body.rearmed && w.outbox.length === 1 && w.one("SELECT state FROM subject_alert_rules WHERE id = ?", id).state === "armed", r.body);
  await w.api("PUT", `/api/v1/alerts/rules/${id}`, { trigger: 75, clear: 80 });
  await w.scan(at(0, 15)); await w.scan(at(0, 15, 5));
  check("a limit moved past the value fires once under the new limit", w.outbox.length === 2 && /75%/.test(w.outbox[1].text), w.outbox.length);
  await w.api("PUT", `/api/v1/alerts/rules/${id}`, { dwell: { clear_secs: 600 } });
  await w.scan(at(0, 16));
  check("a changed waiting time keeps the state: no repeat", w.outbox.length === 2 && w.one("SELECT state FROM subject_alert_rules WHERE id = ?", id).state === "breached");
  const store = new D1AlertStore(w.db, { tables: SUBJECT_ALERT_TABLES });
  const v = await verifyReplay(store, toEvaluatorRule(await new D1RuleRepo(w.db).get("usr_a", id)));
  check("the log still replays after the edits", v.consistent, v);
  await w.api("PUT", `/api/v1/alerts/rules/${id}`, { status: "paused" });
  await w.publish(1, { [X]: 0.95 });
  const n = events(w).length;
  await w.scan(at(1));
  check("a paused rule is not evaluated", events(w).length === n && w.outbox.length === 2);
}

/* ---------- a failing rule, budget, rotation ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule(); const bad = await w.rule({ metric: "no.such.metric" }); await w.rule({ subject_id: Y, trigger: 100, clear: 100 });
  const [r, warned] = await quiet(() => w.scan(at(0)));
  check("a rule that cannot be evaluated is reported and does not stop the others", r.failed === 1 && r.evaluated === 2 && w.outbox.length === 1 && warned.some((l) => l.includes(bad)) && r.outcome === "partial", { r, warned });
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  for (let i = 0; i < 9; i++) {
    w.db.db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)").run(`usr_m${i}`, "0x" + String(i).padStart(40, "d"));
    w.db.db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'pro', 'active', 1, 1)").run(`usr_m${i}`);
    w.db.db.prepare("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at, verified_at) VALUES (?, ?, 'email', ?, 1, 1, 2)").run(`ch_m${i}`, `usr_m${i}`, `m${i}@example.invalid`);
    await w.rule({ user_id: `usr_m${i}`, channels: [`ch_m${i}`] });
  }
  const seen = [];
  for (let k = 0; k < 9 && w.outbox.length < 9; k++) { const r = await w.scan(at(0, 13, 5 * k), { d1Budget: 90 }); seen.push(r); }
  check("a D1 budget is never exceeded and is reported as capped", seen.every((r) => r.d1_calls <= 90) && seen[0].capped && seen[0].outcome === "aborted", seen);
  check("later runs continue where the last one stopped until everyone is served, once each", w.outbox.length === 9 && new Set(w.outbox.map((m) => m.to)).size === 9, seen.map((r) => [r.users, r.sent]));
}

/* ---------- reading it back, export, deletion ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  const id = await w.rule({ channels: ["ch_mail", "ch_hook"] });
  await w.scan(at(0)); await w.publish(1, { [X]: 0.95 }); await w.scan(at(1));
  const all = await w.api("GET", "/api/v1/alerts/events");
  check("the owner reads each event with its deliveries, newest first", all.status === 200 && all.body.events.map((e) => e.type).join() === "cleared,breached" && all.body.events[1].deliveries.length === 2 && all.body.events[1].deliveries.every((d) => d.label === "Sent"), all.body);
  check("no address, token or secret is in the answer", secretFree(all.text), all.text);
  const p1 = await w.api("GET", "/api/v1/alerts/events?limit=1");
  const p2 = await w.api("GET", "/api/v1/alerts/events?limit=1&before=" + p1.body.next_before);
  check("pages do not overlap and end", p1.body.events[0].type === "cleared" && p2.body.events[0].type === "breached" && p2.body.next_before === null, [p1.body, p2.body]);
  const b = await w.api("GET", "/api/v1/alerts/events", undefined, "ses_b");
  const bCursor = await w.api("GET", "/api/v1/alerts/events?before=" + p1.body.next_before, undefined, "ses_b");
  check("another account sees none of it, with or without a borrowed cursor", b.body.events.length === 0 && bCursor.body.events.length === 0);
  check("a malformed cursor is refused", (await w.api("GET", "/api/v1/alerts/events?before=1'%20OR%201=1")).status === 400);
  check("no session: 401", (await w.api("GET", "/api/v1/alerts/events", undefined, "ses_forged")).status === 401);
  check("writing to it is refused", (await w.api("POST", "/api/v1/alerts/events", {})).status === 405);
  const dry = await w.api("POST", "/api/v1/alerts/rules/dry-run", { subject_type: "asset", subject_id: X, metric: "coverage", comparator: "below", trigger: 80, clear: 85, channels: [] });
  check("a dry run replays the published history and is labelled a replay", dry.body.available && dry.body.replay && dry.body.snapshots === 2 && dry.body.events.map((e) => e.type).join() === "breached,cleared", dry.body);
  const ex = await collectAccountExport(w.db, "usr_a"), exB = await collectAccountExport(w.db, "usr_b");
  check("the account export holds the events and deliveries, without addresses in them", ex.complete && ex.subject_alert_events.length === 2 && ex.subject_alert_deliveries.length === 4 && secretFree(JSON.stringify([ex.subject_alert_events, ex.subject_alert_deliveries])), ex.unavailable);
  check("another account's export holds none", exB.subject_alert_events.length === 0 && exB.subject_alert_deliveries.length === 0);
  const gone = await eraseAccountRiskData(w.db, "usr_a");
  check("deleting the account removes state, observations, events and deliveries", gone.subject_alert_deliveries === 4 && gone.subject_alert_events === 2 && gone.subject_alert_observations === 2 && gone.subject_alert_state === 1 && gone.subject_alert_rules === 1 && !w.one("SELECT 1 x FROM subject_alert_state WHERE rule_id = ?", id), gone);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.7 });
  const id = await w.rule();
  await w.scan(at(0)); await w.scan(at(0, 14)); await w.scan(at(35));
  const r = await pruneSubjectAlerts(w.env, { now: at(35, 14) });
  const store = new D1AlertStore(w.db, { tables: SUBJECT_ALERT_TABLES });
  const v = await verifyReplay(store, toEvaluatorRule(await new D1RuleRepo(w.db).get("usr_a", id)));
  check("observations past 30 days are folded into the seed and the rest still replays", r.removed === 2 && v.consistent && events(w).length === 1, { r, v });
}

/* ---------- message details ---------- */
{
  const item = (o = {}) => ({ event_id: "e", rule_id: "r", occurred_at: 1, payload: { type: "breached", at: 1, content: { metric_label: "Evidence coverage", subject_type: "asset", subject_id: "<b>x</b>\r\nBcc: a", comparator: "below", unit: "%", trigger: 80, value: 1.005, permalink: "/x\"><script>", ...o } } });
  const m = render({ items: [item()], digest: false });
  check("text from data cannot add a mail header or markup", !/[\r\n]/.test(m.subject) && [m.html, m.telegram].every((t) => !["<script", "<b>x"].some((tag) => t.toLowerCase().includes(tag))), m);
  const big = render({ items: Array.from({ length: 80 }, () => item({ subject_id: "ast_x" })), digest: true });
  check("a long digest stays under Telegram's limit, says what is left out, and closes its tags", big.telegram.length <= 4096 && /more alerts are listed/.test(big.telegram) && (big.telegram.match(/<b>/g) || []).length === (big.telegram.match(/<\/b>/g) || []).length, big.telegram.length);
  const model = render({ items: [item({ coincides_with_model_change: true })], digest: false });
  check("a change of model version is named as a possible cause", /model version changed/.test(model.text));
  const out = (r) => { try { settle(r); return "sent"; } catch (e) { return e.outcome ?? "retry"; } };
  const cases = [[{ ok: true }, "sent"], [{ ok: false, status: 500, error: "http_500" }, "retry"], [{ ok: false, status: 429, error: "http_429" }, "retry"], [{ ok: false, status: 504, error: "http_504" }, "unknown"],
    [{ ok: false, status: 502, error: "telegram_send_failed: 502 x" }, "unknown"], [{ ok: false, error: "gmail_send_failed: 502 x" }, "unknown"], [{ ok: false, status: 404, error: "http_404" }, "rejected"],
    [{ ok: false, status: 302, error: "redirect_not_followed" }, "rejected"], [{ ok: false, error: "timeout" }, "unknown"], [{ ok: false, error: "gmail_token_failed: 500 x" }, "retry"],
    [{ ok: false, error: "gmail_send_failed: 400 x" }, "rejected"], [{ ok: false, error: "telegram_send_failed: 429 x" }, "retry"], [{ ok: false, error: "unsafe_url:private" }, "rejected"], [undefined, "unknown"]];
  check("each transport answer is final, retried or unknown as intended", cases.every(([r, want]) => out(r) === want), cases.map(([r, want]) => [r, want, out(r)]));
}

/* ---------- the plan at the time of sending, as for wallet alerts (tiers.js, #757) ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule({ channels: ["ch_mail", "ch_hook"] });
  w.db.db.exec("UPDATE subscriptions SET status = 'canceled' WHERE user_id = 'usr_a'");
  await w.scan(at(0));
  check("an account without a paid plan is neither evaluated nor sent anything", events(w).length === 0 && w.outbox.length === 0);
  w.db.db.exec("UPDATE subscriptions SET status = 'active', tier = 'pro' WHERE user_id = 'usr_a'");
  await w.scan(at(0, 13, 5));
  const by = (id) => deliveries(w).find((d) => d.channel_id === id);
  check("with a plan again its rules go on; a webhook needs Plus and is recorded as not sent, with the reason", w.outbox.length === 1 && w.outbox[0].kind === "email" && by("ch_mail").status === "sent"
    && by("ch_hook").status === "suppressed" && by("ch_hook").reason === "webhook_not_in_plan", deliveries(w));
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule({ channels: ["ch_hook"] });
  w.fail = () => ({ ok: false, status: 503, error: "http_503" });
  await w.scan(at(0));
  w.fail = null;
  w.db.db.exec("UPDATE subscriptions SET tier = 'pro' WHERE user_id = 'usr_a'");
  const before = w.outbox.length;
  await w.scan(at(0, 13, 15));
  check("a webhook waiting for another try gets nothing once the plan has none", w.outbox.length === before && deliveries(w)[0].status === "failed" && deliveries(w)[0].reason === "rejected", deliveries(w));
}
{
  // A gateway that got no answer in time: the endpoint behind it may have the alert.
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule({ channels: ["ch_hook"] });
  let tries = 0;
  w.fail = () => (++tries, { ok: false, status: 504, error: "http_504" });
  for (let k = 0; k < 4; k++) await w.scan(at(0, 13, 15 * k));
  check("a 504 is recorded as unknown and never sent again", tries === 1 && deliveries(w)[0].status === "failed" && deliveries(w)[0].reason === "outcome_unknown", { tries, d: deliveries(w) });
}

/* ---------- acknowledgement and corrections as the account sees them (#721, migration 0075) ---------- */
{
  const w = await world();
  const first = await w.publish(0, { [X]: 0.5 });
  await w.rule();
  await w.scan(at(0));
  const [breach] = events(w), url = (id) => `/api/v1/alerts/events/${encodeURIComponent(id)}/acknowledge`;
  const get = async (sid) => (await w.api("GET", "/api/v1/alerts/events", undefined, sid)).body.events;
  check("an alert starts unacknowledged, with the time of its figure, of the event and of the send", (({ acknowledged_at, content, at: t, deliveries: d }) => acknowledged_at === null && content.as_of === T(0, 12) && t === at(0) && d[0].delivered_at > 0)((await get())[0]));
  const other = await w.api("POST", url(breach.id), undefined, "ses_b"), none = await w.api("POST", url("ast:none:breached:1"), undefined, "ses_b");
  check("another account's alert answers like a missing one, and stays unacknowledged", other.status === 404 && other.text === none.text && w.one("SELECT COUNT(*) AS n FROM subject_alert_acks").n === 0, [other, none]);
  check("no session: 401, nothing stored", (await w.api("POST", url(breach.id), undefined, "ses_forged")).status === 401 && w.one("SELECT COUNT(*) AS n FROM subject_alert_acks").n === 0);
  check("reading the acknowledge path is refused", (await w.api("GET", url(breach.id))).status === 405);
  const [r1, r2] = await Promise.all([w.api("POST", url(breach.id)), w.api("POST", url(breach.id))]);
  const again = await w.api("POST", url(breach.id));
  check("acknowledged once: a repeat gives the first time", r1.status === 200 && r1.text === r2.text && again.text === r1.text && w.one("SELECT COUNT(*) AS n FROM subject_alert_acks").n === 1 && (await get())[0].acknowledged_at === r1.body.acknowledged_at, [r1, r2, again]);
  const late = await w.api("POST", url(breach.id), undefined, "ses_b");
  check("once acknowledged it still answers another account like a missing one", late.status === 404 && late.text === none.text, late);
  let kept = false; try { w.db.db.exec("UPDATE subject_alert_acks SET at = 1"); } catch { kept = true; }
  check("the time cannot be changed afterwards", kept);

  await w.publish(0, { [X]: 0.6 }, { revision_of: first, revision_reason: "restated input", published_at: T(0, 14) });
  await w.scan(at(0, 15));
  const list = await get(), fix = list.find((e) => e.type === "corrected"), old = list.find((e) => e.id === breach.id);
  check("a correction names the alert it corrects, and that alert names the correction", fix?.content.correction.corrects_event_id === breach.id && old.corrected_by.length === 1 && old.corrected_by[0].id === fix.id && fix.corrected_by.length === 0, list);
  check("the corrected alert keeps its figure and its acknowledgement; the correction is new", old.content.value === 50 && old.acknowledged_at !== null && fix.acknowledged_at === null, old);

  check("the account's export has it, another account's has not", JSON.stringify((await collectAccountExport(w.db, "usr_a")).subject_alert_acks).includes(breach.id) && !(await collectAccountExport(w.db, "usr_b")).subject_alert_acks.length);
  const { eraseAccountRiskData } = await import("../worker/lib/account-delete.js");
  await eraseAccountRiskData(w.db, "usr_a");
  check("deleting the account removes it", w.one("SELECT COUNT(*) AS n FROM subject_alert_acks").n === 0);
}
{
  const w = await world();
  w.db.db.exec("DROP TABLE subject_alert_acks");
  await w.publish(0, { [X]: 0.5 }); await w.rule(); await w.scan(at(0));
  const { eraseAccountRiskData } = await import("../worker/lib/account-delete.js");
  check("before migration 0075: alerts are still sent, the list says that it is unavailable", w.outbox.length === 1 && (await w.api("GET", "/api/v1/alerts/events")).status === 503);
  await eraseAccountRiskData(w.db, "usr_a");
  check("and an account can still be deleted", w.one("SELECT COUNT(*) AS n FROM subject_alert_events").n === 0);
}

/* ---------- a list whose worst asset loses its data (#811) ---------- */
const withList = (w, ids = [X, Y, Z]) => {
  w.db.db.exec("INSERT INTO asset_watchlists (id, user_id, name, created_at, updated_at) VALUES ('awl_s11', 'usr_a', 'List', 1, 1)");
  for (const id of ids) w.db.db.prepare("INSERT INTO asset_watchlist_items (list_id, asset_id, added_at) VALUES ('awl_s11', ?, 1)").run(id);
  return { subject_type: "asset_watchlist", subject_id: "awl_s11" };
};
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  const id = await w.rule(withList(w));
  await w.scan(at(0));
  await w.publish(1, {}, { subjects: SUBJECTS.slice(1) });          // the asset past the limit leaves the cohort
  await w.scan(at(1)); await w.scan(at(1, 13, 5));
  check("the asset past the limit has no data: the other assets do not clear the list", events(w).length === 1 && w.outbox.length === 1 && w.one("SELECT state FROM subject_alert_rules WHERE id = ?", id).state === "breached", events(w).map((e) => e.type));
  await w.scan(at(1, 13, 20));
  const lost = events(w).at(-1);
  check("after the grace period the list says that it cannot check, and cites no other asset's figure", lost.type === "coverage_lost" && lost.body.reason === "past_limit_member_missing" && lost.body.content.snapshot_id === null && /cannot check/.test(w.outbox[1].subject) && /past your limit/.test(w.outbox[1].text), lost.body);
  await w.publish(2, { [Y]: 0.6 }, { subjects: SUBJECTS.slice(1) });
  await w.scan(at(2));
  check("another asset past the limit is a value again: restored, not cleared", events(w).at(-1).type === "coverage_restored" && w.one("SELECT last_value AS v FROM subject_alert_rules WHERE id = ?", id).v === 60, events(w).map((e) => e.type));
  await w.publish(3, {}, { subjects: SUBJECTS.slice(1) });
  await w.scan(at(3));
  check("that asset recovers while the first is still missing: still not cleared", !events(w).some((e) => e.type === "cleared"));
  await w.publish(4, { [X]: 0.95 });
  await w.scan(at(4));
  check("the first asset is back inside the limit: cleared once", events(w).filter((e) => e.type === "cleared").length === 1, events(w).map((e) => e.type));
  const v = await verifyReplay(new D1AlertStore(w.db, { tables: SUBJECT_ALERT_TABLES }), toEvaluatorRule(await new D1RuleRepo(w.db).get("usr_a", id)));
  check("the log replays to the same state, members included", v.consistent, v);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule(withList(w));
  await w.scan(at(0));
  w.db.db.prepare("DELETE FROM asset_watchlist_items WHERE asset_id = ?").run(X);
  await w.scan(at(0, 13, 5));
  check("taking the asset off the list is the user's own change: the list clears", events(w).at(-1).type === "cleared");
}

/* ---------- an operator settles a send nobody can confirm (#757) ---------- */
{
  const w = await world();
  w.db.db.exec("UPDATE users SET is_admin = 1 WHERE id = 'usr_b'");
  const admin = async (method, p, body, sid = "ses_b") => {
    const res = await worker.fetch(new Request("https://defiscoring.com" + p, { method, headers: { origin: "https://defiscoring.com", cookie: "ds_session=" + signSessionToken(sid, KEY), "content-type": "application/json" },
      body: body && JSON.stringify(body) }), { ...w.env, ALLOWED_ORIGINS: "https://defiscoring.com" }, { waitUntil() {} });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  };
  const list = (q = "") => admin("GET", "/api/admin/alerts/deliveries?source=subject" + q);
  const settleIt = (id, body, sid) => admin("POST", `/api/admin/alerts/deliveries/${id}/reconcile`, body, sid);
  w.db.db.prepare("INSERT INTO alert_preferences (user_id, prefs_json, version, updated_at) VALUES ('usr_a', ?, 1, 1)").run(JSON.stringify({ timezone: "Europe/Berlin", quiet_start: "22:00", quiet_end: "07:00" }));
  await w.publish(0, { [X]: 0.5, [Y]: 0.5, [Z]: 0.5 });
  await w.rule(); await w.rule({ subject_id: Y }); await w.rule({ subject_id: Z, channels: ["ch_hook"] });
  await w.scan(at(0, 22));
  w.fail = () => ({ after: { ok: false, error: "timeout" } });
  await w.scan(at(1, 6)); await w.scan(at(1, 6, 15));
  w.fail = null;
  const sent = w.outbox.length, mail = deliveries(w).filter((d) => d.channel_id === "ch_mail"), hook = deliveries(w).find((d) => d.channel_id === "ch_hook");
  check("fixture: a digest of two and one other message, each with no known outcome", mail.length === 2 && mail[0].message_id === mail[1].message_id && [...mail, hook].every((d) => d.reason === "outcome_unknown"), deliveries(w));
  const l = await list("&status=failed");
  check("operators see them, can settle them and cannot resend them", l.status === 200 && l.body.deliveries.length === 3 && l.body.deliveries.every((d) => d.can_reconcile && d.can_replay === false && d.reason === "outcome_unknown"), l);
  check("the list shows no destination, secret or alert content", !/secret-|SECRET/.test(l.text) && !/payload|Evidence coverage/.test(l.text), l.text);
  check("the wallet list does not mix them in", (await admin("GET", "/api/admin/alerts/deliveries")).body.deliveries.length === 0);
  check("a customer is refused", [401, 403].includes((await settleIt(mail[0].id, { outcome: "delivered", reason: "x" }, "ses_a")).status));
  const bad = [await settleIt(mail[0].id, { outcome: "sent", reason: "x" }), await settleIt(mail[0].id, { outcome: "delivered" }), await settleIt("nope", { outcome: "delivered", reason: "x" })];
  check("a wrong outcome, no reason and an unknown id change nothing", bad.map((r) => r.status).join() === "400,400,404" && deliveries(w).every((d) => d.reason === "outcome_unknown"), bad);
  const done = await settleIt(mail[0].id, { outcome: "delivered", reason: "fixture: mail log" });
  const after = deliveries(w);
  check("the digest is settled for both alerts, with no invented time, and the other message is untouched", done.status === 200 && done.body.alerts === 2
    && after.filter((d) => d.channel_id === "ch_mail").every((d) => d.status === "sent" && d.reason === "confirmed_delivered" && d.delivered_at === null && JSON.parse(d.row_json).reason === "confirmed_delivered")
    && after.find((d) => d.id === hook.id).reason === "outcome_unknown", { done, after });
  const audit = w.all("SELECT * FROM admin_audit_log WHERE action = 'alert.reconcile'");
  check("one audit row, with who, why and the event, and nothing of the customer", audit.length === 1 && audit[0].actor_id === "usr_b" && audit[0].reason === "fixture: mail log" && JSON.parse(audit[0].after_json).alerts === 2 && secretFree(JSON.stringify(audit)), audit);
  check("settling it again is refused", (await settleIt(mail[1].id, { outcome: "not_delivered", reason: "x" })).body.error === "outcome_already_known");
  const race = await Promise.all(["delivered", "not_delivered"].map((outcome) => settleIt(hook.id, { outcome, reason: "x" })));
  check("two operators at once: one outcome, one audit row", race.map((r) => r.status).sort().join() === "200,409" && w.one("SELECT COUNT(*) n FROM admin_audit_log WHERE action = 'alert.reconcile'").n === 2, race);
  for (let i = 1; i < 6; i++) await w.scan(at(1, 7, 5 * i));
  check("nothing is sent by settling, nor by later runs", w.outbox.length === sent, w.outbox.length);
  w.db.db.prepare("UPDATE subject_alert_deliveries SET status = 'sending', reason = NULL, claimed_at = ? WHERE id = ?").run(Date.now(), hook.id);
  check("a send in progress cannot be settled", (await settleIt(hook.id, { outcome: "delivered", reason: "x" })).body.error === "still_sending");
  w.db.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE subject_alert_deliveries");
  check("before migration 0071 the list says so, and wallet alerts still work", (await list()).body.error === "subject_alerts_not_installed" && (await admin("GET", "/api/admin/alerts/deliveries")).status === 200
    && (await settleIt("nope", { outcome: "delivered", reason: "x" })).status === 404);
}

/* ---------- a digest or group that fails is retried as one message ---------- */
{
  const w = await world();
  w.db.db.prepare("INSERT INTO alert_preferences (user_id, version, prefs_json, updated_at) VALUES ('usr_a', 1, ?, 1)").run(JSON.stringify({ timezone: "UTC", quiet_start: "12:30", quiet_end: "14:00" }));
  await w.publish(0, { [X]: 0.5 });
  for (let i = 0; i < 6; i++) await w.rule({ trigger: 80 - i });
  await w.scan(at(0));
  let tries = 0;
  w.fail = () => (++tries <= 2 ? { ok: false, status: 503, error: "gmail_send_failed: 503" } : null);
  await w.scan(at(0, 14)); await w.scan(at(0, 14, 5)); await w.scan(at(0, 14, 20)); await w.scan(at(0, 15));
  check("a digest of six refused twice: three requests in all, and one message, still a digest", tries === 3 && w.outbox.length === 1 && /6 alerts held/.test(w.outbox[0].subject), { tries, out: w.outbox.map((m) => m.subject) });
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  for (let i = 0; i < 3; i++) await w.rule({ trigger: 80 - i, channels: ["ch_hook"] });
  const keys = [];
  w.fail = (_k, m) => { keys.push(m.deliveryId); return keys.length === 1 ? { ok: false, status: 503, error: "webhook_failed: 503" } : null; };
  await w.scan(at(0)); await w.scan(at(0, 13, 5));
  check("a refused group is one webhook again, with the same idempotency key", keys.length === 2 && keys[0] === keys[1] && w.outbox[0].payload.alerts.length === 3, keys);
}

/* ---------- revised twice between two runs ---------- */
{
  const w = await world();
  const a = await w.publish(0, { [X]: 0.6 });
  await w.rule();
  await w.scan(at(0));
  const b = await w.publish(0, { [X]: 0.65 }, { revision_of: a, revision_reason: "first restatement", published_at: T(0, 15) });
  await w.publish(0, { [X]: 0.75 }, { revision_of: b, revision_reason: "second restatement", published_at: T(0, 16) });
  await w.scan(at(0, 17)); await w.scan(at(0, 17, 5));
  const cor = events(w).filter((e) => e.type === "corrected");
  check("two revisions between runs: one correction, from the figure that was sent to the current one", cor.length === 1 && cor[0].body.previous_value === 60 && cor[0].body.value === 75 && cor[0].body.content.correction.revises === a, events(w).map((e) => e.body));
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.6 });
  await w.rule();
  await w.scan(at(0));
  const b = await w.publish(1, { [X]: 0.65 });
  await w.publish(1, { [X]: 0.7 }, { revision_of: b, revision_reason: "restated", published_at: T(1, 15) });
  await w.scan(at(1, 16));
  check("a revision of a snapshot that no alert cited corrects nothing", !events(w).some((e) => e.type === "corrected") && w.outbox.length === 1, events(w).map((e) => e.type));
}

/* ---------- every alert has an outcome ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  const muted = await w.rule({ subject_id: Y, notify_coverage_loss: false });
  const ins = w.db.db.prepare("INSERT INTO subject_alert_events (id, rule_id, type, at, event_json, created_at) VALUES (?, ?, 'coverage_lost', ?, ?, ?)");
  for (let i = 0; i < 220; i++) ins.run("ast_muted_" + i, muted, at(0) - 9999 + i, JSON.stringify({ id: "ast_muted_" + i, rule_id: muted, type: "coverage_lost", at: at(0) - 9999 + i, notify: false, content: {} }), at(0) - 9999);
  await w.rule();
  await w.scan(at(0));
  check("220 older muted events do not hold back a new alert", w.outbox.length === 1, w.outbox.length);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  w.db.db.exec("CREATE TRIGGER stop_deliveries BEFORE INSERT ON subject_alert_deliveries BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await quiet(() => w.scan(at(0)));
  w.db.db.exec("DROP TRIGGER stop_deliveries");
  await w.scan(at(0) + UNDELIVERED_WINDOW_MS + MIN); await w.scan(at(0) + UNDELIVERED_WINDOW_MS + 6 * MIN);
  const d = deliveries(w);
  check("an alert found a day late is recorded once as not sent, with the reason", w.outbox.length === 0 && d.length === 1 && d[0].status === "suppressed" && d[0].reason === "expired", d);
  const r = await w.api("GET", "/api/v1/alerts/events");
  check("and the account page says why", /too late/.test(JSON.stringify(r.body)), r.body);
}

/* ---------- recipients revoked while an alert waits ---------- */
{
  const w = await world();
  w.db.db.prepare("INSERT INTO alert_preferences (user_id, version, prefs_json, updated_at) VALUES ('usr_a', 1, ?, 1)").run(JSON.stringify({ timezone: "UTC", quiet_start: "12:30", quiet_end: "14:00" }));
  await w.publish(0, { [X]: 0.5 });
  const id = await w.rule({ channels: ["ch_mail", "ch_hook"] });
  await w.scan(at(0));
  w.db.db.prepare("UPDATE subject_alert_rules SET channels_json = '[\"ch_hook\"]' WHERE id = ?").run(id);
  await w.scan(at(0, 14));
  const d = deliveries(w);
  check("a held alert is not sent to a channel taken off the rule, and says so; the other channel gets it", w.outbox.length === 1 && w.outbox[0].kind === "webhook" && d.find((x) => x.channel_id === "ch_mail").reason === "recipient_removed", d);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule({ channels: ["ch_hook"] }); await w.rule({ subject_id: X, channels: ["ch_mail"] });
  // The account is suspended while the first of two messages is on its way.
  w.fail = () => { w.db.db.exec("UPDATE users SET suspended_at = 5 WHERE id = 'usr_a'"); return null; };
  await w.scan(at(0));
  check("an account suspended in the middle of a run receives nothing more", w.outbox.length === 1 && deliveries(w).filter((d) => d.status === "failed" && d.reason === "rejected").length === 1, deliveries(w));
}

/* ---------- several workers, an account larger than a run ---------- */
{
  const w = await world();
  await w.publish(0, { [X]: 0.5, [Y]: 0.6 });
  await w.rule({ channels: ["ch_mail", "ch_hook"] }); await w.rule({ subject_id: Y }); await w.rule({ ...withList(w) });
  await Promise.all(Array.from({ length: 5 }, () => w.scan(at(0))));
  await Promise.all(Array.from({ length: 5 }, (_, i) => w.scan(at(0, 13, 11) + i)));
  const d = deliveries(w);
  check("ten overlapping runs: three events, one row per event and channel, one message each", events(w).length === 3 && d.length === 4 && d.every((x) => x.status === "sent") && w.outbox.length === 4, { n: w.outbox.length, d: d.map((x) => [x.status, x.reason]) });
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  const list = withList(w, Array.from({ length: 100 }, (_, i) => "ast_" + String(i + 1).padStart(26, "0")));
  for (let i = 0; i < 5; i++) await w.rule({ ...list, trigger: 80 - i });
  const r = await w.scan(at(0));
  check("a list of 100 assets costs one lookup per snapshot, not one per asset", r.evaluated === 5 && r.d1_calls < 100, r.d1_calls);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  for (let i = 0; i < 20; i++) await w.rule({ trigger: 80 - i });
  w.db.db.exec("UPDATE alert_channels SET is_verified = 1 WHERE id = 'ch_b'");
  await w.rule({ user_id: "usr_b", channels: ["ch_b"] });
  const seen = [];
  for (let k = 0; k < 14; k++) seen.push(await w.scan(at(0, 13, 5 * k), { d1Budget: 90 }));
  const done = w.one("SELECT COUNT(*) AS n FROM subject_alert_rules WHERE state = 'breached'").n;
  check("an account that needs more than one run's budget is worked through, and does not block the next account", done === 21 && w.outbox.some((m) => /secret-b/.test(m.to)) && seen.every((r) => r.d1_calls <= 90), { done, calls: seen.map((r) => r.d1_calls) });
}

/* ---------- more to send than one run's budget (#227, #757) ---------- */
// n alerts already recorded for usr_a, one event each, with a chosen status.
function backlog(w, ruleId, n, row) {
  for (let i = 0; i < n; i++) {
    const id = `ev_${String(i).padStart(3, "0")}`, fired = at(0, 9), r = row(i);
    const content = { subject_type: "asset", subject_id: X, metric_label: "Evidence coverage", unit: "%", value: 50 + i };
    w.db.db.prepare("INSERT INTO subject_alert_events (id, rule_id, type, at, event_json, created_at) VALUES (?, ?, 'breached', ?, ?, ?)")
      .run(id, ruleId, fired, JSON.stringify({ id, rule_id: ruleId, at: fired, type: "breached", content }), fired);
    const d = { id: `d_${id}`, event_id: id, rule_id: ruleId, user_id: "usr_a", subject: `asset:${X}`, occurred_at: fired, fired_at: fired, severity: "info",
      channel_kind: r.channel_id === "ch_hook" ? "webhook" : "email", attempt: 0, payload: { type: "breached", content }, ...r };
    w.db.db.prepare(`INSERT INTO subject_alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, event_id, attempt, next_at, until_at, message_id, payload_json, row_json)
      VALUES (?, ?, ?, 'usr_a', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.id, ruleId, d.channel_id, fired, d.status, id, d.attempt, d.next_at ?? null, d.until ?? null, d.message_id ?? null, JSON.stringify(d.payload), JSON.stringify(d));
  }
}
const retry = (i) => ({ channel_id: i % 2 ? "ch_mail" : "ch_hook", status: "retry_scheduled", attempt: 1, next_at: at(0, 9, 1), message_id: `m_${i}` });
const open = (w) => w.one("SELECT COUNT(*) AS n FROM subject_alert_deliveries WHERE status IN ('queued','sending','deferred','retry_scheduled')").n;
const runs = async (w, n, opts = {}) => { const seen = []; for (let k = 0; k < n; k++) seen.push(await w.scan(at(0, 13, 11 * k), { d1Budget: 100, ...opts })); return seen; };
const sentIds = (w) => w.outbox.flatMap((m) => m.payload ? m.payload.alerts.map((a) => a.event_id) : [m.text]);
{
  const w = await world();
  await w.publish(0, { [X]: 0.9 });
  backlog(w, await w.rule({ channels: ["ch_mail", "ch_hook"] }), 64, retry);
  const seen = await runs(w, 8);
  check("64 alerts due at once: every run stays within 100 calls and says that it stopped early", seen.every((r) => r.d1_calls <= 100) && seen[0].capped && seen[0].waiting > 0 && seen[0].outcome === "aborted", seen);
  check("and every one of them is sent, once", w.outbox.length === 64 && new Set(sentIds(w)).size === 64 && open(w) === 0, { n: w.outbox.length, open: open(w) });
  check("each run sends some of them until none is left", seen.slice(0, 4).every((r) => r.sent > 5) && seen.at(-1).waiting === 0 && !seen.at(-1).capped, seen.map((r) => [r.sent, r.waiting]));
  check("the rule is checked again once the backlog is sent", seen.at(-1).evaluated === 1, seen.at(-1));
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.9 });
  backlog(w, await w.rule({ channels: ["ch_mail", "ch_hook"] }), 240, (i) => ({ channel_id: i % 2 ? "ch_mail" : "ch_hook", status: "deferred", reason: "quiet_period", until: at(0, 12) }));
  const [r, next] = await runs(w, 2);
  const items = w.outbox.filter((m) => m.payload).flatMap((m) => m.payload.alerts.map((a) => a.event_id));
  check("240 held alerts go out as digests within one run's budget: the cost follows the messages, not the alerts", r.d1_calls <= 100 && open(w) === 0 && w.outbox.length === 6 && items.length === 120 && new Set(items).size === 120, { calls: r.d1_calls, n: w.outbox.length, open: open(w) });
  check("and nothing is sent again", next.sent === 0 && w.outbox.length === 6, next);
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.9 });
  backlog(w, await w.rule({ channels: ["ch_mail", "ch_hook"] }), 40, retry);
  const seen = [];
  for (let k = 0; k < 4; k++) seen.push(...await Promise.all(Array.from({ length: 4 }, (_, i) => w.scan(at(0, 13, 11 * k) + i, { d1Budget: 100 }))));
  check("four overlapping runs with a budget: each alert is sent once and none is left", w.outbox.length === 40 && new Set(sentIds(w)).size === 40 && open(w) === 0 && seen.every((r) => r.d1_calls <= 100), { n: w.outbox.length, open: open(w), calls: seen.map((r) => r.d1_calls) });
}
{
  // The worker is stopped in the middle of the third send: nothing after it runs, the cursor included.
  const w = await world();
  await w.publish(0, { [X]: 0.9 });
  backlog(w, await w.rule({ channels: ["ch_mail", "ch_hook"] }), 30, retry);
  let n = 0, halt; const stopped = new Promise((r) => { halt = r; });
  const mail = w.transports.email, hook = w.transports.webhook;
  const dying = (f) => (env, m) => (++n === 3 ? (halt(), new Promise(() => {})) : f(env, m));
  void w.scan(at(0), { d1Budget: 100, transports: { ...w.transports, email: dying(mail), webhook: dying(hook) } });
  await stopped;
  const before = w.outbox.length;
  await runs(w, 5);
  const lost = deliveries(w).filter((d) => d.status === "failed" && d.reason === "outcome_unknown");
  check("a worker stopped while sending: that one alert is recorded as unconfirmed, the other 29 are sent once", before === 2 && w.outbox.length === 29 && new Set(sentIds(w)).size === 29 && lost.length === 1 && open(w) === 0, { before, n: w.outbox.length, lost: lost.length, open: open(w) });
}
{
  // Rules that raise alerts faster than one run can send them.
  const w = await world();
  await w.publish(0, { [X]: 0.5, [Y]: 0.5, [Z]: 0.5 });
  const chs = Array.from({ length: 8 }, (_, i) => `ch_x${i}`);
  for (const c of chs) w.db.db.prepare("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at, verified_at) VALUES (?, 'usr_a', 'email', ?, 1, 1, 2)").run(c, `${c}@example.invalid`);
  for (let i = 0; i < 12; i++) await w.rule({ subject_id: [X, Y, Z][i % 3], trigger: 80 - i, channels: chs });
  const seen = await runs(w, 16);
  const d = deliveries(w);
  check("12 rules on 8 channels: every rule is checked, every alert reaches every channel once, within the budget", seen.every((r) => r.d1_calls <= 100) && events(w).length === 12 && d.length === 96 && d.every((x) => x.status === "sent") && open(w) === 0, { calls: seen.map((r) => r.d1_calls), ev: events(w).length, d: d.reduce((a, x) => ({ ...a, [x.status + ":" + x.reason]: (a[x.status + ":" + x.reason] || 0) + 1 }), {}) });
}
{
  // Quiet hours start, the channel is removed and the account is suspended while alerts wait for budget.
  const w = await world();
  await w.publish(0, { [X]: 0.9 });
  const id = await w.rule({ channels: ["ch_mail", "ch_hook"] });
  backlog(w, id, 60, retry);
  await w.scan(at(0), { d1Budget: 100 });
  const first = w.outbox.length;
  w.db.db.prepare("UPDATE subject_alert_rules SET channels_json = ? WHERE id = ?").run(JSON.stringify(["ch_hook"]), id);
  w.db.db.exec("UPDATE users SET suspended_at = 5 WHERE id = 'usr_a'");
  await runs(w, 2);
  const whileSuspended = w.outbox.length;
  w.db.db.exec("UPDATE users SET suspended_at = NULL WHERE id = 'usr_a'");
  await runs(w, 6);
  const late = w.outbox.slice(first);
  check("alerts waiting for budget go to nobody during a suspension, and never to a channel removed meanwhile", first > 0 && whileSuspended === first && late.length > 0 && late.every((m) => m.kind === "webhook") && open(w) === 0
    && deliveries(w).filter((x) => x.reason === "recipient_removed").length === 30 - w.outbox.slice(0, first).filter((m) => m.kind === "email").length, { first, whileSuspended, n: w.outbox.length });
}
{
  const w = await world();
  await w.publish(0, { [X]: 0.5 });
  await w.rule();
  const [low, bad] = [await w.scan(at(0), { d1Budget: MIN_D1_BUDGET - 1 }), await w.scan(at(0), { d1Budget: 0 })];
  check("a budget too small to check a rule and send its alert is an error, not a silent stop", low.ok === false && low.error === "d1_budget_too_small" && bad.ok === false && events(w).length === 0, [low, bad]);
  const ok = await w.scan(at(0), { d1Budget: MIN_D1_BUDGET });
  check("the smallest accepted budget checks a rule and sends its alert", ok.ok && ok.sent === 1 && ok.d1_calls <= MIN_D1_BUDGET, ok);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
