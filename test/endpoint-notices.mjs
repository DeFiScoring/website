// Operator notices for the automatic endpoint guard (#214 acceptance: "a
// notification is sent once"). Contract: docs/data-contracts/endpoint-enrollment.md.
//
// The real guard() writes the event; a synthetic sender records what it is
// given. No message leaves the process. Pass --workerd to run the same checks
// on D1 in local workerd as well.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { D1 } from "./d1.mjs";
import { guard } from "../worker/lib/chain/enrollment.js";
import { relayEndpointNotices, unresolvedNotices, noticeMessage, OutcomeUnknown } from "../worker/lib/chain/endpoint-notices.js";
import { DEFAULT_POLICY } from "../worker/lib/alert-delivery.js";

let pass = 0, fail = 0;
let label = "";
function check(name, ok, detail) {
  if (ok) pass++; else fail++;
  console.log((ok ? "PASS  " : "FAIL  ") + label + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
}
const throws = async (fn) => { try { await fn(); return null; } catch (e) { return String(e.message || e); } };

const G = "0x" + "11".repeat(32), NET = "eip155:999999001", T = Date.UTC(2026, 0, 5), MIN = 60_000;
const LOCATOR = "bind:fixture_locator_not_for_messages";

async function seed(db, ids) {
  await db.prepare("INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fixture-evm','evm',?,?,'FIX',0,0)").bind(NET, G).run();
  for (const id of ids) {
    await db.prepare("INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)").bind("p-" + id, "p-" + id).run();
    await db.prepare(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, locator_ref, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
      VALUES (?, ?, 'fixture-evm', 1, 'serving', 1000, ?, ?, ?, 'pass', 0, 0)`).bind(id, "p-" + id, LOCATOR, NET, G).run();
  }
}
const recorder = (behave = () => {}) => { const sent = []; return { sent, async send(m) { sent.push(m); await behave(m, sent.length); } }; };
const notice = (db, ep) => db.prepare("SELECT n.*, e.delivered_at AS event_delivered_at, e.id AS eid FROM endpoint_events e LEFT JOIN endpoint_notices n ON n.event_id = e.id WHERE e.endpoint_id = ? AND e.kind = 'guard_quarantine'").bind(ep).first();

async function suite(db) {
  const env = { HEALTH_DB: db, AUDIT_ENV: "test", AUTHZ_MODE: "roles" };
  await seed(db, ["A", "B", "C", "D", "E", "F"]);

  // ---- once ----
  await guard(env, "A", "finalized_divergence", { shadow: "sr-1" }, { now: T });
  await guard(env, "A", "finalized_divergence", { shadow: "sr-2" }, { now: T + 1 });
  let none = await relayEndpointNotices(db, { now: T + 2 });
  check("no sender configured: nothing is claimed or written", !none.configured && (await db.prepare("SELECT COUNT(*) n FROM endpoint_notices").first()).n === 0, none);
  check("the waiting notice is listed as queued", JSON.stringify((await unresolvedNotices(db)).map((x) => [x.endpoint_id, x.status])) === '[["A","queued"]]', await unresolvedNotices(db));

  const s = recorder();
  const [r1, r2] = await Promise.all([relayEndpointNotices(db, { sender: s, now: T + 3 }), relayEndpointNotices(db, { sender: s, now: T + 3 })]);
  check("a repeated guard signal and two overlapping runs send one notice", s.sent.length === 1 && (r1.outcomes.sent || 0) + (r2.outcomes.sent || 0) === 1, { n: s.sent.length, r1, r2 });
  await relayEndpointNotices(db, { sender: s, now: T + 60 * MIN });
  let n = await notice(db, "A");
  check("a later run does not send it again; both rows record the delivery", s.sent.length === 1 && n.status === "sent" && n.delivered_at === T + 3 && n.event_delivered_at === T + 3, n);
  const text = s.sent[0].content.subject + "\n" + s.sent[0].content.text;
  check("the message names the endpoint, chain, cause, former share and time", /Endpoint A on fixture-evm/.test(text) && /disagreed with the reference/.test(text) && /10% of its traffic/.test(text) && text.includes(new Date(T).toISOString()), text);
  check("the message holds no locator", !JSON.stringify(s.sent[0]).includes(LOCATOR));
  check("nothing is left unresolved", (await unresolvedNotices(db)).length === 0);

  // ---- a definite refusal is retried, with backoff, up to the limit ----
  await guard(env, "B", "unhealthy", {}, { now: T });
  let refusals = 2;
  const flaky = recorder(() => { if (refusals-- > 0) throw new Error("secret-looking provider text"); });
  let at = T + MIN;
  await relayEndpointNotices(db, { sender: flaky, now: at });
  n = await notice(db, "B");
  check("a refused send is scheduled again and not marked delivered", n.status === "retry_scheduled" && n.attempt === 1 && n.next_at > at && n.event_delivered_at === null, n);
  check("the provider's error text is not stored", !JSON.stringify(n).includes("secret-looking"), n);
  await relayEndpointNotices(db, { sender: flaky, now: n.next_at - 1 });
  check("nothing is sent before the retry is due", flaky.sent.length === 1, flaky.sent.length);
  await relayEndpointNotices(db, { sender: flaky, now: n.next_at });
  n = await notice(db, "B");
  await relayEndpointNotices(db, { sender: flaky, now: n.next_at });
  n = await notice(db, "B");
  check("it is sent on the third attempt, once", flaky.sent.length === 3 && n.status === "sent" && n.attempt === 3, n);
  check("every attempt carries the same idempotency key", new Set(flaky.sent.map((m) => m.idempotency_key)).size === 1);

  await guard(env, "C", "wrong_network", {}, { now: T });
  const refuse = recorder(() => { throw new Error("no"); });
  at = T + MIN;
  for (let i = 0; i < 10; i++) { await relayEndpointNotices(db, { sender: refuse, now: at }); at += 2 * DEFAULT_POLICY.backoff_cap_ms; }
  n = await notice(db, "C");
  check("it gives up after the attempt limit and says so", refuse.sent.length === DEFAULT_POLICY.max_attempts && n.status === "failed" && n.reason === "max_attempts", { n, sent: refuse.sent.length });
  check("a given-up notice stays listed for a person", (await unresolvedNotices(db)).some((x) => x.endpoint_id === "C" && x.reason === "max_attempts"));

  // ---- outcome not known: recorded, never repeated ----
  await guard(env, "D", "unhealthy", {}, { now: T });
  const unsure = recorder(() => { throw new OutcomeUnknown(); });
  const u = await relayEndpointNotices(db, { sender: unsure, now: T + MIN });
  await relayEndpointNotices(db, { sender: unsure, now: T + 1000 * MIN });
  n = await notice(db, "D");
  check("an unknown outcome is not repeated and is not called sent", unsure.sent.length === 1 && u.outcomes.outcome_unknown === 1 && n.status === "failed" && n.reason === "outcome_unknown" && n.event_delivered_at === null, { u, n });

  await guard(env, "E", "unhealthy", {}, { now: T });
  let release;
  const hang = recorder(() => new Promise((r) => { release = r; }));
  const dying = relayEndpointNotices(db, { sender: hang, now: T + MIN });
  while (!release) await new Promise((r) => setTimeout(r, 1));
  const other = recorder();
  await relayEndpointNotices(db, { sender: other, now: T + MIN + DEFAULT_POLICY.sending_lease_ms - 1 });
  check("a notice being sent is left alone inside the lease", other.sent.length === 0 && (await notice(db, "E")).status === "sending", await notice(db, "E"));
  const late = await relayEndpointNotices(db, { sender: other, now: T + MIN + DEFAULT_POLICY.sending_lease_ms });
  n = await notice(db, "E");
  check("a run that died after the claim leaves an unknown outcome, not a second send", late.abandoned === 1 && other.sent.length === 0 && n.reason === "outcome_unknown", { late, n });
  release();
  const lateReport = await dying;
  n = await notice(db, "E");
  check("a late finish cannot rewrite it", lateReport.outcomes.sent_unrecorded === 1 && n.status === "failed" && n.event_delivered_at === null, { lateReport, n });

  // ---- database guards ----
  const sentId = (await notice(db, "A")).eid;
  check("a sent notice cannot be reopened", /endpoint_notice_final/.test(await throws(() => db.prepare("UPDATE endpoint_notices SET status = 'queued', delivered_at = NULL WHERE event_id = ?").bind(sentId).run())));
  check("a notice cannot be deleted", /append_only/.test(await throws(() => db.prepare("DELETE FROM endpoint_notices WHERE event_id = ?").bind(sentId).run())));
  await throws(() => db.prepare("INSERT OR REPLACE INTO endpoint_notices (event_id, status, created_at, updated_at) VALUES (?, 'queued', 0, 0)").bind(sentId).run());
  check("a notice cannot be replaced", (await notice(db, "A")).status === "sent");
  check("'sent' without a delivery time is refused", (await throws(() => db.prepare("INSERT INTO endpoint_notices (event_id, status, created_at, updated_at) VALUES ('x', 'sent', 0, 0)").run())) !== null);

  // ---- scope and order ----
  await db.prepare("INSERT INTO endpoint_events (id, endpoint_id, kind, signal, detail_json, created_at) VALUES ('ev-ret', 'F', 'retired', NULL, '{}', ?), ('ev-ver', 'F', 'verification_failed', 'x', '{}', ?), ('ev-gone', 'GONE', 'guard_quarantine', 'new_signal', 'not json', ?)").bind(T, T, T).run();
  await guard(env, "F", "unhealthy", {}, { now: T + 5 });
  const q = recorder();
  await relayEndpointNotices(db, { sender: q, now: T + MIN, limit: 1 });
  await relayEndpointNotices(db, { sender: q, now: T + MIN, limit: 1 });
  await relayEndpointNotices(db, { sender: q, now: T + MIN });
  check("only automatic quarantines are sent, oldest first, within the limit", q.sent.length === 2 && q.sent[0].id === "ev-gone" && /Endpoint F /.test(q.sent[1].content.subject), q.sent.map((m) => m.content.subject));
  check("an unreadable event is still reported, with what is unknown named", /an unknown chain/.test(q.sent[0].content.text) && /signal new_signal/.test(q.sent[0].content.text) && /Before: unknown/.test(q.sent[0].content.text), q.sent[0].content.text);
}

check("noticeMessage uses the event id as its key", noticeMessage({ id: "ev", endpoint_id: "X", signal: "unhealthy", detail_json: "{}", created_at: 0 }).idempotency_key === "ev");
await suite(new D1("./migrations"));

if (process.argv.includes("--workerd")) {
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const { applyMigrations, migrationFiles } = await import("../scripts/workerd-harness.mjs");
  const persist = fs.mkdtempSync(path.join(os.tmpdir(), "endpoint-notices-"));
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, compatibilityDate: "2025-01-01",
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "endpoint-notices-local" }, d1Persist: persist,
    outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  try {
    await mf.ready;
    const db = await mf.getD1Database("DB");
    const m = await applyMigrations(db, migrationFiles());
    check("workerd: migrations apply", !m.failedAt, m);
    label = "workerd: ";
    await suite(db);
  } finally { await mf.dispose(); fs.rmSync(persist, { recursive: true, force: true }); }
}

console.log(`\nendpoint-notices: ${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
