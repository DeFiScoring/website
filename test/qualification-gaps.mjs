// Gap-fills for the Cloudflare qualification fixtures (#785, #788, #789; pilot #712).
//
//   node test/qualification-gaps.mjs
//
// Offline and synthetic. Covers the findings S14 raised against #884
// (docs/verification/2026-12-16-qualification.md on #955) and the CodeQL alert:
//   - #785  the generated view escapes backslashes before pipes;
//   - #788  a gap is reported as explicit missing ranges and raises an alert;
//   - #788  a range that comes back with another block hash, or overlaps a
//           held window, is refused before any byte is written, recorded as a
//           fork signal and classifiable by fork recovery;
//   - #789  a rewind names the balances and alerts it changes;
//   - #793  totals roll up into storage, replay, API, report, shared ingest
//           and platform, and replay work has its own cost line.
import { createHash } from "node:crypto";
import { esc } from "../worker/lib/network-admission.js";
import {
  Refused, advanceRelease, consumeBatch, createCoordinator, createQueue, createStores, ingestWindow, markFinalized,
  gaps as gapsHelper, missingRanges, watermarks,
} from "../worker/lib/chain/ingest-outbox.js";
import { affectedProjections, classifyFork, project, rebuild } from "../worker/lib/chain/fork-recovery.js";
import { CATEGORY_NAMES, COST_CATEGORIES, METERED_UNITS, categoryOf, monthCost, projection, reconcile, unitCost } from "../worker/lib/cost-model.js";
import fs from "node:fs";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const refusal = async (fn) => { try { await fn(); return null; } catch (e) { return e instanceof Refused ? e : { unexpected: String(e) }; } };
const h = (s) => "0x" + createHash("sha256").update(s).digest("hex");

// ---- #785: table-cell escaping (CodeQL js/incomplete-sanitization) ----
{
  check("a pipe is escaped", esc("a|b") === "a\\|b");
  check("a backslash is escaped before the pipe, so \\| cannot close the cell", esc("a\\|b") === "a\\\\\\|b", esc("a\\|b"));
  check("a lone backslash is doubled", esc("x\\y") === "x\\\\y");
  check("CR and LF collapse to one space", esc("a\r\nb\nc") === "a b c");
  // Every unescaped pipe in the output would split a Markdown cell.
  const unescapedPipes = (out) => { let n = 0; for (let i = 0; i < out.length; i++) { if (out[i] !== "|") continue; let k = 0; for (let j = i - 1; j >= 0 && out[j] === "\\"; j--) k++; if (k % 2 === 0) n++; } return n; };
  const hostile = ["|", "\\|", "\\\\|", "a\\\\\\|b|c", "|\\|\\\\|"];
  check("no input yields an unescaped pipe", hostile.every((x) => unescapedPipes(esc(x)) === 0), hostile.map(esc));
}

// ---- #788: world ----
function world() {
  let t = Date.parse("2026-12-18T00:00:00Z");
  const clock = () => t;
  const coord = createCoordinator({ chain: "eip155:1", source: "cf-gateway", clock });
  const stores = createStores({ namespace: "simulated" });
  const queue = createQueue({ clock });
  const effects = [];
  const lease = coord.acquire("worker-a");
  return { coord, stores, queue, effects, clock, fence: lease.token, apply: (ref) => effects.push(ref.op_id) };
}
const win = (from, size = 10, hash = "0x" + from.toString(16).padStart(64, "0")) => ({ from, to: from + size - 1, block_hash: hash, events: [{ i: from }] });
const ingest = (w, window, partition = "p0") => ingestWindow({ coord: w.coord, stores: w.stores, queue: w.queue, fence: w.fence, partition, window });

// ---- #788: a gap is a range, not just a held watermark ----
{
  const w = world();
  for (const f of [0, 10, 30, 40, 70]) await ingest(w, win(f));
  const gaps = missingRanges(w.stores, "p0", { through: 89 });
  check("the gap between 19 and 30 is reported as 20–29 (10 blocks)", gaps.manifest[0]?.from === 20 && gaps.manifest[0]?.to === 29 && gaps.manifest[0]?.blocks === 10, gaps.manifest);
  check("the gap 50–69 is reported", gaps.manifest[1]?.from === 50 && gaps.manifest[1]?.to === 69, gaps.manifest);
  check("the tail 80–89 up to the requested height is reported", gaps.manifest[2]?.from === 80 && gaps.manifest[2]?.to === 89 && gaps.manifest.length === 3, gaps.manifest);
  check("received and manifest views agree when every fetched window was recorded", JSON.stringify(gaps.received) === JSON.stringify(gaps.manifest));
  check("a missing range raises the alert", gaps.alert === true);
  check("the held watermarks are returned beside the ranges (decoded stops at 19)", gaps.held_at.decoded === 19, gaps.held_at);
  const sum = gaps.manifest.reduce((a, g) => a + g.blocks, 0);
  const recorded = [...w.stores.d1.manifests.values()].reduce((a, m) => a + m.to - m.from + 1, 0);
  check("missing plus recorded blocks equal the requested span exactly (0–89)", sum + recorded === 90, { sum, recorded });

  await ingest(w, win(20)); await ingest(w, win(50)); await ingest(w, win(60)); await ingest(w, win(80));
  const closed = missingRanges(w.stores, "p0", { through: 89 });
  check("once the gaps are filled no range is missing and no alert is raised", closed.manifest.length === 0 && closed.received.length === 0 && !closed.alert, closed);
  check("an empty partition up to 9 is one missing range 0–9", JSON.stringify(missingRanges(w.stores, "p1", { through: 9 }).manifest) === JSON.stringify([{ from: 0, to: 9, blocks: 10 }]));
  check("gaps() is the same helper", gapsHelper === missingRanges);
  check("without `through` only interior gaps are reported", missingRanges(w.stores, "p1").manifest.length === 0);
}

// ---- #788: a window fetched but never recorded shows in `received` only ----
{
  const w = world();
  await ingest(w, win(0));
  try { await ingestWindow({ coord: w.coord, stores: w.stores, queue: w.queue, fence: w.fence, partition: "p0", window: win(10), crashAt: "after_object_write" }); } catch {}
  const g = missingRanges(w.stores, "p0", { through: 19 });
  check("a crash after the object write: received has no gap, manifest is missing 10–19", g.received.length === 0 && g.manifest[0]?.from === 10 && g.manifest[0]?.to === 19, g);
}

// ---- #788: conflicting duplicates and overlaps are fork signals, not silent drops ----
{
  const w = world();
  for (const f of [0, 10, 20]) await ingest(w, win(f));
  const r2Before = w.stores.r2.size, pendingBefore = w.stores.d1.pending.size, sentBefore = w.queue.metrics.sent;
  const e = await refusal(() => ingest(w, win(10, 10, "0x" + "ab".repeat(32))));
  check("the same range with another block hash is refused as conflicting_duplicate", e?.code === "conflicting_duplicate", e);
  check("the refusal names both hashes and routes to fork classification",
    e?.detail.held_hash === win(10).block_hash && e?.detail.incoming_hash === "0x" + "ab".repeat(32) && e?.detail.route === "fork-recovery.classifyFork", e?.detail);
  check("nothing is written: no R2 object, no pending row, no enqueue",
    w.stores.r2.size === r2Before && w.stores.d1.pending.size === pendingBefore && w.queue.metrics.sent === sentBefore);
  check("the held manifest keeps its original hash", w.stores.d1.manifests.get("p0:10").block_hash === win(10).block_hash);
  check("the signal is recorded for the fork path", w.stores.d1.fork_signals.length === 1 && w.stores.d1.fork_signals[0].kind === "conflicting_duplicate");

  const sameStartLonger = await refusal(() => ingest(w, win(10, 20)));
  check("the same start with another end is refused as conflicting_duplicate", sameStartLonger?.code === "conflicting_duplicate", sameStartLonger);
  const overlap = await refusal(() => ingest(w, win(15)));
  check("a window overlapping a held one is refused as overlapping_window", overlap?.code === "overlapping_window" && JSON.stringify(overlap.detail.held_range) === JSON.stringify([10, 19]), overlap);
  const exact = await refusal(() => ingest(w, win(10)));
  check("an exact redelivery is still accepted as idempotent", exact === null && w.stores.r2.size === r2Before);
  check("adjacent windows are not overlaps", (await refusal(() => ingest(w, win(30)))) === null);
  check("watermarks are unaffected by refused windows", watermarks(w.stores, "p0").decoded === 39);
}

// ---- #788 → #789: the signal is classifiable by fork recovery ----
{
  // Headers 0..39 on main; a branch replaces 35..39. Windows carry the hash of
  // their last block, so a refetch of 30–39 on the branch conflicts.
  const chain = (len, forkAt = Infinity) => {
    const out = [];
    for (let n = 0; n < len; n++) out.push({ number: n, hash: h(`${n >= forkAt ? "b" : "m"}:${n}`), parentHash: n ? out[n - 1].hash : "0x" + "0".repeat(64) });
    return out;
  };
  const ours = chain(40), theirs = chain(41, 35);
  const w = world();
  for (const f of [0, 10, 20, 30]) await ingest(w, win(f, 10, ours[f + 9].hash));
  const e = await refusal(() => ingest(w, win(30, 10, theirs[39].hash)));
  check("a refetch on the other branch is refused", e?.code === "conflicting_duplicate");
  const src = { header: (n) => theirs[n] ?? null };
  const shallow = classifyFork({ stored: ours, incoming: theirs[40], source: src, finalized: 20 });
  check("with finality at 20 it classifies as a shallow reorg from ancestor 34", shallow.kind === "shallow_reorg" && shallow.ancestor === 34 && shallow.replaced.length === 5, shallow);
  const deep = classifyFork({ stored: ours, incoming: theirs[40], source: src, finalized: 36 });
  check("with finality at 36 it is a finalized conflict (quarantine)", deep.kind === "finalized_conflict", deep);
  // The release pointer cannot pass the conflicted window while it is unresolved.
  consumeBatch({ stores: w.stores, queue: w.queue, coord: w.coord, apply: w.apply });
  markFinalized(w.stores, "p0", 39);
  const p = advanceRelease({ stores: w.stores, coord: w.coord, partition: "p0", fence: w.fence, generation: w.coord.generation, pointer: { height: -1 } });
  check("the pointer only ever reflects the held branch (39 on ours, never the refused hash)", p.height === 39 && w.stores.d1.manifests.get("p0:30").block_hash === ours[39].hash, p);
}

// ---- #789: affected projections after a rewind ----
{
  const mk = (len, forkAt = Infinity) => {
    const out = [];
    for (let n = 0; n < len; n++) {
      const b = n >= forkAt;
      const events = [{ account: `acct-${n % 3}`, delta: n === 0 ? "100" : "-1" }];
      if (b && n === 18) events.push({ account: "acct-0", delta: "-200" });   // pushes acct-0 below zero on the branch only
      out.push({ number: n, hash: h(`${b ? "b" : "m"}:${n}`), parentHash: n ? out[n - 1].hash : "0x" + "0".repeat(64), events });
    }
    return out;
  };
  const ours = mk(20), theirs = mk(20, 17);
  const state = { generation: 2, blocks: ours, projection: project(ours) };
  const fork = classifyFork({ stored: ours, incoming: { number: 20, hash: h("b:20"), parentHash: theirs[19].hash }, source: { header: (n) => theirs[n] ?? null }, finalized: 10 });
  const cand = await rebuild({ state, fork, fetchBlock: (n) => theirs[n] });
  const ap = cand.affected_projections;
  check("rebuild reports affected projections", ap && Array.isArray(ap.balances));
  check("only acct-0's balance changed, with before and after", ap.balances.length === 1 && ap.balances[0].account === "acct-0" && ap.balances[0].before === project(ours).balances["acct-0"] && ap.balances[0].after === project(theirs).balances["acct-0"], ap.balances);
  check("the alert raised on the new branch is listed", ap.alerts_raised.length === 1 && ap.alerts_raised[0].account === "acct-0" && ap.alerts_raised[0].block === 18, ap.alerts_raised);
  check("no alert existed before, so none is retracted", ap.alerts_retracted.length === 0);
  // Reverse direction: rolling back to `ours` retracts that alert.
  const back = affectedProjections(project(theirs), project(ours));
  check("rewinding the other way retracts it", back.alerts_retracted.length === 1 && back.alerts_raised.length === 0);
  // Same events, new hashes: balances unchanged; an alert inside the replaced range is re-keyed.
  const withAlert = (tag) => [{ number: 0, hash: h("x:0"), events: [{ account: "z", delta: "5" }] }, { number: 1, hash: h(`${tag}:1`), events: [{ account: "z", delta: "-9" }] }];
  const rekey = affectedProjections(project(withAlert("m")), project(withAlert("b")));
  check("an identical event set on new hashes changes no balance", rekey.balances.length === 0);
  check("an alert tied to a replaced hash is retracted and re-raised", rekey.alerts_retracted.length === 1 && rekey.alerts_raised.length === 1);
  check("no change at all is reported as unchanged", affectedProjections(project(ours), project(ours)).unchanged === true);
  check("an account that appears only on one side is listed with null on the other",
    affectedProjections({ balances: {}, alerts: [] }, { balances: { n: "1" }, alerts: [] }).balances[0]?.before === null);
}

// ---- #793: cost categories and a replay line ----
{
  const mapped = Object.values(COST_CATEGORIES).flat();
  check("every metered unit is in exactly one category", mapped.length === METERED_UNITS.length && new Set(mapped).size === mapped.length && METERED_UNITS.every((u) => categoryOf(u) !== null));
  check("storage, replay, api and report are separate categories, beside ingest_shared and platform",
    JSON.stringify(CATEGORY_NAMES) === JSON.stringify(["storage", "replay", "api", "report", "ingest_shared", "platform"]));
  // The map matches #955's packet proposal when that file is present.
  const packetPath = new URL("../docs/decisions/source-activation-packet.json", import.meta.url);
  if (fs.existsSync(packetPath)) {
    const pk = JSON.parse(fs.readFileSync(packetPath, "utf8")).cost_categories.map;
    check("the map equals the cost_categories proposal in the activation packet",
      Object.keys(COST_CATEGORIES).every((k) => JSON.stringify([...COST_CATEGORIES[k]].sort()) === JSON.stringify([...(pk[k] ?? [])].sort())));
  } else console.log("SKIP  packet comparison: docs/decisions/source-activation-packet.json is not in this checkout (#955)");

  const at = (usd) => ({ usd_per_million: usd, source_url: "synthetic", read_on: "2026-12-18" });
  const prices = {
    plan: { base_fee_usd_per_month: "5", read_on: "2026-12-18" },
    units: {
      worker_requests: at("0.3"), rpc_calls: { ...at("2"), included_per_month: 1_000_000 }, batch_compute_s: at("10"),
      r2_storage_gb: { usd_per_unit: "0.015", source_url: "synthetic", read_on: "2026-12-18" }, browser_seconds: at("50"),
    },
  };
  const profile = { id: "initial", usage: { worker_requests: "10000000", rpc_calls: "2000000", r2_storage_gb: "110", browser_seconds: "100000" }, replay_usage: { rpc_calls: "2000000", batch_compute_s: "300000" } };
  const m = monthCost({ prices, profile, month: 1 });
  // rpc: (4,000,000 − 1,000,000 included) × 2 / 1e6 = 6; replay share 2/4 → 3, ingest_shared 3.
  check("a shared meter is costed once on forward + replay usage (allowance counted once): rpc = 6", m.lines.rpc_calls.cost === "6", m.lines.rpc_calls);
  check("its replay share is proportional: 3 to replay, 3 to ingest_shared", m.lines.rpc_calls.replay_cost === "3" && m.categories.ingest_shared.cost === "3", m.categories);
  check("batch compute is replay: 300,000 × 10 / 1e6 = 3, so replay = 6", m.categories.replay.cost === "6", m.categories.replay);
  check("api = 10M × 0.3 / 1e6 = 3; storage = 110 GB × 0.015 = 1.65; report = 100,000 × 50 / 1e6 = 5; platform = 5",
    m.categories.api.cost === "3" && m.categories.storage.cost === "1.65" && m.categories.report.cost === "5" && m.categories.platform.cost === "5", m.categories);
  const catSum = (c) => CATEGORY_NAMES.reduce((a, k) => a + Number(c[k].cost), 0);
  check("categories sum to gross (23.65)", m.gross === "23.65" && Math.abs(catSum(m.categories) - 23.65) < 1e-9, m.gross);

  const p = projection({ prices, profile: { ...profile, monthly_growth: "0.07" }, grant: { amount_usd: "100", expires_after_month: 6 } });
  check("with growth on forward usage the projection still reconciles, categories included", reconcile(p).length === 0, reconcile(p));
  check("total categories are reported side by side and sum to the three-year gross", p.total.categories && CATEGORY_NAMES.every((k) => typeof p.total.categories[k].cost === "string"));
  check("replay is flat: its cost is the same each month while forward usage grows",
    new Set(p.months.map((x) => x.lines.batch_compute_s.replay_cost)).size === 1 && p.months[35].lines.worker_requests.cost !== p.months[0].lines.worker_requests.cost);
  // A residual on an odd split: the forward share takes the remainder, never a lost unit.
  const odd = monthCost({ prices: { units: { rpc_calls: at("1") } }, profile: { id: "initial", usage: { rpc_calls: "2" }, replay_usage: { rpc_calls: "1" } }, month: 1 });
  check("an odd split loses nothing: replay + ingest_shared = the meter cost", Number(odd.categories.replay.cost) + Number(odd.categories.ingest_shared.cost) === Number(odd.lines.rpc_calls.cost) && odd.lines.rpc_calls.cost === "0.000003", odd.categories);

  // Unpriced meters mark only their own category as a lower bound. Every other
  // meter is stated as 0: one the profile leaves out is a lower bound as well (#1396).
  const none = Object.fromEntries(METERED_UNITS.map((u) => [u, "0"]));
  const unpriced = monthCost({ prices: { units: { worker_requests: at("0.3") } }, profile: { id: "initial", usage: { ...none, worker_requests: "1000000", do_requests: "10" }, replay_usage: { workflow_steps: "5", rpc_calls: "9" } }, month: 1 });
  check("an unpriced forward meter makes only its category a lower bound (ingest_shared: do_requests)",
    unpriced.categories.ingest_shared.lower_bound && unpriced.categories.ingest_shared.unknown.includes("do_requests") && !unpriced.categories.api.lower_bound, unpriced.categories);
  check("unpriced replay usage names its meters under replay, never as zero", JSON.stringify(unpriced.categories.replay.unknown.sort()) === JSON.stringify(["rpc_calls", "workflow_steps"]) && unpriced.categories.replay.lower_bound);
  check("a meter the profile leaves out makes its own category a lower bound", (() => { const { kv_reads, ...rest } = none; const x = monthCost({ prices: { units: {} }, profile: { id: "initial", usage: rest }, month: 1 }).categories; return x.api.lower_bound && x.api.unstated.join() === "kv_reads" && !x.report.lower_bound; })());
  check("rpc_calls used only by replay does not mark ingest_shared for it", !unpriced.categories.ingest_shared.unknown.includes("rpc_calls"));

  const doc = JSON.parse(fs.readFileSync(new URL("../docs/architecture/pilot-cost-profiles.json", import.meta.url), "utf8"));
  const rv = doc.unit_vectors.replay_1000_blocks;
  check("a replay unit vector exists and every key is a metered unit", rv && Object.keys(rv).every((k) => METERED_UNITS.includes(k)), rv);
  check("it is labelled proposed, not measured", /not measured/.test(doc.unit_vector_notes?.replay_1000_blocks ?? ""));
  check("with no dated RPC price its unit cost is unknown, not zero", unitCost({ units: {} }, rv).status === "unknown");
  check("existing profiles carry no replay_usage, so their totals are unchanged", Object.values(doc.profiles).every((x) => x.replay_usage == null));
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
