/* Workload isolation: lane admission over shared provider budgets (#144,
 * #145, #197). Replays the failure fixtures in
 * test/fixtures/workload-isolation/scenarios.json, then checks:
 *   - invariants under seeded random interleavings (customer demand within
 *     the reserve is never refused, whatever the background load);
 *   - duplicate delivery, out-of-order windows and interrupted jobs;
 *   - a replay of a committed dataset reaches only its replay sink, spends no
 *     provider budget, and leaves the published store byte-identical;
 *   - the module is pure and its log line carries no subject or locator.
 * Synthetic data only. No network, no clock, no secrets.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WORKLOAD_ISOLATION_VERSION, LANES, REASONS, policy, caps, reserve, commit, release, memoryStore,
  replaySinkIsolated, runReplay, logLine, LOG_FIELDS, windowOf,
  d1LedgerStore, pruneLedger, LedgerUnavailable, LEDGER_JOB, maxOpsPerRecord,
} from "../worker/lib/workload-isolation.js";
import { readCheckpoint, advanceCheckpoint } from "../worker/lib/jobs.js";
import { D1 } from "./d1.mjs";
import { loadDataset, createReplay } from "./lib/replay.mjs";
import { createFakeObservationStore } from "./lib/fake-observation-store.mjs";
import { applyBatch, BATCH_STATUS } from "../worker/lib/ingest-contract.js";
import { safeLocator } from "../worker/lib/evidence.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 1200)));
}

const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/workload-isolation/scenarios.json"), "utf8"));
const POL = policy(FX.policy);

/* ---------- 1. caps ---------- */
for (const [p, want] of Object.entries(FX.expected_caps)) {
  check(`caps(${p}) match the fixture (integer, exact)`, JSON.stringify(caps(POL, p)) === JSON.stringify(want), caps(POL, p));
}
check("reserve + background = limit for every provider", Object.keys(POL.providers).every((p) => { const c = caps(POL, p); return c.reserve + c.background === c.limit; }));

/* ---------- 2. failure fixtures ---------- */
check("every lane appears in at least one fixture", LANES.every((l) => FX.scenarios.some((s) => s.steps.some((st) => st.lane === l))));
const reasonsSeen = new Set();
for (const sc of FX.scenarios) {
  const pol = sc.policy ? policy({ ...FX.policy, ...sc.policy }) : POL;
  const store = memoryStore();
  const got = [];
  const decisions = {};
  let ok = true;
  for (const st of sc.steps) {
    let r;
    if (st.do === "reserve") {
      r = await reserve(store, pol, { op_id: st.op, lane: st.lane, provider: st.provider, cost: st.cost ?? 0, now: st.t, at: st.at ?? st.t }, { origin: st.origin, ...(st.ctx || {}) });
      reasonsSeen.add(r.reason);
      if (!decisions[st.op]) decisions[st.op] = r;
      if ("admitted" in st && r.admitted !== st.admitted) ok = false;
      if ("cost_after" in st && r.cost !== st.cost_after) ok = false;
    } else {
      const d = decisions[st.op] || { op_id: st.op, provider: "prov-a", window: 0 };
      r = await (st.do === "commit" ? commit : release)(store, pol, d, { now: st.t, used: st.used });
    }
    got.push(r.reason);
    if (r.reason !== st.expect) ok = false;
  }
  check(`[${sc.id}] every step gives its expected decision`, ok, { want: sc.steps.map((s) => s.expect), got });
}
const fixtureReasons = Object.values(REASONS).filter((r) => ![REASONS.BAD_COST, REASONS.BAD_OP, REASONS.UNKNOWN_ORIGIN, REASONS.LEDGER_UNAVAILABLE].includes(r));
check("the fixtures exercise every lane-admission reason (except input-shape errors and ledger_unavailable, tested in section 9)", fixtureReasons.every((r) => reasonsSeen.has(r)), fixtureReasons.filter((r) => !reasonsSeen.has(r)));

/* ---------- 3. input shape ---------- */
{
  const s = memoryStore();
  const a = await reserve(s, POL, { op_id: "X", lane: "ingest", provider: "prov-a", cost: 1, now: 0 }, { origin: "scheduled" });
  const b = await reserve(s, POL, { op_id: "ing:neg", lane: "ingest", provider: "prov-a", cost: -1, now: 0 }, { origin: "scheduled" });
  const c = await reserve(s, POL, { op_id: "ing:org", lane: "ingest", provider: "prov-a", cost: 1, now: 0 }, { origin: "browser" });
  check("invalid op id, negative cost and unknown origin are refused", a.reason === REASONS.BAD_OP && b.reason === REASONS.BAD_COST && c.reason === REASONS.UNKNOWN_ORIGIN, [a.reason, b.reason, c.reason]);
  let threw = 0;
  for (const bad of [{}, { providers: { p: { limit: 0 } } }, { providers: { p: { limit: 1 } }, customer_reserve_ratio: 0.4 }, { providers: { p: { limit: 1 } }, switched_off: ["nightly"] }, { providers: { p: { limit: 1 } }, window_ms: 10 }]) {
    try { policy(bad); } catch { threw++; }
  }
  check("policy() refuses missing providers, a zero limit, a float ratio, an unknown lane and a sub-second window", threw === 5, threw);
  let noClock = false;
  try { await reserve(memoryStore(), POL, { op_id: "ing:nc", lane: "ingest", provider: "prov-a", cost: 1 }, { origin: "scheduled" }); } catch { noClock = true; }
  check("reserve() without `now` throws instead of reading a clock", noClock);
}

/* ---------- 4. invariants under seeded random interleavings ---------- */
function rng(seed) { let x = seed >>> 0; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; }; }
{
  let refusedCustomerWithinReserve = 0, overLimit = 0, overBackground = 0, overBackfill = 0, runs = 0, customerOps = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const rand = rng(seed);
    const pol = policy({ providers: { p: { limit: 20 + Math.floor(rand() * 80) } }, customer_reserve_ratio: "0.4", backfill_share: "0.5" });
    const c = caps(pol, "p");
    const store = memoryStore();
    // Customer demand stays within the reserve in this window; background
    // floods arrive in random order, some committed, some released, some
    // abandoned (interrupted).
    let customerBudget = c.reserve, t = 0, n = 0;
    const open = [];
    while (t < pol.window_ms - 1 && n < 400) {
      t += 1 + Math.floor(rand() * 200); n++;
      const roll = rand();
      if (roll < 0.25 && customerBudget > 0) {
        const cost = 1 + Math.floor(rand() * Math.min(3, customerBudget));
        customerBudget -= cost; customerOps++;
        const d = await reserve(store, pol, { op_id: `cus:${seed}:${n}`, lane: "customer", provider: "p", cost, now: t }, { origin: "request" });
        if (!d.admitted) refusedCustomerWithinReserve++;
        else await commit(store, pol, d, { now: t + 1 });
      } else if (roll < 0.9) {
        const lane = rand() < 0.5 ? "ingest" : "backfill";
        const d = await reserve(store, pol, { op_id: `${lane}:${seed}:${n}`, lane, provider: "p", cost: 1 + Math.floor(rand() * 5), now: t }, { origin: "queue" });
        if (d.admitted) open.push(d);
      } else if (open.length) {
        const op = open.splice(Math.floor(rand() * open.length), 1)[0];
        await (rand() < 0.7 ? commit : release)(store, pol, op, { now: t });
      }
      const win = await store.get(`w:p:${windowOf(pol, t)}`);
      if (win) {
        const u = { ...win.spent };
        for (const h of Object.values(win.holds)) if (h.expires_at > t) u[h.lane] += h.cost;
        if (u.customer + u.ingest + u.backfill > c.limit) overLimit++;
        if (u.ingest + u.backfill > c.background) overBackground++;
        if (u.backfill > c.backfill) overBackfill++;
      }
    }
    runs++;
  }
  check(`200 seeded interleavings: no customer request within the reserve was refused (${customerOps} customer ops)`, refusedCustomerWithinReserve === 0 && customerOps > 100, { refusedCustomerWithinReserve, customerOps });
  check("200 seeded interleavings: spend + live holds never exceed the provider limit", overLimit === 0, overLimit);
  check("200 seeded interleavings: background never exceeds limit − reserve", overBackground === 0, overBackground);
  check("200 seeded interleavings: backfill never exceeds its share", overBackfill === 0, overBackfill);
  check("the interleavings ran", runs === 200);
}

/* ---------- 5. duplicate / out-of-order / interrupted, on the ledger ---------- */
{
  const store = memoryStore();
  const first = await reserve(store, POL, { op_id: "ing:redeliver", lane: "ingest", provider: "prov-b", cost: 10, now: 0 }, { origin: "queue" });
  const snap = JSON.stringify(store.dump());
  const again = [];
  for (let i = 0; i < 5; i++) again.push(await reserve(store, POL, { op_id: "ing:redeliver", lane: "ingest", provider: "prov-b", cost: 10, now: i + 1 }, { origin: "queue" }));
  check("[duplicate x5] redelivery returns the first decision and leaves the ledger byte-identical",
    first.admitted && again.every((r) => r.duplicate && r.admitted && r.first_reason === "ok") && JSON.stringify(store.dump()) === snap);
  const refusedFirst = await reserve(store, POL, { op_id: "cus:huge", lane: "customer", provider: "prov-b", cost: 1000, now: 10 }, { origin: "request" });
  const refusedAgain = await reserve(store, POL, { op_id: "cus:huge", lane: "customer", provider: "prov-b", cost: 1000, now: 11 }, { origin: "request" });
  check("[duplicate] a refused op stays refused on redelivery and is counted once", !refusedFirst.admitted && !refusedAgain.admitted && (await store.get("w:prov-b:0")).customer_refused === 1);
  const c1 = await commit(store, POL, first, { now: 20, used: 7 });
  const c2 = await commit(store, POL, again[0], { now: 21, used: 10 });
  check("[duplicate commit] the second commit is a no-op; spend is the provider calls actually used", c1.reason === "committed" && c2.reason === "already_settled" && (await store.get("w:prov-b:0")).spent.ingest === 7);
  const over = await reserve(store, POL, { op_id: "ing:over", lane: "ingest", provider: "prov-b", cost: 3, now: 60_022 }, { origin: "queue" });
  const oc = await commit(store, POL, over, { now: 60_023, used: 99 });
  check("[commit] usage above the hold is capped at the hold", over.admitted && oc.ok && (await store.get("w:prov-b:1")).spent.ingest === 3, over);
}
{
  // What a window record keeps: compact entries, only what dedupe needs.
  const store = memoryStore();
  await reserve(store, POL, { op_id: "ing:fill", lane: "ingest", provider: "prov-a", cost: 6, now: 0 }, { origin: "queue" });
  const r1 = await reserve(store, POL, { op_id: "ing:late", lane: "ingest", provider: "prov-a", cost: 1, now: 1 }, { origin: "queue" });
  const z = await reserve(store, POL, { op_id: "cus:zero", lane: "customer", provider: "prov-a", cost: 0, now: 2 }, { origin: "request" });
  const rec = await store.get("w:prov-a:0");
  check("[record] a refused background op and a zero-cost admit are not recorded", !r1.admitted && z.admitted && !rec.ops["ing:late"] && !rec.ops["cus:zero"], Object.keys(rec.ops));
  check("[record] an entry holds lane, cost, admitted, reason and settled only (no usage, caps or op id)",
    JSON.stringify(Object.keys(rec.ops["ing:fill"]).sort()) === JSON.stringify(["admitted", "cost", "lane", "reason", "settled"]), rec.ops["ing:fill"]);
  const fill = await store.get("w:prov-a:0");
  const rel = await release(store, POL, { op_id: "ing:fill", provider: "prov-a", window: 0 }, { now: 3 });
  const r2 = await reserve(store, POL, { op_id: "ing:late", lane: "ingest", provider: "prov-a", cost: 1, now: 4 }, { origin: "queue" });
  check("[record] a redelivered background op that was refused is decided afresh once capacity is back", rel.ok && r2.admitted && r2.reason === REASONS.OK && !r2.duplicate && fill.ops["ing:fill"]);
  // The cap: flood one window with customer refusals.
  const capStore = memoryStore();
  await reserve(capStore, POL, { op_id: "cus:fill", lane: "customer", provider: "prov-a", cost: 10, now: 0 }, { origin: "request" });
  for (let i = 0; i < 300; i++) await reserve(capStore, POL, { op_id: `cus:flood:${i}`, lane: "customer", provider: "prov-a", cost: 1, now: 1 }, { origin: "request" });
  const capRec = await capStore.get("w:prov-a:0");
  check(`[record] 300 refused customer calls: every one counted, at most maxOpsPerRecord(10) = ${maxOpsPerRecord(10)} entries kept`,
    capRec.customer_refused === 300 && Object.keys(capRec.ops).length === maxOpsPerRecord(10), { refused: capRec.customer_refused, ops: Object.keys(capRec.ops).length });
}
{
  // Out of order: three windows delivered in reverse produce the same ledger.
  const ops = [0, 1, 2].map((w) => ({ op_id: `ing:w${w}`, lane: "ingest", provider: "prov-a", cost: 4, at: w * 60_000 + 10 }));
  const fwd = memoryStore(), rev = memoryStore();
  for (const o of ops) await commit(fwd, POL, await reserve(fwd, POL, { ...o, now: 200_000 }, { origin: "queue" }), { now: 200_001 });
  for (const o of [...ops].reverse()) await commit(rev, POL, await reserve(rev, POL, { ...o, now: 200_000 }, { origin: "queue" }), { now: 200_001 });
  const winOnly = (s) => JSON.stringify(Object.fromEntries(Object.entries(s.dump()).filter(([k]) => k.startsWith("w:"))));
  check("[out-of-order] windows delivered in reverse leave the same per-window spend", winOnly(fwd) === winOnly(rev) && (await fwd.get("w:prov-a:2")).spent.ingest === 4);
}
{
  // Interrupted: a hold that is never settled stops counting after hold_ms; a
  // late commit still books the calls that happened.
  const store = memoryStore();
  const crash = await reserve(store, POL, { op_id: "bf:crash", lane: "backfill", provider: "prov-a", cost: 3, now: 0 }, { origin: "scheduled" });
  const blocked = await reserve(store, POL, { op_id: "bf:mid", lane: "backfill", provider: "prov-a", cost: 1, now: 119_999, at: 0 }, { origin: "scheduled" });
  const free = await reserve(store, POL, { op_id: "bf:post", lane: "backfill", provider: "prov-a", cost: 3, now: 120_000, at: 0 }, { origin: "scheduled" });
  const late = await commit(store, POL, crash, { now: 130_000 });
  check("[interrupted] the abandoned hold blocks until hold_ms, then lapses", !blocked.admitted && blocked.reason === REASONS.BACKFILL_SHARE && free.admitted);
  check("[interrupted] a late commit after the lapse still books the calls, flagged lapsed", late.lapsed === true && (await store.get("w:prov-a:0")).spent.backfill === 3);
}

/* ---------- 6. replay end to end: dataset → replay sink only ---------- */
{
  const ds = loadDataset("clean-cohort-25");
  const rp = createReplay(ds);
  const BLOCK = ds.manifest.expect.block;
  const ids = ds.entries.map((e) => e.request).filter((r) => /action=balance&/.test(r));
  const urlOf = (identity) => "https://" + identity.replace(/^GET /, "");
  const iso = (s) => new Date(Number(s) * 1000).toISOString().replace(".000Z", "Z");
  const batch = [];
  for (const id of ids) {
    const body = await (await rp.fetch(urlOf(id))).json();
    batch.push({ envelope: { licence_id: "synthetic-v1", raw_ref: null, status: "observed", evidence_type: "chain_state", sub_kind: "account_balance", source_id: "etherscan",
      subject_id: /address=(0x[0-9a-f]{40})/.exec(id)[1], dataset: "native_balance", chain_id: 1, block_number: BLOCK.number, block_hash: BLOCK.hash, finality: "latest",
      observed_at: iso(BLOCK.timestamp), unit: "wei", value: String(body.result), locator: safeLocator("GET", urlOf(id)) } });
  }
  check("the replay dataset is synthetic and served without network", ds.manifest.licence_class === "synthetic" && rp.problems().length === 0 && batch.length === 25, rp.problems());

  const ledger = memoryStore();
  // Customer traffic is in flight on the same provider while the replay runs.
  await reserve(ledger, POL, { op_id: "cus:live1", lane: "customer", provider: "prov-b", cost: 30, now: 0 }, { origin: "request" });
  const ledgerBefore = JSON.stringify(ledger.dump());
  const published = createFakeObservationStore();
  await applyBatch(published, batch.slice(0, 5), { run_id: "prod-1", attempt_id: "prod-1/a1", ingested_at: "2026-01-01T00:01:00Z" });
  const publishedBefore = published.export();
  const sink = createFakeObservationStore();
  const sinks = { "replay:clean-25": sink, observations: published };
  const ctx = { origin: "queue", env: { REPLAY_ENABLED: "true" }, transport: "dataset", sink: "replay:clean-25", permitted_use: ds.manifest.licence_class };
  const job = (s) => applyBatch(s, batch, { run_id: "replay-1", attempt_id: "replay-1/a1", ingested_at: "2026-01-01T00:05:00Z" });

  const r1 = await runReplay(ledger, POL, { op_id: "rp:clean-25:1", now: 5, ctx, sinks }, job);
  check("[replay] admitted at zero provider cost and applied to the replay sink", r1.ok && r1.decision.cost === 0 && r1.result.status === BATCH_STATUS.SUCCESS && sink.rows.length === 25, r1.decision);
  const ledgerAfterReplay = JSON.stringify(Object.fromEntries(Object.entries(ledger.dump()).filter(([k]) => k.startsWith("w:"))));
  check("[replay] the provider windows (customer spend included) are byte-identical after the replay",
    ledgerAfterReplay === JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(ledgerBefore)).filter(([k]) => k.startsWith("w:")))));
  check("[replay] the published store is byte-identical", published.export() === publishedBefore);
  const sinkAfterOne = sink.export();
  const r2 = await runReplay(ledger, POL, { op_id: "rp:clean-25:1", now: 6, ctx, sinks }, job);
  check("[replay duplicate] a redelivered replay is admitted as a duplicate and changes nothing", r2.ok && r2.decision.reason === REASONS.DUPLICATE && r2.result.status === BATCH_STATUS.DUPLICATE && sink.export() === sinkAfterOne, r2.decision);

  const sink2 = createFakeObservationStore();
  sink2.interruptAfter(12);
  const ctx2 = { ...ctx, sink: "replay:clean-25b" };
  let threw = false;
  try { await runReplay(ledger, POL, { op_id: "rp:clean-25:2", now: 7, ctx: ctx2, sinks: { "replay:clean-25b": sink2 } }, job); } catch { threw = true; }
  check("[replay interrupted] an interrupted replay leaves its sink empty", threw && sink2.rows.length === 0);
  await runReplay(ledger, POL, { op_id: "rp:clean-25:2", now: 8, ctx: ctx2, sinks: { "replay:clean-25b": sink2 } }, job);
  check("[replay interrupted] the redelivered replay completes byte-equal to the uninterrupted one", sink2.export() === sinkAfterOne);

  const shuffled = [...batch].reverse();
  const sink3 = createFakeObservationStore();
  await runReplay(ledger, POL, { op_id: "rp:clean-25:3", now: 9, ctx: { ...ctx, sink: "replay:clean-25c" }, sinks: { "replay:clean-25c": sink3 } },
    (s) => applyBatch(s, shuffled, { run_id: "replay-1", attempt_id: "replay-3/a1", ingested_at: "2026-01-01T00:05:00Z" }));
  check("[replay out-of-order] the batch in reverse order produces the same sink contents", sink3.export() === sinkAfterOne);

  const toPublished = await runReplay(ledger, POL, { op_id: "rp:pub", now: 10, ctx: { ...ctx, sink: "observations" }, sinks }, job);
  const missing = await runReplay(ledger, POL, { op_id: "rp:missing", now: 11, ctx: { ...ctx, sink: "replay:nowhere" }, sinks }, job);
  const fromRequest = await runReplay(ledger, POL, { op_id: "rp:req", now: 12, ctx: { ...ctx, origin: "request" }, sinks }, job);
  check("[replay] targeting the published store, an unknown sink or a request origin runs nothing",
    !toPublished.ok && toPublished.decision.reason === REASONS.REPLAY_SINK && !missing.ok && !fromRequest.ok && published.export() === publishedBefore,
    [toPublished.decision.reason, missing.decision.reason, fromRequest.decision.reason]);
  check("replaySinkIsolated: only replay:<name>, never a published store name",
    replaySinkIsolated("replay:a") && !replaySinkIsolated("replay:observations") && !replaySinkIsolated("observations") && !replaySinkIsolated("replay:") && !replaySinkIsolated("replay:A/../x") && !replaySinkIsolated(null));
}

/* ---------- 7. observability ---------- */
{
  const store = memoryStore();
  const d = await reserve(store, POL, { op_id: "cus:0x1234567890abcdef1234567890abcdef12345678", lane: "customer", provider: "prov-a", cost: 1, now: 0 }, { origin: "request" });
  const line = logLine(d, { job: "ingest-market" });
  const text = JSON.stringify(line);
  check("log line has exactly the documented fields", JSON.stringify(Object.keys(line)) === JSON.stringify(LOG_FIELDS) && line.v === WORKLOAD_ISOLATION_VERSION);
  check("log line carries no op id, address, locator or URL", !/0x[0-9a-f]{6,}|https?:|op_id|locator|cus:/.test(text), text);
  const doc = fs.readFileSync(path.join(root, "docs/data-contracts/workload-isolation.md"), "utf8");
  check("the contract documents every log field", LOG_FIELDS.every((f) => doc.includes("`" + f + "`")), LOG_FIELDS.filter((f) => !doc.includes("`" + f + "`")));
  check("the contract documents every reason", Object.values(REASONS).every((r) => doc.includes("`" + r + "`")), Object.values(REASONS).filter((r) => !doc.includes("`" + r + "`")));
  check("the contract names every fixture scenario", FX.scenarios.every((s) => doc.includes("`" + s.id + "`")), FX.scenarios.filter((s) => !doc.includes("`" + s.id + "`")).map((s) => s.id));
}

/* ---------- 8. purity and scope ---------- */
{
  const src = fs.readFileSync(path.join(root, "worker/lib/workload-isolation.js"), "utf8").replace(/\/\/.*$/gm, "");
  const bindings = [...new Set([...src.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]))];
  check("the module makes no fetch and reads no clock", !/\bfetch\s*\(|Date\.now|new Date\(/.test(src));
  check("the only binding it names is HEALTH_DB (the existing D1), besides the env flags it reads", bindings.every((b) => ["HEALTH_DB", "ENVIRONMENT", "INGEST_ALLOW_NON_PRODUCTION", "REPLAY_ENABLED"].includes(b)), bindings);
  const index = fs.readFileSync(path.join(root, "worker/index.js"), "utf8");
  check("unrouted: worker/index.js does not import it yet (S03 owns routing)", !index.includes("workload-isolation"));
  const wr = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
  check("no REPLAY_ENABLED var is committed in wrangler.jsonc (replay stays off)", !/REPLAY_ENABLED/.test(wr));
}


/* ---------- 9. shared D1 ledger over job_checkpoints (0016) ---------- */
{
  const migDir = path.join(root, "migrations");
  const env = { HEALTH_DB: new D1(migDir) };
  const store = d1LedgerStore(env, { readCheckpoint, advanceCheckpoint, clock: () => 1_000 });
  const mem = memoryStore();
  // The same fixture scenario on both stores gives the same decisions.
  const sc = FX.scenarios.find((x) => x.id === "duplicate-delivery-charged-once");
  const run = async (st0) => {
    const out = [], dec = {};
    for (const st of sc.steps) {
      let r;
      if (st.do === "reserve") { r = await reserve(st0, POL, { op_id: st.op, lane: st.lane, provider: st.provider, cost: st.cost, now: st.t }, { origin: st.origin }); dec[st.op] ??= r; }
      else r = await commit(st0, POL, dec[st.op], { now: st.t });
      out.push(r.reason);
    }
    return out;
  };
  const a = await run(store), b = await run(mem);
  check("[d1] the duplicate-delivery fixture gives the same decisions on D1 as in memory", JSON.stringify(a) === JSON.stringify(b) && a.join() === sc.steps.map((x) => x.expect).join(), { a, b });
  const row = await env.HEALTH_DB.prepare("SELECT job, partition_key, version, cursor FROM job_checkpoints WHERE job = ?").bind(LEDGER_JOB).first();
  check("[d1] the window record lives in job_checkpoints under job lane-ledger, versioned, as JSON",
    row && row.partition_key === "w:prov-a:0" && row.version >= 3 && JSON.parse(row.cursor).spent.ingest === 5 && JSON.parse(row.cursor).holds["ing:next"]?.cost === 1, row);

  // Two isolates read the same version, then both write: exactly one CAS
  // wins, the other re-reads and re-decides against the new record.
  const env2 = { HEALTH_DB: new D1(migDir) };
  let gate, waiting = 0;
  const barrier = new Promise((r) => { gate = r; });
  const slowRead = async (...args) => { const cp = await readCheckpoint(...args); if (waiting < 2) { waiting++; if (waiting === 2) gate(); await barrier; } return cp; };
  let casConflicts = 0;
  const countingAdvance = async (...args) => { const r = await advanceCheckpoint(...args); if (r.available && !r.ok) casConflicts++; return r; };
  const s1 = d1LedgerStore(env2, { readCheckpoint: slowRead, advanceCheckpoint: countingAdvance });
  const s2 = d1LedgerStore(env2, { readCheckpoint: slowRead, advanceCheckpoint: countingAdvance });
  const [x, y] = await Promise.all([
    reserve(s1, POL, { op_id: "ing:iso-1", lane: "ingest", provider: "prov-a", cost: 4, now: 0 }, { origin: "queue" }),
    reserve(s2, POL, { op_id: "ing:iso-2", lane: "ingest", provider: "prov-a", cost: 4, now: 0 }, { origin: "queue" }),
  ]);
  check("[d1 race] two isolates racing for the whole background budget: one CAS conflict, exactly one admitted",
    casConflicts === 1 && [x, y].filter((d) => d.admitted).length === 1 && [x, y].some((d) => d.reason === REASONS.RESERVE_PROTECTED), { casConflicts, x: x.reason, y: y.reason });
  const rec = JSON.parse((await readCheckpoint(env2, LEDGER_JOB, "w:prov-a:0")).cursor);
  const won = x.admitted ? "ing:iso-1" : "ing:iso-2", lost = x.admitted ? "ing:iso-2" : "ing:iso-1";
  check("[d1 race] the record holds one hold of 4; only the admitted op is recorded (a refused background op changed nothing)",
    Object.keys(rec.holds).length === 1 && rec.holds[won]?.cost === 4 && rec.ops[won]?.admitted === true && !rec.ops[lost], rec);

  // Contention that never clears, and an unavailable database.
  const alwaysConflict = async () => ({ available: true, ok: false, state: "conflict" });
  const busy = d1LedgerStore(env2, { readCheckpoint, advanceCheckpoint: alwaysConflict, maxAttempts: 3 });
  const down = d1LedgerStore(env2, { readCheckpoint: async () => ({ available: false }), advanceCheckpoint });
  const bg = await reserve(busy, POL, { op_id: "ing:busy", lane: "ingest", provider: "prov-a", cost: 1, now: 0 }, { origin: "queue" });
  const cu = await reserve(down, POL, { op_id: "cus:down", lane: "customer", provider: "prov-a", cost: 1, now: 0 }, { origin: "request" });
  const rp = await reserve(down, POL, { op_id: "rp:down", lane: "replay", now: 0 }, { origin: "queue", env: { REPLAY_ENABLED: "true" }, transport: "dataset", sink: "replay:x", permitted_use: "synthetic" });
  const st = await commit(down, POL, x.admitted ? x : y, { now: 1 });
  check("[d1 unavailable] background is refused (fail closed) after bounded CAS retries", !bg.admitted && bg.reason === REASONS.LEDGER_UNAVAILABLE);
  check("[d1 unavailable] a customer call is admitted, flagged degraded (fail open)", cu.admitted && cu.degraded && cu.reason === REASONS.LEDGER_UNAVAILABLE);
  check("[d1 unavailable] replay is refused; a settle reports ledger_unavailable and leaves the hold to lapse", !rp.admitted && rp.reason === REASONS.LEDGER_UNAVAILABLE && !st.ok && st.reason === REASONS.LEDGER_UNAVAILABLE);
  let threw = false;
  try { await busy.update("w:x:0", () => ({ doc: { a: 1 }, result: 1 })); } catch (e) { threw = e instanceof LedgerUnavailable && e.reason === "contention"; }
  check("[d1] contention surfaces as LedgerUnavailable('contention'), not as a silent admit", threw);
  await env2.HEALTH_DB.prepare("INSERT INTO job_checkpoints (job, partition_key, cursor, version, updated_at) VALUES (?, ?, ?, 1, 0)").bind(LEDGER_JOB, "w:prov-b:9", "{not json").run();
  const corrupt = await reserve(d1LedgerStore(env2, { readCheckpoint, advanceCheckpoint }), POL, { op_id: "ing:corrupt", lane: "ingest", provider: "prov-b", cost: 1, now: 9 * 60_000 }, { origin: "queue" });
  check("[d1] a corrupt record is refused as ledger_unavailable, never overwritten", corrupt.reason === REASONS.LEDGER_UNAVAILABLE && (await readCheckpoint(env2, LEDGER_JOB, "w:prov-b:9")).cursor === "{not json");

  // Retention: only lane-ledger rows older than the cutoff go.
  await env2.HEALTH_DB.prepare("INSERT INTO job_checkpoints (job, partition_key, cursor, version, updated_at) VALUES ('backfill', 'plan:keep', '{}', 1, 0)").run();
  const before = (await env2.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM job_checkpoints WHERE job = ?").bind(LEDGER_JOB).first()).n;
  const deleted = await pruneLedger(env2, { before: 1 });
  const left = (await env2.HEALTH_DB.prepare("SELECT job, COUNT(*) AS n FROM job_checkpoints GROUP BY job ORDER BY job").all()).results;
  check("[d1 prune] old lane-ledger rows are deleted; other jobs' checkpoints are untouched",
    deleted >= 1 && deleted < before + 1 && left.some((r) => r.job === "backfill" && r.n === 1), { deleted, before, left });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
