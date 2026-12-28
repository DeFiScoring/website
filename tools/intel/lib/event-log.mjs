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
/** Events in one save; D1 runs them as one transaction. Enough for a whole register export. */
export const MAX_SAVE = 20_000;
/** One statement carries up to this many events, as one JSON parameter: D1 takes 100 parameters and 2 MB for each. */
const PART = 500, PART_CHARS = 500_000;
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

const HEAD_SQL = "SELECT 'moved at ' || COALESCE(MAX(seq), 0) || ':' || COALESCE((SELECT hash FROM ei_event_log WHERE stream = ?1 ORDER BY seq DESC LIMIT 1), ?2) AS h FROM ei_event_log WHERE stream = ?1";
/** Fails the whole batch unless the stream still ends at head: json() of that text is an error. */
const guard = (db, stream, head) => db.prepare(`SELECT CASE WHEN h = ?3 THEN 1 ELSE json(h) END AS unchanged FROM (${HEAD_SQL})`).bind(stream, GENESIS, `moved at ${head.seq}:${head.hash}`);

/** Appends log[head.seq..]. Returns the new head, or null when the stream has moved on. */
export async function saveLog(db, stream, head, log, opts) {
  const r = await saveLogs(db, { [stream]: { head, log } }, opts);
  return r && r[stream];
}

/**
 * The same for several streams, all or none: { stream: { head, log } } gives { stream: head }.
 * A stream given without new events is only checked: if it moved after it was
 * read, nothing is saved, because the decision rests on what it said.
 * also: statements that belong to the new events. They run in the same transaction,
 * and not at all when there is no new event.
 */
export async function saveLogs(db, streams, { now = () => Date.now(), also = [] } = {}) {
  const at = now(), guards = [], rows = [], next = {};
  for (const [stream, { head, log }] of Object.entries(streams)) {
    if (!STREAMS.includes(stream)) throw new TypeError("unknown stream");
    if (!Array.isArray(log) || log.length < head.seq) throw new TypeError("the log is shorter than its saved head");
    let h = head;
    for (const event of log.slice(head.seq)) {
      const text = JSON.stringify(event), seq = h.seq + 1;
      const hash = await eventHash(stream, seq, h.hash, text);
      rows.push([stream, seq, text, h.hash, hash]);
      h = { seq, hash };
    }
    if (h === head) guards.push(guard(db, stream, head));
    next[stream] = h;
  }
  if (rows.length > MAX_SAVE) throw new RangeError(`at most ${MAX_SAVE} events in one save`);
  if (!rows.length) return next;
  const parts = [];
  let chars = Infinity;
  for (const row of rows) {
    if (chars + row[2].length > PART_CHARS || parts.at(-1).length >= PART) { parts.push([]); chars = 0; }
    parts.at(-1).push(row); chars += row[2].length;
  }
  const inserts = parts.map((p) => db.prepare(`INSERT INTO ei_event_log (stream, seq, event_json, prev_hash, hash, recorded_at)
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]'), ?2 FROM json_each(?1) ORDER BY key`).bind(JSON.stringify(p), at));
  try { await db.batch([...guards, ...inserts, ...also]); } catch (e) {
    let saved = true, moved = false;
    for (const [stream, { head }] of Object.entries(streams)) {
      const cur = (await headOf(db, stream)) ?? { seq: 0, hash: GENESIS };
      const is = (h) => cur.seq === h.seq && cur.hash === h.hash;
      if (next[stream] !== head && !is(next[stream])) saved = false;
      if (!is(head)) moved = true;
    }
    // The answer to a save that did succeed can be lost.
    if (saved) return next;
    if (moved) return null;
    throw e;
  }
  return next;
}
