/* Ingestion idempotency contract (#197), on the canonical #332 replay
 * harness and datasets. Pure suite: the fake observation store models one
 * atomic D1 batch; replay fetches serve test/datasets/<id>/ and refuse any
 * unmatched request. No worker boot, no network.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDataset, createReplay, Queue } from "./lib/replay.mjs";
import { createFakeObservationStore } from "./lib/fake-observation-store.mjs";
import {
  BATCH_STATUS, DEAD_LETTER_REASON, OBS_STATE,
  applyBatch, attemptIdFor, reconcileReorg, latestOf, observationKey, seriesKey, contentHash,
} from "../worker/lib/ingest-contract.js";
import { safeLocator } from "../worker/lib/evidence.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

/* ---------- fixture job: #332 dataset responses → #305 envelopes ---------- */

const BASE = { licence_id: "synthetic-v1", raw_ref: null, status: "observed" };
const replays = [];
function replayOf(id) { const r = createReplay(loadDataset(id)); replays.push(r); return r; }
// A dataset request identity is safeLocator() output with no credential, so
// it is also a fetchable synthetic URL.
const urlOf = (identity) => "https://" + identity.replace(/^GET /, "");
const isoOfUnix = (s) => new Date(Number(s) * 1000).toISOString().replace(".000Z", "Z");
async function getJson(f, url) { const r = await f(url); return r.json(); }

const clean = loadDataset("clean-cohort-25");
const BLOCK = clean.manifest.expect.block; // { number, hash, timestamp }
const balanceIds = clean.entries.map((e) => e.request).filter((r) => /action=balance&/.test(r));

function balanceEnvelope(identity, body) {
  if (!body || body.status !== "1" || !/^\d+$/.test(String(body.result))) return null;
  const subject = /address=(0x[0-9a-f]{40})/.exec(identity)[1];
  return { ...BASE, evidence_type: "chain_state", sub_kind: "account_balance", source_id: "etherscan", subject_id: subject,
    dataset: "native_balance", chain_id: 1, block_number: BLOCK.number, block_hash: BLOCK.hash, finality: "latest",
    observed_at: isoOfUnix(BLOCK.timestamp), unit: "wei", value: String(body.result), locator: safeLocator("GET", urlOf(identity)) };
}
async function readBalances(ids = balanceIds) {
  const rp = replayOf("clean-cohort-25");
  const out = [];
  for (const id of ids) out.push({ envelope: balanceEnvelope(id, await getJson(rp.fetch, urlOf(id))) });
  return out;
}

/* ---------- 1. same batch delivered three times (clean-cohort-25) ---------- */
{
  const batch = await readBalances();
  const ctx = { run_id: "run-1", ingested_at: "2026-01-01T00:05:00Z" };
  const one = createFakeObservationStore();
  const r0 = await applyBatch(one, batch, { ...ctx, attempt_id: "msg-1/a1" });
  check("clean run stores 25 new observations", r0.status === BATCH_STATUS.SUCCESS && r0.counts.new === 25, r0);

  const thrice = createFakeObservationStore();
  const rs = [];
  for (const a of ["msg-1/a1", "msg-1/a2", "msg-1/a3"]) rs.push(await applyBatch(thrice, await readBalances(), { ...ctx, attempt_id: a }));
  check("[same-batch-x3] later deliveries write nothing", rs[1].counts.duplicate === 25 && rs[2].counts.duplicate === 25 && rs[1].counts.new === 0, rs.map((r) => r.counts));
  check("[same-batch-x3] final contents byte-equal to one clean run", thrice.export() === one.export());

  /* ---------- 2. attempt succeeds, acknowledgement lost, attempt repeats ---------- */
  const lost = createFakeObservationStore();
  const first = await applyBatch(lost, batch, { ...ctx, attempt_id: "msg-2/a1" });
  const again = await applyBatch(lost, batch, { ...ctx, attempt_id: "msg-2/a1" });
  check("[lost-ack] the repeated attempt returns its recorded result", again.status === BATCH_STATUS.DUPLICATE && again.replayed_attempt && again.original_status === first.status, again);
  check("[lost-ack] final contents byte-equal to one clean run", lost.export() === one.export());

  /* ---------- a reused attempt id with different facts is refused, not replayed (#413 review) ---------- */
  {
    const st = createFakeObservationStore();
    await applyBatch(st, batch, { ...ctx, attempt_id: "page-1" });
    const before = st.export();
    const restated = [{ envelope: { ...batch[0].envelope, value: "999" } }, ...batch.slice(1)];
    const poisoned = [{ malformed: { reason: DEAD_LETTER_REASON.MALFORMED } }, ...batch.slice(1)];
    const r1 = await applyBatch(st, restated, { ...ctx, ingested_at: "2026-01-01T00:06:00Z", attempt_id: "page-1" });
    const r2 = await applyBatch(st, poisoned, { ...ctx, ingested_at: "2026-01-01T00:06:00Z", attempt_id: "page-1" });
    check("[attempt reuse] a restated re-read under the same attempt id is refused, store unchanged",
      r1.status === BATCH_STATUS.REFUSED && r1.reason === "attempt_id_reused" && st.export() === before, r1);
    check("[attempt reuse] a poisoned re-read under the same attempt id is refused, no dead letter written",
      r2.status === BATCH_STATUS.REFUSED && st.dead.length === 0, r2);
    const moved = batch.map((it) => ({ envelope: { ...it.envelope, locator: it.envelope.locator + "&page=1", note: "re-read" } }));
    const r3 = await applyBatch(st, [...moved].reverse(), { ...ctx, attempt_id: "page-1" });
    check("[attempt reuse] the same facts in another order, with other locators, are still a replay",
      r3.status === BATCH_STATUS.DUPLICATE && r3.replayed_attempt, r3);
    const page = { source_id: "etherscan", partition: "eip155:1", cursor: "c0", as_of: "2026-01-01T00:00:00Z" };
    const id1 = await attemptIdFor(page, batch), id1r = await attemptIdFor(page, [...batch].reverse()), id2 = await attemptIdFor(page, restated);
    check("attemptIdFor: same page and facts, any order, same id; changed facts, new id", id1 === id1r && id1 !== id2 && id1.startsWith("etherscan|eip155:1|c0|"), [id1, id2]);
    const st2 = createFakeObservationStore();
    await applyBatch(st2, batch, { ...ctx, attempt_id: id1 });
    const rr = await applyBatch(st2, restated, { ...ctx, ingested_at: "2026-01-01T00:06:00Z", attempt_id: id2 });
    check("attemptIdFor: a restated re-read of the same page becomes revision 2", rr.status === BATCH_STATUS.SUCCESS && rr.counts.revision === 1, rr);
  }

  /* ---------- interruption mid-batch: nothing half-written, retry completes ---------- */
  const intr = createFakeObservationStore();
  intr.interruptAfter(10);
  let threw = false;
  try { await applyBatch(intr, batch, { ...ctx, attempt_id: "msg-3/a1" }); } catch { threw = true; }
  check("[interrupted] an interrupted batch leaves no rows and no attempt record", threw && intr.rows.length === 0, intr.rows.length);
  const retry = await applyBatch(intr, batch, { ...ctx, attempt_id: "msg-3/a1" });
  check("[interrupted] the retry of the same attempt id applies the batch once", retry.status === BATCH_STATUS.SUCCESS && intr.export() === one.export(), retry);

  /* ---------- delivery order within a batch does not show ---------- */
  const shuffled = createFakeObservationStore();
  await applyBatch(shuffled, [...batch].reverse(), { ...ctx, attempt_id: "msg-4/a1" });
  check("[reversed-batch] a batch applied in reverse order exports byte-equal", shuffled.export() === one.export());

  /* ---------- ambiguity: different content, same ingested_at ---------- */
  const amb = createFakeObservationStore();
  await applyBatch(amb, batch.slice(0, 1), { ...ctx, attempt_id: "x1" });
  const changed = [{ envelope: { ...batch[0].envelope, value: "1" } }];
  const ra = await applyBatch(amb, changed, { ...ctx, attempt_id: "x2" });
  check("two different contents at one ingested_at are refused as ambiguous", ra.counts.dead_letter === 1 && amb.dead[0].reason === DEAD_LETTER_REASON.AMBIGUOUS_RESTATEMENT && amb.rows.length === 1, ra);
}

/* ---------- 3. transfer pages out of order, one row repeated (out-of-order-pages) ---------- */
{
  const ds = loadDataset("out-of-order-pages");
  const ex = ds.manifest.expect;
  const pageIds = ds.entries.map((e) => e.request);
  function transferItems(identity, body) {
    const address = /address=(0x[0-9a-f]{40})/.exec(identity)[1];
    return (body.result || []).map((row) => ({ envelope: { ...BASE, evidence_type: "chain_index", sub_kind: "transfer_history", source_id: "etherscan",
      subject_id: `${address}:${row.hash}`, dataset: "transfer", block_number: Number(row.blockNumber), observed_at: ds.manifest.clock.replace(".000Z", "Z"),
      unit: "wei", value: String(row.value), locator: safeLocator("GET", urlOf(identity)) } }));
  }
  async function run(order) {
    const store = createFakeObservationStore();
    const rp = replayOf("out-of-order-pages");
    const out = [];
    for (const id of order) {
      out.push(await applyBatch(store, transferItems(id, await getJson(rp.fetch, urlOf(id))), { run_id: "run-p", ingested_at: "2026-01-01T00:05:00Z", attempt_id: id }));
    }
    return { store, out };
  }
  const fwd = await run(pageIds);
  const rev = await run([...pageIds].reverse());
  const total = (o) => o.reduce((a, r) => ({ new: a.new + r.counts.new, duplicate: a.duplicate + r.counts.duplicate }), { new: 0, duplicate: 0 });
  check("[reversed-pages] reverse delivery stores the manifest's unique rows once each",
    total(rev.out).new === ex.unique_rows && total(rev.out).duplicate === ex.rows - ex.unique_rows, { got: total(rev.out), expect: ex });
  check("[reversed-pages] final contents byte-equal to in-order delivery", rev.store.export() === fwd.store.export());
  check("[reversed-pages] the repeated transfer is stored once", rev.store.rows.filter((r) => r.envelope.subject_id.endsWith(ex.duplicate)).length === 1);
  check("[reversed-pages] the out-of-order (older block) transfer is kept", rev.store.rows.some((r) => r.envelope.subject_id.endsWith(ex.out_of_order)));
}

/* ---------- out-of-order arrival and late data (constructed) ---------- */
{
  const store = createFakeObservationStore();
  const mk = (at, v) => ({ envelope: { ...BASE, evidence_type: "market_feed", sub_kind: "spot_price", source_id: "coingecko",
    subject_id: "ethereum", dataset: "price_usd", observed_at: at, unit: "USD", value: v, locator: "GET api.coingecko.com/api/v3/simple/price" } });
  await applyBatch(store, [mk("2026-01-01T11:00:00Z", "2.00")], { run_id: "r", attempt_id: "o1", ingested_at: "2026-01-01T11:01:00Z" });
  await applyBatch(store, [mk("2026-01-01T10:00:00Z", "1.00")], { run_id: "r", attempt_id: "o2", ingested_at: "2026-01-01T11:02:00Z" });
  const series = seriesKey(mk("x", "0").envelope);
  check("[out-of-order] latest is chosen by effective time, not arrival", (await latestOf(store, series)).envelope.value === "2.00");
  const published = (await latestOf(store, series)).content_hash;
  const r = await applyBatch(store, [mk("2026-01-01T09:00:00Z", "0.50")], { run_id: "r", attempt_id: "o3", ingested_at: "2026-01-01T12:00:00Z", publishedAsOf: () => "2026-01-01T11:00:00Z" });
  check("[late] an observation older than the published cohort is stored and flagged late", r.counts.late === 1 && store.rows.some((x) => x.late && x.envelope.value === "0.50"), r.counts);
  check("[late] a late observation never changes the published value", (await latestOf(store, series, { excludeLate: true })).content_hash === published);
}

/* ---------- 4. block N replaced, tip regresses (reorganization) ---------- */
{
  const ds = loadDataset("reorganization");
  const ex = ds.manifest.expect;
  const [tipId, blockId] = ds.entries.map((e) => e.request);
  const rp = replayOf("reorganization");
  const tips = [];
  function blockItem(b) {
    return { envelope: { ...BASE, evidence_type: "chain_state", sub_kind: "block_tip", source_id: "etherscan", subject_id: "eip155:1",
      dataset: "block_tip", chain_id: 1, block_number: Number(b.number), block_hash: b.hash, finality: "latest",
      observed_at: isoOfUnix(Number(b.timestamp)), unit: "block", value: b.parentHash, locator: safeLocator("GET", urlOf(blockId)) } };
  }
  const store = createFakeObservationStore();
  // Pass 1: tip N, block N (first hash).
  tips.push(Number((await getJson(rp.fetch, urlOf(tipId))).result));
  const b1 = (await getJson(rp.fetch, urlOf(blockId))).result;
  await applyBatch(store, [blockItem(b1)], { run_id: "chain-1", attempt_id: "c1", ingested_at: "2026-01-01T00:01:00Z" });
  // Pass 2: the tip regresses by one; nothing at N is re-read yet.
  tips.push(Number((await getJson(rp.fetch, urlOf(tipId))).result));
  // Pass 3: tip back at N, block N re-read (replacement hash).
  tips.push(Number((await getJson(rp.fetch, urlOf(tipId))).result));
  const b2 = (await getJson(rp.fetch, urlOf(blockId))).result;
  const ra = await applyBatch(store, [blockItem(b2)], { run_id: "chain-3", attempt_id: "c3", ingested_at: "2026-01-01T00:03:00Z" });
  check("[reorg-replaced-block] the tip regression is observed as in the manifest", tips[1] === ex.tip_regressed_to && tips[0] === ex.reorg_at && tips[2] === ex.reorg_at, tips);
  check("[reorg-replaced-block] the replacement is a new key (new hash), applied once", ra.counts.new === 1 && b1.hash === ex.replaced && b2.hash === ex.by, { ra: ra.counts, b1: b1.hash, b2: b2.hash });
  const rec = await reconcileReorg(store, { chain_id: 1, canonical: { [ex.reorg_at]: ex.by }, from_block: ex.reorg_at - 1, to_block: ex.reorg_at, run_id: "chain-3" });
  const orphans = store.rows.filter((r) => r.state === OBS_STATE.ORPHANED);
  check("[reorg-replaced-block] the replaced block is retained and marked orphaned", rec.orphaned === 1 && orphans.length === 1 && orphans[0].envelope.block_hash === ex.replaced, { rec, orphans: orphans.length });
  check("[reorg-replaced-block] the orphan reason names the run and the canonical hash", orphans[0]?.state_reason === `reorg:chain-3:${ex.by}`, orphans[0]?.state_reason);
  const latest = await latestOf(store, seriesKey(blockItem(b2).envelope));
  check("[reorg-replaced-block] latest block comes from the canonical hash", latest.envelope.block_hash === ex.by);
  const before = store.export();
  const rb = await applyBatch(store, [blockItem((await getJson(rp.fetch, urlOf(blockId))).result)], { run_id: "chain-4", attempt_id: "c4", ingested_at: "2026-01-01T00:04:00Z" });
  const rec2 = await reconcileReorg(store, { chain_id: 1, canonical: { [ex.reorg_at]: ex.by }, from_block: ex.reorg_at - 1, to_block: ex.reorg_at, run_id: "chain-4" });
  check("[reorg-replaced-block] a second replay changes nothing", rb.counts.duplicate === 1 && rec2.orphaned === 0 && store.export() === before, { rb: rb.counts, rec2 });
  const keyOf = (b) => observationKey(blockItem(b).envelope);
  check("[reorg-replaced-block] every key (replaced and replacement) was applied exactly once",
    store.applyCount.size === 2 && store.applyCount.get(keyOf(b1)) === 1 && store.applyCount.get(keyOf(b2)) === 1 && keyOf(b1) !== keyOf(b2),
    Object.fromEntries(store.applyCount));
  const countsBefore = JSON.stringify([...store.applyCount]);
  const rc = await applyBatch(store, [blockItem((await getJson(rp.fetch, urlOf(blockId))).result)], { run_id: "chain-5", attempt_id: "c5", ingested_at: "2026-01-01T00:05:00Z" });
  await reconcileReorg(store, { chain_id: 1, canonical: { [ex.reorg_at]: ex.by }, from_block: ex.reorg_at - 1, to_block: ex.reorg_at, run_id: "chain-5" });
  check("[reorg-replaced-block] a further replay leaves every per-key apply count unchanged", rc.counts.duplicate === 1 && JSON.stringify([...store.applyCount]) === countsBefore,
    { before: countsBefore, after: Object.fromEntries(store.applyCount) });
}

/* ---------- 5. a protocol TVL is restated (restatement) ---------- */
{
  const ds = loadDataset("restatement");
  const ex = ds.manifest.expect;
  const id = ds.entries[0].request;
  const rp = replayOf("restatement");
  const item = (v) => ({ envelope: { ...BASE, evidence_type: "protocol_aggregate", sub_kind: "tvl", source_id: "defillama",
    subject_id: "synthetic-protocol", dataset: "tvl_usd", observed_at: "2026-01-01T00:00:00Z", effective_at: "2026-01-01T00:00:00Z",
    unit: "USD", value: String(v), locator: safeLocator("GET", urlOf(id)) } });
  const store = createFakeObservationStore();
  const v1 = await getJson(rp.fetch, urlOf(id));
  await applyBatch(store, [item(v1)], { run_id: "tvl-1", attempt_id: "t1", ingested_at: "2026-01-01T06:00:00Z" });
  // A published snapshot references exact revisions (key, revision, content_hash).
  const snapshotRefs = store.rows.map((r) => ({ key: r.key, revision: r.revision, content_hash: r.content_hash }));
  const resolve = () => JSON.stringify(snapshotRefs.map((ref) => { const r = store.rows.find((x) => x.key === ref.key && x.revision === ref.revision); return { ...ref, value: r.envelope.value }; }));
  const publishedBefore = resolve();
  const v2 = await getJson(rp.fetch, urlOf(id));
  const r2 = await applyBatch(store, [item(v2)], { run_id: "tvl-2", attempt_id: "t2", ingested_at: "2026-01-01T12:00:00Z" });
  const rows = store.rows;
  check("[restated-tvl] the dataset serves the first then the restated value", v1 === ex.first && v2 === ex.restated, { v1, v2 });
  check("[restated-tvl] two revisions with distinct ingestion times; the second supersedes the first",
    rows.length === 2 && r2.counts.revision === 1 && rows[0].ingested_at !== rows[1].ingested_at && rows[1].supersedes === rows[0].content_hash, rows.map((r) => [r.revision, r.ingested_at]));
  check("[restated-tvl] both values are kept (manifest keep_both), the first marked superseded",
    ex.keep_both && rows[0].state === OBS_STATE.SUPERSEDED && rows[0].envelope.value === String(ex.first) && rows[1].envelope.value === String(ex.restated));
  check("[restated-tvl] the previously published snapshot is byte-identical", resolve() === publishedBefore);
  const r3 = await applyBatch(store, [item(await getJson(rp.fetch, urlOf(id)))], { run_id: "tvl-3", attempt_id: "t3", ingested_at: "2026-01-01T18:00:00Z" });
  check("[restated-tvl] re-reading the restated value is a duplicate", r3.counts.duplicate === 1 && store.rows.length === 2, r3.counts);
}

/* ---------- 6. poison input ---------- */
{
  // Fixture-only: ten clean-cohort-25 responses, one value corrupted in memory.
  // #332 has no 1-in-10 scenario; a generator addition is proposed on #199.
  const ids = balanceIds.slice(0, 10);
  const rp = replayOf("clean-cohort-25");
  const items = [];
  for (const [i, id] of ids.entries()) {
    const body = await getJson(rp.fetch, urlOf(id));
    if (i === 4) body.result = body.result + "abc";
    const e = balanceEnvelope(id, body);
    items.push(e ? { envelope: e } : { malformed: { reason: DEAD_LETTER_REASON.MALFORMED, detail: id } });
  }
  const store = createFakeObservationStore();
  const r = await applyBatch(store, items, { run_id: "p", attempt_id: "p1", ingested_at: "2026-01-01T00:05:00Z" });
  check("[poison-1-in-10] nine observations stored", store.rows.length === 9, store.rows.length);
  check("[poison-1-in-10] one dead-letter row with its reason and request identity", store.dead.length === 1 && store.dead[0].reason === "malformed_record" && store.dead[0].detail === ids[4], store.dead);
  check("[poison-1-in-10] the job reports partial, not success", r.status === BATCH_STATUS.PARTIAL, r.status);
  const invalid = await applyBatch(createFakeObservationStore(), [{ envelope: { ...items.find((i) => i.envelope).envelope, status: "bogus" } }], { run_id: "p", attempt_id: "p2", ingested_at: "2026-01-01T00:05:00Z" });
  check("an envelope the #194 validator rejects is dead-lettered; an all-bad batch is failed", invalid.status === BATCH_STATUS.FAILED && invalid.counts.dead_letter === 1, invalid);

  // malformed-body: every read answers 200 with a truncated body.
  const mds = loadDataset("malformed-body");
  const mrp = replayOf("malformed-body");
  const mitems = [];
  for (const e of mds.entries.filter((x) => /action=balance&/.test(x.request))) {
    let body = null;
    try { body = await getJson(mrp.fetch, urlOf(e.request)); } catch { /* truncated JSON */ }
    const env = body && balanceEnvelope(e.request, body);
    mitems.push(env ? { envelope: env } : { malformed: { reason: DEAD_LETTER_REASON.MALFORMED, detail: e.request } });
  }
  const mstore = createFakeObservationStore();
  const mr = await applyBatch(mstore, mitems, { run_id: "m", attempt_id: "m1", ingested_at: "2026-01-01T00:05:00Z" });
  check("[malformed-body] a truncated body is dead-lettered, never stored as zero", mstore.rows.length === 0 && mstore.dead.length === mitems.length && mitems.length > 0, { rows: mstore.rows.length, dead: mstore.dead.length });
  check("[malformed-body] an all-malformed batch is failed (manifest: unavailable/malformed)", mr.status === BATCH_STATUS.FAILED && mds.manifest.expect.reason === "malformed", mr.status);
}

/* ---------- key and hash rules ---------- */
{
  const e = { ...BASE, evidence_type: "market_feed", sub_kind: "spot_price", source_id: "s", subject_id: "ethereum", dataset: "price_usd",
    observed_at: "2026-01-01T12:00:00Z", unit: "USD", value: "1", locator: "GET h.invalid/" };
  check("content hash ignores ingested_at", await contentHash({ ...e, ingested_at: "2026-01-01T12:00:00Z" }) === await contentHash({ ...e, ingested_at: "2026-01-02T00:00:00Z" }));
  check("content hash ignores provenance (locator, raw_ref)", await contentHash(e) === await contentHash({ ...e, locator: "GET other.invalid/p2", raw_ref: "sha256:" + "a".repeat(64) }));
  check("content hash changes with the value", await contentHash(e) !== await contentHash({ ...e, value: "2" }));
  check("content hash ignores key order", await contentHash(e) === await contentHash(Object.fromEntries(Object.entries(e).reverse())));
  check("the key uses effective_at when present", observationKey({ ...e, effective_at: "2026-01-01T00:00:00Z" }).endsWith("2026-01-01T00:00:00Z"));
  let threw = false; try { observationKey({ ...e, subject_id: undefined }); } catch { threw = true; }
  check("a key without identity throws", threw);
}

/* ---------- replay hygiene: every request matched, no response exhausted ---------- */
check("every replayed request matched its dataset", replays.every((r) => r.problems().length === 0), replays.flatMap((r) => r.problems()));
for (const r of replays) r.close();

/* ---------- facts: only the shared library writes observations ---------- */
function walk(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith(".js") ? [path.join(dir, d.name)] : []);
}
// Any write (INSERT / UPDATE / DELETE / REPLACE) into a table whose name
// contains "observations": observations, price_observations,
// chain_observations_applied, alert_observations, ...
const WRITE_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["`]?(?:\w*observations\w*|ingest_staging)["`]?(?=[\s(,;`"]|$)/i;
// A write whose target table is interpolated hides its table from WRITE_RE,
// so every such file is listed as well.
const DYNAMIC_WRITE_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["`]?\$\{/i;
check("lint pattern catches a raw observation write", WRITE_RE.test("INSERT INTO observations (key) VALUES (?)") && WRITE_RE.test("update `observations` set") && WRITE_RE.test("INSERT OR IGNORE INTO price_observations (obs_id) VALUES (?)")
  && WRITE_RE.test("DELETE FROM chain_observations WHERE chain_id = ?") && WRITE_RE.test("REPLACE INTO supply_observations VALUES (?)") && WRITE_RE.test("UPDATE tvl_observations SET status = ?")
  && !WRITE_RE.test("INSERT INTO observation_sources") && !WRITE_RE.test("SELECT * FROM price_observations"));
check("lint pattern catches an interpolated table name", DYNAMIC_WRITE_RE.test("INSERT INTO ${table} (a) VALUES (?)") && !DYNAMIC_WRITE_RE.test("INSERT INTO t (${cols})"));
// Today's legitimate writers, each with the tables it writes. The contract
// (worker/lib/ingest-contract.js) stays free of SQL; persistence for the
// #197 `observations` table lives in the D1 adapter, which nothing calls
// except applyBatch and reconcileReorg.
const ALLOWED_WRITERS = new Map([
  // observations (#197 store adapter behind applyBatch / reconcileReorg)
  [path.join("worker", "lib", "observation-store-d1.js"), WRITE_RE],
  // ingest_staging, the scheduler's default sink (#144); backfill writes through it
  [path.join("worker", "handlers", "ingest.js"), WRITE_RE],
  // chain_observations, chain_observations_applied, chain_observations_orphaned (#283 checkpoint store)
  [path.join("worker", "lib", "chain", "checkpoint-store-d1.js"), WRITE_RE],
  // alert_observations and subject_alert_observations (alert rule history),
  // through one of the two fixed table sets the constructor accepts
  [path.join("worker", "lib", "alert-store-d1.js"), DYNAMIC_WRITE_RE],
  // account erasure deletes the account's alert_observations (#255)
  [path.join("worker", "lib", "account-delete.js"), WRITE_RE],
  // shared_observations, shared_observation_jobs/_subscriptions/_projections
  // (#848 shared public read jobs and per-book projections, migration 0059)
  [path.join("worker", "lib", "shared-observation-store-d1.js"), WRITE_RE],
  // protocol_control_observations: reviewed control readings of one deployment
  // (#506, migration 0051). Not market or chain observations, so not applyBatch's.
  [path.join("worker", "lib", "deployment-evidence-d1.js"), WRITE_RE],
  // insert helper of the two evidence stores (#506, #507); it accepts only their tables
  [path.join("worker", "lib", "evidence-rows.js"), DYNAMIC_WRITE_RE],
  // price_, supply_, fx_, tvl_observations through insert(db, table, row) (#160)
  [path.join("worker", "lib", "observations.js"), DYNAMIC_WRITE_RE],
  // registry tables through an interpolated UPDATE (no observations table)
  [path.join("worker", "lib", "registry.js"), DYNAMIC_WRITE_RE],
  // Carried by #359. Interpolated names, none an observations table:
  // chains, providers, provider_endpoints (versioned UPDATE, #204)
  [path.join("worker", "lib", "provider-registry.js"), DYNAMIC_WRITE_RE],
  // owner_recovery_requests (RECOVERY_TABLE, #243)
  [path.join("worker", "lib", "owner.js"), DYNAMIC_WRITE_RE],
  // endpoint_health_daily (HEALTH_TABLE, #209)
  [path.join("worker", "lib", "chain", "health-store-d1.js"), DYNAMIC_WRITE_RE],
  // session, API key, wallet and identity tables named by a validated table
  // map (#531 revocation ledger; observations tables are refused there)
  [path.join("worker", "lib", "revocation-ledger.js"), DYNAMIC_WRITE_RE],
]);
const isWriter = (src) => WRITE_RE.test(src) || DYNAMIC_WRITE_RE.test(src);
const offenders = walk("worker").filter((f) => !ALLOWED_WRITERS.has(f) && isWriter(fs.readFileSync(path.join(root, f), "utf8")));
check("no worker file writes an observations table outside the allowlisted writers", offenders.length === 0, offenders);
check("the lint covers the staging table too", isWriter("INSERT OR IGNORE INTO ingest_staging (a) VALUES (?)"));
check("a synthetic offending source is flagged by the lint", isWriter("await db.prepare(`INSERT OR REPLACE INTO price_observations (obs_id) VALUES (?)`).run();")
  && isWriter("db.prepare('UPDATE supply_observations SET status = ? WHERE obs_id = ?')"));
const stale = [...ALLOWED_WRITERS].filter(([f, re]) => !fs.existsSync(path.join(root, f)) || !re.test(fs.readFileSync(path.join(root, f), "utf8"))).map(([f]) => f);
check("every allowlisted writer still writes (no stale allowlist entry)", stale.length === 0, stale);

/* ---------- [queue] the #199 Queue shim drives applyBatch: ack, retry, dead letter ---------- */
{
  const items = await readBalances();
  const ctx = { run_id: "run-q", ingested_at: "2026-01-01T00:05:00Z" };
  const clean = createFakeObservationStore();
  for (let i = 0; i < 25; i += 5) await applyBatch(clean, items.slice(i, i + 5), { ...ctx, attempt_id: `page-${i / 5}` });

  const q = new Queue("ingest", { maxRetries: 3 });
  for (let i = 0; i < 25; i += 5) await q.send({ page: i / 5, items: items.slice(i, i + 5) });
  await q.send({ page: "poison", items: [] });
  const store = createFakeObservationStore();
  const lostAck = new Set([1, 3]);      // these pages are applied, then the ack is lost once
  const handler = async (batch) => {
    for (const m of batch.messages) {
      if (m.body.page === "poison") { m.retry(); continue; }
      await applyBatch(store, m.body.items, { ...ctx, attempt_id: `page-${m.body.page}` });
      if (lostAck.has(m.body.page) && m.attempts === 1) m.retry(); else m.ack();
    }
  };
  const out = await q.drain(handler, { batchSize: 10 });
  check("[queue] a redelivered batch after a lost ack is applied once: contents byte-equal to a clean run",
    store.export() === clean.export() && out.retried >= 2, out);
  check("[queue] the poison message is dead-lettered after maxRetries, the rest are acked",
    q.deadLetter.length === 1 && q.deadLetter[0].body.page === "poison" && q.deadLetter[0].attempts === 4 && q.acked.length === 5, { dead: q.deadLetter.length, acked: q.acked.length });
  const q2 = new Queue("ingest-throw", { maxRetries: 2 });
  await q2.send({ page: 0, items: items.slice(0, 5) });
  const st2 = createFakeObservationStore();
  let first = true;
  await q2.drain(async (batch) => { for (const m of batch.messages) await applyBatch(st2, m.body.items, { ...ctx, attempt_id: "page-0" }); if (first) { first = false; throw new Error("consumer crashed after applying"); } });
  const one = createFakeObservationStore();
  await applyBatch(one, items.slice(0, 5), { ...ctx, attempt_id: "page-0" });
  check("[queue] a consumer that throws after applying is redelivered and still applied once", st2.export() === one.export() && q2.acked.length === 1 && q2.deadLetter.length === 0);
}

/* ---------- contract document names each rule's fixture ---------- */
const doc = fs.readFileSync(path.join(root, "docs/data-contracts/ingestion-idempotency.md"), "utf8");
for (const f of ["same-batch-x3", "lost-ack", "interrupted", "reversed-batch", "reversed-pages", "out-of-order", "late", "reorg-replaced-block", "restated-tvl", "poison-1-in-10", "malformed-body"]) {
  check(`contract names fixture ${f}`, doc.includes("`" + f + "`"), f);
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
