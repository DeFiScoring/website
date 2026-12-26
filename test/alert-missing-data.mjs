// #124 / #590: missing data and carried outage rows cannot create an alert.
// Compare real scans and preserve the last real reference through gaps.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import { scanAlertRules } from "../worker/handlers/cron.js";
import { replay, STATE, EVENT } from "../worker/lib/alert-state.js";
import { classifyRow } from "../worker/lib/legacy-row-class.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const outage = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/legacy-outage-row.json"), "utf8"));
const WALLET = "0x00000000000000000000000000000000000a1e47";
const NOW = Date.now();

async function scenario(rows, lastValue = { score: 700 }) {
  const db = new D1(path.join(root, "migrations"));
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV() };
  await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind("u1", WALLET, NOW, NOW).run();
  await db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u1', 'pro', 'active', ?, ?)").bind(NOW, NOW).run();
  await db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, last_value, created_at, updated_at)
    VALUES (?, ?, ?, 'score_change', ?, '[]', 60, ?, ?, ?)`).bind("r1", "u1", WALLET, JSON.stringify({ delta: 50, direction: "either" }),
    lastValue == null ? null : JSON.stringify(lastValue), NOW, NOW).run();
  for (const r of rows) {
    await db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)").bind(WALLET, r.score, r.source_json, r.computed_at).run();
  }
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("no network in this test"); };
  let scan;
  try { scan = await scanAlertRules(env, { waitUntil() {} }); } finally { globalThis.fetch = realFetch; }
  const rule = await db.prepare("SELECT last_value, last_fired_at FROM alert_rules WHERE id = 'r1'").first();
  return { scan, rule };
}
const versioned700 = { score: 700, source_json: JSON.stringify({ model: "2026.12", coverage: 1 }), computed_at: NOW - 86400000 };

// 1. outage after the fix: no new row
{
  const { scan, rule } = await scenario([versioned700]);
  check("outage after the fix: the scan sees the last real 700 and does not fire", scan.ok && scan.fired === 0 && rule.last_fired_at === null, { scan, rule });
  check("…and the rule's reference stays 700", JSON.parse(rule.last_value).score === 700, rule.last_value);
  check("…with the time of that score, not of this pass", JSON.parse(rule.last_value).at === versioned700.computed_at, rule.last_value);
}
// 2. no row at all
{
  const { scan, rule } = await scenario([], { score: 700, at: 1765000000000 });
  check("no stored score: the rule does not fire", scan.ok && scan.fired === 0, scan);
  check("…and the last real reading (700) is kept, not replaced by null", JSON.parse(rule.last_value)?.score === 700, rule.last_value);
  check("…with its own time", JSON.parse(rule.last_value)?.at === 1765000000000, rule.last_value);
}
// 3. carried legacy outage row as the newest row
{
  const carried = { score: outage.row.score, source_json: outage.row.source_json, computed_at: NOW - 3600000 };
  check("the carried row is the outage shape: legacy_unobserved, 575", classifyRow(carried).class === "legacy_unobserved" && carried.score === 575);
  const { scan, rule } = await scenario([versioned700, carried]);
  check("a carried outage row (nothing observed) does not fire a score_change alert", scan.fired === 0 && rule.last_fired_at === null,
    { fired: scan.fired, last_value: rule.last_value });
  check("held outage row does not replace the alert's last real reference", JSON.parse(rule.last_value).score === 700, rule.last_value);
}

// 4. the state machine (alert-state.js, S14) on the shared fixture
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/alert-missing-data.json"), "utf8"));
for (const c of fx.cases) {
  const r = replay(c.rule, c.observations);
  const breaches = r.events.filter((e) => e.type === EVENT.BREACHED || e.type === EVENT.CHANGED).length;
  check(`alert-state: ${c.id}: ${c.expect_breach_events} breach/change event(s), final state ${c.expect_state}`,
    breaches === c.expect_breach_events && r.memory.state === c.expect_state, { breaches, state: r.memory.state, events: r.events.map((e) => e.type) });
}
check("alert-state fixture covers unavailable, stale, conflicting, insufficient and a missing status",
  ["unavailable", "stale", "conflicting", "insufficient", undefined].every((s) => fx.cases.some((c) => c.observations.some((o) => o.status === s))));
check("every gap status in the fixture is from the #119 vocabulary or absent", fx.cases.every((c) => c.observations.every((o) =>
  o.status === undefined || ["observed", "observed_zero", "partial", "stale", "unavailable", "insufficient", "unpriced", "demo", "conflicting"].includes(o.status))));
check("STATE names used by the fixture exist", fx.cases.every((c) => Object.values(STATE).includes(c.expect_state)));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
