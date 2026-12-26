// Correction decisions that really overlap, on workerd's own D1 (#152, #158):
// several stewards decide different requests about the SAME asset at once,
// through the admin route. The order is whatever the runtime gives, so each
// round checks what must hold at the end whatever it was:
//
//   - every 200 left one decision, one registry change and one audit row;
//   - every other answer is a typed 409 and left nothing;
//   - the registry never contradicts itself: one open name of a kind at most,
//     and nothing open under an asset that was merged away;
//   - a refused decision can be made again after a new read.
//
// test/registry-lifecycle.mjs forces the known bad orders one by one on the
// node:sqlite shim. Synthetic accounts only; nothing leaves the machine.
// Run: node test/corrections-d1.mjs
import { localD1, checker, seeded, uneven } from "./lib/local-d1.mjs";
import { signSessionToken } from "../worker/lib/auth.js";
import { applyEvent, mintRegistryId } from "../worker/lib/registry-lifecycle.js";
import { addName } from "../worker/lib/registry.js";
import { submitRequest } from "../worker/lib/corrections.js";
import { handleAdminCorrectionDecision } from "../worker/handlers/admin/corrections.js";
import { verifyAuditChain } from "../worker/lib/audit.js";

const { check, done } = checker(), { db: raw, close } = await localD1("corrections-d1"), db = uneven(raw, seeded(158));
db.on = true;
const KEY = "test-session-key", ORIGIN = "https://defiscoring.com", NOW = Date.now(), DAY = 864e5, T0 = NOW - 60 * DAY;
const envOn = (d) => ({ HEALTH_DB: d, SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles" }), ENV = envOn(db);
const run = (sql, ...v) => raw.prepare(sql).bind(...v).run(), all = async (sql, ...v) => (await raw.prepare(sql).bind(...v).all()).results;
const prov = (k, t = T0) => ({ sourceRef: "fixture", observedAt: t, recordedAt: t, recordedBy: "fixture", evidenceLocator: `fixture:${k}` });
const act = (k, op, args) => applyEvent(raw, { eventKey: k, op, args, reason: "fixture", prov: prov(k) });

const STEWARDS = 4;
for (let i = 0; i < STEWARDS; i++) {
  const u = `usr_s${i}`, w = "0x" + (i + 1).toString(16).padStart(40, "0");
  await run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, w);
  await run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u, u, w, NOW, NOW + DAY, NOW);
  await run("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason) VALUES (?, ?, 'data_steward', NULL, 'active', 'fixture', ?, NULL, 'fixture')", "ra_" + i, u, NOW - 10);
}
async function decide(i, id, decision, on = ENV) {
  const r = await handleAdminCorrectionDecision(new Request(`${ORIGIN}/api/admin/corrections/${id}/decisions`, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", cookie: "ds_session=" + signSessionToken(`ses_usr_s${i}`, KEY) },
    body: JSON.stringify({ decision, reason: "synthetic decision for a race test" }) }), on, id);
  return { status: r.status, body: await r.json() };
}
let seq = 0;
const open = async (subject, field) => {
  const r = await submitRequest(raw, { subject_id: subject, field, claimed_value: `v${seq++}`, evidence_links: ["https://issuer.example/notice"] }, { now: NOW - 5 * DAY + seq });
  if (r.status !== "accepted") throw new Error(JSON.stringify(r));
  return r.request_id;
};
const lastAction = async (id) => (await all("SELECT MAX(action_id) AS n FROM correction_actions WHERE request_id = ?", id))[0].n;
const accept = async (id, op, args) => ({ state: "accepted", base_action_id: await lastAction(id), category: "applied-as-requested", apply: { op, args }, evidence: { url: "https://issuer.example/notice", observed_at: NOW - 1000 } });

const names = (id) => all("SELECT id, value FROM registry_names WHERE subject_id = ? AND name_kind = 'ticker' AND valid_to IS NULL", id);
const count = async (sql, ...v) => (await all(sql, ...v))[0].n;
const effectiveAt = NOW - DAY;
const KINDS = {
  "two corrections of one ticker": (a) => [["ticker", "correct", { subjectId: a[0], nameKind: "ticker", value: "AAA" }], ["ticker", "correct", { subjectId: a[0], nameKind: "ticker", value: "BBB" }]],
  "a correction and a rename": (a) => [["ticker", "correct", { subjectId: a[0], nameKind: "ticker", value: "AAA" }], ["ticker", "rename", { subjectId: a[0], nameKind: "ticker", value: "BBB", effectiveAt }]],
  "one asset merged into two others": (a) => [["identity", "merge", { survivorId: a[1], mergedId: a[0], effectiveAt }], ["identity", "merge", { survivorId: a[2], mergedId: a[0], effectiveAt }]],
  "two assets merged into each other": (a) => [["identity", "merge", { survivorId: a[1], mergedId: a[0], effectiveAt }], ["identity", "merge", { survivorId: a[0], mergedId: a[1], effectiveAt }]],
  "a delisting and a merge": (a) => [["inclusion", "delist", { assetId: a[0], effectiveAt }], ["identity", "merge", { survivorId: a[1], mergedId: a[0], effectiveAt }]],
  "four corrections of one ticker": (a) => [0, 1, 2, 3].map((k) => ["ticker", "correct", { subjectId: a[0], nameKind: "ticker", value: "V" + k }]),
};

const ROUNDS = 3, seen = { won: 0, refused: 0, other: [] };
let round = 0;
for (const [name, plan] of Object.entries(KINDS)) {
  const bad = []; let retried = 0;
  for (let n = 0; n < ROUNDS; n++, round++) {
    const a = [];
    for (let i = 0; i < 3; i++) {
      a.push(await mintRegistryId(raw, "asset"));
      await act(`a${round}.${i}`, "create-asset", { id: a[i], effectiveAt: T0 });
      await act(`t${round}.${i}`, "rename", { subjectId: a[i], nameKind: "ticker", value: `OLD${i}`, effectiveAt: T0 });
    }
    const jobs = [];
    for (const [field, op, args] of plan(a)) { const id = await open(args.subjectId ?? args.assetId ?? args.mergedId, field); jobs.push({ id, op, args, d: await accept(id, op, args) }); }
    const before = { events: await count("SELECT COUNT(DISTINCT event_key) AS n FROM registry_events WHERE event_key LIKE 'corr:%' AND event_key NOT LIKE '%#%'"), audit: await count("SELECT COUNT(*) AS n FROM admin_audit_log") };
    const out = await Promise.all(jobs.map((j, i) => decide(i % STEWARDS, j.id, j.d)));
    const won = out.filter((r) => r.status === 200).length;
    seen.won += won; seen.refused += out.filter((r) => r.status === 409).length;
    seen.other.push(...out.filter((r) => ![200, 409].includes(r.status)));
    const after = { events: await count("SELECT COUNT(DISTINCT event_key) AS n FROM registry_events WHERE event_key LIKE 'corr:%' AND event_key NOT LIKE '%#%'"), audit: await count("SELECT COUNT(*) AS n FROM admin_audit_log") };
    const problems = [];
    if (won < 1) problems.push("nobody won");
    if (after.events - before.events !== won || after.audit - before.audit !== won) problems.push({ won, before, after });
    for (const [i, j] of jobs.entries()) {
      const state = (await all("SELECT state, lifecycle_event_key AS k FROM correction_actions WHERE request_id = ? ORDER BY action_id DESC LIMIT 1", j.id))[0];
      if ((state.state === "accepted") !== (out[i].status === 200)) problems.push({ i, state, out: out[i] });
      if (await count("SELECT COUNT(*) AS n FROM registry_events WHERE event_key = ?", `corr:${j.id}`) !== (out[i].status === 200 ? 1 : 0)) problems.push({ i, event: "does not match the answer" });
    }
    for (const id of a) if ((await names(id)).length !== 1) problems.push({ id, names: await names(id) });
    const closed = await all("SELECT id, status, successor_id FROM registry_assets WHERE id IN (?, ?, ?) AND valid_to IS NOT NULL", ...a);
    for (const c of closed) if (closed.some((x) => x.id === c.successor_id)) problems.push({ merged_into_closed: c });
    // The loser reads again. What it asked for may now be impossible, never half done.
    const lose = jobs[out.findIndex((r) => r.status === 409)];
    if (lose && lose.op === "correct") {
      const again = await decide(0, lose.id, await accept(lose.id, lose.op, lose.args), envOn(raw));
      if (again.status !== 200 || (await names(lose.args.subjectId))[0]?.value !== lose.args.value) problems.push({ again }); else retried++;
    }
    if (problems.length) bad.push({ n, problems, out });
  }
  check(`${name}, ${ROUNDS} rounds: every answer matches what is stored, and the registry holds together`, !bad.length, bad[0]);
  if (/^(two|four) corrections/.test(name)) check(`${name}: a refused correction succeeds after a new read`, retried > 0, retried);
}
check("some decisions won and some were refused, and no other answer was given", seen.won > 0 && seen.refused > 0 && !seen.other.length, seen);
const chain = await verifyAuditChain(await all("SELECT * FROM admin_audit_log"));
check("the audit chain verifies afterwards", chain.ok === true, chain);

{
  // An older name recorded later: the open row that is current is not the newest row.
  const id = await mintRegistryId(raw, "asset");
  await act("late.a", "create-asset", { id, effectiveAt: T0 });
  await act("late.t", "rename", { subjectId: id, nameKind: "ticker", value: "NOW", effectiveAt: T0 + 2 * DAY });
  await addName(raw, { subjectId: id, nameKind: "ticker", value: "EARLIER", validFrom: T0 }, prov("late"), { reason: "fixture", eventKey: "late.n" });
  const r = await applyEvent(raw, { eventKey: "late.fix", op: "correct", reason: "fixture", args: { subjectId: id, nameKind: "ticker", value: "FIXED" }, prov: prov("late.fix", NOW) });
  check("a name can still be corrected when an older one was recorded after it", r.status === "applied", r);
}
await close();
process.exit(done());
