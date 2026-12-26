// tools/intel/lib/d1-stores.mjs: the pipeline's shared state in D1 (migration
// 0004). Each function returns the adapter shape its contract already defines,
// so the libraries are unchanged and only the storage differs from the
// in-memory adapters:
//
//   d1CounterStore    INT-006 limits.mjs     get, add, sub
//   d1Manifest        INT-016 quarantine.js  object, provenance, incident rows,
//                                            and recordIntake for the processor
//   d1Ledger          INT-017 queue.js       the memoryLedger() methods, and
//                                            listStranded / touch
//   d1DeadLetters     INT-017 queue.js       insert, put, get, markReplayed
//   d1Audit           INT-017 queue.js       append
//   prune             deletes expired quota windows
//
// Every state change is one conditional statement, or one batch() (a D1
// transaction) whose statements repeat the same condition, so two Worker
// instances cannot both win. Only Web APIs: it runs in the Worker and in node.
// test/intel-pipeline.mjs runs the same cases against these and the in-memory
// adapters.

const ms = (iso) => { const t = Date.parse(iso); if (!Number.isFinite(t)) throw new TypeError("not a timestamp"); return t; };
const iso = (n) => (n == null ? null : new Date(Number(n)).toISOString());
const hex = (digest) => digest.replace(/^sha256:/, "");
const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (s) => (s == null ? null : JSON.parse(s));
const changed = (r) => Number(r.meta.changes) > 0;

// limits.mjs names a counter q:<identity>:<window_s>:<window index>.
const windowEnd = (key) => {
  const m = /:(\d+):(\d+)$/.exec(key);
  if (!m) throw new TypeError("not a quota key");
  return (Number(m[2]) + 1) * Number(m[1]);
};
/** INT-006 counter store. add() returns the totals after this request, atomically. */
export function d1CounterStore(db) {
  return {
    async get(key) { return (await db.prepare("SELECT requests, bytes FROM ei_quota_counters WHERE key = ?").bind(key).first()) ?? { requests: 0, bytes: 0 }; },
    async add(key, d) {
      const r = await db.prepare(`INSERT INTO ei_quota_counters (key, requests, bytes, expires_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET requests = requests + excluded.requests, bytes = bytes + excluded.bytes RETURNING requests, bytes`)
        .bind(key, d.requests, d.bytes, windowEnd(key)).first();
      return { requests: r.requests, bytes: r.bytes };
    },
    async sub(key, d) { await db.prepare("UPDATE ei_quota_counters SET requests = requests - ?, bytes = bytes - ? WHERE key = ?").bind(d.requests, d.bytes, key).run(); },
  };
}

/** Removes at most `limit` expired quota windows. */
export async function prune(db, now_s, limit = 500) {
  await db.prepare("DELETE FROM ei_quota_counters WHERE key IN (SELECT key FROM ei_quota_counters WHERE expires_at <= ? LIMIT ?)").bind(now_s, limit).run();
}

export const provenanceRow = (r) => ({
  provenance_id: r.provenance_id, digest: "sha256:" + r.digest, repository: r.repository, commit: r.commit_sha, workflow: r.workflow,
  run_id: r.run_id, run_attempt: r.run_attempt, artifact: r.artifact, collector: r.collector,
  declared_digest: r.declared_digest == null ? null : "sha256:" + r.declared_digest, contract_version: r.contract_version, recorded_at: iso(r.recorded_at),
});
export const objectRow = (r) => ({ digest: "sha256:" + r.digest, key: r.object_key, size: r.size_bytes, contract_version: r.contract_version, created_at: iso(r.created_at) });
/** INT-016 manifest. A duplicate key throws, as the contract expects. */
export function d1Manifest(db) {
  return {
    async getObjectRow(digest) { const r = await db.prepare("SELECT * FROM ei_quarantine_objects WHERE digest = ?").bind(hex(digest)).first(); return r ? objectRow(r) : null; },
    async putObjectRow(o) {
      await db.prepare("INSERT INTO ei_quarantine_objects (digest, object_key, size_bytes, contract_version, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(hex(o.digest), o.key, o.size, o.contract_version, ms(o.created_at)).run();
    },
    async listProvenance(digest) { return (await db.prepare("SELECT * FROM ei_quarantine_provenance WHERE digest = ? ORDER BY recorded_at, provenance_id").bind(hex(digest)).all()).results.map(provenanceRow); },
    async insertProvenance(p) {
      await db.prepare(`INSERT INTO ei_quarantine_provenance (provenance_id, digest, repository, commit_sha, workflow, run_id, run_attempt, artifact, collector, declared_digest, contract_version, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(p.provenance_id, hex(p.digest), p.repository, p.commit, p.workflow, p.run_id, p.run_attempt, p.artifact, p.collector, p.declared_digest == null ? null : hex(p.declared_digest), p.contract_version, ms(p.recorded_at)).run();
    },
    async recordIncident(i) {
      await db.prepare("INSERT INTO ei_quarantine_incidents (kind, digest, object_key, detail, recorded_at) VALUES (?, ?, ?, ?, ?)")
        .bind(i.kind, hex(i.digest), i.key, i.detail ?? null, ms(i.recorded_at)).run();
    },
    /** One verified batch: its object, its provenance with the signed request, and its part, all or nothing. Repeating it changes nothing. */
    async recordIntake({ object: o, provenance: p, signed, part, contract_version, at }) {
      const d = hex(o.digest);
      await db.batch([
        db.prepare("INSERT INTO ei_quarantine_objects (digest, object_key, size_bytes, contract_version, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING").bind(d, o.key, o.size, contract_version, at),
        db.prepare(`INSERT INTO ei_quarantine_provenance (provenance_id, digest, repository, commit_sha, workflow, run_id, run_attempt, artifact, collector, declared_digest, contract_version, recorded_at, signed_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
          .bind(p.provenance_id, d, p.repository, p.commit, p.workflow, p.run_id, p.run_attempt, p.artifact, p.collector, p.declared_digest == null ? null : hex(p.declared_digest), contract_version, at, json(signed)),
        ...(part ? [db.prepare("INSERT INTO ei_quarantine_parts (provenance_id, digest, series, part, total) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING").bind(p.provenance_id, d, part.series, part.part, part.total)] : []),
      ]);
    },
    /** The distinct batches of one series, in part order, each with a provenance row to check it by. */
    async listParts(series, limit = 1000) {
      return (await db.prepare(`SELECT p.part AS part_no, q.* FROM ei_quarantine_parts p JOIN ei_quarantine_provenance q ON q.provenance_id = p.provenance_id
        WHERE p.series = ? GROUP BY p.part, p.digest ORDER BY p.part LIMIT ?`).bind(series, limit).all()).results.map((r) => ({ part: r.part_no, provenance: provenanceRow(r) }));
    },
    /** The outcome another batch of the series already reached for the whole artifact, or null. */
    async seriesResult(series) {
      return parse(await db.prepare(`SELECT e.result_json FROM ei_quarantine_parts p JOIN ei_queue_effects e ON e.provenance_id = p.provenance_id
        WHERE p.series = ? AND e.state = 'done' AND json_extract(e.result_json, '$.state') IN ('staged', 'held') LIMIT 1`).bind(series).first("result_json"));
    },
    /** Batches the processor set aside for a person and retention has not removed yet, oldest first. */
    async listHeld(limit = 100) {
      const from = `FROM ei_queue_effects e JOIN ei_quarantine_provenance q ON q.provenance_id = e.provenance_id
        WHERE e.state = 'done' AND json_extract(e.result_json, '$.state') = 'held' AND e.digest NOT IN (SELECT digest FROM ei_quarantine_removals)`;
      const { results } = await db.prepare(`SELECT json_extract(e.result_json, '$.reason') AS held_reason, json_extract(e.result_json, '$.held_by') AS held_by, e.done_at AS held_at, q.* ${from} ORDER BY e.done_at, e.effect_key LIMIT ?`).bind(limit).all();
      return { total: await db.prepare(`SELECT COUNT(*) AS n ${from}`).first("n"), rows: results.map((x) => ({ reason: x.held_reason, held_by: x.held_by ?? "sha256:" + x.digest, held_at: iso(x.held_at), provenance: provenanceRow(x) })) };
    },
    /** For reconcile(): objects retention has not removed. complete is false when the page limit was reached. */
    async objectRows(limit = 100000) {
      const { results } = await db.prepare("SELECT * FROM ei_quarantine_objects WHERE digest NOT IN (SELECT digest FROM ei_quarantine_removals) ORDER BY digest LIMIT ?").bind(limit + 1).all();
      return { rows: results.slice(0, limit).map(objectRow), complete: results.length <= limit };
    },
  };
}

const PARTS = /^([^:]+):sha256:([0-9a-f]{64}):(prov_[0-9a-f]{32})$/;
const effectParts = (key) => { const m = PARTS.exec(key); if (!m) throw new TypeError("not an effect key"); return [m[1], m[2], m[3]]; };
export const effectRow = (r, log = []) => ({
  effect_key: r.effect_key, kind: r.kind, digest: "sha256:" + r.digest, provenance_id: r.provenance_id, state: r.state, attempts: r.attempts,
  owner: r.owner, lease_until: iso(r.lease_until), message_id: r.message_id, body: parse(r.body_json), result: parse(r.result_json),
  last_error_class: r.last_error_class, last_error: r.last_error, dead_reason: r.dead_reason, replays: r.replays, replay_log: log,
  first_seen_at: iso(r.first_seen_at), updated_at: iso(r.updated_at), done_at: iso(r.done_at),
});
export const replayRow = (r) => ({ message_id: r.message_id, count: r.replay_count, parent: r.parent_message_id, root: r.root_message_id, audit_id: r.audit_id, at: iso(r.at) });
const RESTORED = ["state", "attempts", "message_id", "body_json", "result_json", "last_error_class", "last_error", "dead_reason", "replays"];
const PRIOR = `json_object(${RESTORED.map((c) => `'${c}', ${c}`).join(", ")})`;
const ACTIVE = "FROM ei_queue_replays WHERE undone_at IS NULL AND effect_key = ";

/** INT-017 ledger: memoryLedger()'s methods on D1, plus listStranded and touch for work whose message was lost. */
export function d1Ledger(db) {
  async function getEffect(effect_key) {
    const r = await db.prepare("SELECT * FROM ei_queue_effects WHERE effect_key = ?").bind(effect_key).first();
    if (!r) return null;
    const log = r.replays ? (await db.prepare(`SELECT * ${ACTIVE}? ORDER BY replay_count`).bind(effect_key).all()).results.map(replayRow) : [];
    return effectRow(r, log);
  }
  return {
    getEffect,
    /** Open work that no message has moved since `before`: its message was lost or expired. */
    async listStranded({ before, now, limit = 20 }) {
      const { results } = await db.prepare(`SELECT * FROM ei_queue_effects WHERE body_json IS NOT NULL
        AND ((state IN ('received', 'retry') AND updated_at <= ?1) OR (state = 'processing' AND updated_at <= ?1 AND lease_until <= ?2)) ORDER BY updated_at LIMIT ?3`)
        .bind(ms(before), ms(now), limit).all();
      return results.map((r) => effectRow(r));
    },
    /** Claims one stranded row for re-sending: true for one caller only. */
    async touch({ effect_key, updated_at, at }) {
      return changed(await db.prepare("UPDATE ei_queue_effects SET updated_at = ? WHERE effect_key = ? AND updated_at = ? AND state IN ('received', 'retry', 'processing')").bind(ms(at), effect_key, ms(updated_at)).run());
    },
    async indexMessage({ message_id, effect_key, at }) {
      const r = await db.prepare(`INSERT INTO ei_queue_messages (message_id, effect_key, first_seen_at, last_seen_at, deliveries) VALUES (?1, ?2, ?3, ?3, 1)
        ON CONFLICT (message_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, deliveries = deliveries + 1 WHERE effect_key = excluded.effect_key RETURNING deliveries`)
        .bind(message_id, effect_key, ms(at)).first();
      if (r) return { ok: true, created: r.deliveries === 1 };
      return { ok: false, effect_key: await db.prepare("SELECT effect_key FROM ei_queue_messages WHERE message_id = ?").bind(message_id).first("effect_key") };
    },
    async getMessage(message_id) {
      const r = await db.prepare("SELECT * FROM ei_queue_messages WHERE message_id = ?").bind(message_id).first();
      return r ? { message_id: r.message_id, effect_key: r.effect_key, first_seen_at: iso(r.first_seen_at), last_seen_at: iso(r.last_seen_at), deliveries: r.deliveries } : null;
    },
    async claim({ effect_key, message_id, owner, now, lease_until, body }) {
      const [kind, digest, prov] = effectParts(effect_key);
      const ok = changed(await db.prepare(`INSERT INTO ei_queue_effects (effect_key, kind, digest, provenance_id, state, attempts, owner, lease_until, message_id, body_json, first_seen_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, 'processing', 1, ?5, ?6, ?7, ?8, ?9, ?9)
        ON CONFLICT (effect_key) DO UPDATE SET state = 'processing', attempts = attempts + 1, owner = excluded.owner, lease_until = excluded.lease_until,
          message_id = excluded.message_id, body_json = excluded.body_json, updated_at = excluded.updated_at
        WHERE (state IN ('received', 'retry') OR (state = 'processing' AND lease_until <= ?9))
          AND NOT EXISTS (SELECT 1 ${ACTIVE}?1 AND parent_message_id = ?7)`)
        .bind(effect_key, kind, digest, prov, owner, ms(lease_until), message_id, json(body), ms(now)).run());
      const entry = await getEffect(effect_key);
      if (ok) {
        // Another instance can only have taken it since if this lease already expired.
        if (entry.owner !== owner) return { ok: false, entry };
        return { ok: true, entry };
      }
      return entry.replay_log.some((x) => x.parent === message_id) ? { ok: false, entry, superseded: true } : { ok: false, entry };
    },
    async complete({ effect_key, owner, result, at }) {
      return changed(await db.prepare("UPDATE ei_queue_effects SET state = 'done', result_json = ?, owner = NULL, lease_until = NULL, updated_at = ?, done_at = ? WHERE effect_key = ? AND state = 'processing' AND owner = ?")
        .bind(json(result), ms(at), ms(at), effect_key, owner).run());
    },
    async release({ effect_key, owner, error_class, error_message, at }) {
      return changed(await db.prepare("UPDATE ei_queue_effects SET state = 'retry', owner = NULL, lease_until = NULL, last_error_class = ?, last_error = ?, updated_at = ? WHERE effect_key = ? AND state = 'processing' AND owner = ?")
        .bind(error_class, error_message, ms(at), effect_key, owner).run());
    },
    async markDead({ effect_key, owner, reason, error_class = null, error_message = null, at, now }) {
      const held = owner !== null && owner !== undefined;
      return changed(await db.prepare(`UPDATE ei_queue_effects SET state = 'dead', owner = NULL, lease_until = NULL, dead_reason = ?1, last_error_class = ?2, last_error = ?3, updated_at = ?4
        WHERE effect_key = ?5 AND ${held ? "state = 'processing' AND owner = ?6" : "(state IN ('received', 'retry') OR (state = 'processing' AND lease_until <= ?6))"}`)
        .bind(reason, error_class, error_message, ms(at), effect_key, held ? owner : ms(now || at)).run());
    },
    async revive({ effect_key, expect, replay_count, message_id, body, parent, root, audit_id = null, at }) {
      if (!Number.isInteger(replay_count) || replay_count < 1 || replay_count > 3) return false;
      const [kind, digest, prov] = effectParts(effect_key);
      const t = ms(at);
      if (expect === "absent") {
        if (replay_count !== 1) return false;
        const r = await db.batch([
          db.prepare(`INSERT INTO ei_queue_effects (effect_key, kind, digest, provenance_id, state, attempts, message_id, body_json, replays, first_seen_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, 'received', 0, ?5, ?6, 1, ?7, ?7) ON CONFLICT (effect_key) DO NOTHING`).bind(effect_key, kind, digest, prov, message_id, json(body), t),
          db.prepare(`INSERT INTO ei_queue_replays (effect_key, message_id, replay_count, parent_message_id, root_message_id, audit_id, prior_json, at)
            SELECT effect_key, ?2, 1, ?3, ?4, ?5, NULL, ?6 FROM ei_queue_effects WHERE effect_key = ?1 AND message_id = ?2 AND replays = 1 AND attempts = 0`).bind(effect_key, message_id, parent, root, audit_id, t),
        ]);
        return changed(r[0]) && changed(r[1]);
      }
      const r = await db.batch([
        db.prepare(`INSERT INTO ei_queue_replays (effect_key, message_id, replay_count, parent_message_id, root_message_id, audit_id, prior_json, at)
          SELECT effect_key, ?2, ?3, ?4, ?5, ?6, ${PRIOR}, ?7 FROM ei_queue_effects WHERE effect_key = ?1 AND state = 'dead' AND replays = ?3 - 1`).bind(effect_key, message_id, replay_count, parent, root, audit_id, t),
        db.prepare(`UPDATE ei_queue_effects SET state = 'received', attempts = 0, dead_reason = NULL, message_id = ?2, body_json = ?3, replays = ?4, updated_at = ?5
          WHERE effect_key = ?1 AND state = 'dead' AND replays = ?4 - 1`).bind(effect_key, message_id, json(body), replay_count, t),
      ]);
      return changed(r[0]) && changed(r[1]);
    },
    async unrevive({ effect_key, message_id, at }) {
      const rep = await db.prepare(`SELECT id, prior_json ${ACTIVE}?1 AND message_id = ?2`).bind(effect_key, message_id).first();
      if (!rep) return false;
      const t = ms(at);
      const live = "effect_key = ?1 AND message_id = ?2 AND state = 'received' AND attempts = 0";
      const undo = db.prepare(`UPDATE ei_queue_replays SET undone_at = ?3 WHERE id = ?4 AND undone_at IS NULL AND EXISTS (SELECT 1 FROM ei_queue_effects WHERE ${live})`).bind(effect_key, message_id, t, rep.id);
      const restore = rep.prior_json === null
        ? db.prepare(`DELETE FROM ei_queue_effects WHERE ${live}`).bind(effect_key, message_id)
        : db.prepare(`UPDATE ei_queue_effects SET ${RESTORED.map((c) => `${c} = json_extract(?3, '$.${c}')`).join(", ")}, updated_at = ?4 WHERE ${live}`).bind(effect_key, message_id, rep.prior_json, t);
      const r = await db.batch([undo, restore]);
      return changed(r[0]) && changed(r[1]);
    },
    async releaseExpired({ now }) {
      return (await db.prepare(`UPDATE ei_queue_effects SET state = 'retry', owner = NULL, lease_until = NULL, last_error_class = 'LeaseExpired', last_error = 'processing lease expired before completion', updated_at = ?1
        WHERE state = 'processing' AND lease_until <= ?1 RETURNING effect_key`).bind(ms(now)).all()).results.map((r) => r.effect_key);
    },
    async listEffects() { return (await db.prepare("SELECT * FROM ei_queue_effects ORDER BY effect_key").all()).results.map((r) => effectRow(r)); },
    async logAttempt(a) {
      await db.prepare("INSERT INTO ei_queue_attempts (effect_key, message_id, owner, outcome, error_class, error_message, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(a.effect_key, a.message_id ?? null, a.owner ?? null, a.outcome, a.error_class ?? null, a.error_message ?? null, ms(a.at)).run();
      return true;
    },
    async listAttempts() { return (await db.prepare("SELECT * FROM ei_queue_attempts ORDER BY id").all()).results.map(({ id, at, ...r }) => ({ ...r, at: iso(at) })); },
    async recordFinding({ kind, key, digest, at }) {
      return changed(await db.prepare("INSERT INTO ei_queue_findings (kind, key, digest, first_seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (kind, key) DO NOTHING").bind(kind, key, digest ?? null, ms(at)).run());
    },
    /** Many findings of one time in few statements. Returns how many were new. */
    async recordFindings(list) {
      let n = 0;
      for (let i = 0; i < list.length; i += 1000) {
        const part = list.slice(i, i + 1000).map((f) => [f.kind, f.key, f.digest ?? null, ms(f.at)]);
        n += (await db.prepare(`INSERT INTO ei_queue_findings (kind, key, digest, first_seen_at)
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?1) WHERE true ON CONFLICT (kind, key) DO NOTHING`).bind(JSON.stringify(part)).run()).meta.changes;
      }
      return n;
    },
    async listFindings() { return (await db.prepare("SELECT * FROM ei_queue_findings ORDER BY kind, key").all()).results.map((r) => ({ kind: r.kind, key: r.key, digest: r.digest, first_seen_at: iso(r.first_seen_at) })); },
  };
}

const DLQ_COLUMNS = ["dlq_id", "message_id", "effect_key", "poison", "body_json", "raw", "reason", "error_class", "error_message", "attempts", "platform_attempts", "first_seen_at", "last_seen_at", "dead_at", "state", "replayed_by", "replayed_at", "replay_message_id"];
const dlqBinds = (r) => [r.dlq_id, r.message_id, r.effect_key, r.poison ? 1 : 0, json(r.body), r.raw, r.reason, r.error_class, r.error_message, r.attempts, r.platform_attempts,
  ms(r.first_seen_at), ms(r.last_seen_at), ms(r.dead_at), r.state, r.replayed_by, r.replayed_at == null ? null : ms(r.replayed_at), r.replay_message_id].map((v) => v ?? null);
const DLQ_INSERT = `INSERT INTO ei_queue_dead_letters (${DLQ_COLUMNS.join(", ")}) VALUES (${DLQ_COLUMNS.map(() => "?").join(", ")})`;
/** INT-017 dead-letter store. */
export function d1DeadLetters(db) {
  return {
    /** Writes the record of any dead unit of work that has none: a crash can come between the two writes. */
    async repair() {
      const r = await db.prepare(`INSERT INTO ei_queue_dead_letters (dlq_id, message_id, effect_key, poison, body_json, reason, error_class, error_message, attempts, first_seen_at, last_seen_at, dead_at, state)
        SELECT message_id, message_id, effect_key, 0, body_json, dead_reason, last_error_class, last_error, attempts, updated_at, updated_at, updated_at, 'dead' FROM ei_queue_effects e
        WHERE state = 'dead' AND message_id IS NOT NULL AND dead_reason IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM ei_queue_dead_letters d WHERE d.dlq_id = e.message_id) LIMIT 100`).run();
      return Number(r.meta.changes);
    },
    async insert(rec) { return changed(await db.prepare(`${DLQ_INSERT} ON CONFLICT (dlq_id) DO NOTHING`).bind(...dlqBinds(rec)).run()); },
    async put(rec) {
      const set = DLQ_COLUMNS.filter((c) => c !== "dlq_id" && c !== "first_seen_at").map((c) => `${c} = excluded.${c}`).join(", ");
      return changed(await db.prepare(`${DLQ_INSERT} ON CONFLICT (dlq_id) DO UPDATE SET ${set}
        WHERE ei_queue_dead_letters.state = 'superseded' OR (ei_queue_dead_letters.state = 'dead' AND excluded.state = 'dead')`).bind(...dlqBinds(rec)).run());
    },
    async get(dlq_id) {
      const r = await db.prepare("SELECT * FROM ei_queue_dead_letters WHERE dlq_id = ?").bind(dlq_id).first();
      if (!r) return null;
      const { body_json, ...rest } = r;
      return { ...rest, poison: r.poison === 1, body: parse(body_json), first_seen_at: iso(r.first_seen_at), last_seen_at: iso(r.last_seen_at), dead_at: iso(r.dead_at), replayed_at: iso(r.replayed_at) };
    },
    async markReplayed(dlq_id, { replayed_by, replayed_at, replay_message_id }) {
      return changed(await db.prepare("UPDATE ei_queue_dead_letters SET state = 'replayed', replayed_by = ?, replayed_at = ?, replay_message_id = ? WHERE dlq_id = ? AND state = 'dead'").bind(replayed_by, ms(replayed_at), replay_message_id, dlq_id).run());
    },
  };
}

/** INT-017 audit log. append() returns the new audit id. */
export function d1Audit(db) {
  return {
    async append(a) {
      const id = await db.prepare(`INSERT INTO ei_queue_audit (action, actor_role, actor_id, at, reason, message_id, effect_key, prior_state, replay_count, new_message_id, outcome, step)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
        .bind(a.action, a.actor_role, a.actor_id ?? null, ms(a.at), a.reason ?? null, a.message_id ?? null, a.effect_key ?? null, json(a.prior_state), a.replay_count ?? null, a.new_message_id ?? null, a.outcome ?? null, a.step ?? null).first("id");
      return "aud_" + String(id).padStart(8, "0");
    },
  };
}
