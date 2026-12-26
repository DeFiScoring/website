// worker/lib/distribution-events.js — signed rating events (#799).
// ----------------------------------------------------------------------------
// Event types: rating.corrected, rating.withdrawn, rating.status. Each event
// carries a per-subject sequence and the sequence it follows, so a receiver
// can hold a correction that arrives before its predecessor.
//
// Signature header (same shape as worker/lib/webhook.js):
//   X-DeFiScoring-Signature: t=<unix_ms>,v1=<hex hmac-sha256 of "t.body">
//
// Delivery: the outbox records event id, attempts and disposition. A strict
// tenant has no external delivery at all: the transport is never called and
// the only receiver is the in-process fixture receiver.
// ----------------------------------------------------------------------------

import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { canonical, hashOf } from './pi-hash.js';

export const EVENT_TYPES = Object.freeze(['rating.corrected', 'rating.withdrawn', 'rating.status']);
export const TOLERANCE_MS = 5 * 60_000;
export const RETRY_SCHEDULE_MS = Object.freeze([0, 30_000, 120_000, 600_000, 3_600_000]);
export const DISPOSITIONS = Object.freeze(['delivered', 'retry_scheduled', 'dead_letter', 'suppressed_strict', 'fixture_delivered']);

export function makeEvent({ type, subject, seq, prev_seq, revision, status = null, at }) {
  if (!EVENT_TYPES.includes(type)) throw new TypeError('unknown event type');
  if (!Number.isInteger(seq) || seq < 1 || !(prev_seq === null || (Number.isInteger(prev_seq) && prev_seq < seq))) throw new TypeError('bad sequence');
  const e = { type, subject, seq, prev_seq, revision, status, at: new Date(at).toISOString() };
  return { id: 'evt_' + hashOf(e).slice(7, 23), ...e };
}

const mac = (secret, msg) => bytesToHex(hmac(sha256, utf8ToBytes(secret), utf8ToBytes(msg)));

export function sign(secret, body, t) {
  return `t=${t},v1=${mac(secret, `${t}.${body}`)}`;
}

function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export function verify(secret, header, body, now) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || '');
  if (!m) return { ok: false, code: 'bad_signature' };
  const t = Number(m[1]);
  if (Math.abs(now - t) > TOLERANCE_MS) return { ok: false, code: 'stale_signature' };
  if (!safeEq(mac(secret, `${t}.${body}`), m[2])) return { ok: false, code: 'bad_signature' };
  return { ok: true };
}

// ---------------------------------------------------------------- outbox

export function emptyOutbox() { return { records: new Map(), inFlight: new Map(), outbound: 0 }; }

const receiptKey = (tenant, eventId) => JSON.stringify([tenant, eventId]);

export function deliveryReceipt(outbox, tenant, eventId) {
  return outbox.records.get(receiptKey(tenant, eventId));
}

/**
 * Try one delivery of `event` for `tenant`. `transport(request)` returns
 * { status } or throws { timeout: true }. Returns the record.
 */
export async function deliver(outbox, { tenant, event, secret, transport, fixtureReceiver, now }) {
  const key = receiptKey(tenant.id, event.id);
  const rec = deliveryReceipt(outbox, tenant.id, event.id) ||
    { event_id: event.id, attempts: 0, disposition: null, next_at: now, history: [] };
  outbox.records.set(key, rec);
  if (rec.disposition === 'delivered' || rec.disposition === 'fixture_delivered' || rec.disposition === 'dead_letter' || rec.disposition === 'suppressed_strict') return rec;
  const body = canonical(event);
  if (tenant.strict) {
    // No external delivery. The fixture receiver is the only destination.
    if (fixtureReceiver) {
      const r = receive(fixtureReceiver, { header: sign(secret, body, now), body, secret, now });
      rec.disposition = 'fixture_delivered';
      rec.history.push({ at: now, result: r.disposition });
    } else {
      rec.disposition = 'suppressed_strict';
      rec.history.push({ at: now, result: 'suppressed_strict' });
    }
    return rec;
  }
  if (now < rec.next_at) return rec;
  const pending = outbox.inFlight.get(key);
  if (pending) return pending;
  const delivery = Promise.resolve().then(() =>
    attemptDelivery(outbox, rec, { tenant, event, secret, transport, now, body }));
  outbox.inFlight.set(key, delivery);
  try {
    return await delivery;
  } finally {
    outbox.inFlight.delete(key);
  }
}

async function attemptDelivery(outbox, rec, { tenant, event, secret, transport, now, body }) {
  rec.attempts++;
  outbox.outbound++;
  let outcome;
  try {
    const res = await transport({ url: tenant.endpoint, headers: { 'x-defiscoring-signature': sign(secret, body, now), 'x-defiscoring-event': event.id }, body });
    outcome = res.status >= 200 && res.status < 300 ? 'ok' : `http_${res.status}`;
  } catch (e) {
    outcome = e && e.timeout ? 'timeout' : 'network_error';
  }
  rec.history.push({ at: now, attempt: rec.attempts, result: outcome });
  if (outcome === 'ok') rec.disposition = 'delivered';
  else if (rec.attempts >= RETRY_SCHEDULE_MS.length) rec.disposition = 'dead_letter';
  else { rec.disposition = 'retry_scheduled'; rec.next_at = now + RETRY_SCHEDULE_MS[rec.attempts]; }
  return rec;
}

// ---------------------------------------------------------------- receiver

export function emptyReceiver() { return { seen: new Set(), last: new Map(), held: new Map(), applied: [], log: [] }; }

/** Verify, dedupe and order. Returns { disposition, applied: [ids] }. */
export function receive(st, { header, body, secret, now }) {
  const v = verify(secret, header, body, now);
  if (!v.ok) { st.log.push({ at: now, disposition: v.code }); return { disposition: v.code, applied: [] }; }
  const e = JSON.parse(body);
  if (st.seen.has(e.id)) { st.log.push({ at: now, event_id: e.id, disposition: 'duplicate' }); return { disposition: 'duplicate', applied: [] }; }
  st.seen.add(e.id);
  const last = st.last.get(e.subject) ?? null;
  if (e.prev_seq !== last) {
    if (last !== null && e.seq <= last) { st.log.push({ at: now, event_id: e.id, disposition: 'obsolete' }); return { disposition: 'obsolete', applied: [] }; }
    st.held.set(`${e.subject}:${e.prev_seq}`, e);
    st.log.push({ at: now, event_id: e.id, disposition: 'held_for_predecessor' });
    return { disposition: 'held_for_predecessor', applied: [] };
  }
  const applied = [];
  let cur = e;
  while (cur) {
    st.applied.push(cur);
    st.last.set(cur.subject, cur.seq);
    applied.push(cur.id);
    const k = `${cur.subject}:${cur.seq}`;
    const nxt = st.held.get(k);
    st.held.delete(k);
    if (nxt) st.log.push({ at: now, event_id: nxt.id, disposition: 'applied_after_predecessor' });
    cur = nxt;
  }
  st.log.push({ at: now, event_id: e.id, disposition: 'applied' });
  return { disposition: 'applied', applied };
}

/**
 * The current state per subject (for embeds). A withdrawal lasts until a
 * correction replaces the revision: a later status event does not undo it.
 * `pending` is true while a verified event waits for its predecessor, so an
 * embed can stop showing a value it already knows is out of date.
 */
export function subjectState(st, subject) {
  const evs = st.applied.filter((e) => e.subject === subject);
  const pending = [...st.held.values()].some((e) => e.subject === subject);
  const last = evs[evs.length - 1];
  if (!last) return pending ? { seq: null, revision: null, withdrawn: false, status: null, type: null, pending } : null;
  let withdrawn = false, status = null;
  for (const e of evs) {
    if (e.type === 'rating.withdrawn') withdrawn = true;
    else if (e.type === 'rating.corrected') { withdrawn = false; status = e.status; }
    else status = e.status;
  }
  return { seq: last.seq, revision: last.revision, withdrawn, status, type: last.type, pending };
}
