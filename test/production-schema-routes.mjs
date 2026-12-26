// This tree's Worker on the recorded production schema (#82, #550).
//
// The readiness gate only reports while D1_SCHEMA_READY_THROUGH is empty, so
// a release can serve before its migrations are applied. This suite states
// what that release does on the schema production last reported
// (test/fixtures/migrations/production-schema-2026-12-16.json: 0001-0013 and
// 0015 recorded, and the hand-made stripe_events of 0014):
//   1. every listed read answers 200, the same as on the full schema or
//      listed in NEEDS_MIGRATION;
//   2. a missing column outside the listed ones still fails (no blanket catch);
//   3. scheduled alerts fail closed: nothing is sent and nothing is lost, and
//      the deferred alert goes out once 0040 is applied.
// It says nothing about what production holds today; it never contacts it.
//
//   node test/production-schema-routes.mjs
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { D1, KV } from "./d1.mjs";
import { NEEDS_MIGRATION, NOW, ROUTES, call, currentMigrations, database, root } from "./lib/schema-compat.mjs";
import worker from "../worker/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { scanAlertRules } from "../worker/handlers/cron.js";
import { allWithOptionalColumns } from "../worker/lib/schema-window.js";

const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 1200)));
}

const fixture = JSON.parse(readFileSync(path.join(root, "test/fixtures/migrations/production-schema-2026-12-16.json"), "utf8"));
const all = currentMigrations();
const recorded = [...fixture.migrations, "0014_stripe_events.sql"].sort();   // 0014's table exists, made by hand
const later = all.filter((f) => !recorded.includes(f));
const dir = mkdtempSync(path.join(tmpdir(), "prod-schema-"));
globalThis.fetch = async () => { throw new Error("network disabled in test"); };
try {
  for (const f of recorded) copyFileSync(path.join(root, "migrations", f), path.join(dir, f));
  check("fixture: every migration production recorded is in this tree, and later ones exist", recorded.every((f) => all.includes(f)) && later.length > 0, recorded);

  /* 1. reads */
  for (const [who, route, seen] of ROUTES) {
    const full = await call(worker, signSessionToken, database(dir, later), who, route);
    const prod = await call(worker, signSessionToken, database(dir), who, route);
    const same = full.status === prod.status && full.body === prod.body;
    check(`${who} ${route}: 200 on the production schema, ${NEEDS_MIGRATION[route] ? "differs as listed" : "same answer as on the full schema"}`,
      full.status === 200 && prod.status === 200 && prod.body.includes(seen) && same === !NEEDS_MIGRATION[route], { full, prod });
  }
  {
    const r = JSON.parse((await call(worker, signSessionToken, database(dir), "user", "/api/account/export")).body);
    check("account export: incomplete is stated and each unread section is named and null, not empty",
      r.complete === false && r.unavailable?.length > 0 && r.unavailable.every((k) => r[k] === null), { complete: r.complete, unavailable: r.unavailable });
    const audit = JSON.parse((await call(worker, signSessionToken, database(dir), "admin", "/api/admin/audit?verify=1")).body);
    check("audit log: rows read with recorded:false, and an absent hash chain is never reported as ok",
      audit.entries?.[0]?.recorded === false && audit.entries[0].reason === null && audit.chain?.ok === false && audit.chain.problems[0].kind === "chain_unavailable", audit);
  }

  {
    const db = database(dir, later);
    db.db.exec("UPDATE alert_deliveries SET reason = 'rate_limited' WHERE id = 'ad-a'");
    const r = JSON.parse((await call(worker, signSessionToken, db, "user", "/api/alerts/deliveries")).body);
    check("alert deliveries: a stored reason is returned on the full schema", r.deliveries?.[0]?.reason === "rate_limited", r);
  }

  /* 2. the fallback is narrow */
  {
    const db = new D1(dir);
    const read = (cols) => allWithOptionalColumns((col) => db.prepare(`SELECT ${cols(col)} FROM alert_deliveries`).all(), ["reason"]);
    const message = async (p) => { try { await p; return null; } catch (e) { return e.message; } };
    check("fallback: a listed missing column reads as NULL and is named", (await read((c) => `id, ${c("reason")}`)).missing.join() === "reason");
    check("fallback: a missing column that is not listed still throws", /no such column: nope/.test(await message(read((c) => `nope, ${c("reason")}`))));
    check("fallback: a missing table still throws", /no such table/.test(await message(allWithOptionalColumns((c) => db.prepare(`SELECT ${c("reason")} FROM absent`).all(), ["reason"]))));
    let calls = 0;
    const full = await allWithOptionalColumns(async (c) => { calls++; return c("reason"); }, ["reason"]);
    check("fallback: on the full schema the query runs once, unchanged", calls === 1 && full.result === "reason" && full.missing.length === 0);
  }

  /* 3. scheduled alerts */
  {
    const db = new D1(dir);
    const wallet = "0x" + "1".repeat(40), hook = "https://hooks.example.com/alerts", t = Date.now();
    const run = (sql, ...a) => db.db.prepare(sql).run(...a);
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1', ?, ?, ?)", wallet, t, t);
    run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u1', 'plus', 'active', ?, ?)", t, t);
    run("INSERT INTO alert_channels (id, user_id, kind, destination, secret, is_verified, created_at) VALUES ('ch', 'u1', 'webhook', ?, 'synthetic-signing-secret', 1, ?)", hook, t);
    run("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, last_value, created_at, updated_at) VALUES ('r1', 'u1', ?, 'score_change', '{\"delta\":50,\"direction\":\"either\"}', '[\"webhook\"]', 3600, '{\"score\":700}', ?, ?)", wallet, t, t);
    run("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, 800, '{\"model\":\"2026.12\",\"coverage\":1}', ?)", wallet, t - 60_000);
    let sent = 0;
    const tick = async () => {
      const real = globalThis.fetch;
      globalThis.fetch = async (u) => { if (!String(u).startsWith(hook)) throw new Error("network disabled in test"); sent++; return new Response("{}", { status: 200 }); };
      try { return await scanAlertRules({ HEALTH_DB: db, DEFI_CACHE: new KV() }, { waitUntil() {} }); } finally { globalThis.fetch = real; }
    };
    const before = await tick();
    const rule = db.db.prepare("SELECT last_fired_at, last_value FROM alert_rules WHERE id = 'r1'").get();
    check("alerts on the production schema: the due alert is deferred, not sent and not marked fired (0040 is needed to claim a send)",
      sent === 0 && before.deferred === 1 && rule.last_fired_at === null && JSON.parse(rule.last_value).score === 700, { sent, before, rule });
    for (const f of later) db.db.exec(readFileSync(path.join(root, "migrations", f), "utf8"));
    const after = await tick();
    await tick();
    check("alerts after the pending migrations: the deferred alert is sent exactly once", sent === 1 && after.fired === 1, { sent, after });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} production-schema-routes checks passed`);
process.exit(failed ? 1 : 0);
