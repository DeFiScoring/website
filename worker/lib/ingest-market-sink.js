// worker/lib/ingest-market-sink.js — #162 market sources on the #144 scheduler.
// ----------------------------------------------------------------------------
// The split agreed on #354 (Session 04 ↔ Session 07, 2026-12-10):
//
//   - a #162 source adapter (worker/lib/sources/*, e.g. json-feed) becomes a
//     #144 adapter through marketAdapter(): the scheduler owns the trigger,
//     the budget, the checkpoint, retries and order; this adapter owns one
//     subject batch's request and parse;
//   - #354's writeRecord becomes the `market` sink into the #160 tables
//     through marketSink(): idempotent (a replayed page writes 0) and it
//     throws only on a storage failure, so the scheduler leaves the
//     checkpoint where it was.
//
// No second scheduler path and no cron: a market source runs only when it is
// listed in INGEST_SOURCES with "sink": "market" and its adapter is registered.
// Nothing here is registered by default; no live feed runs until #195.
//
// Partition = one #162 dataset ("price", "supply:circulating", …).
// Cursor    = the subject_id of the last subject in the previous batch
//             (subjects are walked in subject_id order); null starts a cycle.
// ----------------------------------------------------------------------------

import { storeRawResponse, evidenceUsable } from "./raw-evidence.js";
import { DATASETS, SourceFailure, callSource, recordProblem, sourceGate } from "./sources/contract.js";
import { SOURCE_KINDS } from "./observations.js";
import { newestRow, writeRecord } from "../handlers/ingest-market.js";

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function retryAfterSec(detail) {
  const m = /retry-after\s+(\d+)/i.exec(detail || "");
  return m ? Number(m[1]) : undefined;
}

// The scheduler's fetch as a #162 transport (callSource owns the timeout and
// the failure taxonomy). Tests always inject a recorded transport instead.
function fetchTransport(fetchImpl) {
  return async function fetchTransport(r, { signal }) {
    const res = await fetchImpl(r.url, { method: r.method || "GET", signal });
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
}

/**
 * Wrap one #162 source adapter as a #144 adapter.
 * opts: { subjects: [{subject_type, subject_id, provider_ids}], allowRecorded,
 *         timeoutMs, transport? (req,{signal}) → {status,text,headers} }
 * Without `transport` the scheduler's fetch is used.
 */
export function marketAdapter(src, opts = {}) {
  if (!src || typeof src.request !== "function" || typeof src.parse !== "function") throw new Error("marketAdapter: not a #162 source adapter");
  if (!SOURCE_KINDS.includes(src.kind)) throw new Error(`marketAdapter: kind ${src.kind} is not a #160 source kind`);
  const subjects = [...(opts.subjects || [])].sort((a, b) => cmp(a.subject_id, b.subject_id));
  const gate = sourceGate(src, { allowRecorded: !!opts.allowRecorded });

  return Object.freeze({
    id: `market:${src.source_id}`,
    costPerPage: 1,
    gate,
    source: src,
    async fetchObservations(_sourceId, dataset, cursor, { fetch = globalThis.fetch, now = Date.now() } = {}) {
      const clock = typeof now === "function" ? now : () => now;
      const fail = (reason, extra = {}) => ({ observations: [], nextCursor: cursor, asOf: null, status: "unavailable", reason, subrequests: 0, ...extra });
      // A gated source never sends a request; the partition shows why. It is
      // "disabled", not "unavailable": an unknown licence is a decision we
      // have not made, not a provider outage, so it gets no retry schedule
      // and is never counted as a failure (S07-N36; source monitor #430
      // reports the same case as licence_unknown, never an outage).
      // Asked again at the time of the request: a licence can end after the adapter was made.
      const g = gate.enabled ? sourceGate(src, { allowRecorded: !!opts.allowRecorded, now: clock() }) : gate;
      if (!g.enabled) return { ...fail(`source_disabled:${g.reason}`), status: "disabled" };
      if (!src.datasets.includes(dataset) || !DATASETS.includes(dataset)) return fail(`unknown_dataset:${dataset}`);

      let i = cursor == null ? 0 : subjects.findIndex((s) => s.subject_id > cursor);
      if (i < 0) i = subjects.length;
      const batch = subjects.slice(i, i + src.batch_size);
      if (!batch.length) return { observations: [], nextCursor: null, asOf: null, status: "empty", subrequests: 0 };
      const nextCursor = i + batch.length >= subjects.length ? null : batch[batch.length - 1].subject_id;

      const mapped = batch.filter((s) => s.provider_ids && s.provider_ids[src.source_id]);
      // No provider mapping (#154) is a registry gap, not a source fault: no request.
      if (!mapped.length) return { observations: [], nextCursor, asOf: null, status: "ok", subrequests: 0, unmapped: batch.length };

      const ids = mapped.map((s) => s.provider_ids[src.source_id]);
      const req = src.request(dataset, ids, clock());
      const transport = opts.transport || fetchTransport(fetch);
      const res = await callSource(transport, req, { timeoutMs: opts.timeoutMs, now: clock });
      if (!res.ok) {
        const ra = res.failure === "rate-limited" ? retryAfterSec(res.detail) : undefined;
        return { ...fail(res.failure, ra ? { retryAfterSec: ra } : {}), subrequests: 1 };
      }
      let records;
      try {
        records = src.parse(dataset, res.text, ids);
      } catch (e) {
        if (!(e instanceof SourceFailure)) throw e;
        return { ...fail(e.kind), subrequests: 1 };
      }

      // One evidence object per page, shared by its observations: the sink
      // stores the body once before any row that cites it.
      const evidence = { hash: res.hash, text: res.text, locator: res.locator, received_at: res.received_at };
      const [, definition] = dataset.split(":");
      const observations = [];
      let missing = 0, malformed = 0, asOf = null;
      for (const s of mapped) {
        const rec = records.get(s.provider_ids[src.source_id]);
        if (rec === "unavailable" || rec == null) { missing++; continue; }
        if (typeof rec === "string" || recordProblem(dataset, rec)) { malformed++; continue; }
        if (rec.observed_at != null && (asOf == null || rec.observed_at > asOf)) asOf = rec.observed_at;
        observations.push({
          subject_id: s.subject_id, subject_type: s.subject_type, quantity: dataset,
          value: rec.value, unit: rec.unit ?? null, decimals: rec.decimals, definition: definition || null,
          status: "observed", observed_at: rec.observed_at, locator: res.locator, record: rec, evidence,
        });
      }
      const status = missing || malformed ? "partial" : observations.length ? "ok" : "empty";
      return {
        observations, nextCursor, asOf, status, subrequests: 1,
        ...(status === "partial" ? { reason: malformed ? "malformed_records" : "missing_subjects", missing, malformed } : {}),
      };
    },
  });
}

/**
 * The `market` sink. opts: { sources: { [source_id]: #162 source adapter },
 *   evidence: the { bucket, manifest } store of evidence-runtime.js, metrics? }
 * Without an evidence store every write is refused (#196).
 * Returns { id, before, write } for SINKS / opts.sinks.
 * write() → { written, outcomes } ; throws only when storage fails.
 */
export function marketSink(opts = {}) {
  const sources = opts.sources || {};
  return Object.freeze({
    id: "market",
    // Before each request: the newest stored row. A response may restate only
    // rows that were there when it was asked for (see ResponseOvertaken).
    async before(env, { partition }) {
      if (!DATASETS.includes(partition)) return null;
      return { value: await newestRow(env.HEALTH_DB, partition), metrics: { rows_read: 1 } };
    },
    async write(env, { source, partition, observations, now, before }) {
      if (!observations.length) return { written: 0, outcomes: {} };
      const src = sources[source];
      // A sink that cannot attribute rows to a registered source refuses them
      // (storage-side error: the page is read again once the source is fixed).
      if (!src) throw new Error(`market sink: source ${source} is not registered`);
      if (!evidenceUsable(opts.evidence)) throw new Error("market sink: evidence_unavailable");
      const m = { rows_read: 0, rows_written: 0, raw_stored: 0 };
      const ctx = { db: env.HEALTH_DB, env, now: () => now, m, opts: { evidence: opts.evidence } };
      const stored = new Map(); // body hash → object key
      const outcomes = {};
      try {
        for (const o of observations) {
          const ev = o.evidence;
          // Raw evidence first: no row is written without the body it came from.
          if (!stored.has(ev.hash)) {
            stored.set(ev.hash, await storeRawResponse(opts.evidence, src, { sub_kind: partition === "price" ? "spot_price" : "supply", res: ev, now }));
            m.raw_stored++;
          }
          const res = { hash: ev.hash, received_at: ev.received_at, locator: ev.locator, newest_before: before };
          outcomes[o.subject_id] = await writeRecord(ctx, src, partition, { subject_type: o.subject_type, subject_id: o.subject_id }, o.record, res, stored.get(ev.hash));
        }
      } catch (e) {
        if (e && typeof e === "object") e.metrics = { ...m }; // what the page cost before it failed
        throw e;
      }
      if (opts.metrics) for (const k of Object.keys(m)) opts.metrics[k] = (opts.metrics[k] || 0) + m[k];
      return { written: m.rows_written, outcomes, metrics: m };
    },
  });
}

/**
 * Build the adapter and sink registrations for a set of #162 sources.
 * Returns { adapters, sinks, sources } to pass to runScheduledIngest(opts)
 * and the INGEST_SOURCES entries that select them.
 */
export function marketRegistrations(srcs, { subjects, allowRecorded = false, evidence, transport, timeoutMs, metrics } = {}) {
  const adapters = {};
  const bySource = {};
  const sources = [];
  for (const src of srcs) {
    const a = marketAdapter(src, { subjects, allowRecorded, transport, timeoutMs });
    adapters[a.id] = a;
    bySource[src.source_id] = src;
    sources.push({ source_id: src.source_id, adapter: a.id, sink: "market", partitions: [...src.datasets] });
  }
  return { adapters, sinks: { market: marketSink({ sources: bySource, evidence, metrics }) }, sources };
}
