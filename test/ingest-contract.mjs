/* Ingestion idempotency (#197): replay, retries, lost acknowledgements,
 * out-of-order pages, reorgs, restatements, poison input, late data and
 * interrupted batches, all against the #199 synthetic datasets and an atomic
 * in-memory store. Offline.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDataset, createReplayFetch } from "./lib/replay.mjs";
import { createFakeObservationStore } from "./lib/fake-observation-store.mjs";
import {
  applyBatch, reconcileReorg, latestOf, observationKey, seriesKey, contentHash,
  BATCH_STATUS, OBS_STATE, DEAD_LETTER_REASON,
} from "../worker/lib/ingest-contract.js";
import { requestIdentity } from "../worker/lib/request-identity.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DS = (n) => path.join(root, "test/datasets/replay", n);
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const expectOf = (n) => JSON.parse(fs.readFileSync(path.join(DS(n), "expect.json"), "utf8"));

/* ---------- fixture job: dataset responses → #194 envelopes ---------- */

const BASE = { taxonomy_version: "1", licence_id: "synthetic-v1", licence_class: "synthetic", raw_ref: null };
function locatorOf(url, method = "GET", body = null) {
  const id = requestIdentity({ url, method, body });
  return { method: id.method, host: id.host, path: id.path, query: id.query, ...(id.body ? { body: id.body } : {}) };
}
function priceEnvelope(row, url) {
  if (!row || typeof row.price_usd !== "string" || !/^\d+(\.\d+)?$/.test(row.price_usd) || !row.observed_at) return null;
  return { ...BASE, evidence_type: "market_feed", sub_kind: "spot_price", source_id: `synthetic_${row.feed}`,
    subject_id: row.asset, dataset: "price_usd", observed_at: row.observed_at, unit: "USD", value: row.price_usd,
    status: "observed", locator: locatorOf(url) };
}
function supplyEnvelope(row, url) {
  return { ...BASE, evidence_type: "market_feed", sub_kind: "supply", source_id: "synthetic_feed_a",
    subject_id: row.asset, dataset: "circulating_supply", observed_at: row.observed_at, effective_at: `${row.date}T00:00:00Z`,
    unit: "token", value: row.circulating_supply, status: "observed", locator: locatorOf(url) };
}
async function getJson(f, url, init) {
  const r = await f(url, init);
  return r.json();
}

/* ---------- 1. same batch delivered three times ---------- */
{
  const ex = expectOf("clean");
  const urlA = (s) => `https://feed-a.synthetic.invalid/v1/price?asset=${s}&apikey=K`;
  async function readBatch() {
    const rf = createReplayFetch(loadDataset(DS("clean")));
    const out = [];
    for (const s of ex.subjects) { const u = urlA(s); out.push({ envelope: priceEnvelope(await getJson(rf.fetch, u), u) }); }
    return out;
  }
  const batch = await readBatch();
  const ctx = { run_id: "run-1", ingested_at: "2026-11-30T12:00:00Z" };
  const clean = createFakeObservationStore();
  const r0 = await applyBatch(clean, batch, { ...ctx, attempt_id: "msg-1/a1" });
  check("clean run stores 25 new observations", r0.status === BATCH_STATUS.SUCCESS && r0.counts.new === 25, r0);

  const thrice = createFakeObservationStore();
  const rs = [];
  for (const a of ["msg-1/a1", "msg-1/a2", "msg-1/a3"]) rs.push(await applyBatch(thrice, await readBatch(), { ...ctx, attempt_id: a }));
  check("[same-batch-x3] later deliveries write nothing", rs[1].counts.duplicate === 25 && rs[2].counts.duplicate === 25 && rs[1].counts.new === 0, rs.map((r) => r.counts));
  check("[same-batch-x3] final contents byte-equal to one clean run", thrice.export() === clean.export());

  /* ---------- 2. attempt succeeds, acknowledgement lost, attempt repeats ---------- */
  const lost = createFakeObservationStore();
  const first = await applyBatch(lost, batch, { ...ctx, attempt_id: "msg-2/a1" });
  const again = await applyBatch(lost, batch, { ...ctx, attempt_id: "msg-2/a1" });
  check("[lost-ack] the repeated attempt returns its recorded result", again.status === BATCH_STATUS.DUPLICATE && again.replayed_attempt && again.original_status === first.status, again);
  check("[lost-ack] final contents byte-equal to one clean run", lost.export() === clean.export());

  /* ---------- interruption mid-batch: nothing half-written, retry completes ---------- */
  const intr = createFakeObservationStore();
  intr.interruptAfter(10);
  let threw = false;
  try { await applyBatch(intr, batch, { ...ctx, attempt_id: "msg-3/a1" }); } catch { threw = true; }
  check("[interrupted] an interrupted batch leaves no rows and no attempt record", threw && intr.rows.length === 0, intr.rows.length);
  const retry = await applyBatch(intr, batch, { ...ctx, attempt_id: "msg-3/a1" });
  check("[interrupted] the retry of the same attempt id applies the batch once", retry.status === BATCH_STATUS.SUCCESS && intr.export() === clean.export(), retry);

  /* ---------- ambiguity: different content, same ingested_at ---------- */
  const amb = createFakeObservationStore();
  await applyBatch(amb, batch.slice(0, 1), { ...ctx, attempt_id: "x1" });
  const changed = [{ envelope: { ...batch[0].envelope, value: "1.000000" } }];
  const ra = await applyBatch(amb, changed, { ...ctx, attempt_id: "x2" });
  check("two different contents at one ingested_at are refused as ambiguous", ra.counts.dead_letter === 1 && amb.dead[0].reason === DEAD_LETTER_REASON.AMBIGUOUS_RESTATEMENT && amb.rows.length === 1, ra);
}

/* ---------- 3. five pages in reverse order with one duplicate ---------- */
{
  const ex = expectOf("paged");
  async function run(order) {
    const store = createFakeObservationStore();
    const rf = createReplayFetch(loadDataset(DS("paged")));
    const out = [];
    for (const p of order) {
      const u = `https://feed-b.synthetic.invalid/v1/prices?page=${p}`;
      const body = await getJson(rf.fetch, u);
      out.push(await applyBatch(store, body.rows.map((row) => ({ envelope: priceEnvelope(row, u) })), { run_id: "run-p", ingested_at: "2026-11-30T12:00:00Z", attempt_id: `page-${p}` }));
    }
    return { store, out };
  }
  const fwd = await run([1, 2, 3, 4, 5]);
  const rev = await run([5, 4, 3, 2, 1]);
  const total = (o) => o.reduce((a, r) => ({ new: a.new + r.counts.new, duplicate: a.duplicate + r.counts.duplicate }), { new: 0, duplicate: 0 });
  check("[reversed-pages] reverse delivery stores the same 25 observations", total(rev.out).new === 25 && total(rev.out).duplicate === 1, total(rev.out));
  check("[reversed-pages] final contents byte-equal to in-order delivery", rev.store.export() === fwd.store.export());
  check("[reversed-pages] the duplicated subject is stored once", rev.store.rows.filter((r) => r.envelope.subject_id === ex.duplicate_subjects[0]).length === 1);
}

/* ---------- out-of-order arrival and late data ---------- */
{
  const store = createFakeObservationStore();
  const mk = (at, v) => ({ envelope: { ...BASE, evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed_a",
    subject_id: "ast_0000000000000000000000000a", dataset: "price_usd", observed_at: at, unit: "USD", value: v, status: "observed",
    locator: { method: "GET", host: "feed-a.synthetic.invalid", path: "/v1/price", query: [] } } });
  await applyBatch(store, [mk("2026-11-30T11:00:00Z", "2.00")], { run_id: "r", attempt_id: "o1", ingested_at: "2026-11-30T11:01:00Z" });
  await applyBatch(store, [mk("2026-11-30T10:00:00Z", "1.00")], { run_id: "r", attempt_id: "o2", ingested_at: "2026-11-30T11:02:00Z" });
  const series = seriesKey(mk("x", "0").envelope);
  check("[out-of-order] latest is chosen by effective time, not arrival", (await latestOf(store, series)).envelope.value === "2.00");
  const published = (await latestOf(store, series)).content_hash;
  const r = await applyBatch(store, [mk("2026-11-30T09:00:00Z", "0.50")], { run_id: "r", attempt_id: "o3", ingested_at: "2026-11-30T12:00:00Z", publishedAsOf: () => "2026-11-30T11:00:00Z" });
  check("[late] an observation older than the published cohort is stored and flagged late", r.counts.late === 1 && store.rows.some((x) => x.late && x.envelope.value === "0.50"), r.counts);
  check("[late] a late observation never changes the published value", (await latestOf(store, series, { excludeLate: true })).content_hash === published);
}

/* ---------- 4. two-block reorg under the checkpoint ---------- */
{
  const ex = expectOf("reorg");
  const rf = createReplayFetch(loadDataset(DS("reorg")));
  const URL_ = "https://chain.synthetic.invalid/";
  const post = (method, params) => ({ method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  // For chain_state, observed_at is the time the state describes: the block's
  // time (synthetic: 12 s blocks), not the time of the read.
  const blockTime = (n) => new Date(Date.parse("2026-11-30T00:00:00Z") + n * 12_000).toISOString().replace(".000Z", "Z");
  async function pass(ingested_at) {
    const items = [], canon = {};
    for (let n = 100; n <= 105; n++) {
      const blk = (await getJson(rf.fetch, URL_, post("eth_getBlockByNumber", ["0x" + n.toString(16), false]))).result;
      const bal = (await getJson(rf.fetch, URL_, post("eth_getBalance", [ex.holder, "0x" + n.toString(16)]))).result;
      canon[n] = blk.hash;
      items.push({ envelope: { ...BASE, evidence_type: "chain_state", sub_kind: "native_balance", source_id: "synthetic_node",
        subject_id: ex.holder, dataset: "native_balance", chain: ex.chain, block_number: n, block_hash: blk.hash, finality: "latest",
        observed_at: blockTime(n), unit: "wei", value: String(BigInt(bal)), status: "observed",
        locator: locatorOf(URL_, "POST", post("eth_getBalance", [ex.holder, "0x" + n.toString(16)]).body) } });
    }
    return { items, canon };
  }
  const store = createFakeObservationStore();
  const p1 = await pass("2026-11-30T11:00:00Z");
  await applyBatch(store, p1.items, { run_id: "chain-1", attempt_id: "c1", ingested_at: "2026-11-30T11:00:00Z" });
  const p2 = await pass("2026-11-30T12:00:00Z");
  const rec = await reconcileReorg(store, { chain: ex.chain, canonical: p2.canon, from_block: 100, to_block: ex.checkpoint, run_id: "chain-2" });
  const r2 = await applyBatch(store, p2.items, { run_id: "chain-2", attempt_id: "c2", ingested_at: "2026-11-30T12:00:00Z" });
  const orphans = store.rows.filter((r) => r.state === OBS_STATE.ORPHANED);
  check("[reorg-2-blocks] the two reorganized rows are retained and marked orphaned",
    rec.orphaned === 2 && orphans.length === 2 && orphans.every((o) => ex.reorged_blocks.includes(o.envelope.block_number)), { rec, orphans: orphans.length });
  check("[reorg-2-blocks] replacements applied once; unchanged blocks are duplicates", r2.counts.new === 2 && r2.counts.duplicate === 4, r2.counts);
  const replacedKeys = p2.items.filter((i) => ex.reorged_blocks.includes(i.envelope.block_number)).map((i) => observationKey(i.envelope));
  check("[reorg-2-blocks] per-key apply counter is 1 for each replacement", replacedKeys.every((k) => store.applyCount.get(k) === 1), replacedKeys.map((k) => store.applyCount.get(k)));
  check("[reorg-2-blocks] row count is 6 + 2", store.rows.length === 8, store.rows.length);
  const snap = store.export();
  const rec2 = await reconcileReorg(store, { chain: ex.chain, canonical: p2.canon, from_block: 100, to_block: ex.checkpoint, run_id: "chain-3" });
  const r3 = await applyBatch(store, p2.items, { run_id: "chain-3", attempt_id: "c3", ingested_at: "2026-11-30T13:00:00Z" });
  check("[reorg-2-blocks] a second replay changes nothing", rec2.orphaned === 0 && r3.counts.new === 0 && store.export() === snap, { rec2, c: r3.counts });
  const latest = await latestOf(store, seriesKey(p2.items[5].envelope));
  check("[reorg-2-blocks] latest balance comes from the canonical block", latest.envelope.block_hash === p2.canon[105]);
}

/* ---------- 5. vendor restates yesterday's supply ---------- */
{
  const ex = expectOf("restatement");
  const rf = createReplayFetch(loadDataset(DS("restatement")));
  const yesterday = "2026-11-29";
  const url = (s) => `https://feed-a.synthetic.invalid/v1/supply?asset=${s}&date=${yesterday}&apikey=K`;
  const store = createFakeObservationStore();
  const read = async () => { const out = []; for (const s of ex.subjects) out.push({ envelope: supplyEnvelope(await getJson(rf.fetch, url(s)), url(s)) }); return out; };
  await applyBatch(store, await read(), { run_id: "sup-1", attempt_id: "s1", ingested_at: "2026-11-30T06:00:00Z" });
  // A published snapshot references exact revisions (key, revision, content_hash).
  const snapshotRefs = store.rows.map((r) => ({ key: r.key, revision: r.revision, content_hash: r.content_hash }));
  const resolve = () => JSON.stringify(snapshotRefs.map((ref) => { const r = store.rows.find((x) => x.key === ref.key && x.revision === ref.revision); return { ...ref, value: r.envelope.value }; }));
  const publishedBefore = resolve();
  const r2 = await applyBatch(store, await read(), { run_id: "sup-2", attempt_id: "s2", ingested_at: "2026-11-30T12:00:00Z" });
  const restated = ex.subjects.filter((s) => ex.expect[s].revisions === 2);
  check("[restated-supply] restated subjects have two revisions with distinct ingestion times",
    restated.every((s) => { const rs = store.rows.filter((r) => r.envelope.subject_id === s); return rs.length === 2 && rs[0].ingested_at !== rs[1].ingested_at && rs[1].supersedes === rs[0].content_hash; }) && r2.counts.revision === restated.length,
    { revisions: r2.counts.revision, restated: restated.length });
  check("[restated-supply] the superseded revision is kept, marked superseded", store.rows.filter((r) => r.state === OBS_STATE.SUPERSEDED).length === restated.length);
  check("[restated-supply] the previously published snapshot is byte-identical", resolve() === publishedBefore);
  check("[restated-supply] unchanged subjects were duplicates", r2.counts.duplicate === ex.subjects.length - restated.length, r2.counts);
}

/* ---------- 6. one malformed record in a batch of ten ---------- */
{
  const ex = expectOf("poison");
  const rf = createReplayFetch(loadDataset(DS("poison")));
  const u = "https://feed-a.synthetic.invalid/v1/batch?n=10&apikey=K";
  const body = await getJson(rf.fetch, u);
  const items = body.rows.map((row) => { const e = priceEnvelope(row, u); return e ? { envelope: e } : { malformed: { reason: DEAD_LETTER_REASON.MALFORMED, detail: row.asset } }; });
  const store = createFakeObservationStore();
  const r = await applyBatch(store, items, { run_id: "p", attempt_id: "p1", ingested_at: "2026-11-30T12:00:00Z" });
  check("[poison-1-in-10] nine observations stored", store.rows.length === 9, store.rows.length);
  check("[poison-1-in-10] one dead-letter row with its reason", store.dead.length === 1 && store.dead[0].reason === "malformed_record" && store.dead[0].detail === ex.malformed_subject, store.dead);
  check("[poison-1-in-10] the job reports partial, not success", r.status === BATCH_STATUS.PARTIAL, r.status);
  const invalid = await applyBatch(createFakeObservationStore(), [{ envelope: { ...items.find((i) => i.envelope).envelope, status: "bogus" } }], { run_id: "p", attempt_id: "p2", ingested_at: "2026-11-30T12:00:00Z" });
  check("an envelope the #194 validator rejects is dead-lettered; an all-bad batch is failed", invalid.status === BATCH_STATUS.FAILED && invalid.counts.dead_letter === 1, invalid);
}

/* ---------- key and hash rules ---------- */
{
  const e = { ...BASE, evidence_type: "market_feed", sub_kind: "spot_price", source_id: "s", subject_id: "ast_x", dataset: "price_usd",
    observed_at: "2026-11-30T12:00:00Z", unit: "USD", value: "1", status: "observed", locator: { method: "GET", host: "h.invalid", path: "/", query: [] } };
  check("content hash ignores ingested_at", await contentHash({ ...e, ingested_at: "2026-11-30T12:00:00Z" }) === await contentHash({ ...e, ingested_at: "2026-12-01T00:00:00Z" }));
  check("content hash ignores provenance (locator, raw_ref)",
  await contentHash(e) === await contentHash({ ...e, locator: { method: "GET", host: "other.invalid", path: "/p2", query: [] }, raw_ref: "sha256:" + "a".repeat(64) }));
check("content hash changes with the value", await contentHash(e) !== await contentHash({ ...e, value: "2" }));
check("content hash ignores key order", await contentHash(e) === await contentHash(Object.fromEntries(Object.entries(e).reverse())));
  check("the key uses effective_at when present", observationKey({ ...e, effective_at: "2026-11-29T00:00:00Z" }).endsWith("2026-11-29T00:00:00Z"));
  let threw = false; try { observationKey({ ...e, subject_id: undefined }); } catch { threw = true; }
  check("a key without identity throws", threw);
}

/* ---------- facts: only the shared library writes observations ---------- */
function walk(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith(".js") ? [path.join(dir, d.name)] : []);
}
const WRITE_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["`]?observations\b/i;
check("lint pattern catches a raw observation write", WRITE_RE.test("INSERT INTO observations (key) VALUES (?)") && WRITE_RE.test("update `observations` set") && !WRITE_RE.test("INSERT INTO observation_sources"));
const offenders = walk("worker").filter((f) => f !== path.join("worker", "lib", "ingest-contract.js") && WRITE_RE.test(fs.readFileSync(path.join(root, f), "utf8")));
check("no worker file writes the observations table except through worker/lib/ingest-contract.js", offenders.length === 0, offenders);

/* ---------- contract document names each rule's fixture ---------- */
const doc = fs.readFileSync(path.join(root, "docs/data-contracts/ingestion-idempotency.md"), "utf8");
for (const f of ["same-batch-x3", "lost-ack", "reversed-pages", "reorg-2-blocks", "restated-supply", "poison-1-in-10", "late", "out-of-order", "interrupted"]) {
  check(`contract names fixture ${f}`, doc.includes("`" + f + "`"), f);
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
