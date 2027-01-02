// worker/lib/history/rights-gate.js — rights before cache, source and bill (#1872)
// ----------------------------------------------------------------------------
// The order in which a paid history answer is made. A refusal is free: it
// reaches the customer before a cache entry is used, a source is called or a
// charge is made. The policy is read again after each wait, because a grant can
// be withdrawn while a source is answering.
//
//   policy()           the current record (never a copy the caller kept)
//   cache              { get(key), put(key, { value, artifact }) } or null
//   usable(value)      false for a cached answer that is damaged: a miss
//   charge(receipt, value)  books one successful answer (paid-read.js, #1882)
//
// candidates: [{ id, parts, read(), live | artifact }] in order of preference. `parts`
// names every source of the answer, enrichment included. Each candidate says what
// it is: `live: true`, or the `artifact` of the stored generation it reads, with
// the same parts. Anything else is refused, so that forgotten provenance cannot
// pass as a live source.
// ----------------------------------------------------------------------------

import { historyDecision, storedDecision } from './commercial-policy.js';

const refusal = (reason, refused = []) => ({ ok: false, reason, refused, charged: false });

export function createRightsGate({ policy, charge, cache = null, usable = async () => true, now = () => Date.now() }) {
  const current = () => { try { return policy(); } catch { return null; } };
  const sameParts = (a, b) => { const k = (ps) => JSON.stringify(ps.map((p) => JSON.stringify([p?.source, p?.method, p?.data_type])).sort()); return Array.isArray(a) && Array.isArray(b) && k(a) === k(b); };
  const decide = (c, request) => {
    if (c.artifact ? c.live !== undefined : c.live !== true) return { permitted: false, reason: 'origin_not_stated' };
    if (!c.artifact) return historyDecision(current(), { ...request, parts: c.parts, store: null }, now());
    // What the stored thing says about itself is judged, never the candidate's own list.
    return sameParts(c.artifact.parts, c.parts) ? storedDecision(current(), c.artifact, request, now()) : { permitted: false, reason: 'parts_mismatch' };
  };

  async function deliver(value, decision, from, allowed) {
    const receipt = { from, grants: decision.grants };
    try { await charge(receipt, value); } catch { return refusal('charge_failed'); }
    // Charging waits too. A grant that ended meanwhile is reported, so that the charge can be reversed.
    const still = allowed();
    return still.permitted ? { ok: true, value, charged: true, ...receipt } : { ...refusal(still.reason), charged: true, reverse_charge: receipt };
  }

  return async function answer({ key, request, candidates }) {
    const refused = [];
    const open = candidates.filter((c) => {
      const d = decide(c, request);
      if (!d.permitted) refused.push({ id: c.id, reason: d.reason });
      return d.permitted;
    });
    if (!open.length) return refusal(refused[0]?.reason ?? 'source_unknown', refused);

    if (cache) {
      let hit = null;
      try { hit = await cache.get(key); } catch { /* an unreadable cache is a miss */ }
      const parts = hit?.artifact?.parts;
      // Only what a permitted candidate could have answered: a cache never widens the choice of sources.
      if (hit?.artifact?.store === 'cache' && open.some((c) => sameParts(parts, c.parts))) {
        const allowed = () => storedDecision(current(), hit.artifact, request, now());
        if (allowed().permitted) {
          let good = false;
          try { good = await usable(hit.value); } catch { /* not readable: a miss */ }
          const d = allowed(); // checking waits too
          if (good && d.permitted) return deliver(hit.value, d, 'cache', allowed);
        }
      }
    }

    for (const c of open) {
      if (!decide(c, request).permitted) { refused.push({ id: c.id, reason: 'rights_changed' }); continue; }
      let value;
      try { value = await c.read(); } catch { refused.push({ id: c.id, reason: 'source_failed' }); continue; }
      const allowed = () => decide(c, request);
      const d = allowed();
      if (!d.permitted) { refused.push({ id: c.id, reason: d.reason }); continue; }
      const out = await deliver(value, d, c.id, allowed);
      if (out.ok && cache && !c.artifact) {
        const keep = historyDecision(current(), { ...request, parts: c.parts, store: 'cache' }, now());
        if (keep.permitted) {
          const artifact = { store: 'cache', environment: request.environment, chain: request.chain, parts: c.parts, grants: keep.grants, stored_at: now() };
          try { await cache.put(key, { value, artifact }); } catch { /* the answer stands without the cache */ }
        }
      }
      return out;
    }
    return refusal(refused[refused.length - 1].reason, refused);
  };
}
