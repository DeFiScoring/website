/* Integration check: #144 ingestion scheduler → #197 idempotency contract
 * (Session 12, #368: worker/lib/ingest-contract.js and its fake store).
 *
 * The scheduler (claude/s07-ingest) drives two sources through a `contract`
 * sink that turns each page into #194 envelopes and calls applyBatch():
 *   - prices: the fixture adapter, two pages, three subjects;
 *   - heads: a test-local chain adapter serving chain_state rows with block
 *     hashes, so a reorg can be replayed.
 * Checks:
 *   - a healthy cycle applies every observation once;
 *   - re-running the same source cycle writes nothing (replayed attempts);
 *   - a lost acknowledgement (applied, then the sink throws) leaves the
 *     checkpoint put, and the re-read is a replayed attempt that writes nothing;
 *   - provider death after page 1 → page 1 kept once, cycle not complete,
 *     resume applies page 2 exactly once, page 1 is not re-read;
 *   - a restatement at the same as_of is kept as revision 2: the attempt id
 *     includes a digest of the page's observations, because page identity
 *     alone would swallow it (shown explicitly);
 *   - reorg: the replaced block's row is orphaned (kept), the replacement is
 *     applied exactly once, latestOf follows the canonical chain, and a replay
 *     after the reorg writes nothing;
 *   - a poison row is dead-lettered, the batch is partial, the checkpoint moves
 *     on, and replaying the page does not duplicate the dead letter.
 * The sink lives in this test until the owners agree where it belongs.
 * Nothing is wired into worker/index.js. Synthetic data; fail-closed fetch.
 */
import { D1, KV } from "./d1.mjs";
import { runScheduledIngest, ingestStatus, SINKS } from "../worker/handlers/ingest.js";
import { FIXTURE_BASE, ADAPTERS } from "../worker/lib/ingest-adapters.js";
import { applyBatch, reconcileReorg, latestOf, canonical, BATCH_STATUS, OBS_STATE } from "../worker/lib/ingest-contract.js";
import { createFakeObservationStore } from "./lib/fake-observation-store.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const quiet = process.env.VERBOSE ? (fn) => fn() : async (fn) => {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, warn, error }); }
};

const MIN = 60_000;
const T0 = Date.parse("2026-12-01T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const h64 = (n) => "0x" + n.toString(16).padStart(64, "0");
const CHAIN = 999999; // synthetic chain id

/* ---------- synthetic upstreams ---------- */
let mode = "ok";              // ok | dead | dies-after-page-1
let asOf = T0;
let prices = { "asset:alpha": "1.01", "asset:beta": "2.02", "asset:gamma": "3.03" };
let fetches = [];
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input.url;
  if (!url.startsWith(FIXTURE_BASE)) throw new Error("fail-closed: " + new URL(url).host);
  const page = new URL(url).searchParams.get("page");
  fetches.push(page);
  if (mode === "dead" || (mode === "dies-after-page-1" && page === "2")) {
    const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e;
  }
  const o = (s) => ({ subject_id: s, quantity: "spot_price_usd", value: prices[s], unit: "USD", observed_at: asOf });
  return page === "1"
    ? Response.json({ observations: [o("asset:alpha"), o("asset:beta")], next_page: 2, as_of: asOf })
    : Response.json({ observations: [o("asset:gamma")], next_page: null, as_of: asOf });
};

// Chain heads: one page of chain_state rows. `chain` maps block → hash.
let chain = { 100: h64(0xa100), 101: h64(0xa101) };
let poison = false;
let fetchTimeStamps = false; // the hazard case: observed_at = fetch time
const blockTime = (b, now) => (fetchTimeStamps ? now : T0 + b * 12_000);
const chainAdapter = {
  id: "chain",
  costPerPage: 1,
  // observed_at is the block's own time, not the fetch time: #197 hashes
  // observed_at into the content, so a fetch-time stamp would turn every
  // re-read of an unchanged block into a new revision (shown below).
  async fetchObservations(_source, _partition, _cursor, { now }) {
    const rows = Object.entries(chain).map(([b, hash]) => ({
      subject_id: "chain:999999", quantity: "block_tip", value: String(b), unit: "block",
      status: "observed", observed_at: blockTime(Number(b), now), block_number: Number(b), block_hash: hash, locator: "GET chain-fixture.invalid/v1/heads",
    }));
    if (poison) rows.push({ ...rows[0], block_number: 102, block_hash: "not-a-hash" });
    return { observations: rows, nextCursor: null, asOf: Math.max(...rows.map((o) => o.observed_at)), status: "ok", subrequests: 1 };
  },
};

/* ---------- the bridge: a #144 sink over the #197 contract ---------- */
const store = createFakeObservationStore();
let loseAckOnce = false;
const outcomes = [];
async function digest(v) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(v)));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function envelopeOf(source, o) {
  const base = {
    source_id: source, subject_id: o.subject_id, dataset: o.quantity, observed_at: iso(o.observed_at),
    unit: o.unit, value: o.value, status: o.status, locator: o.locator, licence_id: "synthetic-v1", raw_ref: null,
  };
  return o.block_hash !== undefined
    ? { ...base, evidence_type: "chain_state", sub_kind: "block_tip", chain_id: CHAIN, block_number: o.block_number, block_hash: o.block_hash, finality: "latest" }
    : { ...base, evidence_type: "market_feed", sub_kind: "spot_price" };
}
// Attempt identity: the page identity plus a digest of what the page said.
// A re-read of an unchanged page is the same attempt; a restated page is not.
const attemptOf = async (source, partition, page, observations) =>
  `${source}|${partition}|${page.cursor ?? "1"}|${page.as_of}|${await digest(observations)}`;

function contractSink(attemptIdOf = attemptOf) {
  return {
    id: "contract",
    async write(_env, { source, partition, observations, runId, now, page }) {
      const items = observations.map((o) => ({ envelope: envelopeOf(source, o) }));
      const res = await applyBatch(store, items, {
        // The scheduler passes runId null when no job_runs row is open; the
        // contract requires one, so the bridge derives it from the tick time.
        run_id: runId ?? `ingest-tick-${now}`, attempt_id: await attemptIdOf(source, partition, page, observations), ingested_at: iso(now),
      });
      const heads = observations.filter((o) => o.block_hash !== undefined && /^0x[0-9a-f]{64}$/.test(o.block_hash));
      if (heads.length) {
        const canon = Object.fromEntries(heads.map((o) => [o.block_number, o.block_hash]));
        const nums = heads.map((o) => o.block_number);
        res.reorg = await reconcileReorg(store, { chain_id: CHAIN, canonical: canon, from_block: Math.min(...nums), to_block: Math.max(...nums), run_id: runId ?? `ingest-tick-${now}` });
      }
      outcomes.push({ partition, page, status: res.status, replayed: res.replayed_attempt, counts: res.counts, reorg: res.reorg });
      if (loseAckOnce) { loseAckOnce = false; throw new Error("acknowledgement lost after commit"); }
      return { written: res.replayed_attempt ? 0 : res.counts.new + res.counts.revision };
    },
  };
}

const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), INGEST_ENABLED: "1" };
const PRICES = [{ source_id: "fx", adapter: "fixture", partitions: ["prices"], sink: "contract" }];
const HEADS = [{ source_id: "node", adapter: "chain", partitions: ["heads"], sink: "contract" }];
const adapters = { ...ADAPTERS, chain: chainAdapter };
const tick = (sources, now, sink = contractSink()) =>
  quiet(() => runScheduledIngest(env, null, { sources, now, adapters, sinks: { ...SINKS, contract: sink } }));
const statusOf = async (sources) => (await ingestStatus(env, sources, adapters))[0];
const current = () => store.rows.filter((r) => r.state === OBS_STATE.CURRENT);
const maxApplies = () => Math.max(0, ...store.applyCount.values());
const stagingRows = async () => (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM ingest_staging").first()).n;

/* 1. healthy cycle */
let now = T0;
let r = await tick(PRICES, now);
let st = await statusOf(PRICES);
check("healthy cycle: three observations applied once each, cycle fresh, nothing in the staging table",
  r.outcome === "ok" && st.state === "fresh" && store.rows.length === 3 && maxApplies() === 1 && await stagingRows() === 0
    && outcomes.every((o) => o.status === BATCH_STATUS.SUCCESS && !o.replayed), { r, st, outcomes });

/* 2. the same source cycle again */
let before = store.export();
outcomes.length = 0;
now += 30 * MIN;
r = await tick(PRICES, now);
check("re-running an unchanged cycle writes nothing: both pages are replayed attempts and the store export is byte-identical",
  r.written === 0 && outcomes.length === 2 && outcomes.every((o) => o.replayed && o.status === BATCH_STATUS.DUPLICATE) && store.export() === before, { r, outcomes });

/* 3. lost acknowledgement on page 2 of a new as_of */
asOf = T0 + 60 * MIN;
prices["asset:gamma"] = "3.10";
outcomes.length = 0;
fetches = [];
now += 30 * MIN;
loseAckOnce = false;
// Page 1 succeeds; page 2 is applied, then its acknowledgement is lost.
const sinkLoseOnPage2 = contractSink();
const origWrite = sinkLoseOnPage2.write;
sinkLoseOnPage2.write = async (e, args) => { if (args.page.cursor) loseAckOnce = true; return origWrite(e, args); };
r = await tick(PRICES, now, sinkLoseOnPage2);
st = await statusOf(PRICES);
const rowsAfterLoss = store.rows.length;
check("lost acknowledgement: the page is committed, but the partition reports sink_failed and the checkpoint stays on page 2",
  r.partitions[0].reason === "sink_failed" && st.cursor != null && rowsAfterLoss === 6, { r, st, rowsAfterLoss });
outcomes.length = 0;
fetches = [];
now += MIN;
r = await tick(PRICES, now);
st = await statusOf(PRICES);
check("…the re-read of page 2 is a replayed attempt: nothing is written twice, page 1 is not re-read, and the cycle completes",
  st.state === "fresh" && st.cursor === null && fetches.join(",") === "2" && outcomes.length === 1 && outcomes[0].replayed
    && store.rows.length === 6 && maxApplies() === 1, { st, fetches, outcomes, n: store.rows.length });

/* 4. provider death after page 1, then recovery */
asOf = T0 + 120 * MIN;
prices = { "asset:alpha": "1.20", "asset:beta": "2.20", "asset:gamma": "3.20" };
mode = "dies-after-page-1";
outcomes.length = 0;
fetches = [];
for (let i = 0; i < 6; i++) { now += 6 * 60 * MIN; await tick(PRICES, now); }
st = await statusOf(PRICES);
const page1Applies = outcomes.filter((o) => !o.page.cursor);
check("provider death after page 1: page 1 is applied once, the cycle stays incomplete with its cursor, and the partition is exhausted",
  page1Applies.length === 1 && !page1Applies[0].replayed && st.cursor != null && st.state === "exhausted" && store.rows.length === 8,
  { st, outcomes, n: store.rows.length });
mode = "ok";
fetches = [];
outcomes.length = 0;
now += 25 * 60 * MIN; // past the exhausted cooldown
r = await tick(PRICES, now);
st = await statusOf(PRICES);
check("…recovery resumes at page 2 only and applies it exactly once",
  st.state === "fresh" && fetches.join(",") === "2" && outcomes.length === 1 && !outcomes[0].replayed && store.rows.length === 9 && maxApplies() === 1,
  { st, fetches, outcomes, n: store.rows.length });
const latestGamma = await latestOf(store, "fx|asset:gamma|market_feed|spot_price|spot_price_usd");
check("…and latestOf follows the newest as_of", latestGamma?.envelope.value === "3.20", latestGamma);

/* 5. restatement at the same as_of */
prices["asset:beta"] = "2.25"; // the source corrects beta without moving as_of
outcomes.length = 0;
now += 30 * MIN;
// First with page identity alone as the attempt id: the correction is swallowed.
const shadow = createFakeObservationStore();
{
  const pageOnly = async (source, partition, page) => `${source}|${partition}|${page.cursor ?? "1"}|${page.as_of}`;
  // Replay the ledger state into a shadow store by applying the previous page-1 attempt under the page-only id.
  await applyBatch(shadow, [{ envelope: envelopeOf("fx", { subject_id: "asset:beta", quantity: "spot_price_usd", value: "2.20", unit: "USD", status: "observed", observed_at: asOf, locator: "x" }) }],
    { run_id: "r0", attempt_id: await pageOnly("fx", "prices", { cursor: null, as_of: asOf }), ingested_at: iso(now - MIN) });
  const again = await applyBatch(shadow, [{ envelope: envelopeOf("fx", { subject_id: "asset:beta", quantity: "spot_price_usd", value: "2.25", unit: "USD", status: "observed", observed_at: asOf, locator: "x" }) }],
    { run_id: "r1", attempt_id: await pageOnly("fx", "prices", { cursor: null, as_of: asOf }), ingested_at: iso(now) });
  check("why the attempt id carries a digest: with page identity alone, a same-as_of restatement is swallowed as a replayed attempt",
    again.replayed_attempt === true && shadow.rows.length === 1, { again, rows: shadow.rows.length });
}
r = await tick(PRICES, now);
const betaRevs = store.rows.filter((x) => x.envelope.subject_id === "asset:beta" && x.envelope.observed_at === iso(asOf));
check("with the digest, the restatement is applied as revision 2, the old row is kept as superseded, and gamma (unchanged page 2) is a replayed attempt",
  betaRevs.length === 2 && betaRevs.some((x) => x.revision === 2 && x.state === OBS_STATE.CURRENT && x.envelope.value === "2.25")
    && betaRevs.some((x) => x.revision === 1 && x.state === OBS_STATE.SUPERSEDED)
    && outcomes.find((o) => o.page.cursor)?.replayed === true, { betaRevs: betaRevs.map((x) => [x.revision, x.state, x.envelope.value]), outcomes });

/* 6. reorg on the heads partition */
outcomes.length = 0;
now += 30 * MIN;
r = await tick(HEADS, now);
const tipSeries = "node|chain:999999|chain_state|block_tip|block_tip";
let tip = await latestOf(store, tipSeries);
check("chain heads: blocks 100 and 101 applied once, latest tip is 101 on its first hash",
  r.outcome === "ok" && tip?.envelope.block_number === 101 && tip.envelope.block_hash === h64(0xa101), { r, tip });
chain = { 100: h64(0xa100), 101: h64(0xb101) }; // 101 replaced
outcomes.length = 0;
now += 30 * MIN;
r = await tick(HEADS, now);
const b101 = store.rows.filter((x) => x.envelope.block_number === 101);
tip = await latestOf(store, tipSeries);
check("reorg: the replaced block's row is orphaned and kept, the replacement is applied once, latestOf follows the canonical hash",
  b101.length === 2 && b101.some((x) => x.envelope.block_hash === h64(0xa101) && x.state === OBS_STATE.ORPHANED)
    && tip?.envelope.block_hash === h64(0xb101) && outcomes[0]?.reorg?.orphaned === 1
    && store.applyCount.get(b101.find((x) => x.envelope.block_hash === h64(0xb101))?.key) === 1,
  { b101: b101.map((x) => [x.envelope.block_hash.slice(-4), x.state]), tip: tip?.envelope.block_hash, outcomes });
before = store.export();
outcomes.length = 0;
now += 30 * MIN;
r = await tick(HEADS, now);
check("…replaying the post-reorg heads writes nothing and orphans nothing again",
  store.export() === before && outcomes[0]?.reorg?.orphaned === 0 && r.written === 0, { outcomes, r });

/* 6b. the hazard: a chain adapter that stamps fetch time */
{
  fetchTimeStamps = true;
  const n0 = store.rows.length;
  await tick(HEADS, now + 30 * MIN);
  await tick(HEADS, now + 60 * MIN);
  const churn = store.rows.length - n0;
  fetchTimeStamps = false;
  check("hazard pinned: if a chain adapter stamps observed_at with fetch time, every re-read of an unchanged block is a new revision",
    churn === 4 && store.rows.filter((x) => x.envelope.block_number === 100).length === 3, { churn });
  now += 90 * MIN;
  // Re-read with block times so the current rows match the canonical content again.
  await tick(HEADS, now);
}

/* 7. poison row */
poison = true;
outcomes.length = 0;
now += 30 * MIN;
r = await tick(HEADS, now);
st = await statusOf(HEADS);
const deadAfter = store.dead.length;
check("poison row: it is dead-lettered with its reason, the batch is partial, and the checkpoint completes the cycle",
  deadAfter === 1 && store.dead[0].reason === "invalid_envelope" && outcomes[0]?.status === BATCH_STATUS.PARTIAL && st.state === "fresh",
  { dead: store.dead, outcomes, st });
outcomes.length = 0;
r = await tick(HEADS, now + 30 * MIN);
check("…replaying the poisoned page does not duplicate the dead letter", store.dead.length === 1, store.dead.length);

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} ingest-contract integration checks passed`);
process.exit(failed.length ? 1 : 0);
