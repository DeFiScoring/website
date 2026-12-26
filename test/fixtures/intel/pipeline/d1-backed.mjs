// Test only: the D1 adapters (tools/intel/lib/d1-stores.mjs) on the real intel
// migrations, with the extra test hooks the in-memory adapters have, so the
// INT-016 and INT-017 suites run unchanged against either
// (INTEL_STORES=d1 node test/intel-queue.mjs).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../../../d1.mjs";
import * as S from "../../../../tools/intel/lib/d1-stores.mjs";

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../tools/intel/infra/migrations");
export const freshD1 = () => new D1(MIGRATIONS);
const iso = (n) => new Date(n).toISOString();
const failable = (api, what) => {
  let failing = false;
  const out = { setFailing(v = true) { failing = v; } };
  for (const [k, fn] of Object.entries(api)) out[k] = async (...a) => { if (failing) throw new Error(`${what} unavailable`); return fn(...a); };
  return out;
};

export function d1BackedLedger() {
  const d1 = freshD1(), rows = (sql, ...b) => d1.db.prepare(sql).all(...b);
  return Object.assign(failable(S.d1Ledger(d1), "ledger"), {
    d1,
    snapshot: () => ({
      effects: rows("SELECT * FROM ei_queue_effects ORDER BY effect_key").map((r) => S.effectRow(r, rows("SELECT * FROM ei_queue_replays WHERE effect_key = ? AND undone_at IS NULL ORDER BY replay_count", r.effect_key).map(S.replayRow))),
      messages: rows("SELECT * FROM ei_queue_messages ORDER BY rowid").map((r) => ({ message_id: r.message_id, effect_key: r.effect_key, first_seen_at: iso(r.first_seen_at), last_seen_at: iso(r.last_seen_at), deliveries: r.deliveries })),
      findings: rows("SELECT kind, key, digest, first_seen_at FROM ei_queue_findings ORDER BY rowid").map((r) => ({ ...r, first_seen_at: iso(r.first_seen_at) })),
    }),
  });
}
export function d1BackedDlq() {
  const d1 = freshD1();
  const api = S.d1DeadLetters(d1);
  return Object.assign(failable(api, "dlq"), {
    list: () => d1.db.prepare("SELECT * FROM ei_queue_dead_letters ORDER BY rowid").all().map(({ body_json, ...r }) => ({
      ...r, poison: r.poison === 1, body: body_json === null ? null : JSON.parse(body_json), first_seen_at: iso(r.first_seen_at), last_seen_at: iso(r.last_seen_at), dead_at: iso(r.dead_at), replayed_at: r.replayed_at === null ? null : iso(r.replayed_at),
    })),
  });
}
export function d1BackedAudit() {
  const d1 = freshD1(), api = S.d1Audit(d1);
  let failNext = 0;
  return {
    async append(rec) { if (failNext > 0) { failNext--; throw new Error("audit store unavailable"); } return api.append(rec); },
    entries: () => d1.db.prepare("SELECT * FROM ei_queue_audit ORDER BY id").all().map(({ id, ...r }) => ({ audit_id: "aud_" + String(id).padStart(8, "0"), ...r, at: iso(r.at), prior_state: r.prior_state === null ? null : JSON.parse(r.prior_state) })),
    failNext(n = 1) { failNext = n; },
  };
}
export function d1BackedManifest() {
  const d1 = freshD1(), api = S.d1Manifest(d1);
  const all = (t, order) => d1.db.prepare(`SELECT * FROM ${t} ORDER BY ${order}`).all();
  return {
    ...api,
    incidents: () => all("ei_quarantine_incidents", "id").map((r) => ({ kind: r.kind, digest: "sha256:" + r.digest, key: r.object_key, detail: r.detail, recorded_at: iso(r.recorded_at) })),
    allProvenance: () => all("ei_quarantine_provenance", "rowid").map((r) => S.provenanceRow(r)),
    objectRows: () => all("ei_quarantine_objects", "rowid").map((r) => S.objectRow(r)),
    // Simulates tampering (or seeds a row): the schema itself refuses the update.
    setObjectRow(o) {
      const trg = d1.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='ei_quarantine_objects'").all();
      for (const t of trg) d1.db.exec(`DROP TRIGGER ${t.name}`);
      d1.db.prepare("INSERT INTO ei_quarantine_objects (digest, object_key, size_bytes, contract_version, created_at) VALUES (?, ?, ?, '1', 0) ON CONFLICT (digest) DO UPDATE SET size_bytes = excluded.size_bytes").run(o.digest.slice(7), o.key, o.size);
      for (const t of trg) d1.db.exec(t.sql);
    },
  };
}
