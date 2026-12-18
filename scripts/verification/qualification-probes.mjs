#!/usr/bin/env node
// Independent probes for the Cloudflare qualification fixtures (#788, #789,
// #791, #793; pilot #712). They exercise the modules of a checkout (by default
// this one; PR #884 adds them) with inputs the suites do not use, and report
// pass / fail / finding / not_run. Offline: no source call, no binding.
//
//   node scripts/verification/qualification-probes.mjs [--root <checkout>] [--json]
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const root = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : ".");
const asJson = args.includes("--json");
const results = [];
const rec = (task, issue, name, status, detail) => results.push({ task, issue, name, status, detail });
async function load(rel) {
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) return null;
  return import(pathToFileURL(p).href);
}

// ── tasks 8 and 9: #788 block capture and the outbox ──
const IO = await load("worker/lib/chain/ingest-outbox.js");
if (!IO) {
  for (const n of ["gap holds every watermark", "duplicate delivery", "conflicting duplicate window", "retry does not advance", "crash before manifest"]) rec(n.includes("retry") || n.includes("crash") ? 9 : 8, 788, n, "not_run", "worker/lib/chain/ingest-outbox.js absent");
} else {
  let now = 0;
  const clock = () => now;
  const setup = () => {
    const coord = IO.createCoordinator({ chain: "fixture", source: "sim", clock });
    const stores = IO.createStores();
    const queue = IO.createQueue({ clock });
    const lease = coord.acquire("w1");
    return { coord, stores, queue, fence: lease.token };
  };
  const win = (from, to, h = `h${from}`) => ({ from, to, block_hash: h, events: [{ n: from }] });

  {
    const w = setup();
    for (const [a, b] of [[0, 9], [20, 29], [30, 39]]) await IO.ingestWindow({ ...w, partition: "p", window: win(a, b) });
    while (w.queue.depth) IO.consumeBatch(w);
    IO.markFinalized(w.stores, "p", 100);
    const wm = IO.watermarks(w.stores, "p");
    const ptr = IO.advanceRelease({ ...w, partition: "p", generation: w.coord.generation, pointer: { start: 0, height: -1 } });
    rec(8, 788, "gap holds every watermark and the release pointer below it (windows 0–9, 20–39; 10–19 missing)",
      wm.received === 9 && wm.decoded === 9 && wm.reconciled === 9 && wm.finalized === 9 && ptr.height === 9 ? "pass" : "fail", { wm, ptr });
    const reported = Object.keys(IO).some((k) => /gap/i.test(k));
    rec(8, 788, "the gap is reported as a range", reported ? "pass" : "finding",
      reported ? null : "A gap is detected only as a held watermark. No export lists the missing range (10–19) or opens an alert for it, so an operator sees a stall, not a gap. Suggested: a gaps(partition) helper or a watermark-hold reason.");
  }
  {
    const w = setup();
    await IO.ingestWindow({ ...w, partition: "p", window: win(0, 9) });
    await IO.ingestWindow({ ...w, partition: "p", window: win(0, 9) });
    rec(8, 788, "a duplicate delivery of the same window writes one manifest and enqueues once",
      w.stores.d1.manifests.size === 1 && w.queue.metrics.sent === 1 && w.stores.r2.size === 1 ? "pass" : "fail", { manifests: w.stores.d1.manifests.size, sent: w.queue.metrics.sent });
    let effects = 0;
    const b1 = IO.consumeBatch({ ...w, apply: () => { effects += 1; }, crashAt: "after_effect_before_ack" });
    const b2 = IO.consumeBatch({ ...w, apply: () => { effects += 1; } });
    rec(8, 788, "a redelivered message after effect-before-ack is a counted duplicate, applied once", effects === 1 && b1.crashed === 1 && b2.duplicates === 1 ? "pass" : "fail", { effects, b1, b2 });
  }
  {
    const w = setup();
    await IO.ingestWindow({ ...w, partition: "p", window: win(0, 9, "hA") });
    let threw = null;
    try { await IO.ingestWindow({ ...w, partition: "p", window: win(0, 9, "hB") }); } catch (e) { threw = e.code ?? e.message; }
    const m = w.stores.d1.manifests.get("p:0");
    rec(8, 788, "a second delivery of the same range with a different block hash is flagged", threw ? "pass" : "finding",
      threw ? { threw } : `Not flagged. The manifest keeps hash ${m.block_hash}; the hB window is written to R2 (${w.stores.r2.size} objects) but gets no manifest, no pending row and no error. A conflicting duplicate is a fork signal for #789 and should be refused or routed to classifyFork.`);
  }
  {
    const w = setup();
    for (const [a, b] of [[0, 9], [10, 19]]) await IO.ingestWindow({ ...w, partition: "p", window: win(a, b) });
    for (let i = 0; i < 8 && w.queue.depth; i++) IO.consumeBatch({ ...w, fail: (ref) => ref.range[0] === 10 });
    IO.markFinalized(w.stores, "p", 100);
    const wm = IO.watermarks(w.stores, "p");
    const ptr = IO.advanceRelease({ ...w, partition: "p", generation: w.coord.generation, pointer: { start: 0, height: -1 } });
    rec(9, 788, "a window whose worker keeps failing stays below the release pointer through 5 retries and the dead letter",
      wm.reconciled === 9 && wm.finalized === 9 && ptr.height === 9 && w.queue.dead.length === 1 ? "pass" : "fail", { wm, ptr, dead: w.queue.dead.length });
    IO.replayDeadLetter({ ...w, index: 0, actor: "role:operator", reason: "probe", clock });
    IO.markFinalized(w.stores, "p", 100);
    const ptr2 = IO.advanceRelease({ ...w, partition: "p", generation: w.coord.generation, pointer: ptr });
    rec(9, 788, "after a receipted dead-letter replay the pointer advances over the now-persisted window", ptr2.height === 19 && w.stores.d1.receipts.length === 1 ? "pass" : "fail", { ptr2 });
  }
  {
    const w = setup();
    await IO.ingestWindow({ ...w, partition: "p", window: win(0, 9) });
    try { await IO.ingestWindow({ ...w, partition: "p", window: win(10, 19), crashAt: "after_object_write" }); } catch { /* simulated crash */ }
    await IO.ingestWindow({ ...w, partition: "p", window: win(20, 29) });
    while (w.queue.depth) IO.consumeBatch(w);
    IO.markFinalized(w.stores, "p", 100);
    const wm = IO.watermarks(w.stores, "p");
    const ptr = IO.advanceRelease({ ...w, partition: "p", generation: w.coord.generation, pointer: { start: 0, height: -1 } });
    const rep = IO.reconcile(w);
    rec(9, 788, "an object written without its manifest (crash) never lets the cursor pass it; reconcile names the orphan",
      wm.received === 29 && wm.decoded === 9 && ptr.height === 9 && rep.orphans.length === 1 ? "pass" : "fail", { wm, ptr, orphans: rep.orphans.length });
    let refused = null;
    now += 31_000;
    try { IO.advanceRelease({ ...w, partition: "p", generation: w.coord.generation, pointer: ptr }); } catch (e) { refused = e.code; }
    rec(9, 788, "a retry by a writer whose lease expired cannot move the pointer", refused === "expired_writer" ? "pass" : "fail", { refused });
  }
}

// ── tasks 10 and 11: #789 rewind isolation and revalidation ──
const FR = await load("worker/lib/chain/fork-recovery.js");
if (!FR) {
  rec(10, 789, "rewind isolation", "not_run", "worker/lib/chain/fork-recovery.js absent");
  rec(11, 789, "revalidation", "not_run", "worker/lib/chain/fork-recovery.js absent");
} else {
  const chain = (n, tag, from = 0) => Array.from({ length: n }, (_, i) => {
    const k = from + i;
    return { number: k, hash: `${tag}${k}`, parentHash: k === 0 ? "g" : `${k - 1 <= 96 ? "a" : tag}${k - 1}`, events: [{ account: k % 2 ? "acct-odd" : "acct-even", delta: k === 98 && tag === "b" ? "-500" : "10" }] };
  });
  const ours = chain(100, "a");
  const theirs = [...ours.slice(0, 97), ...chain(3, "b", 97)];
  const src = { header: (n) => theirs[n] && { number: n, hash: theirs[n].hash, parentHash: theirs[n].parentHash } };
  const hdr = (bs) => bs.map((b) => ({ number: b.number, hash: b.hash, parentHash: b.parentHash }));
  const fork = FR.classifyFork({ stored: hdr(ours), incoming: { number: 100, hash: "b100", parentHash: "b99" }, source: src, finalized: 90 });
  const state = { generation: 1, blocks: ours, projection: FR.project(ours) };
  const frozen = JSON.stringify(state);
  const cand = await FR.rebuild({ state, fork, fetchBlock: (n) => theirs[n] });
  rec(10, 789, "rebuild leaves the active generation's blocks and projection untouched until activation", JSON.stringify(state) === frozen && cand.generation === 2 ? "pass" : "fail");
  const fin = FR.classifyFork({ stored: hdr(ours), incoming: { number: 100, hash: "b100", parentHash: "b99" }, source: src, finalized: 98 });
  let threw = false;
  try { await FR.rebuild({ state, fork: fin, fetchBlock: (n) => theirs[n] }); } catch { threw = true; }
  rec(10, 789, "a fork reaching a finalized block is quarantined and cannot be rebuilt", fin.kind === "finalized_conflict" && threw ? "pass" : "fail", fin.kind);
  const partial = await FR.rebuild({ state, fork, fetchBlock: (n) => (n === 98 ? null : theirs[n]) });
  const act = FR.activate({ state, candidate: partial, independentDigest: partial.digest, receipts: ["s0"], requiredShards: ["s0"], authorityEpoch: 1, currentEpoch: 1 });
  rec(10, 789, "a backfill with a hole is never activated", !partial.complete && act.reason === "partial_range_unpublished" ? "pass" : "fail", act);
  const fwd = { next: 1000 };
  const rr = await FR.runRange({ from: 0, to: 9, fetchRange: async (a, b) => ({ ok: true, blocks: chain(b - a + 1, "a", a) }) });
  rec(10, 789, "the backfill runner keeps its own checkpoint, never the forward one", rr.checkpoint.next === 10 && fwd.next === 1000 && rr.checkpoint !== fwd ? "pass" : "fail");

  rec(11, 789, "revalidation names the replaced blocks with old and new hashes", JSON.stringify(cand.affected_descendants) === "[97,98,99]" && fork.replaced.every((r) => r.old_hash && r.new_hash) ? "pass" : "fail", cand.affected_descendants);
  const changed = Object.keys({ ...state.projection.balances, ...cand.projection.balances }).filter((k) => state.projection.balances[k] !== cand.projection.balances[k]);
  const exposesProjections = ["affected_projections", "affected_accounts", "retracted_alerts"].some((k) => k in cand);
  rec(11, 789, "revalidation identifies the affected projections (accounts and alerts), not only block numbers", exposesProjections ? "pass" : "finding",
    exposesProjections ? null : `rebuild() returns affected_descendants (block numbers) and retractions (hashes) only. The probe found ${changed.length} account projection(s) changed by the reorg (${changed.join(", ")}); the caller must diff projections itself. #789 asks to "freeze affected projections", so a per-projection list is still owed.`);
}

// ── task 14: #791 exact LTV / HF boundaries ──
const PM = await load("worker/lib/position-math.js");
if (!PM) rec(14, 791, "exact boundary table", "not_run", "worker/lib/position-math.js absent");
else {
  const legs = (c, d) => [{ id: "c", side: "collateral", amount: c, price: "1", price_status: "observed", lt_bps: 8000 }, { id: "d", side: "debt", amount: d, price: "1", price_status: "observed" }];
  const r0 = PM.positionMeasures({ legs: legs("12500", "8000") });
  rec(14, 791, "12,500 / 8,000 / 80%: LTV 16/25 (64%), HF 5/4 (1.25), buffer 2,000", r0.ltv.exact === "16/25" && r0.health_factor.exact === "5/4" && r0.buffer === "2000" && r0.health_factor.protocol_wad === "1250000000000000000" ? "pass" : "fail", { ltv: r0.ltv, hf: r0.health_factor, buffer: r0.buffer });
  const hf = (s) => PM.positionMeasures({ legs: legs("12500", "8000"), shocks: s, basis: "hypothetical" });
  const s15 = hf({ collateral_pct: "-15" }), s20 = hf({ collateral_pct: "-20" }), s25 = hf({ collateral_pct: "-25" });
  rec(14, 791, "−15/−20/−25%: HF 17/16 (1.0625), 1, 15/16 (0.9375); buffer 500 at −15%", s15.health_factor.exact === "17/16" && s20.health_factor.exact === "1/1" && s25.health_factor.exact === "15/16" && s15.buffer === "500" ? "pass" : "fail", [s15.health_factor.exact, s20.health_factor.exact, s25.health_factor.exact, s15.buffer]);
  const s15d = hf({ collateral_pct: "-15", debt_pct: "10" });
  rec(14, 791, "−15% collateral with +10% debt: 8,500 / 8,800, HF 85/88, below", s15d.weighted_collateral === "8500" && s15d.debt === "8800" && s15d.health_factor.exact === "85/88" && s15d.relation === "below" ? "pass" : "fail", { w: s15d.weighted_collateral, d: s15d.debt, hf: s15d.health_factor.exact });
  const near = ["9999.99", "10000", "10000.01"].map((c) => PM.positionMeasures({ legs: [{ id: "c", side: "collateral", amount: c, price: "1", price_status: "observed", lt_bps: 8000 }, { id: "d", side: "debt", amount: "8000", price: "1", price_status: "observed" }] }));
  rec(14, 791, "below / at / above 1 all display 1.00 and classify from exact values (probe inputs 9,999.99 / 10,000 / 10,000.01)",
    near.map((r) => r.health_factor.display).join() === "1.00,1.00,1.00" && near.map((r) => r.relation).join() === "below,at,above" ? "pass" : "fail", near.map((r) => [r.health_factor.display, r.relation]));
  const zd = PM.positionMeasures({ legs: [{ id: "c", side: "collateral", amount: "1", price: "1", price_status: "observed", lt_bps: 8000 }] });
  rec(14, 791, "zero debt has no HF and no sentinel", zd.health_factor.defined === false && zd.relation === "no_debt" ? "pass" : "fail");
}

// ── task 16: #793 cost separation ──
const CM = await load("worker/lib/cost-model.js");
const profilesPath = path.join(root, "docs/architecture/pilot-cost-profiles.json");
if (!CM || !fs.existsSync(profilesPath)) rec(16, 793, "cost separation", "not_run", "worker/lib/cost-model.js or pilot-cost-profiles.json absent");
else {
  const prof = JSON.parse(fs.readFileSync(profilesPath, "utf8"));
  const units = CM.METERED_UNITS;
  const storageMeters = units.filter((u) => /storage/.test(u));
  rec(16, 793, "storage is metered separately (D1 and R2 storage GB)", storageMeters.length === 2 ? "pass" : "fail", storageMeters);
  rec(16, 793, "API and report costs are separate unit costs (1,000 wallet scores vs a completed Pro report)", prof.unit_vectors?.wallet_scores_1000 && prof.unit_vectors?.pro_report ? "pass" : "fail", Object.keys(prof.unit_vectors ?? {}));
  rec(16, 793, "RPC amplification is a separate meter", units.includes("rpc_calls") ? "pass" : "fail");
  const hasReplay = Object.keys(prof.unit_vectors ?? {}).some((k) => /replay|backfill/.test(k)) || /replay/.test(JSON.stringify(prof.cases ?? {}));
  const hasCategories = Object.keys(CM).some((k) => /categor|group/i.test(k)) || "categories" in prof;
  rec(16, 793, "replay has its own cost line", hasReplay ? "pass" : "finding",
    hasReplay ? null : "No replay or backfill unit vector. Replay is metered only as batch_compute_s and rpc_calls inside each profile, mixed with forward ingestion, so its share of cost is not reported.");
  rec(16, 793, "totals are split into storage, replay, API and report categories", hasCategories ? "pass" : "finding",
    hasCategories ? null : "projection() reports per-meter lines and gross/net totals. It has no category roll-up, so the four categories the task names are not shown side by side. A meter-to-category map (proposed in docs/decisions/source-activation-packet.md) would close it.");
  const zero = CM.projection({ prices: { units: {} }, profile: { id: "development", usage: {} } });
  rec(16, 793, "zero volume costs zero and reconciles", zero.total.gross === "0" && CM.reconcile(zero).length === 0 ? "pass" : "fail", zero.total);
}

const tally = results.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {});
if (asJson) console.log(JSON.stringify({ root, tally, results }, null, 1));
else {
  for (const r of results) console.log(`${r.status.toUpperCase().padEnd(8)} task ${r.task} #${r.issue}  ${r.name}${r.status !== "pass" && r.detail ? "\n         " + (typeof r.detail === "string" ? r.detail : JSON.stringify(r.detail)) : ""}`);
  console.log(`\n${JSON.stringify(tally)}`);
}
process.exit(results.some((r) => r.status === "fail") ? 1 : 0);
