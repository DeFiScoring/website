// Fork rewind, isolated backfill and generation revalidation (#789, pilot #712).
//
// Pure functions over a header source and a projection, so a synthetic branch
// harness can rehearse every case offline:
//
//   classifyFork    parent mismatch → shallow reorg (rewind), conflict with a
//                   finalized block or unknown ancestry (quarantine, which
//                   needs an independent release review), or a source stall
//   rebuild         replay from the common ancestor into a new generation;
//                   retractions for every replaced block; an immutable
//                   generation digest compared with an independent rebuild
//                   before the active pointer may switch
//   runRange        the backfill range runner: 128 blocks to start, halve on
//                   errors, split filters when one block is too large, stop
//                   on an unresolved gap, suspend under head pressure, and
//                   record a no-go when history cannot be reconstructed.
//                   Its queue and checkpoint are separate from forward ingest.
//
// Late jobs from an older generation are dropped. A partial range is never
// published. The projection is deterministic: balances and an alert history.

export const FORK_KINDS = Object.freeze(["none", "shallow_reorg", "finalized_conflict", "unknown_ancestor", "source_stall"]);
export const QUARANTINE_KINDS = Object.freeze(["finalized_conflict", "unknown_ancestor"]);
export const RUNNER = Object.freeze({ start: 128, min: 1, head_pressure_blocks: 64 });

const enc = new TextEncoder();
export async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * stored: [{number, hash, parentHash}] the canonical headers we hold (ascending)
 * source.header(n) → {number, hash, parentHash} | null (the source's current view)
 * finalized: our finalized height; maxDepth: how far back we hold ancestry
 */
export function classifyFork({ stored, incoming, source, finalized, stalledFor = 0, stallLimit = 3 }) {
  if (!incoming) return stalledFor >= stallLimit ? { kind: "source_stall", stalled_for: stalledFor } : { kind: "none" };
  const tip = stored[stored.length - 1];
  if (incoming.number === tip.number + 1 && incoming.parentHash === tip.hash) return { kind: "none" };
  const byNumber = new Map(stored.map((h) => [h.number, h]));
  const replaced = [];
  for (let n = Math.min(tip.number, incoming.number - 1); n >= stored[0].number; n--) {
    const ours = byNumber.get(n), theirs = source.header(n);
    if (!theirs) return { kind: "unknown_ancestor", reason: "source_has_no_header", at: n, replaced };
    if (ours.hash === theirs.hash) {
      const descendants = replaced.map((r) => r.number).sort((a, b) => a - b);
      if (descendants.length && descendants[0] <= finalized) return { kind: "finalized_conflict", ancestor: n, replaced: replaced.reverse(), finalized };
      return { kind: replaced.length ? "shallow_reorg" : "none", ancestor: n, replaced: replaced.reverse() };
    }
    replaced.push({ number: n, old_hash: ours.hash, new_hash: theirs.hash });
  }
  return { kind: "unknown_ancestor", reason: "beyond_held_ancestry", earliest_held: stored[0].number, replaced: replaced.reverse() };
}

/** Quarantine lifts only with a review by someone other than the operator who raised it. */
export function releaseReview(quarantine, { reviewer, decision }) {
  if (!QUARANTINE_KINDS.includes(quarantine.kind)) throw new Error("not_quarantined");
  if (!reviewer || reviewer === quarantine.raised_by) return { released: false, reason: "independent_reviewer_required" };
  if (decision !== "release") return { released: false, reason: "review_declined" };
  return { released: true, reviewer };
}

/**
 * Projection: balances and alert history from block events, in block order.
 * events: [{account, delta}] with delta an integer string; an alert fires
 * when a balance goes below `threshold`.
 */
export function project(blocks, { threshold = 0n } = {}) {
  const bal = new Map(), alerts = [];
  for (const b of blocks) {
    for (const e of b.events ?? []) {
      const before = bal.get(e.account) ?? 0n;
      const after = before + BigInt(e.delta);
      bal.set(e.account, after);
      if (before >= threshold && after < threshold) alerts.push({ account: e.account, block: b.number, hash: b.hash });
    }
  }
  return { balances: Object.fromEntries([...bal].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.toString()])), alerts };
}

export async function generationDigest(blocks, proj) {
  return sha256(JSON.stringify({ headers: blocks.map((b) => [b.number, b.hash]), proj }));
}

/**
 * Rebuild after a shallow reorg. Returns the new generation, the retractions
 * and the digest; `activate` switches the pointer only when an independent
 * rebuild agrees, every shard receipt is present and the authority epoch is
 * current.
 */
export async function rebuild({ state, fork, fetchBlock, threshold }) {
  if (fork.kind !== "shallow_reorg") throw new Error(`rebuild needs a shallow reorg, got ${fork.kind}`);
  const kept = state.blocks.filter((b) => b.number <= fork.ancestor);
  const tipNumber = state.blocks[state.blocks.length - 1].number;
  const fresh = [];
  for (let n = fork.ancestor + 1; n <= tipNumber; n++) {
    const b = fetchBlock(n);
    if (!b) return { complete: false, reason: "gap", at: n };
    fresh.push(b);
  }
  const blocks = [...kept, ...fresh];
  const proj = project(blocks, { threshold });
  return {
    complete: true,
    generation: state.generation + 1,
    blocks, projection: proj,
    retractions: fork.replaced.map((r) => ({ ...r, generation: state.generation })),
    affected_descendants: fork.replaced.map((r) => r.number),
    affected_projections: affectedProjections(state.projection ?? project(state.blocks, { threshold }), proj),
    digest: await generationDigest(blocks, proj),
  };
}

/**
 * What a rewind changes in the published projection: every account whose
 * balance differs, and every alert that is retracted or newly raised. Alerts
 * are matched on account, block and hash, so an alert re-raised at the same
 * height on the new branch counts as one retraction plus one new alert.
 * Downstream consumers revalidate exactly these, not the whole projection.
 */
export function affectedProjections(before, after) {
  const accounts = [...new Set([...Object.keys(before.balances), ...Object.keys(after.balances)])].sort();
  const balances = accounts
    .filter((a) => (before.balances[a] ?? null) !== (after.balances[a] ?? null))
    .map((a) => ({ account: a, before: before.balances[a] ?? null, after: after.balances[a] ?? null }));
  const key = (x) => `${x.account}|${x.block}|${x.hash}`;
  const had = new Set(before.alerts.map(key)), has = new Set(after.alerts.map(key));
  const retracted = before.alerts.filter((x) => !has.has(key(x)));
  const raised = after.alerts.filter((x) => !had.has(key(x)));
  return { balances, alerts_retracted: retracted, alerts_raised: raised, unchanged: !balances.length && !retracted.length && !raised.length };
}

export function activate({ state, candidate, independentDigest, receipts, requiredShards, authorityEpoch, currentEpoch }) {
  if (!candidate.complete) return { switched: false, reason: "partial_range_unpublished" };
  const missing = requiredShards.filter((s) => !receipts.includes(s));
  if (missing.length) return { switched: false, reason: "shard_receipt_missing", missing };
  if (authorityEpoch !== currentEpoch) return { switched: false, reason: "authority_epoch_stale" };
  if (independentDigest !== candidate.digest) return { switched: false, reason: "digest_mismatch" };
  return { switched: true, state: { generation: candidate.generation, blocks: candidate.blocks, projection: candidate.projection, digest: candidate.digest } };
}

/** Jobs carry the generation they were planned in; older ones are dropped. */
export function admitJob(state, job) {
  return job.generation === state.generation ? { admitted: true } : { admitted: false, reason: "old_generation", job_generation: job.generation, current: state.generation };
}

/**
 * Backfill range runner. fetchRange(from, to, filter) → {ok, blocks} or
 * {ok:false, error: "range_too_large" | "block_too_large" | "gap" | "incomplete_history" | "unavailable"}.
 * headLag() → blocks forward ingestion is behind the head. checkpoint is
 * this runner's own ({next}), never the forward one. Resumes from it.
 */
export async function runRange({ from, to, fetchRange, filters = ["all"], checkpoint = { next: from }, headLag = () => 0, maxCalls = 10_000, clock = () => 0, settings = RUNNER, sink = () => {} }) {
  const t0 = clock();
  let size = settings.start, calls = 0, recovered = 0;
  const pages = [];
  let splitAt = null;
  while (checkpoint.next <= to) {
    if (headLag() > settings.head_pressure_blocks) return { status: "suspended", reason: "head_pressure", checkpoint, calls, recovered, pages };
    if (calls >= maxCalls) return { status: "suspended", reason: "call_budget", checkpoint, calls, recovered, pages };
    const a = checkpoint.next, b = Math.min(to, a + size - 1);
    let got = [];
    let failed = null;
    for (const f of (size === 1 && splitAt === a ? filters : ["all"])) {
      calls += 1;
      const r = await fetchRange(a, b, f);
      if (!r.ok) { failed = r.error; break; }
      got.push(...r.blocks);
    }
    if (failed === "incomplete_history") return { status: "no_go", reason: "history_not_reconstructable", at: a, checkpoint, calls, recovered, pages };
    if (failed === "gap") return { status: "stopped", reason: "unresolved_gap", at: a, checkpoint, calls, recovered, pages };
    if (failed === "block_too_large" && size === 1) {
      if (splitAt === a) return { status: "stopped", reason: "block_too_large_after_split", at: a, checkpoint, calls, recovered, pages };
      splitAt = a; continue;
    }
    if (failed) { if (size > settings.min) { size = Math.max(settings.min, Math.floor(size / 2)); continue; } return { status: "stopped", reason: failed, at: a, checkpoint, calls, recovered, pages }; }
    if (splitAt === a) got = mergeSplit(got);
    sink(got);
    pages.push({ from: a, to: b, size });
    recovered += b - a + 1;
    checkpoint.next = b + 1;
  }
  const ms = clock() - t0;
  return { status: "complete", checkpoint, calls, recovered, pages, replay_ms: ms, calls_per_block: recovered ? calls / recovered : null };
}

function mergeSplit(parts) {
  const byNum = new Map();
  for (const b of parts) {
    const cur = byNum.get(b.number);
    if (!cur) byNum.set(b.number, { ...b, events: [...(b.events ?? [])] });
    else cur.events.push(...(b.events ?? []));
  }
  return [...byNum.values()];
}
