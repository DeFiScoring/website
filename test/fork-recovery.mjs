// Fork rewind, isolated backfill and generation revalidation (#789, pilot #712).
//
//   node test/fork-recovery.mjs
//
// Offline. A synthetic branch harness: two branches share a prefix and
// diverge at a chosen height; every hash and event is derived from a seed.
import { createHash } from "node:crypto";
import {
  QUARANTINE_KINDS, RUNNER, activate, admitJob, classifyFork, generationDigest, project, rebuild, releaseReview, runRange,
} from "../worker/lib/chain/fork-recovery.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const h = (s) => "0x" + createHash("sha256").update(s).digest("hex");

/** A branch: blocks 0..length-1; blocks at or above forkAt use `branch`. */
function makeChain(length, { forkAt = Infinity, branch = "b" } = {}) {
  const blocks = [];
  for (let n = 0; n < length; n++) {
    const tag = n >= forkAt ? branch : "main";
    const hash = h(`${tag}:${n}`);
    const parentHash = n === 0 ? "0x" + "0".repeat(64) : blocks[n - 1].hash;
    const delta = (n % 7 === 3) ? "-40" : "15";
    const events = [{ account: n % 2 ? "acct-a" : "acct-b", delta: tag === "main" ? delta : (BigInt(delta) - 5n).toString() }];
    blocks.push({ number: n, hash, parentHash, events });
  }
  return blocks;
}
const src = (blocks) => ({ header: (n) => blocks[n] ?? null });
const headers = (bs) => bs.map(({ number, hash, parentHash }) => ({ number, hash, parentHash }));

// ---- fork classification ----
{
  const ours = makeChain(100);
  const theirs = makeChain(101, { forkAt: 97 });
  const f = classifyFork({ stored: headers(ours), incoming: theirs[100], source: src(theirs), finalized: 90 });
  check("a 3-block reorg above finality → shallow_reorg with ancestor 96", f.kind === "shallow_reorg" && f.ancestor === 96 && f.replaced.length === 3, f);
  check("the report names old and new hashes for every replaced block",
    f.replaced.every((r) => r.old_hash === ours[r.number].hash && r.new_hash === theirs[r.number].hash && r.old_hash !== r.new_hash));
  const fin = classifyFork({ stored: headers(ours), incoming: theirs[100], source: src(theirs), finalized: 98 });
  check("the same fork reaching below finality → finalized_conflict (quarantine)", fin.kind === "finalized_conflict" && QUARANTINE_KINDS.includes(fin.kind), fin);
  const deep = makeChain(101, { forkAt: 10 });
  const unk = classifyFork({ stored: headers(ours).slice(50), incoming: deep[100], source: src(deep), finalized: 0 });
  check("a fork older than the held ancestry → unknown_ancestor (quarantine)", unk.kind === "unknown_ancestor" && unk.reason === "beyond_held_ancestry", unk);
  // A header can be announced by number and parent only. At a height not held it
  // must not pass for a block already held (undefined === undefined).
  const bare = ({ number, parentHash }) => ({ number, parentHash });
  const noHash = classifyFork({ stored: headers(ours), incoming: bare(theirs[100]), source: src(theirs), finalized: 90 });
  check("a new header announced without a hash still finds the reorg below it", noHash.kind === "shallow_reorg" && noHash.ancestor === 96 && noHash.replaced.length === 3, noHash);
  check("and still finds a conflict with finality", classifyFork({ stored: headers(ours), incoming: bare(theirs[100]), source: src(theirs), finalized: 98 }).kind === "finalized_conflict");
  const holes = { header: (n) => (n < 99 ? null : theirs[n]) };
  check("a source that cannot answer the ancestry walk → unknown_ancestor", classifyFork({ stored: headers(ours), incoming: theirs[100], source: holes, finalized: 0 }).kind === "unknown_ancestor");
  check("no new header for 3 polls → source_stall", classifyFork({ stored: headers(ours), incoming: null, source: src(ours), finalized: 0, stalledFor: 3 }).kind === "source_stall");
  check("no new header for 1 poll → none", classifyFork({ stored: headers(ours), incoming: null, source: src(ours), finalized: 0, stalledFor: 1 }).kind === "none");
  check("an extending header → none", classifyFork({ stored: headers(ours.slice(0, 99)), incoming: ours[99], source: src(ours), finalized: 0 }).kind === "none");

  const q = { ...fin, raised_by: "operator-1" };
  check("quarantine is not lifted by the operator who raised it", releaseReview(q, { reviewer: "operator-1", decision: "release" }).reason === "independent_reviewer_required");
  check("an independent reviewer can release it", releaseReview(q, { reviewer: "reviewer-2", decision: "release" }).released);
  check("an independent reviewer can decline", !releaseReview(q, { reviewer: "reviewer-2", decision: "hold" }).released);
}

// ---- rebuild, digests and the active pointer ----
{
  const ours = makeChain(100);
  const theirs = makeChain(100, { forkAt: 97 });
  const state = { generation: 4, blocks: ours, projection: project(ours) };
  const fork = classifyFork({ stored: headers(ours), incoming: { ...theirs[99], number: 100, parentHash: theirs[99].hash }, source: src(theirs), finalized: 90 });
  const cand = await rebuild({ state, fork, fetchBlock: (n) => theirs[n] });
  check("rebuild starts generation 5 and writes one retraction per replaced block", cand.generation === 5 && cand.retractions.length === fork.replaced.length && cand.retractions.every((r) => r.generation === 4), cand.retractions);
  const clean = project(theirs);
  check("the rebuilt projection equals a clean run of the new branch", JSON.stringify(cand.projection) === JSON.stringify(clean));
  check("affected descendants are reported", JSON.stringify(cand.affected_descendants) === JSON.stringify(fork.replaced.map((r) => r.number)));
  const independent = await generationDigest(theirs, clean);
  const args = { state, candidate: cand, independentDigest: independent, receipts: ["s0", "s1", "s2"], requiredShards: ["s0", "s1", "s2"], authorityEpoch: 7, currentEpoch: 7 };
  const ok = activate(args);
  check("the pointer switches when the independent digest agrees, every shard receipt is in and the epoch is current", ok.switched && ok.state.generation === 5, ok);
  check("a missing shard receipt blocks the switch", activate({ ...args, receipts: ["s0", "s2"] }).reason === "shard_receipt_missing");
  check("a stale authority epoch blocks the switch", activate({ ...args, authorityEpoch: 6 }).reason === "authority_epoch_stale");
  check("a digest disagreement blocks the switch", activate({ ...args, independentDigest: "0".repeat(64) }).reason === "digest_mismatch");
  const partial = await rebuild({ state, fork, fetchBlock: (n) => (n === 98 ? null : theirs[n]) });
  check("a partial range is never published", !partial.complete && activate({ ...args, candidate: partial }).reason === "partial_range_unpublished");
  check("a late job from generation 4 is dropped after the switch", !admitJob(ok.state, { generation: 4 }).admitted && admitJob(ok.state, { generation: 5 }).admitted);
  let threw = false; try { await rebuild({ state, fork: { kind: "finalized_conflict" }, fetchBlock: () => null }); } catch { threw = true; }
  check("a quarantined fork cannot be rebuilt automatically", threw);
}

// ---- backfill range runner ----
const chain = makeChain(1000);
function source({ maxSpan = 128, gapAt = null, bigBlock = null, historyFrom = 0, slow = null } = {}) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async fetch(a, b, filter) {
      calls += 1;
      if (slow) slow();
      if (a < historyFrom) return { ok: false, error: "incomplete_history" };
      if (b - a + 1 > maxSpan) return { ok: false, error: "range_too_large" };
      if (gapAt != null && gapAt >= a && gapAt <= b) return { ok: false, error: "gap" };
      if (bigBlock != null && bigBlock >= a && bigBlock <= b && filter === "all") return { ok: false, error: "block_too_large" };
      const blocks = chain.slice(a, b + 1).map((x) => (filter === "all" ? x : { ...x, events: x.events.filter((e) => e.account === filter) }));
      return { ok: true, blocks };
    },
  };
}
{
  const got = [];
  const s = source();
  const r = await runRange({ from: 0, to: 999, fetchRange: s.fetch, sink: (bs) => got.push(...bs) });
  check("a clean backfill starts at 128 and completes in ceil(1000/128) = 8 calls", r.status === "complete" && r.calls === 8 && r.pages[0].size === RUNNER.start, r);
  check("the backfilled projection equals the source", JSON.stringify(project(got)) === JSON.stringify(project(chain)));
  check("calls per recovered block are measured", r.calls_per_block === 8 / 1000);

  const s2 = source({ maxSpan: 50 });
  const r2 = await runRange({ from: 0, to: 199, fetchRange: s2.fetch });
  check("errors halve the range (128 → 64 → 32) and the runner completes", r2.status === "complete" && r2.pages.every((p) => p.size === 32), r2.pages.slice(0, 3));

  const got3 = [];
  const s3 = source({ maxSpan: 1, bigBlock: 5 });
  const r3 = await runRange({ from: 0, to: 9, fetchRange: s3.fetch, filters: ["acct-a", "acct-b"], sink: (bs) => got3.push(...bs) });
  check("one block too large splits the filters and still reconstructs it", r3.status === "complete" && JSON.stringify(project(got3)) === JSON.stringify(project(chain.slice(0, 10))), r3);

  const r4 = await runRange({ from: 0, to: 999, fetchRange: source({ gapAt: 300 }).fetch });
  check("an unresolved gap stops the runner (no skip), checkpoint before the gap", r4.status === "stopped" && r4.reason === "unresolved_gap" && r4.checkpoint.next <= 300, r4);

  const r5 = await runRange({ from: 0, to: 999, fetchRange: source({ historyFrom: 500 }).fetch });
  check("history the source cannot serve → recorded no-go", r5.status === "no_go" && r5.reason === "history_not_reconstructable", r5);

  let lag = 0;
  const s6 = source({ slow: () => { lag += 20; } });
  const r6 = await runRange({ from: 0, to: 999, fetchRange: s6.fetch, headLag: () => lag });
  check("head pressure suspends the backfill with its own checkpoint", r6.status === "suspended" && r6.reason === "head_pressure" && r6.checkpoint.next > 0 && r6.checkpoint.next < 1000, r6);

  // Interrupt halfway, resume from the runner's own checkpoint: same result as a clean run.
  const part = [];
  const cp = { next: 0 };
  let n = 0;
  const halfway = { async fetch(a, b, f) { if (++n > 4) return { ok: false, error: "unavailable" }; return source().fetch(a, b, f); } };
  const first = await runRange({ from: 0, to: 999, fetchRange: halfway.fetch, checkpoint: cp, sink: (bs) => part.push(...bs), settings: { ...RUNNER, min: 128 } });
  check("an interrupted replay stops with its checkpoint at a page boundary", first.status === "stopped" && cp.next === 512, { first, cp });
  const resumed = await runRange({ from: 0, to: 999, fetchRange: source().fetch, checkpoint: cp, sink: (bs) => part.push(...bs) });
  const cleanProj = project(chain);
  check("resumption gives the same canonical balances and alert history as a clean run",
    resumed.status === "complete" && JSON.stringify(project(part)) === JSON.stringify(cleanProj) && cleanProj.alerts.length > 0, project(part).alerts.length);
  check("and the same generation digest", await generationDigest(part, project(part)) === await generationDigest(chain, cleanProj));
  const forward = { next: 1000 };
  check("the backfill checkpoint object is not the forward checkpoint", cp !== forward && forward.next === 1000);
}

// ---- forks at or below the tip, and inputs that must not pass ----
{
  const ours = makeChain(100), held = headers(ours), tip = 99;
  const at = (forkAt, incoming, finalized, stored = held) => {
    const theirs = makeChain(101, { forkAt });
    return { theirs, f: classifyFork({ stored, incoming: theirs[incoming], source: src(theirs), finalized }) };
  };
  const same = at(tip, tip, 90);
  check("a competing block at the tip's own height → shallow_reorg of one block", same.f.kind === "shallow_reorg" && same.f.ancestor === 98 && same.f.replaced.length === 1
    && same.f.replaced[0].old_hash === ours[tip].hash && same.f.replaced[0].new_hash === same.theirs[tip].hash, same.f);
  const lagging = classifyFork({ stored: held, incoming: same.theirs[tip], source: src(same.theirs.slice(0, tip)), finalized: 90 });
  check("the incoming header names its own block's new hash even before the source lists it", lagging.kind === "shallow_reorg" && lagging.replaced[0].new_hash === same.theirs[tip].hash, lagging);
  check("the same block below finality → finalized_conflict", at(tip, tip, tip).f.kind === "finalized_conflict");
  const mid = at(95, 97, 90);
  check("a new header below our tip retracts every held block above the ancestor", mid.f.replaced.map((r) => r.number).join() === "95,96,97,98,99" && mid.f.replaced.every((r) => r.new_hash === mid.theirs[r.number].hash), mid.f);
  check("a header we already hold, seen again → none", classifyFork({ stored: held, incoming: ours[97], source: src(ours), finalized: 90 }).kind === "none");
  const stray = classifyFork({ stored: held, incoming: { number: 100, hash: h("stray"), parentHash: h("nowhere") }, source: src(ours), finalized: 90 });
  check("a header whose parent the source does not have → quarantine, not none", stray.kind === "unknown_ancestor" && stray.reason === "incoming_parent_not_in_source_view", stray);
  const hole = at(90, 100, 80, held.filter((b) => b.number !== 94)).f;
  check("a missing held header → quarantine, not an exception", hole.kind === "unknown_ancestor" && hole.reason === "held_header_missing" && hole.at === 94, hole);
  check("a quarantine with no recorded raiser cannot be released", releaseReview({ kind: "finalized_conflict" }, { reviewer: "operator-1", decision: "release" }).released === false);

  const { theirs, f } = at(95, 100, 90);
  const state = { generation: 1, blocks: ours };
  const mixed = makeChain(101, { forkAt: 95, branch: "c" });
  const torn = await rebuild({ state, fork: f, fetchBlock: (n) => (n < 98 ? theirs[n] : mixed[n]) });
  check("a rebuild that reads two branches is refused at the break", !torn.complete && torn.reason === "unlinked_branch" && torn.at === 98, torn);
  const candidate = await rebuild({ state, fork: f, fetchBlock: (n) => theirs[n] });
  const go = { candidate, independentDigest: candidate.digest, receipts: ["s"], requiredShards: ["s"], authorityEpoch: 4, currentEpoch: 4 };
  check("a candidate planned on an older generation cannot be activated", activate({ ...go, state: { generation: 2 } }).reason === "stale_candidate" && activate({ ...go, state }).switched);
  check("missing authority epochs do not count as equal", activate({ ...go, state, authorityEpoch: undefined, currentEpoch: undefined }).reason === "authority_epoch_stale");

  const ranged = (edit) => runRange({ from: 0, to: 49, fetchRange: async (a, b) => ({ ok: true, blocks: edit(ours.slice(a, b + 1)) }) });
  const short = await ranged((bs) => bs.filter((b) => b.number !== 30));
  check("an ok answer that omits a block stops at that block", short.status === "stopped" && short.reason === "unresolved_gap" && short.at === 30 && short.recovered === 0 && short.checkpoint.next === 0, short);
  check("an ok answer with a repeated block stops too", (await ranged((bs) => [...bs, bs[3]])).at === 3);
  check("an ok answer with a block outside the range stops too", (await ranged((bs) => [...bs, ours[70]])).at === 70);
  // The source moves to another branch between two pages, inside one, and during an interruption.
  const other = makeChain(300, { forkAt: 150 }), mainline = makeChain(300);
  const pick = (cut) => async (a, b) => ({ ok: true, blocks: Array.from({ length: b - a + 1 }, (_, i) => (a + i < cut ? mainline : other)[a + i]) });
  const across = await runRange({ from: 0, to: 299, fetchRange: pick(256) });
  check("two pages of different branches stop at the break and keep the good page", across.reason === "unlinked_branch" && across.at === 256 && across.checkpoint.next === 256 && across.recovered === 256, across);
  const inside = await runRange({ from: 0, to: 299, fetchRange: pick(200) });
  check("one page that holds two branches is refused whole", inside.reason === "unlinked_branch" && inside.at === 200 && inside.checkpoint.next === 128, inside);
  const saved = { next: 256, hash: mainline[255].hash };
  check("a resume onto another branch is refused", (await runRange({ from: 0, to: 299, fetchRange: pick(0), checkpoint: { ...saved } })).reason === "unlinked_branch"
    && (await runRange({ from: 0, to: 299, fetchRange: pick(300), checkpoint: { ...saved } })).status === "complete");
  check("a resume that cannot say which branch it was on is refused", (await runRange({ from: 0, to: 299, fetchRange: pick(300), checkpoint: { next: 256 } })).reason === "checkpoint_without_hash");
  const torn2 = await runRange({ from: 200, to: 200, filters: ["x", "y"], fetchRange: async (a, b, f) => (f === "all" ? { ok: false, error: "block_too_large" } : { ok: true, blocks: [(f === "x" ? mainline : other)[a]] }) });
  check("a split block whose parts come from two branches is refused", torn2.reason === "unlinked_branch" && torn2.at === 200, torn2);
  check("a block with no hash is refused", (await ranged((bs) => bs.map((b) => (b.number === 9 ? { ...b, hash: null } : b)))).at === 9);
  check("a full answer still completes", (await ranged((bs) => bs)).status === "complete");
}

// ---- backfill: a part that is silent, and a head lag nobody measured ----
{
  const h = (n) => ({ number: n, hash: `h${n}`, parentHash: `h${n - 1}`, events: [] });
  const split = (second) => runRange({ from: 5, to: 5, filters: ["a", "b"], fetchRange: async (a, b, f) => (f === "all" ? { ok: false, error: "block_too_large" } : { ok: true, blocks: f === "a" ? [h(5)] : second }) });
  const silent = await split([]);
  check("a split block with a part that names no block is a gap: its events may be missing", silent.status === "stopped" && silent.reason === "unresolved_gap" && silent.at === 5 && silent.recovered === 0, silent);
  check("a part that names the block with no events is whole", (await split([h(5)])).status === "complete");
  for (const lag of [null, undefined, NaN]) {
    const r = await runRange({ from: 5, to: 6, headLag: () => lag, fetchRange: async () => ({ ok: true, blocks: [h(5), h(6)] }) });
    check(`a head lag of ${lag} suspends the backfill before any call`, r.status === "suspended" && r.reason === "head_lag_unknown" && r.calls === 0, r);
  }
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
