// #531 recovery objectives by class, coordinated restore groups, and a rehearsed restore that
// covers accounts, configuration, registry and audit history together. Offline, synthetic.
import fs from "node:fs";
import { D1 } from "./d1.mjs";
import { rehearse, manifestOf, exportManifest } from "../scripts/restore-rehearsal.mjs";

const results = [];
const check = (name, cond, detail) => { results.push({ name, ok: !!cond }); console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail))); };
const rc = JSON.parse(fs.readFileSync(new URL("../docs/architecture/recovery-classes.json", import.meta.url), "utf8"));
const doc = fs.readFileSync(new URL("../docs/architecture/recovery.md", import.meta.url), "utf8");
const fx = JSON.parse(fs.readFileSync(new URL("./fixtures/restore-rehearsal/coordinated.json", import.meta.url), "utf8"));
const clone = (o) => JSON.parse(JSON.stringify(o));
const run = (f, target) => rehearse({ fixture: f, manifest: manifestOf(fx), exportManifest: exportManifest(f), target });

// 1. Objectives by class
check("1: ten classes, matching the recovery.md table", rc.classes.length === 10 && rc.classes.every((c) => doc.includes(c.name.split(" (")[0])), rc.classes.map((c) => c.name));
check("1: every class carries an RPO and RTO slot", rc.classes.every((c) => c.rpo && c.rto), null);
check("1: every objective is pending_owner (caches not_applicable); none is invented", rc.classes.every((c) => (c.id === 10 ? c.rpo === "not_applicable" : c.rpo === "pending_owner" && c.rto === "pending_owner")), null);

// 2. Coordinated restore groups
const grouped = Object.values(rc.groups).flatMap((g) => g.classes);
check("2: every class except caches belongs to exactly one coordinated group", rc.classes.filter((c) => c.id !== 10).every((c) => grouped.filter((x) => x === c.id).length === 1 && rc.groups[c.group].classes.includes(c.id)), null);
check("2: each group states why and what follows the restore", Object.values(rc.groups).every((g) => g.why.length > 40 && g.after_restore.length > 20), null);
check("2: accounts, configuration and audit restore together; snapshots with registry, models and evidence; observations with job state",
  rc.groups.identity_and_money.classes.join() === "1,2,7" && rc.groups.publication.classes.join() === "3,5,6,9" && rc.groups.ingestion.classes.join() === "4,8", rc.groups);
check("2: recovery.md documents the coordinated groups", /## Coordinated restore/.test(doc) && /identity_and_money/.test(doc), null);

// 2b. The classes name the tables that exist, not only the fixture's
{
  const db = new D1("./migrations").db;
  const real = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((x) => x.name);
  const at = new Map(rc.classes.flatMap((c) => c.database_tables.map((t) => [t, c]))), listed = rc.classes.flatMap((c) => c.database_tables);
  check("2b: every listed table is created by a migration, and belongs to one class", listed.length === at.size && listed.every((t) => real.includes(t)), listed.filter((t, i) => !real.includes(t) || listed.indexOf(t) !== i));
  // Pull requests still hold migration numbers. A migration that arrives later is not judged until the list covers it.
  const covered = new Set(rc.migrations_covered), dir = new URL("../migrations/", import.meta.url);
  const later = new Set(fs.readdirSync(dir).filter((f) => f.endsWith(".sql") && !covered.has(Number(f.slice(0, 4))))
    .flatMap((f) => [...fs.readFileSync(new URL(f, dir), "utf8").matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z0-9_]+)/gi)].map((x) => x[1])));
  const missing = real.filter((t) => !at.has(t) && !later.has(t));
  check("2b: no table of the database is without a class", missing.length === 0, missing);
  const group = (t) => at.get(t)?.group, links = new Set();
  for (const t of listed) for (const f of db.prepare(`PRAGMA foreign_key_list(${t})`).all()) if (group(t) !== group(f.table)) links.add(`${t}>${f.table}`);
  const said = rc.links_between_groups.map((l) => `${l.from}>${l.to}`);
  check("2b: a foreign key that leaves its restore group is named, with the rule for the restore", [...links].sort().join() === [...said].sort().join() && rc.links_between_groups.every((l) => l.rule.length > 40), { links: [...links], said });
}

// 3. Restore covers accounts, configuration, registry and audit history
const r = run(fx);
const names = r.checks.map((c) => c.name);
check("3: coordinated rehearsal passes", r.status === "passed", r);
check("3: accounts (re-deleted), configuration, registry and audit checks all ran", ["account_redeleted", "credential_rerevoked", "config_reapplied", "registry_reconciled", "audit_gap", "audit_outbox_reappended", "append_only_not_enforced", "coordinated_restore_point"].every((n) => names.includes(n)), names);
const noLedger = clone(fx); noLedger.ledger_after_restore_point = noLedger.ledger_after_restore_point.filter((e) => !["config_deleted", "config_updated"].includes(e.kind));
const stale = clone(fx); stale.rows.alert_rules.push(["rule-9", "acct-1", "1.0"]); stale.ledger_after_restore_point.push({ kind: "config_deleted", table: "alert_rules", id: "rule-9" });
check("3: configuration deleted after the restore point is gone again", run(stale).checks.find((c) => c.name === "config_reapplied").ok, null);
const regBad = clone(fx); regBad.ledger_after_restore_point = regBad.ledger_after_restore_point.map((e) => (e.kind === "registry_event" ? { ...e, asset: "ast-missing" } : e));
check("3: a registry event whose asset the dump lacks fails registry_reconciled (not vacuous)", run(regBad).failed.includes("registry_reconciled"), run(regBad).checks.find((c) => c.name === "registry_reconciled"));
const auditHole = clone(fx); auditHole.ledger_after_restore_point = auditHole.ledger_after_restore_point.filter((e) => !(e.kind === "audit_outbox" && e.seq === 4));
check("3: an outbox row not re-appended leaves an audit gap", run(auditHole).failed.includes("audit_gap"), run(auditHole).failed);
const mixed = clone(fx); mixed.restore_points.audit_log = "2026-11-20T00:00:00Z";
const m = run(mixed);
check("3: accounts and audit from different restore points fail coordinated_restore_point naming the group", m.failed.includes("coordinated_restore_point") && m.checks.find((c) => c.name === "coordinated_restore_point").detail.mixed[0].group === "identity_and_money", m.checks.find((c) => c.name === "coordinated_restore_point"));
check("3: production is still refused", run(fx, "production").status === "refused", null);

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
