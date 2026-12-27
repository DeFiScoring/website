// tools/intel/lib/upkeep.mjs: the processor's periodic walk over the
// quarantine bucket (INT-006 retention, #1074; INT-016, #1084).
//
// It runs at most every ten minutes, after a queue batch, and reads a few
// pages each time, continuing where the last run stopped:
//
//   quarantine/   removed when INT-006's retention says so, but never while
//                 work on it is open. The reason is recorded in D1 first; the
//                 manifest rows stay
//   inbox/        a receipt no message brought in after two hours is queued
//                 again, however old; one already recorded is deleted
//   incident/     copied into D1
//   nonce/, quota/, smoke/   deleted once they can no longer matter
//
// The ingest Worker writes these objects, so any of them can be junk. Junk is
// reported and removed, and no step can keep the walk from moving on.
//
// There is no cron (INT-003 refuses one), so with no queue traffic nothing is
// removed; a {"kind":"smoke"} message is enough to run it, unless the kill
// switch is "stopped": this walk queues work, so then it does not run.
import LIMITS from "../contracts/limits.v1.json" with { type: "json" };
import { retentionDecision } from "./limits.mjs";
import { INCIDENT_REASONS } from "./quarantine.js";
import { buildMessage, newMessageId } from "./queue.js";
import { MAX_NOTE_BYTES, PREFIX } from "./r2-intake.mjs";

export const SWEEP_EVERY_S = 600;
export const SWEEP_PAGES = 3;
/** Receipts read, and incidents copied, in one run: each at most this many, so one run stays short. */
export const SWEEP_ACTIONS = 20;
const HOUR = 3600_000, DAY = 24 * HOUR;
/** Kept well past the 30 minutes a request id matters, and the day a quota window lasts. */
export const KEEP_MS = Object.freeze({ [PREFIX.nonce]: DAY, [PREFIX.quota]: 2 * DAY });
const HEX = /^[0-9a-f]{64}$/, DIGEST = /^sha256:[0-9a-f]{64}$/;
const iso = (ms) => new Date(ms).toISOString();
const IN = "IN (SELECT value FROM json_each(?1))";

export async function sweepBucket({ db, bucket, queue, manifest, now, strandedAfterS, limits = LIMITS, pages = SWEEP_PAGES }) {
  // One run at a time: the row is claimed by whoever moves last_run_at.
  const claim = await db.prepare(`INSERT INTO ei_upkeep (name, last_run_at) VALUES ('bucket', ?1)
    ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at WHERE ei_upkeep.last_run_at <= ?2 RETURNING after_key`).bind(now, now - SWEEP_EVERY_S * 1000).first();
  if (!claim) return null;
  const done = { removed: 0, requeued: 0, incidents: 0, expired: 0, reported: 0, failed: 0 };
  let after = claim.after_key, sends = SWEEP_ACTIONS, copies = SWEEP_ACTIONS;
  const digestsIn = async (sql, digests) => new Set((await db.prepare(sql).bind(JSON.stringify(digests)).all()).results.map((r) => r.digest));

  /** The text of a small object; null when it is gone or too large to be ours. */
  const note = async (o) => (o.size > MAX_NOTE_BYTES ? null : (await (await bucket.get(o.key))?.text()) ?? null);

  /** Of these digests, in order, those with a receipt in the inbox. Beyond one page the answer is "yes". */
  async function waiting(digests) {
    const last = digests.at(-1), start = PREFIX.inbox + digests[0].slice(0, 63);
    const page = await bucket.list({ prefix: PREFIX.inbox, startAfter: start, limit: 1000 });
    const keys = page.objects.map((o) => o.key.slice(PREFIX.inbox.length)), end = page.truncated ? keys.at(-1) : last;
    const have = new Set(keys);
    return (id) => have.has(id) || id > end;
  }

  async function objects(list) {
    const digests = list.map((o) => o.key.slice(PREFIX.objects.length));
    // Kept while admitted: its own evidence, or that of the artifact it is a part of.
    const [admitted, held, open, inInbox] = await Promise.all([
      digestsIn(`SELECT DISTINCT q.digest AS digest FROM ei_quarantine_provenance q
        LEFT JOIN ei_quarantine_parts a ON a.provenance_id = q.provenance_id LEFT JOIN ei_quarantine_parts b ON b.series = a.series
        JOIN ei_queue_effects e ON e.provenance_id = COALESCE(b.provenance_id, q.provenance_id) AND e.state = 'done'
        JOIN ei_evidence v ON v.artifact_digest = json_extract(e.result_json, '$.artifact_digest') AND v.state = 'admitted'
        WHERE q.digest ${IN}`, digests),
      digestsIn(`SELECT digest FROM ei_retention_holds WHERE released_at IS NULL AND digest ${IN}`, digests),
      digestsIn(`SELECT DISTINCT digest FROM ei_queue_effects WHERE state NOT IN ('done', 'dead') AND digest ${IN}`, digests),
      waiting(digests),
    ]);
    const gone = [];
    for (const [i, o] of list.entries()) {
      const id = digests[i];
      if (open.has(id) || inInbox(id)) continue; // sent again, or not processed yet
      const d = retentionDecision(limits, { id, class: "quarantine", created_at: iso(o.uploaded.getTime()), admitted: admitted.has(id) }, iso(now), [...held]);
      if (d.action === "delete") gone.push([id, o.key]);
      else if (d.action === "report") done.reported++;
    }
    if (!gone.length) return;
    await db.prepare(`INSERT INTO ei_quarantine_removals (digest, reason, removed_at) SELECT value, 'expired', ?2 FROM json_each(?1) WHERE true ON CONFLICT DO NOTHING`).bind(JSON.stringify(gone.map((g) => g[0])), now).run();
    await bucket.delete(gone.map((g) => g[1]));
    done.removed += gone.length;
  }

  async function inbox(list) {
    const old = list.filter((o) => now - o.uploaded.getTime() > strandedAfterS * 1000);
    if (!old.length) return;
    const digests = old.map((o) => o.key.slice(PREFIX.inbox.length));
    const [recorded, known] = await Promise.all([
      digestsIn(`SELECT digest FROM ei_quarantine_objects WHERE digest ${IN}`, digests),
      digestsIn(`SELECT DISTINCT digest FROM ei_queue_effects WHERE digest ${IN}`, digests),
    ]);
    const drop = [];
    for (const [i, o] of old.entries()) {
      const id = digests[i];
      if (recorded.has(id)) { drop.push(o.key); continue; }
      // The ledger has it: it is retried there, or it is dead and keeps its receipt, for its
      // normal life, for a reviewer's replay.
      if (known.has(id)) { if (now - o.uploaded.getTime() > limits.retention.classes.quarantine.days * DAY) drop.push(o.key); continue; }
      const text = sends > 0 ? await note(o) : undefined;
      if (text === undefined) continue;
      let body;
      try { body = buildMessage({ message_id: newMessageId(now), digest: "sha256:" + id, provenance_id: JSON.parse(text).row.provenance_id, producer: "upkeep", enqueued_at: iso(now) }); } catch { done.reported++; drop.push(o.key); continue; }
      sends--;
      await queue.send(body);
      done.requeued++;
    }
    if (drop.length) { await bucket.delete(drop); done.expired += drop.length; }
  }

  async function incidents(list) {
    for (const o of list) {
      if (copies-- <= 0) return;
      const text = await note(o);
      let i;
      try { i = JSON.parse(text); } catch { i = null; }
      const good = INCIDENT_REASONS.includes(i?.kind) && typeof i.digest === "string" && DIGEST.test(i.digest) && Date.parse(i.recorded_at) > 0 && typeof i.detail === "string";
      if (good) { await manifest.recordIncident({ kind: i.kind, digest: i.digest, key: PREFIX.objects + i.digest.slice(7), detail: i.detail.slice(0, 200), recorded_at: i.recorded_at }); done.incidents++; }
      else done.reported++;
      await bucket.delete(o.key);
    }
  }

  for (let n = 0; n < pages; n++) {
    const page = await bucket.list({ limit: 1000, ...(after ? { startAfter: after } : {}) });
    const by = (prefix) => page.objects.filter((o) => o.key.startsWith(prefix));
    // What fails here is met again on the next walk; it must not stop the rest.
    const step = async (fn, list) => { try { if (list.length) await fn(list); } catch { done.failed++; } };
    const named = (prefix) => by(prefix).filter((o) => HEX.test(o.key.slice(prefix.length)));
    await step(objects, named(PREFIX.objects));
    await step(inbox, named(PREFIX.inbox));
    await step(incidents, by(PREFIX.incident));
    const KEEP = limits.retention.classes.quarantine.days * DAY, keep = { ...KEEP_MS, [PREFIX.smoke]: KEEP };
    // Names that are no digest belong to nothing: reported, and removed when a batch would be.
    const misnamed = [PREFIX.objects, PREFIX.inbox].flatMap((p) => by(p).filter((o) => !HEX.test(o.key.slice(p.length))));
    done.reported += misnamed.length;
    const junk = misnamed.filter((o) => now - o.uploaded.getTime() > KEEP).map((o) => o.key);
    const expired = Object.entries(keep).flatMap(([prefix, ms]) => by(prefix).filter((o) => now - o.uploaded.getTime() > ms).map((o) => o.key)).concat(junk);
    if (expired.length) await step(async (list) => { await bucket.delete(list); done.expired += list.length; }, expired);
    done.reported += page.objects.filter((o) => !Object.values(PREFIX).some((p) => o.key.startsWith(p))).length;
    after = page.truncated ? page.objects.at(-1).key : null;
    await db.prepare("UPDATE ei_upkeep SET after_key = ? WHERE name = 'bucket'").bind(after).run();
    if (!after) break;
  }
  return done;
}
