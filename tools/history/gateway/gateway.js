// The Chain History gateway (#1881, parent #1871): one request, start to end.
//
//   form of the key → key, member, grant → limits → body → for each member:
//   switches, grant, rights for every type of data → checkpoint → hold → source or cache → check →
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
//   pools      { take("user_reads") → give back | null }, or a promise of it   #1875
//   limiter    see limits.js
//   cache      { get, put } or null
import { API_VERSION, CHAINS, COVERAGE_METHODS, ERRORS, IDEMPOTENCY, LIMITS, NOT_INCLUDED, RETRY_AFTER } from "../../../scripts/chain-history-spec.mjs";
import { historyDecision, storedDecision } from "../../../worker/lib/history/commercial-policy.js";
import { createPaidRead, digestOf, memberKey } from "../../../worker/lib/history/paid-read.js";
import { answers, askedAs, coverageList, hex, restData, rpcResult, gapsBetween, heightsOf, servedFrom } from "./answers.js";
import { covers, identityProblem, keyDigest, sameParty } from "./authority.js";
import { createCursors } from "./cursor.js";
import { limitProblems } from "./limits.js";
import { METHODS, Refusal, dataTypes, parseRest, parseRpc, refuse, resolve, rpcChain } from "./request.js";

/** Names of the chains in the rights record. */
const POLICY_CHAIN = Object.freeze({ 1: "ethereum", 10: "optimism", 8453: "base", 42161: "arbitrum", 137: "polygon" });
const POOL = "user_reads";
const FREE = Object.freeze({ charged: false, units: "0" });
const OPEN = null;   // usage when nobody could confirm whether something was charged
// What a source may say. Anything else, its own rate limit included, is "did not answer".
const FROM_SOURCE = new Set(["height_not_final", "history_unavailable", "not_canonical", "generation_replaced", "result_too_large", "inconsistent_source", "not_enabled"]);
const FROM_LEDGER = Object.freeze({
  insufficient_credits: "spend_limit_reached", over_organization_cap: "spend_limit_reached", over_project_cap: "spend_limit_reached", cap_not_set: "access_denied",
  wrong_mode: "access_denied", idempotency_conflict: "idempotency_conflict", in_progress: "request_in_progress", quote_changed: "price_changed", charge_reversed: "repeat_ended",
  repeat_not_set: "repeat_ended", repeats_used: "repeat_ended", repeat_too_late: "repeat_ended", result_changed: "answer_changed",
});
const GAP_REASONS = new Set(["not_ingested", "source_pruned", "sources_disagree", "no_right", "expired", "not_checked"]);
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
/** The same, for a step that gives something to hold. What comes after the end goes to `late`. */
async function within(signal, run, late) {
  let over = false, got = null;
  const p = Promise.resolve().then(run);
  p.then((v) => { got = { v }; if (over) late(v); }, () => {});
  try { return await until(signal, () => p); } catch (e) { over = true; if (got) late(got.v); throw e; }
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

  /** A step whose failure changes nothing for the customer, such as giving a place back. */
  const quiet = async (run) => { if (typeof run === "function") { try { await settle(run); } catch { /* the part corrects itself when its place ends */ } } };
  /** A question to the limiter. One that fails or never answers counts as full, never as free. */
  async function place(signal, run) {
    let r;
    try { r = await within(signal, run, (x) => quiet(x?.back)); } catch { refuse("at_capacity"); }
    return r?.ok === true ? r : refuse(r?.code === "rate_limited" ? r.code : "at_capacity", { retry: r?.retry_after_s });
  }

  async function ask(digest, signal) {
    let r;
    try { r = await (signal ? until(signal, () => authority.resolve(digest)) : settle(() => authority.resolve(digest))); } catch { refuse("authority_unavailable"); }
    const problem = identityProblem(r, { environment, now: now() });
    return problem ? refuse(problem) : r;
  }
  const currentPolicy = () => { try { return policy(); } catch { return null; } };
  const on = (chain, method) => switches.paid === true && switches.chains?.[chain] === true && !!chains[chain] && (method === undefined || switches.methods?.[method] === true);

  // ---- rights: one source is permitted only when every type of data in the answer is
  function candidatesOf(op) {
    const { sources } = chains[op.chain], out = [];
    for (const s of sources) {
      let artifact;
      try { artifact = typeof s.artifact === "function" ? s.artifact(op) : s.artifact; } catch { continue; }   // it cannot say what it is: the others may still answer
      out.push({ id: s.id, source: s, parts: dataTypes(op).map((data_type) => ({ source: s.source, method: op.method, data_type })), ...(artifact ? { artifact } : s.live === true ? { live: true } : {}) });
    }
    return out.length || !sources.length ? out : refuse("source_unavailable");
  }
  const purpose = (chain, grant) => ({ environment, chain: POLICY_CHAIN[chain], tenant_use: grant.tenant_use, territory: grant.territory, delivery: "response" });
  const permitted = (x, chain, grant) => (x.artifact ? storedDecision(currentPolicy(), x.artifact, purpose(chain, grant), now())
    : x.live === true ? historyDecision(currentPolicy(), { ...purpose(chain, grant), parts: x.parts, store: null }, now()) : { permitted: false }).permitted === true;
  const anyPermitted = (op, grant) => candidatesOf(op).some((x) => permitted(x, op.chain, grant));
  /** Whether the ranges of this coverage method may be shown. */
  const shows = (who, chain) => (method) => askedAs(method).map((op) => ({ ...op, chain })).some((op) => on(chain, op.method) && covers(who, op) && anyPermitted(op, who.grant));

  /** What a refusal says about money: the ledger knows whether this key was charged before. No answer is "unknown", never "no". */
  async function chargeOf(ctx, key) {
    if (!ctx.own) return FREE;
    try {
      const s = await settle(() => ledgerFor(ctx.who.organization.id).status({ key }));
      if (s.ok !== true) return s.code === "hold_unknown" ? FREE : OPEN;
      const { state, usage } = s.receipt;
      return state === "captured" ? { charged: usage.charged, units: usage.units } : state === "released" || state === "reversed" ? FREE : OPEN;
    } catch { return OPEN; }
  }

  /**
   * One paid answer, not sent yet: { value, head, usage, … } or { refused, usage }. Never throws: in a batch, the members
   * before it are charged already. A refusal without `usage` has its charge looked up by release(), for all members at once.
   */
  async function readOne(ctx, op, { key, call }) {
    const { who, digest, signal } = ctx;
    let failure = null, detail = null, from = null, denial = null, ledgerSays = null, sourceFailure = null, reading = null, replay = false, retry = null, head = null, missing = [];
    try {
      if (!METHODS.includes(op.method) || !on(op.chain, op.method)) refuse("not_enabled");
      if (!covers(who, op)) refuse("access_denied");
      const c = chains[op.chain], request = purpose(op.chain, who.grant), candidates = candidatesOf(op);
      // Before the first question to anyone, also the one for the checkpoint.
      if (!candidates.some((x) => permitted(x, op.chain, who.grant))) refuse("rights_denied");

      const bound = op.page && { query: await digestOf({ ...op, page: null }), chain: op.chain, owner: `${who.organization.id}/${who.project.id}` };
      const begun = op.page?.cursor !== undefined && op.page.cursor !== null ? await cursors.open(op.page.cursor, bound) : null;
      let current;
      try { current = await until(signal, () => c.head()); } catch (e) { refuse(e.code === "timeout" ? "timeout" : "source_unavailable"); }
      if (!current?.checkpoint) refuse("history_unavailable");
      if (begun && (begun.generation !== current.generation || BigInt(begun.checkpoint.number) > BigInt(current.checkpoint.number))) refuse("generation_replaced");
      head = { generation: current.generation, checkpoint: begun?.checkpoint ?? current.checkpoint };
      const { page } = op, reaches = (n) => /^\d{1,20}$/.test(n ?? "") && BigInt(n) >= BigInt(head.checkpoint.number);
      const at = { ...resolve(op, head.checkpoint), ...(op.kind === "logs" || op.kind === "transfers" ? { limit: page?.limit ?? LIMITS.log_results } : {}) }, after = begun?.after ?? null;
      const shown = (v) => (ctx.rpc ? rpcResult(at, v) : restData(at, v));
      // What no second source has checked is not served, from no source and no cache, and is never called absent.
      // One question for all members of a request, and a second one only when the chain has moved since.
      const fits = (x) => x?.generation === head.generation && reaches(x.checkpoint?.number);
      if (!fits(ctx.coverage)) { try { ctx.coverage = await until(signal, () => c.coverage()); } catch (e) { refuse(e.code === "timeout" ? "timeout" : "source_unavailable"); } }
      const coverage = fits(ctx.coverage) ? ctx.coverage : refuse("source_unavailable");
      const gaps = (heights, absent) => gapsBetween(coverage, servedFrom(at, absent), heights) ?? refuse("inconsistent_source");
      const asked = at.height !== undefined || at.from !== undefined ? gaps(heightsOf(at, {}, head.checkpoint.number)) : [];
      if (asked.length) refuse("history_unavailable", { missing: asked, checkpoint: head.checkpoint });
      const good = (v) => {
        if (!answers(at, v, head.checkpoint)) { failure = "inconsistent_source"; return false; }
        const heights = heightsOf(at, v, head.checkpoint.number);
        if (!heights) { failure = "inconsistent_source"; return false; }
        missing = gaps(heights, v.data === null);
        if (missing.length) { failure = "history_unavailable"; return false; }
        if (ctx.bytes + bytes(shown(v)) > limits.response_bytes) { failure = "result_too_large"; return false; }
        return true;
      };

      let ledger;
      try { ledger = ledgerFor(who.organization.id); } catch { refuse("billing_unavailable"); }
      const note = (r) => { if (!r.ok) ledgerSays = r; return r; };
      const run = createPaidRead({
        policy: currentPolicy, now, check: async (v) => good(v),
        ledger: {
          // The first step that costs something. A cached answer passes here too, so neither goes by an old permission.
          reserve: async (a) => {
            try { const r = await ask(digest, signal); if (!sameParty(r, who)) refuse("unauthenticated"); if (!covers(r, op)) refuse("access_denied"); if (!anyPermitted(op, r.grant)) refuse("rights_denied"); } catch (e) { denial = e instanceof Refusal ? e.code : "source_unavailable"; return { ok: false, code: "authority" }; }
            // A hold whose reply comes after the end is of no use to anyone.
            const r = note(await within(signal, () => ledger.reserve(a), (x) => { if (x?.ok && !x.replay) quiet(() => ledger.release({ key: a.key, attempt: x.attempt, reason: "timeout" })); }));
            replay = r.replay === true;
            return r;
          },
          capture: async (a) => note(await settle(() => ledger.capture(a))),
          release: (a) => settle(() => ledger.release(a)),
          // What was delivered and charged before this request stays as it is.
          reverse: async (a) => (replay ? { ok: false } : settle(() => ledger.reverse(a))),
        },
        cache: cache && {
          get: async (k) => { const hit = await until(signal, () => cache.get(k)); if (hit) from = { artifact: hit.artifact }; return hit; },
          // An absence holds only up to one checkpoint, so it is never kept.
          put: async (k, entry) => { if (entry.value.data !== null) await until(signal, () => cache.put(k, entry)); },
        },
      });
      const out = await run({
        key, project: who.project.id, method: op.method, tariff_version: who.grant.tariff_version, request, call,
        cache_key: await digestOf({ schema: API_VERSION, policy: currentPolicy()?.revision ?? null, environment, chain: op.chain, generation: head.generation, op: at, after }),
        candidates: candidates.map((x) => ({ id: x.id, parts: x.parts, artifact: x.artifact, live: x.live, read: async () => {
          if (failure === "result_too_large") refuse(failure);   // a cached copy was too large, and so is this one
          if (denial) refuse(denial);
          try { reading ??= await place(signal, () => limiter.reading({ organization: who.organization.id })); } catch (e) { denial = e.code; retry = e.extra?.retry ?? null; throw e; }
          from = x;
          try {
            const r = await until(signal, () => x.source.read(at, { pin: { ...head }, after, signal }));
            // A store that went back meanwhile cannot vouch for the checkpoint of this answer.
            if (r.generation !== head.generation) refuse("generation_replaced");
            if (!reaches(r.checkpoint?.number)) refuse(r.checkpoint ? "generation_replaced" : "inconsistent_source");
            if (r.value?.data === null && !(r.searched?.from === "0" && reaches(r.searched.to))) refuse("inconsistent_source");
            if (!good(r.value)) refuse(failure, { missing });
            if (at.kind === "logs" && !page && r.value.next !== null) refuse("result_too_large");
            return r.value;
          } catch (e) {
            // With several sources, a failure that can pass is reported before one that stays.
            if (!sourceFailure || !ERRORS[sourceFailure].retryable) { sourceFailure = e.code === "timeout" ? "timeout" : e.code === "generation_replaced" && !begun ? "source_unavailable" : FROM_SOURCE.has(e.code) ? e.code : "source_unavailable"; detail = e.extra ?? e.detail; }
            throw e;
          }
        } })),
      });
      if (!out.ok) {
        const ledgerCode = ledgerSays && (FROM_LEDGER[ledgerSays.code] ?? "billing_unavailable");
        const code = out.reason === "charge_unconfirmed" ? out.reason : denial ?? ledgerCode
          ?? (out.reason === "result_changed" || out.reason === "charge_reversed" ? FROM_LEDGER[out.reason] : out.reason === "ledger_unavailable" ? "billing_unavailable" : out.reason === "source_failed" || out.reason === "result_invalid" ? sourceFailure ?? failure ?? "source_unavailable" : "rights_denied");
        const usage = (out.reversal_pending && !replay) || out.reason === "charge_unconfirmed" ? OPEN : undefined;
        const said = sourceFailure === code ? detail : failure === code ? { missing } : null;
        if (ledgerSays?.retry_at) retry = Math.max(1, Math.ceil((ledgerSays.retry_at - now()) / 1000));
        return { refused: new Refusal(code, { missing: gapList(said?.missing), checkpoint: code === "height_not_final" || code === "history_unavailable" ? head.checkpoint : null, retry }), usage, key, head };
      }
      await quiet(reading?.back);
      const look = shown(out.value), used = from;
      ctx.bytes += bytes(look);
      return { op: at, value: out.value, head, usage: out.usage, page, bound, expires: begun?.expires, shown: look, finality: c.finality,
        stillAllowed: (grant) => permitted(used, op.chain, grant), undo: out.replay ? null : (reason) => settle(() => ledger.reverse({ key, reason })) };
    } catch (e) {
      // An error nobody expected says nothing about money, and its text stays here.
      return e instanceof Refusal ? { refused: e, usage: undefined, key, head } : { refused: new Refusal("source_unavailable"), usage: ctx.own ? undefined : OPEN, key };
    }
  }

  /** The last look at the key and its grant, before anything is sent. */
  async function lastCheck(ctx) { const who = await ask(ctx.digest, null); return sameParty(who, ctx.who) ? who : refuse("unauthenticated"); }
  /** Nothing is sent on a permission that has ended meanwhile. What this request charged for it is given back. */
  async function release(ctx, results) {
    let who = null, lost = null;
    // All at the same time, so that a ledger that hangs costs one settle_ms and not one for each member.
    const looked = Promise.all(results.map(async (r) => { if (r?.refused && r.usage === undefined) r.usage = await chargeOf(ctx, r.key); }));
    try { who = await lastCheck(ctx); } catch (e) { lost = e; }
    await looked;
    return Promise.all(results.map(async (r) => {
      if (!r || r.refused) return lost && r ? { refused: lost, usage: r.usage, whole: true } : r;
      let why = lost;
      if (!why && r.op && !covers(who, r.op)) why = new Refusal("access_denied");
      if (!why && r.stillAllowed && !r.stillAllowed(who.grant)) why = new Refusal("rights_denied");
      if (!why) return r;
      let usage = r.usage;   // free, or paid before this request
      if (r.undo) { usage = OPEN; try { if ((await r.undo(why.code)).ok === true) usage = FREE; } catch { /* left open: a person sees it in the ledger */ } }
      return { refused: why, usage, whole: !!lost };
    }));
  }

  const detailOf = (e) => ({ code: e.code, message: ERRORS[e.code].meaning, retryable: ERRORS[e.code].retryable, retry_after_s: RETRY_AFTER.includes(e.code) ? String(e.extra?.retry ?? 1) : null, missing: e.extra?.missing ?? [], checkpoint: e.extra?.checkpoint ?? null });
  const rpcError = (id, e) => ({ jsonrpc: "2.0", id, error: { code: ERRORS[e.code].rpc, message: ERRORS[e.code].meaning, data: detailOf(e) } });
  const meta = (ctx, chain, head, finality, usage) => ({ chain_id: chain, caip2: "eip155:" + chain, generation: head.generation, checkpoint: head.checkpoint, finality, observed_at: iso(now()), request_id: ctx.id, usage });

  async function restBody(ctx, r) {
    const head = meta(ctx, r.op.chain, r.head, r.finality, r.usage);
    if (!r.page) return { api_version: API_VERSION, data: r.shown, absence: r.value.data === null ? { proven: true, searched: { from: "0", to: r.head.checkpoint.number } } : null, meta: head };
    const expires = r.expires ?? cursors.expiry(), more = r.value.next !== null;
    return { api_version: API_VERSION, data: r.shown, page: { limit: String(r.page.limit), searched: more ? null : { from: String(r.op.from), to: String(r.op.to) },
      next_cursor: more ? await cursors.seal(r.bound, { ...r.head, after: r.value.next, expires }) : null, cursor_expires_at: more ? iso(expires) : null }, meta: head };
  }

  async function withPool(ctx, run) {
    let give;
    try { give = await within(ctx.signal, () => pools.take(POOL), quiet); } catch { refuse("at_capacity"); }
    if (typeof give !== "function") refuse("at_capacity");
    try { return await run(); } finally { await quiet(give); }
  }
  const admit = (ctx, n) => place(ctx.signal, () => limiter.members({ organization: ctx.who.organization.id, project: ctx.who.project.id }, n));
  function customerKey(ctx) {
    if (ctx.sent !== null && !ctx.own) refuse("invalid_request");
    return `${ctx.who.project.id}:${ctx.own ? "own:" + ctx.sent : "auto:" + ctx.id}`;
  }

  async function rest(ctx, url) {
    const { who } = ctx, asked = parseRest(url), key = memberKey(customerKey(ctx), 0);
    if (asked.route === "chains") {
      const still = await lastCheck(ctx);
      return { api_version: API_VERSION, data: CHAINS.filter((c) => on(c.id) && covers(still, { chain: c.id })).map((c) => ({ chain_id: c.id, caip2: "eip155:" + c.id, name: c.name, native: { symbol: c.symbol, decimals: "18" }, status: "sample_data" })), request_id: ctx.id, usage: FREE };
    }
    if (!on(asked.chain)) refuse("not_enabled");
    if (!covers(who, { chain: asked.chain })) refuse("access_denied");
    return withPool(ctx, async () => {
      if (asked.route === "coverage") {
        const c = chains[asked.chain]; let r;
        if (!COVERAGE_METHODS.some(shows(who, asked.chain))) refuse("rights_denied");
        try { r = await until(ctx.signal, () => c.coverage()); } catch (e) { refuse(e.code === "timeout" ? "timeout" : "source_unavailable"); }
        const still = await lastCheck(ctx);
        if (!covers(still, { chain: asked.chain })) refuse("access_denied");
        if (!COVERAGE_METHODS.some(shows(still, asked.chain))) refuse("rights_denied");
        const methods = r?.checkpoint ? coverageList(r.methods, r.checkpoint, shows(still, asked.chain)) : refuse("history_unavailable");
        if (!methods) refuse("inconsistent_source");
        return { api_version: API_VERSION, data: { methods, quote: { units_per_call: "1", counted_per: "call", price: null, price_reason: "no_tariff_approved" }, cursor_ttl_s: String(LIMITS.cursor_ttl_s), not_included: [...NOT_INCLUDED] }, meta: meta(ctx, asked.chain, r, c.finality, FREE) };
      }
      const [r] = await release(ctx, [await readOne(ctx, asked.op, { key, call: [asked.op] })]);
      if (r.refused) throw Object.assign(r.refused, { usage: r.usage });
      return restBody(ctx, r);
    });
  }

  async function rpc(ctx, request, url, headers) {
    const { who } = ctx, chain = rpcChain(url), key = customerKey(ctx);
    const message = await until(ctx.signal, () => readBody(request, LIMITS.body_bytes)), batch = Array.isArray(message), members = batch ? message : [message];
    if (!members.length) refuse("invalid_request");
    if (members.length > LIMITS.batch_members) refuse("batch_too_large");
    if (members.length > 1) await admit(ctx, members.length - 1);
    const asked = members.map((m) => parseRpc(m, chain)), call = asked.map((a) => a.op ?? a.refused?.code ?? null);
    if (batch) call.push("batch");   // one key covers one form of a request: a single call and a batch of one differ
    const sources = asked.some((a) => a.op && a.op.kind !== "chain_id");
    const work = async () => {
      const out = []; let paid = 0;
      // One after the other, so that one request never holds more than one slot.
      for (const a of asked) {
        if (a.refused) out.push({ refused: a.refused, usage: FREE });
        else if (!a.op) out.push(null);
        else if (a.op.kind === "chain_id") out.push(on(chain) ? covers(who, { chain }) ? { op: a.op, shown: hex(chain), usage: FREE } : { refused: new Refusal("access_denied"), usage: FREE } : { refused: new Refusal("not_enabled"), usage: FREE });
        else out.push(await readOne(ctx, a.op, { key: memberKey(key, paid++), call }));
      }
      return release(ctx, out);
    };
    const done = sources ? await withPool(ctx, work) : await work();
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
    let clock = null, slot = null, status = 200, body, code = null, ctx = null;
    try {
      if (problems.length) refuse("not_enabled");
      clock = timer(limits.deadline_ms);
      const sent = request.headers.get(IDEMPOTENCY.header);
      ctx = { id, rpc: isRpc, signal: clock.signal, bytes: 0, sent, own: sent !== null && new RegExp(IDEMPOTENCY.pattern).test(sent) };
      // Counted before the lookup. Only a key that works, or a check that is down, takes the count back.
      const guess = await place(ctx.signal, () => limiter.peer(request.headers.get("cf-connecting-ip") ?? "unknown"));
      try {
        ctx.digest = await keyDigest(request) ?? refuse("unauthenticated");
        ctx.who = await ask(ctx.digest, ctx.signal);
        await quiet(guess.back);
      } catch (e) { if (e.code === "authority_unavailable") await quiet(guess.back); throw e; }
      slot = await place(ctx.signal, () => limiter.open({ organization: ctx.who.organization.id }));
      await admit(ctx, 1);   // before anything is parsed, so that a broken request counts too
      ctx.admitted = true;
      if (request.method !== (isRpc ? "POST" : "GET")) refuse("method_not_supported");
      body = isRpc ? await rpc(ctx, request, url, headers) : await rest(ctx, url);
      if (body === undefined) status = 204;
    } catch (e) {
      const known = e instanceof Refusal && ERRORS[e.code] ? e : new Refusal("source_unavailable");
      code = known.code; status = ERRORS[code].http;
      const d = detailOf(known);
      if (d.retry_after_s) headers["retry-after"] = d.retry_after_s;
      body = isRpc ? rpcError(null, known) : { api_version: API_VERSION, error: d, request_id: id, usage: known.usage !== undefined ? known.usage : !ctx?.own ? FREE : ctx.admitted ? await chargeOf(ctx, memberKey(customerKey(ctx), 0)) : OPEN };
    } finally {
      clock?.end(); await quiet(slot?.back);
    }
    // Codes only: no key, organization, address, hash or message of a source.
    try { observe({ request_id: id, transport: isRpc ? "rpc" : "rest", status, code, ms: now() - started }); } catch { /* an observer never breaks an answer */ }
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
  };
}
