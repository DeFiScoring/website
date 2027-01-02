// The Chain History gateway (#1881, parent #1871): one request, start to end.
//
//   form of the key → key, member, grant → limits → body → for each member:
//   switches, grant, rights → checkpoint → hold → source or cache → check →
//   charge → then once more key, grant and rights for everything → send
//
// PROPOSED. No Worker uses it, and every part is passed in. A missing part, limit
// or switch keeps it off. It knows no address of a source and cannot be given one
// by a customer, and there is no path for a method outside the contract.
//
//   config     { environment, switches: { on, paid, chains: {}, methods: {} }, limits }
//   authority  { resolve(key digest) → record | null }          authority.js
//   ledgerFor  (organization id) → the ledger of that payer      #1882
//   policy     () → the current rights record                    #1872
//   chains     { [id]: { finality, head(), coverage(), sources: [] } }
//   pools      { take("user_reads") → give back | null }         #1875
//   limiter    see limits.js
//   cache      { get, put } or null
import { API_VERSION, CHAINS, ERRORS, IDEMPOTENCY, LIMITS, NOT_INCLUDED, RETRY_AFTER } from "../../../scripts/chain-history-spec.mjs";
import { historyDecision, storedDecision } from "../../../worker/lib/history/commercial-policy.js";
import { createPaidRead, digestOf, memberKey } from "../../../worker/lib/history/paid-read.js";
import { answers, coverageList, hex, restData, rpcResult } from "./answers.js";
import { covers, identityProblem, keyDigest, sameParty } from "./authority.js";
import { createCursors } from "./cursor.js";
import { limitProblems } from "./limits.js";
import { DATA_TYPE, METHODS, Refusal, parseRest, parseRpc, refuse, resolve, rpcChain } from "./request.js";

/** Names of the chains in the rights record. */
const POLICY_CHAIN = Object.freeze({ 1: "ethereum", 10: "optimism", 8453: "base", 42161: "arbitrum", 137: "polygon" });
const POOL = "user_reads";
const FREE = Object.freeze({ charged: false, units: "0" });
const OPEN = null;   // usage of a charge that is not settled
// What a source may say. Anything else, its own rate limit included, is "did not answer".
const FROM_SOURCE = new Set(["height_not_final", "history_unavailable", "not_canonical", "generation_replaced", "result_too_large", "inconsistent_source", "not_enabled"]);
const FROM_LEDGER = Object.freeze({
  insufficient_credits: "spend_limit_reached", over_organization_cap: "spend_limit_reached", over_project_cap: "spend_limit_reached", cap_not_set: "access_denied",
  idempotency_conflict: "idempotency_conflict", in_progress: "request_in_progress", quote_changed: "price_changed", charge_reversed: "repeat_ended",
  repeat_not_set: "repeat_ended", repeats_used: "repeat_ended", repeat_too_late: "repeat_ended", result_changed: "answer_changed",
});
const GAP_REASONS = new Set(["not_ingested", "source_pruned", "sources_disagree", "no_right", "expired"]);
const gapList = (v) => (Array.isArray(v) ? v.filter((g) => /^\d{1,20}$/.test(g?.from) && /^\d{1,20}$/.test(g?.to)).slice(0, 100).map((g) => ({ from: String(g.from), to: String(g.to), reason: GAP_REASONS.has(g.reason) ? g.reason : "not_ingested" })) : []);
const HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };
const bytes = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
const iso = (ms) => new Date(ms).toISOString();

/** Why this configuration serves nobody ([] when it may). */
export function configProblems({ environment, switches, limits } = {}) {
  const p = [];
  if (environment !== "sandbox" && environment !== "production") p.push("environment");
  if (switches?.on !== true) p.push("switched_off");
  return [...p, ...limitProblems(limits).map((l) => "limit:" + l)];
}

/** A promise that ends at `signal`, whatever the other side does. */
function until(signal, run) {
  return new Promise((ok, fail) => {
    const stop = () => fail(new Refusal("timeout"));
    if (signal.aborted) { stop(); return; }
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve().then(run).then(ok, fail).finally(() => signal.removeEventListener("abort", stop));
  });
}
function timer(ms) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, end: () => clearTimeout(t) };
}
async function readBody(request, max) {
  if (Number(request.headers.get("content-length") ?? 0) > max) refuse("request_too_large");
  const out = new Uint8Array(max); let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > max) { reader.cancel().catch(() => {}); refuse("request_too_large"); }
      out.set(value, size); size += value.length;
    }
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(out.subarray(0, size))); } catch { return refuse("parse_error"); }
}

export function createGateway({ config, authority, ledgerFor, policy, chains, pools, limiter, cache = null, cursorSecret, now = () => Date.now(), randomId = () => crypto.randomUUID().replace(/-/g, ""), observe = () => {} }) {
  const problems = configProblems(config), { environment, switches, limits } = config ?? {};
  const cursors = problems.length ? null : createCursors({ secret: cursorSecret, now });
  const settle = async (run) => { const t = timer(limits.settle_ms); try { return await until(t.signal, run); } finally { t.end(); } };

  async function ask(digest, signal) {
    let r;
    try { r = await (signal ? until(signal, () => authority.resolve(digest)) : settle(() => authority.resolve(digest))); } catch { refuse("authority_unavailable"); }
    const problem = identityProblem(r, { environment, now: now() });
    return problem ? refuse(problem) : r;
  }
  const currentPolicy = () => { try { return policy(); } catch { return null; } };
  const on = (chain, method) => switches.paid === true && switches.chains?.[chain] === true && !!chains[chain] && (method === undefined || switches.methods?.[method] === true);

  /** One paid answer, not sent yet: { value, head, usage, … } or { refused, usage }. */
  async function readOne(ctx, op, { key, call }) {
    const { who, digest, signal } = ctx;
    let failure = null, detail = null, from = null, denial = null, ledgerSays = null, sourceFailure = null, costly = false, head = null;
    try {
      if (!METHODS.includes(op.method) || !on(op.chain, op.method)) refuse("not_enabled");
      if (!covers(who, op)) refuse("access_denied");
      const c = chains[op.chain], request = { environment, chain: POLICY_CHAIN[op.chain], tenant_use: who.grant.tenant_use, territory: who.grant.territory, delivery: "response" };
      const candidates = c.sources.map((s) => ({ id: s.id, source: s, parts: [{ source: s.source, method: op.method, data_type: DATA_TYPE[op.kind] }], artifact: typeof s.artifact === "function" ? s.artifact(op) : s.artifact ?? undefined }));
      const decide = (x) => (x.artifact ? storedDecision(currentPolicy(), { ...x.artifact, parts: x.parts }, request, now()) : historyDecision(currentPolicy(), { ...request, parts: x.parts, store: null }, now()));
      // Before the first question to anyone, also the one for the checkpoint.
      if (!candidates.some((x) => decide(x).permitted)) refuse("rights_denied");

      const bound = op.page && { query: await digestOf({ ...op, page: null }), chain: op.chain, owner: `${who.organization.id}/${who.project.id}` };
      const place = op.page?.cursor !== undefined && op.page.cursor !== null ? await cursors.open(op.page.cursor, bound) : null;
      let current;
      try { current = await until(signal, () => c.head()); } catch (e) { refuse(e.code === "timeout" ? "timeout" : "source_unavailable"); }
      if (!current?.checkpoint) refuse("history_unavailable");
      if (place && (place.generation !== current.generation || BigInt(place.checkpoint.number) > BigInt(current.checkpoint.number))) refuse("generation_replaced");
      head = { generation: current.generation, checkpoint: place?.checkpoint ?? current.checkpoint };
      const { page } = op;
      const at = { ...resolve(op, head.checkpoint), ...(op.kind === "logs" || op.kind === "transfers" ? { limit: page?.limit ?? LIMITS.log_results } : {}) }, after = place?.after ?? null;
      const shown = (v) => (ctx.rpc ? rpcResult(at, v) : restData(at, v));
      const good = (v) => {
        if (!answers(at, v, head.checkpoint)) { failure = "inconsistent_source"; return false; }
        if (ctx.bytes + bytes(shown(v)) > limits.response_bytes) { failure = "result_too_large"; return false; }
        return true;
      };

      const ledger = ledgerFor(who.organization.id);
      const note = (r) => { if (!r.ok) ledgerSays = r; return r; };
      const run = createPaidRead({
        policy: currentPolicy, now, check: async (v) => good(v),
        ledger: {
          // The first step that costs something. A cached answer passes here too, so neither goes by an old permission.
          reserve: async (a) => {
            try { const r = await ask(digest, signal); if (!sameParty(r, who)) refuse("unauthenticated"); if (!covers(r, op)) refuse("access_denied"); } catch (e) { denial = e.code; return { ok: false, code: "authority" }; }
            return note(await until(signal, () => ledger.reserve(a)));
          },
          capture: async (a) => note(await settle(() => ledger.capture(a))),
          release: (a) => settle(() => ledger.release(a)),
          reverse: (a) => settle(() => ledger.reverse(a)),
        },
        cache: cache && {
          get: async (k) => { const hit = await until(signal, () => cache.get(k)); if (hit) from = { parts: hit.artifact?.parts, artifact: hit.artifact }; return hit; },
          // An absence holds only up to one checkpoint, so it is never kept.
          put: async (k, entry) => { if (entry.value.data !== null) await until(signal, () => cache.put(k, entry)); },
        },
      });
      const out = await run({
        key, project: who.project.id, method: op.method, tariff_version: who.grant.tariff_version, request, call,
        cache_key: await digestOf({ schema: API_VERSION, policy: currentPolicy()?.revision ?? null, environment, chain: op.chain, generation: head.generation, op: at, after }),
        candidates: candidates.map((x) => ({ id: x.id, parts: x.parts, artifact: x.artifact, read: async () => {
          if (failure === "result_too_large") refuse(failure);   // a cached copy was too large, and so is this one
          from = { parts: x.parts, artifact: x.artifact }; costly = true;
          try {
            const r = await until(signal, () => x.source.read(at, { pin: { ...head }, after, signal }));
            if (r.generation !== head.generation) refuse("generation_replaced");
            if (!good(r.value)) refuse(failure);
            if (at.kind === "logs" && !page && r.value.next !== null) refuse("result_too_large");
            return r.value;
          } catch (e) {
            // With several sources, a failure that can pass is reported before one that stays.
            if (!sourceFailure || !ERRORS[sourceFailure].retryable) { sourceFailure = e.code === "timeout" ? "timeout" : FROM_SOURCE.has(e.code) ? e.code : "source_unavailable"; detail = e.extra ?? e.detail; }
            throw e;
          }
        } })),
      });
      if (!out.ok) {
        const ledgerCode = ledgerSays && (FROM_LEDGER[ledgerSays.code] ?? "billing_unavailable");
        const code = out.reason === "charge_unconfirmed" ? out.reason : denial ?? ledgerCode
          ?? (out.reason === "result_changed" || out.reason === "charge_reversed" ? FROM_LEDGER[out.reason] : out.reason === "ledger_unavailable" ? "billing_unavailable" : out.reason === "source_failed" || out.reason === "result_invalid" ? sourceFailure ?? failure ?? "source_unavailable" : "rights_denied");
        const usage = out.reversal_pending || out.reason === "charge_unconfirmed" ? OPEN : FREE;
        if (costly && ERRORS[code]) await limiter.failed({ organization: who.organization.id }).catch(() => {});
        const said = sourceFailure === code ? detail : null, retry = ledgerSays?.retry_at ? Math.max(1, Math.ceil((ledgerSays.retry_at - now()) / 1000)) : null;
        return { refused: new Refusal(code, { missing: gapList(said?.missing), checkpoint: code === "height_not_final" || code === "history_unavailable" ? head.checkpoint : null, retry }), usage, head };
      }
      const look = shown(out.value), used = from;
      ctx.bytes += bytes(look);
      return { op: at, value: out.value, head, usage: out.usage, page, bound, expires: place?.expires, shown: look, finality: c.finality,
        stillAllowed: () => decide(used), undo: out.replay ? null : (reason) => settle(() => ledger.reverse({ key, reason })) };
    } catch (e) {
      if (e instanceof Refusal) return { refused: e, usage: FREE, head };
      throw e;
    }
  }

  /** Nothing is sent on a permission that has ended meanwhile. What was charged for it is given back. */
  async function release(ctx, results) {
    let who = null, lost = null;
    try { who = await ask(ctx.digest, null); if (!sameParty(who, ctx.who)) refuse("unauthenticated"); } catch (e) { lost = e; }
    return Promise.all(results.map(async (r) => {
      if (!r || r.refused) return lost && r ? { refused: lost, usage: r.usage, whole: true } : r;
      let why = lost;
      if (!why && r.op && !covers(who, r.op)) why = new Refusal("access_denied");
      if (!why && r.stillAllowed && !r.stillAllowed().permitted) why = new Refusal("rights_denied");
      if (!why) return r;
      let settled = !r.undo;
      if (r.undo) { try { settled = (await r.undo(why.code)).ok === true; } catch { /* left open: a person sees it in the ledger */ } }
      return { refused: why, usage: settled ? FREE : OPEN, whole: !!lost };
    }));
  }

  const detailOf = (e) => ({ code: e.code, message: ERRORS[e.code].meaning, retryable: ERRORS[e.code].retryable, retry_after_s: RETRY_AFTER.includes(e.code) ? String(e.extra?.retry ?? 1) : null, missing: e.extra?.missing ?? [], checkpoint: e.extra?.checkpoint ?? null });
  const rpcError = (id, e) => ({ jsonrpc: "2.0", id, error: { code: ERRORS[e.code].rpc, message: ERRORS[e.code].meaning, data: detailOf(e) } });
  const meta = (ctx, chain, head, finality, usage) => ({ chain_id: chain, caip2: "eip155:" + chain, generation: head.generation, checkpoint: head.checkpoint, finality, observed_at: iso(now()), request_id: ctx.id, usage });

  async function restBody(ctx, r) {
    const head = meta(ctx, r.op.chain, r.head, r.finality, r.usage);
    if (!r.page) return { api_version: API_VERSION, data: r.shown, absence: r.value.data === null ? { proven: true, searched: { from: "0", to: r.head.checkpoint.number } } : null, meta: head };
    const expires = r.expires ?? cursors.expiry(), more = r.value.next !== null;
    return { api_version: API_VERSION, data: r.shown, page: { limit: String(r.page.limit), searched: { from: String(r.op.from), to: String(r.op.to) },
      next_cursor: more ? await cursors.seal(r.bound, { ...r.head, after: r.value.next, expires }) : null, cursor_expires_at: more ? iso(expires) : null }, meta: head };
  }

  async function withPool(run) {
    const give = pools.take(POOL);
    if (!give) refuse("at_capacity");
    try { return await run(); } finally { give(); }
  }
  async function admit(who, n) { const a = await limiter.members({ organization: who.organization.id, project: who.project.id }, n); if (!a.ok) refuse(a.code, { retry: a.retry_after_s }); }
  function customerKey(request, who) {
    const k = request.headers.get(IDEMPOTENCY.header);
    if (k !== null && !new RegExp(IDEMPOTENCY.pattern).test(k)) refuse("invalid_request");
    return `${who.project.id}:${k === null ? "auto:" + randomId() : "own:" + k}`;
  }

  async function rest(ctx, request, url) {
    const { who } = ctx, asked = parseRest(url), key = customerKey(request, who);
    if (asked.route === "chains") {
      await release(ctx, [{}]).then(([r]) => { if (r.refused) throw r.refused; });
      return { api_version: API_VERSION, data: CHAINS.filter((c) => on(c.id) && covers(who, { chain: c.id })).map((c) => ({ chain_id: c.id, caip2: "eip155:" + c.id, name: c.name, native: { symbol: c.symbol, decimals: "18" }, status: "sample_data" })), request_id: ctx.id, usage: FREE };
    }
    if (!on(asked.chain)) refuse("not_enabled");
    if (!covers(who, { chain: asked.chain })) refuse("access_denied");
    return withPool(async () => {
      if (asked.route === "coverage") {
        const c = chains[asked.chain]; let r;
        try { r = await until(ctx.signal, () => c.coverage()); } catch (e) { refuse(e.code === "timeout" ? "timeout" : "source_unavailable"); }
        const methods = r?.checkpoint ? coverageList(r.methods, r.checkpoint) : refuse("history_unavailable");
        if (!methods) refuse("inconsistent_source");
        const [still] = await release(ctx, [{ op: { chain: asked.chain } }]);
        if (still.refused) throw still.refused;
        return { api_version: API_VERSION, data: { methods, quote: { units_per_call: "1", counted_per: "call", price: null, price_reason: "no_tariff_approved" }, cursor_ttl_s: String(LIMITS.cursor_ttl_s), not_included: [...NOT_INCLUDED] }, meta: meta(ctx, asked.chain, r, c.finality, FREE) };
      }
      const [r] = await release(ctx, [await readOne(ctx, asked.op, { key, call: asked.op })]);
      if (r.refused) throw Object.assign(r.refused, { usage: r.usage });
      return restBody(ctx, r);
    });
  }

  async function rpc(ctx, request, url, headers) {
    const { who } = ctx, chain = rpcChain(url), key = customerKey(request, who);
    const message = await until(ctx.signal, () => readBody(request, LIMITS.body_bytes)), batch = Array.isArray(message), members = batch ? message : [message];
    if (!members.length) refuse("invalid_request");
    if (members.length > LIMITS.batch_members) refuse("batch_too_large");
    if (members.length > 1) await admit(who, members.length - 1);
    const asked = members.map((m) => parseRpc(m, chain)), call = asked.map((a) => a.op ?? a.refused?.code ?? null);
    const sources = asked.some((a) => a.op && a.op.kind !== "chain_id");
    const work = async () => {
      const out = [];
      // One after the other, so that one request never holds more than one slot.
      for (const [i, a] of asked.entries()) {
        if (a.refused) out.push({ refused: a.refused, usage: FREE });
        else if (!a.op) out.push(null);
        else if (a.op.kind === "chain_id") out.push(on(chain) ? covers(who, { chain }) ? { op: a.op, shown: hex(chain), usage: FREE } : { refused: new Refusal("access_denied"), usage: FREE } : { refused: new Refusal("not_enabled"), usage: FREE });
        else out.push(await readOne(ctx, a.op, { key: batch ? memberKey(key, i) : key, call }));
      }
      return release(ctx, out);
    };
    const done = sources ? await withPool(work) : await work();
    headers["x-history-units"] = done.map((r) => (!r ? "0" : r.usage === OPEN ? "unknown" : r.usage.units)).join(",");
    const heads = [...new Set(done.filter((r) => r?.head).map((r) => JSON.stringify(r.head)))].map((h) => JSON.parse(h));
    // Members can be read at two checkpoints. Then no single one is named.
    if (heads.length === 1) Object.assign(headers, { "x-history-generation": heads[0].generation, "x-history-checkpoint": heads[0].checkpoint.number + ":" + heads[0].checkpoint.hash });
    const whole = done.find((r) => r?.whole);
    if (whole) throw whole.refused;   // the key ended: a 401 or 403 for everything, not a 200
    const body = done.flatMap((r, i) => (!r ? [] : [r.refused ? rpcError(asked[i].id ?? null, r.refused) : { jsonrpc: "2.0", id: asked[i].id, result: r.shown }]));
    return body.length ? (batch ? body : body[0]) : undefined;
  }

  /** Request → Response. Never throws, and never repeats what a source or a part said. */
  return async function fetch(request) {
    const id = "req_" + randomId(), headers = { ...HEADERS, "x-request-id": id }, url = new URL(request.url), isRpc = url.pathname.startsWith("/rpc/"), started = now();
    let clock = null, slot = null, status = 200, body, code = null;
    try {
      if (problems.length) refuse("not_enabled");
      clock = timer(limits.deadline_ms);
      const ctx = { id, rpc: isRpc, signal: clock.signal, bytes: 0 }, peer = request.headers.get("cf-connecting-ip") ?? "unknown";
      const calm = await limiter.peerOpen(peer);
      if (!calm.ok) refuse(calm.code, { retry: calm.retry_after_s });
      try {
        ctx.digest = await keyDigest(request) ?? refuse("unauthenticated");
        ctx.who = await ask(ctx.digest, ctx.signal);
      } catch (e) { if (e.code === "unauthenticated") await limiter.peerRefused(peer); throw e; }
      slot = await limiter.open({ organization: ctx.who.organization.id });
      if (!slot.ok) refuse(slot.code, { retry: slot.retry_after_s });
      await admit(ctx.who, 1);   // before anything is parsed, so that a broken request counts too
      if (request.method !== (isRpc ? "POST" : "GET")) refuse("method_not_supported");
      body = isRpc ? await rpc(ctx, request, url, headers) : await rest(ctx, request, url);
      if (body === undefined) status = 204;
    } catch (e) {
      const known = e instanceof Refusal && ERRORS[e.code] ? e : new Refusal("source_unavailable");
      code = known.code; status = ERRORS[code].http;
      const d = detailOf(known);
      if (d.retry_after_s) headers["retry-after"] = d.retry_after_s;
      body = isRpc ? rpcError(null, known) : { api_version: API_VERSION, error: d, request_id: id, usage: known.usage === undefined ? FREE : known.usage };
    } finally {
      clock?.end(); slot?.close?.();
    }
    // Codes only: no key, organization, address, hash or message of a source.
    try { observe({ request_id: id, transport: isRpc ? "rpc" : "rest", status, code, ms: now() - started }); } catch { /* an observer never breaks an answer */ }
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
  };
}
