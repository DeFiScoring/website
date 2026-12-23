// tools/intel/lib/event-log.mjs: durable logs for the knowledge libraries
// (INT-022 #1090, INT-023 #1091, INT-025 #1093, INT-026 #1094), on migration 0005.
//
//   const { log, head } = await loadLog(db, "crosswalk");
//   const store = replay(log);              // the library's own replay
//   ingest(store, observation);             // the library appends to store.log
//   const next = await saveLog(db, "crosswalk", head, store.log);
//   if (!next) ...                          // someone else saved first: load again
//
// saveLog writes the events after head, all or none. It never merges: a
// decision made on a stale view has to be made again on the current one.
// It stores and checks order and integrity only; whether an event is legal is
// the library's to say, on replay. Web APIs only.
const GENESIS = "0".repeat(64);
const PAGE = 500;
/** Events in one save; D1 runs them as one transaction. */
export const MAX_SAVE = 500;
export const STREAMS = Object.freeze(["crosswalk", "rights", "admission", "reviewer-authz"]);

async function eventHash(stream, seq, prev, text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${stream}\n${seq}\n${prev}\n${text}`));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

const headOf = (db, stream) => db.prepare("SELECT seq, hash FROM ei_event_log WHERE stream = ? ORDER BY seq DESC LIMIT 1").bind(stream).first();

/** The whole log, verified. `expect` is a head recorded elsewhere: a log cut short of it, or different at it, throws. */
export async function loadLog(db, stream, { expect } = {}) {
  if (!STREAMS.includes(stream)) throw new TypeError("unknown stream");
  const log = [];
  let head = { seq: 0, hash: GENESIS }, seen = !expect || expect.seq === 0;
  for (;;) {
    const { results } = await db.prepare("SELECT seq, event_json, prev_hash, hash FROM ei_event_log WHERE stream = ? AND seq > ? ORDER BY seq LIMIT ?").bind(stream, head.seq, PAGE).all();
    for (const r of results) {
      if (r.seq !== head.seq + 1 || r.prev_hash !== head.hash || await eventHash(stream, r.seq, r.prev_hash, r.event_json) !== r.hash) throw new Error(`event log ${stream}: event ${head.seq + 1} does not verify`);
      log.push(JSON.parse(r.event_json));
      head = { seq: r.seq, hash: r.hash };
      if (expect && head.seq === expect.seq) {
        if (head.hash !== expect.hash) throw new Error(`event log ${stream}: a different history at ${expect.seq}`);
        seen = true;
      }
    }
    if (results.length < PAGE) break;
  }
  if (!seen) throw new Error(`event log ${stream}: shorter than the recorded head`);
  return { log, head };
}

/** Appends log[head.seq..]. Returns the new head, or null when the stream has moved on. */
export async function saveLog(db, stream, head, log, { now = () => Date.now() } = {}) {
  if (!STREAMS.includes(stream)) throw new TypeError("unknown stream");
  if (!Array.isArray(log) || log.length < head.seq) throw new TypeError("the log is shorter than its saved head");
  if (log.length - head.seq > MAX_SAVE) throw new RangeError(`at most ${MAX_SAVE} events in one save`);
  let next = head;
  const at = now(), rows = [];
  for (const event of log.slice(head.seq)) {
    const text = JSON.stringify(event), seq = next.seq + 1;
    const hash = await eventHash(stream, seq, next.hash, text);
    rows.push(db.prepare("INSERT INTO ei_event_log (stream, seq, event_json, prev_hash, hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?)").bind(stream, seq, text, next.hash, hash, at));
    next = { seq, hash };
  }
  if (!rows.length) return head;
  try { await db.batch(rows); } catch (e) {
    const cur = (await headOf(db, stream)) ?? { seq: 0, hash: GENESIS };
    // The answer to a save that did succeed can be lost.
    if (cur.seq === next.seq && cur.hash === next.hash) return next;
    if (cur.seq !== head.seq || cur.hash !== head.hash) return null;
    throw e;
  }
  return next;
}
