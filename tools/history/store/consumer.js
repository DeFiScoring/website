/* Chain History store, consumers (#1879).
 *
 * A message is a reference, never data: what it says has to match the stored
 * reference. An effect and its mark are one batch, so a message that arrives
 * twice, late, or after a crash before its ack changes nothing. Retries and the
 * dead-letter queue belong to the platform (`max_retries` of the queue); this
 * code only asks for a retry.
 */
import { Refused } from "../../../worker/lib/chain/ingest-outbox.js";
import { indexRows, readSegment } from "./segment.js";
import { IN_VIEW } from "./core.js";

/** A window may take effect when the read pointer names it or while its generation is being built. */
const LIVE = `(${IN_VIEW} OR EXISTS (SELECT 1 FROM history_generations g WHERE g.chain = w.chain AND g.generation = w.generation AND g.state = 'building'))`;
const CHUNK = 500;

export function createConsumer(core) {
  const { chain, db, r2, one, all, clock, budgets, newId, crash } = core;
  const liveWindow = (op_id) => one(`SELECT w.* FROM history_windows w WHERE w.op_id = ? AND w.chain = ? AND ${LIVE}`, op_id, chain);

  async function apply(op_id) {
    if (await one("SELECT 1 AS x FROM history_effects WHERE op_id = ?", op_id)) return "duplicate";
    const w = await liveWindow(op_id);
    if (!w) return "retracted";
    const { frozen } = await core.head();
    if (frozen && !(frozen.rewind_allowed && await one("SELECT 1 AS x FROM history_generations WHERE chain = ? AND generation = ? AND state = 'building'", chain, w.generation))) return "held";
    const rows = indexRows(await readSegment({ r2, chain, digest: w.digest, maxBytes: budgets.segment_bytes }));
    if (rows.length !== w.tx_count) throw new Refused("index_count_mismatch", { op_id });
    const id = newId();
    const won = "EXISTS (SELECT 1 FROM history_effects WHERE op_id = ? AND commit_id = ?)";
    const stmts = [
      db.prepare(`INSERT INTO history_effects (op_id, rows, commit_id, applied_at)
                  SELECT w.op_id, ?, ?, ? FROM history_windows w WHERE w.op_id = ? AND ${LIVE} ON CONFLICT (op_id) DO NOTHING`)
        .bind(rows.length, id, clock(), op_id),
    ];
    for (let i = 0; i < rows.length; i += CHUNK) {
      stmts.push(db.prepare(`INSERT INTO history_index (chain, generation, tx_hash, block_number, position)
                             SELECT ?, ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?) WHERE ${won}`)
        .bind(chain, w.generation, JSON.stringify(rows.slice(i, i + CHUNK)), op_id, id));
    }
    stmts.push(
      db.prepare(`UPDATE history_windows SET stage = 2 WHERE op_id = ? AND stage = 1 AND ${won}`).bind(op_id, op_id, id),
      db.prepare(`UPDATE history_outbox SET state = 'settled' WHERE op_id = ? AND ${won}`).bind(op_id, op_id, id),
      db.prepare(`UPDATE history_generations SET revision = revision + 1 WHERE chain = ? AND generation = ? AND ${won}`).bind(chain, w.generation, op_id, id),
    );
    const res = await db.batch(stmts);
    if (res[0].meta.changes) return "applied";
    return await one("SELECT 1 AS x FROM history_effects WHERE op_id = ?", op_id) ? "duplicate" : "retracted";
  }

  const stored = async (body) => {
    const p = typeof body?.op_id === "string" ? await one("SELECT ref_json FROM history_outbox WHERE op_id = ? AND chain = ?", body.op_id, chain) : null;
    return p && JSON.stringify(JSON.parse(p.ref_json)) === JSON.stringify(body);
  };

  /** One batch of messages: `{ body, ack(), retry() }`, as Cloudflare Queues gives them. */
  async function consume(messages) {
    const out = { applied: 0, duplicate: 0, retracted: 0, held: 0, refused: 0, retried: 0 };
    for (const m of messages) {
      let crashed = null;
      try {
        if (!(await stored(m.body))) {
          await core.signal("unknown_reference", { op_id: String(m.body?.op_id ?? "").slice(0, 200) });
          out.refused += 1; m.ack(); continue;
        }
        const r = await apply(m.body.op_id);
        // A frozen chain keeps the work for later and does not use up its retries.
        if (r === "held") await db.prepare("UPDATE history_outbox SET state = 'pending' WHERE op_id = ? AND state = 'sent'").bind(m.body.op_id).run();
        // Work of a replaced generation is over; otherwise every recovery would send it again.
        if (r === "retracted") await db.prepare("UPDATE history_outbox SET state = 'settled' WHERE op_id = ? AND state IN ('pending', 'sent')").bind(m.body.op_id).run();
        if (r === "applied") try { crash("after_effect_before_ack"); } catch (e) { crashed = e; }
        out[r] += 1;
        if (crashed) throw crashed;
        m.ack();
      } catch (e) {
        if (crashed) throw crashed;
        out.retried += 1; m.retry();
      }
    }
    return out;
  }

  /** The consumer of the dead-letter queue: it only records, so nothing expires unseen. */
  async function consumeDead(messages) {
    for (const m of messages) {
      if (await stored(m.body)) await db.prepare("UPDATE history_outbox SET state = 'dead' WHERE op_id = ? AND state IN ('pending', 'sent')").bind(m.body.op_id).run();
      else await core.signal("unknown_dead_letter", { op_id: String(m.body?.op_id ?? "").slice(0, 200) });
      m.ack();
    }
  }
  const dead = () => all("SELECT op_id, ref_json FROM history_outbox WHERE chain = ? AND state = 'dead' ORDER BY rowid", chain);

  /** Apply one dead letter now. Every attempt leaves a receipt, a failed one too. */
  async function replay({ op_id, actor, reason }) {
    if (!actor || !reason) throw new Refused("receipt_incomplete", { actor: actor ?? null, reason: reason ?? null });
    if (!(await one("SELECT 1 AS x FROM history_outbox WHERE op_id = ? AND chain = ? AND state = 'dead'", op_id, chain))) throw new Refused("no_dead_letter", { op_id });
    let outcome;
    try { outcome = await apply(op_id); } catch (e) { outcome = `failed:${e.code ?? "error"}`; }
    await db.batch([
      db.prepare("INSERT INTO history_receipts (chain, subject, actor, reason, outcome, at) VALUES (?, ?, ?, ?, ?, ?)").bind(chain, op_id, actor, reason, outcome, clock()),
      ...(["duplicate", "retracted"].includes(outcome) ? [db.prepare("UPDATE history_outbox SET state = 'settled' WHERE op_id = ? AND state = 'dead'").bind(op_id)] : []),
    ]);
    return { op_id, outcome };
  }

  return { consume, consumeDead, dead, replay };
}
