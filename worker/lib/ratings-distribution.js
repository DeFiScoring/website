// worker/lib/ratings-distribution.js
// ----------------------------------------------------------------------------
// Bounded batch ratings, signed event receipts and correction-aware embeds
// (#799), on top of the /api/v2 ratings resolver (#797, worker/lib/ratings-v2.js).
// Contract: docs/data-contracts/ratings-distribution.md.
//
// Pure and injectable: no D1, no fetch. A batch is a plain object a Durable
// Object or D1 row would persist; billing is a Map keyed per row and revision,
// so repeating a job never charges twice. Events are signed with the same
// timestamped HMAC scheme as alert webhooks (worker/lib/webhook.js). Strict
// tenants get the in-process fixture receiver only: zero outbound deliveries.
// Nothing here is routed or scheduled.
// ----------------------------------------------------------------------------

import { getRating, RATINGS_V2_SCHEMA } from "./ratings-v2.js";
import { signPayload } from "./webhook.js";
import { hashOf } from "./pi-hash.js";

export const DISTRIBUTION_SCHEMA = "ratings-distribution/1";
export const BATCH_LIMITS = Object.freeze({ max_subjects: 100, max_page: 25, ttl_ms: 60 * 60 * 1000 });
export const ROW_OUTCOMES = Object.freeze(["good", "partial", "denied", "unsupported", "not_found", "stale", "unavailable_store", "cancelled", "expired", "pending"]);
export const EVENT_TYPES = Object.freeze(["correction", "withdrawal", "status"]);
export const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

const OUTCOME_FOR_ERROR = {
  grant_missing: "denied", book_denied: "denied", data_rights: "denied", not_authenticated: "denied",
  unsupported_kind: "unsupported", invalid_subject: "unsupported", invalid_as_of: "unsupported",
  not_found: "not_found", stale: "stale", store_unavailable: "unavailable_store", quota_exhausted: "pending",
};

// ── batch ────────────────────────────────────────────────────────────────

/** Create (or replay) a batch. Same key + same request → the same batch; same key + another request → conflict. */
export function createBatch(registry, { tenant, key, subjects, as_of = null, nowMs }) {
  if (!tenant?.tenant_id) return { ok: false, error: "not_authenticated" };
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(key)) return { ok: false, error: "invalid_key" };
  if (!Array.isArray(subjects) || subjects.length < 1 || subjects.length > BATCH_LIMITS.max_subjects) return { ok: false, error: "invalid_batch", detail: `1–${BATCH_LIMITS.max_subjects} subjects` };
  const fingerprint = hashOf({ subjects: subjects.map((s) => [s.kind, s.id]), as_of });
  const id = "bt_" + hashOf({ tenant: tenant.tenant_id, key }).replace(/^sha256:/, "").slice(0, 24);
  const prior = registry.get(id);
  if (prior) return prior.fingerprint === fingerprint ? { ok: true, batch: prior, replay: true } : { ok: false, error: "idempotency_conflict" };
  const batch = {
    schema: DISTRIBUTION_SCHEMA, id, tenant_id: tenant.tenant_id, fingerprint, as_of,
    created_at: new Date(nowMs).toISOString(), expires_at: new Date(nowMs + BATCH_LIMITS.ttl_ms).toISOString(),
    state: "open", cursor: 0,
    rows: subjects.map((s, i) => ({ index: i, kind: s.kind, subject: s.id, outcome: "pending", revision: null, digest: null, body: null, error: null })),
  };
  registry.set(id, batch);
  return { ok: true, batch, replay: false };
}

/**
 * Advance a batch by at most `step` rows from its cursor. A row, once
 * settled, is immutable (its revision and digest are the evidence version it
 * was answered with); a rerun skips it. Quota exhaustion leaves the row
 * pending and stops the step, so the job can resume later.
 * billing: Map<charge key, { batch, index, revision }>, shared per tenant.
 */
export async function runBatch(batch, { tenant, store, billing, nowMs, step = BATCH_LIMITS.max_page, interruptAfter = Infinity }) {
  if (tenant?.tenant_id !== batch.tenant_id) return { ok: false, error: "not_authenticated" };
  if (batch.state === "cancelled" || batch.state === "expired" || batch.state === "complete") return { ok: true, batch, processed: 0 };
  if (Date.parse(batch.expires_at) <= nowMs) return { ok: true, batch: expire(batch), processed: 0 };
  let processed = 0;
  batch.state = "running";
  for (let i = batch.cursor; i < batch.rows.length && processed < step; i++) {
    const row = batch.rows[i];
    if (row.outcome !== "pending") { batch.cursor = i + 1; continue; }
    if (processed >= interruptAfter) throw new Error("interrupted"); // test hook: a worker dying mid-step
    const r = await getRating({ tenant, store, kind: row.kind, subjectId: row.subject, asOf: batch.as_of, nowMs });
    if (!r.ok) {
      const outcome = OUTCOME_FOR_ERROR[r.error] || "unavailable_store";
      if (outcome === "pending") { batch.state = "paused"; return { ok: true, batch, processed, paused: "quota_exhausted", retry_after_s: r.retry_after_s }; }
      Object.assign(row, { outcome, error: r.error });
    } else {
      const b = r.body;
      // good: a value with every component present and full coverage; anything else answered is partial.
      const complete = b.rating.value != null && b.components.every((c) => c.value != null) && !b.reasons.includes("partial_coverage");
      const outcome = (b.status === "approved" || b.status === "superseded") && complete ? "good" : "partial";
      Object.assign(row, { outcome, revision: b.revision, digest: b.digest, body: b });
      const charge = `${batch.id}:${row.index}:${b.revision}`;
      if (!billing.has(charge)) billing.set(charge, { batch: batch.id, index: row.index, revision: b.revision });
    }
    batch.cursor = i + 1;
    processed++;
  }
  if (batch.cursor >= batch.rows.length) batch.state = "complete";
  return { ok: true, batch, processed };
}

export function cancelBatch(batch, { tenant }) {
  if (tenant?.tenant_id !== batch.tenant_id) return { ok: false, error: "not_authenticated" };
  if (batch.state === "complete" || batch.state === "expired") return { ok: true, batch };
  for (const r of batch.rows) if (r.outcome === "pending") r.outcome = "cancelled";
  batch.state = "cancelled";
  return { ok: true, batch };
}

function expire(batch) {
  for (const r of batch.rows) if (r.outcome === "pending") r.outcome = "expired";
  batch.state = "expired";
  return batch;
}

/**
 * Read one page of results. Authorization is rechecked per row at read time:
 * a row answered under a grant the tenant no longer holds is returned as
 * `denied` with no value. After expiry no values are served.
 */
export async function batchResults(batch, { tenant, store, cursor = 0, limit = BATCH_LIMITS.max_page, nowMs }) {
  if (tenant?.tenant_id !== batch.tenant_id) return { ok: false, error: "not_authenticated" };
  const lim = Math.min(Math.max(1, limit | 0), BATCH_LIMITS.max_page);
  const expired = Date.parse(batch.expires_at) <= nowMs;
  const page = [];
  for (const row of batch.rows.slice(cursor, cursor + lim)) {
    let out = { index: row.index, kind: row.kind, subject: row.subject, outcome: row.outcome, revision: row.revision, digest: row.digest, error: row.error, rating: null };
    if (row.body && !expired) {
      const s = await store.subject(row.subject);
      const allowed = s && (tenant.kinds || []).includes(s.kind) && (s.book_id == null || (tenant.books || []).includes(s.book_id)) && s.rights?.api === true;
      if (allowed) out.rating = row.body;
      else out = { ...out, outcome: "denied", error: "grant_revoked", revision: null, digest: null };
    } else if (row.body && expired) out = { ...out, outcome: "expired", rating: null };
    page.push(out);
  }
  const next = cursor + lim < batch.rows.length ? cursor + lim : null;
  return { ok: true, body: { schema: DISTRIBUTION_SCHEMA, batch: batch.id, state: expired && batch.state !== "complete" ? "expired" : batch.state, rows: page, next_cursor: next } };
}

// ── signed events ────────────────────────────────────────────────────────

/** An event: correction | withdrawal | status. `predecessor` is the revision it follows. */
export function makeEvent({ type, subject, revision, predecessor = null, status = null, occurred_at }) {
  if (!EVENT_TYPES.includes(type)) throw new Error(`unknown event type ${type}`);
  const core = { schema: DISTRIBUTION_SCHEMA, type, subject, revision, predecessor, status, occurred_at };
  return { id: "evt_" + hashOf(core).replace(/^sha256:/, "").slice(0, 24), ...core };
}

export async function signEvent(secret, event, t) {
  const body = JSON.stringify(event);
  return { body, signature: await signPayload(secret, body, t) };
}

/**
 * The fixture receiver: verifies the signature, deduplicates by event id,
 * holds an event whose predecessor revision it has not applied yet and
 * applies it once that predecessor arrives. Every delivery is logged with
 * event id, attempt and disposition.
 */
export function fixtureReceiver({ secret, now }) {
  const applied = new Map();   // subject → Set(revisions applied)
  const seen = new Set();      // event ids applied or held
  const held = [];             // events waiting for their predecessor
  const log = [];
  const current = new Map();   // subject → { revision, type, status }
  const apply = (e) => {
    if (!applied.has(e.subject)) applied.set(e.subject, new Set());
    applied.get(e.subject).add(e.revision);
    current.set(e.subject, { revision: e.revision, type: e.type, status: e.type === "withdrawal" ? "withdrawn" : e.status || "current" });
  };
  const ready = (e) => e.predecessor == null || applied.get(e.subject)?.has(e.predecessor);
  async function receive({ body, signature }, attempt = 1) {
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature || "");
    let ev = null;
    try { ev = JSON.parse(body); } catch { /* logged below */ }
    const id = ev?.id ?? null;
    if (!m) { log.push({ event_id: id, attempt, disposition: "rejected_signature" }); return { status: 400 }; }
    const t = Number(m[1]);
    if (Math.abs(now() - t) > SIGNATURE_TOLERANCE_MS) { log.push({ event_id: id, attempt, disposition: "rejected_stale_timestamp" }); return { status: 400 }; }
    if ((await signPayload(secret, body, t)) !== signature) { log.push({ event_id: id, attempt, disposition: "rejected_signature" }); return { status: 400 }; }
    if (!ev || !EVENT_TYPES.includes(ev.type)) { log.push({ event_id: id, attempt, disposition: "rejected_body" }); return { status: 400 }; }
    if (seen.has(ev.id)) { log.push({ event_id: ev.id, attempt, disposition: "duplicate" }); return { status: 200 }; }
    seen.add(ev.id);
    if (!ready(ev)) { held.push(ev); log.push({ event_id: ev.id, attempt, disposition: "held_for_predecessor" }); return { status: 202 }; }
    apply(ev);
    log.push({ event_id: ev.id, attempt, disposition: "applied" });
    // Release anything now unblocked, in order.
    let progress = true;
    while (progress) {
      progress = false;
      for (let i = 0; i < held.length; i++) if (ready(held[i])) { const h = held.splice(i, 1)[0]; apply(h); log.push({ event_id: h.id, attempt: null, disposition: "applied_after_predecessor" }); progress = true; break; }
    }
    return { status: 200 };
  }
  return { receive, log, current, held, history: applied };
}

/**
 * Deliver events to one tenant. Strict tenants: the in-process fixture
 * receiver only, never `transport` (zero outbound). Others: `transport`
 * with a per-attempt timeout and bounded retries. Returns one record per
 * event: { event_id, attempts, disposition }.
 */
export async function deliver(events, { tenant, secret, receiver, transport = null, now, maxAttempts = 3, timeoutMs = 2000 }) {
  const out = [];
  for (const ev of events) {
    const signed = await signEvent(secret, ev, now());
    if (tenant.strict === true) {
      const r = await receiver.receive(signed, 1);
      out.push({ event_id: ev.id, attempts: 1, disposition: r.status < 300 ? "delivered_in_process" : "rejected", outbound: false });
      continue;
    }
    if (typeof transport !== "function") { out.push({ event_id: ev.id, attempts: 0, disposition: "no_transport", outbound: false }); continue; }
    let attempts = 0, disposition = "failed";
    while (attempts < maxAttempts) {
      attempts++;
      const res = await Promise.race([
        Promise.resolve().then(() => transport(signed, attempts)).catch(() => ({ status: 0 })),
        new Promise((r) => setTimeout(() => r({ status: "timeout" }), timeoutMs)),
      ]);
      if (res.status === "timeout") { disposition = "timeout"; continue; }
      if (res.status >= 200 && res.status < 300) { disposition = "delivered"; break; }
      if (res.status >= 400 && res.status < 500) { disposition = "rejected"; break; }
      disposition = "failed";
    }
    out.push({ event_id: ev.id, attempts, disposition, outbound: true });
  }
  return out;
}

// ── embeds ───────────────────────────────────────────────────────────────

/** Permitted embed fields, from a /api/v2 rating answer only (same response policy). */
export function embedModel(result, { nowMs, expires_at = null, methodology_url = "/methodology/" }) {
  const expired = expires_at != null && Date.parse(expires_at) <= nowMs;
  if (!result?.ok || expired || !result.body || result.body.status === "withdrawn" || result.body.rating.value == null) {
    const reason = !result?.ok ? (result?.error || "unavailable") : expired ? "expired" : result.body.status === "withdrawn" ? "retracted" : "unavailable";
    return { schema: DISTRIBUTION_SCHEMA, state: "withheld", reason, subject: result?.body?.subject ?? null, methodology_url, value: null };
  }
  const b = result.body;
  return {
    schema: DISTRIBUTION_SCHEMA, state: "current", subject: b.subject,
    value: b.rating.value, scale: b.rating.scale, direction: b.rating.direction,
    observed_on: b.timing.observed_at.slice(0, 10), revision: b.revision,
    corrected: b.reasons.some((r) => r.startsWith("correction:")), superseded: b.status === "superseded",
    methodology_url,
  };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Standalone screen-reader text: the whole card in one sentence. */
export function embedText(m) {
  if (m.state !== "current") return `Rating withheld (${m.reason.replace(/_/g, " ")}). No current value is shown. Methodology: ${m.methodology_url}`;
  const dir = m.direction === "higher_is_safer" ? "higher is safer" : "higher is riskier";
  return `Risk rating ${m.value} on a ${m.scale.min} to ${m.scale.max} scale (${dir}), observed ${m.observed_on}${m.corrected ? ", corrected" : ""}${m.superseded ? ", superseded by a later revision" : ""}. Methodology: ${m.methodology_url}`;
}

/** Self-contained card HTML (no remote fonts, scripts or images). theme: light | dark. */
export function renderEmbed(m, { theme = "light" } = {}) {
  const c = theme === "dark" ? { bg: "#111827", fg: "#f9fafb", mute: "#d1d5db", line: "#374151" } : { bg: "#ffffff", fg: "#111827", mute: "#374151", line: "#d1d5db" };
  const text = embedText(m);
  const body = m.state === "current"
    ? `<p class="v" aria-hidden="true">${esc(m.value)}<span class="s"> / ${esc(m.scale.max)}</span></p>
<p class="m" aria-hidden="true">${m.direction === "higher_is_safer" ? "Higher is safer" : "Higher is riskier"} · observed ${esc(m.observed_on)}${m.corrected ? " · corrected" : ""}${m.superseded ? " · superseded" : ""}</p>`
    : `<p class="w" aria-hidden="true">Rating withheld</p><p class="m" aria-hidden="true">${esc(m.reason.replace(/_/g, " "))}: no current value</p>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Risk rating</title>
<style>*{box-sizing:border-box}body{margin:0;font:14px/1.4 system-ui,sans-serif;background:${c.bg};color:${c.fg}}
.card{max-width:100%;padding:12px;border:1px solid ${c.line};border-radius:8px;overflow-wrap:anywhere}
.v{font-size:28px;font-weight:700;margin:0}.s{font-size:14px;color:${c.mute}}.w{font-size:18px;font-weight:700;margin:0}
.m{margin:4px 0 0;color:${c.mute}}a{color:inherit}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}</style></head>
<body><div class="card" role="group" aria-label="Risk rating" data-state="${m.state}"><p class="sr">${esc(text)}</p>${body}
<p class="m"><a href="${esc(m.methodology_url)}">Methodology</a></p></div></body></html>`;
}

export { RATINGS_V2_SCHEMA };
