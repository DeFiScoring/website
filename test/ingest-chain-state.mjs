// Chain facts as ingested observations (#144): the adapter `chain-state` through the
// scheduler, the contract sink and the real migrations. Simulated chain only; no
// result here says anything about a real node or allows one.
import { readFileSync } from "node:fs";
import { KV } from "./d1.mjs";
import { createChain, createClock } from "./sim/chain.mjs";
import { createWorld } from "./lib/chain-reader-world.mjs";
import { NOW, approvedRecord, bindingOf, seedRegistry } from "./lib/chain-reader-registry.mjs";
import { ADAPTERS } from "../worker/lib/ingest-adapters.js";
import { CHAIN_STATE_READS, PAGE_REQUESTS, createChainStateAdapter, decodeOutputs, plannedReads } from "../worker/lib/ingest-chain-state.js";
import { validateEnvelope } from "../worker/lib/evidence.js";
import { runScheduledIngest } from "../worker/handlers/ingest.js";

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 1500)}`); };

const DEP = "dep_" + "0".repeat(26), OP_DEP = "dep_" + "1".repeat(26), GONE = "dep_" + "2".repeat(26);
const at = (n) => "0x" + String(n).repeat(40).slice(0, 40), TOKEN = at(71), LOCK = at(72), SAFE = at(73), FEED = at(74), HOLDER = at(75), VAULT = at(76), PAIR = at(77);
const w = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, "0"), words = (...v) => "0x" + v.map(w).join("");
const FULL = ["erc20.total_supply", { read: "erc20.balance_of", of: HOLDER }, { read: "timelock.delay", at: LOCK }, { read: "multisig.threshold", at: SAFE }, { read: "feed.latest_answer", at: FEED }];

/** What the contracts answer, by address and selector. */
const answers = () => ({
  [TOKEN]: { "0x18160ddd": words(5_000_000n * 10n ** 6n), "0x313ce567": words(6), "0x70a08231": words(0) },
  [LOCK]: { "0xf27a0c92": words(172_800) },
  [SAFE]: { "0xe75235b8": words(2), "0xa0e67e2b": words(32, 3, at(11), at(12), at(13)) },
  [FEED]: { "0xfeaf968c": words(9, -5n, 100, 101, 9), "0x313ce567": words(8) },
  [VAULT]: { "0x313ce567": words(18), "0x07a2d13a": words(1_050_000) },
  [PAIR]: { "0x3850c7bd": words(2n ** 96n, -120n, 0, 0, 0, 0, 1), "0x1a686502": words(77) },
});

function record(change = () => {}) {
  const r = approvedRecord({ family: "none" });
  for (const row of r.rows) if (row.family === "ingest" && ["ethereum", "optimism"].includes(row.chain)) { row.approved = true; Object.assign(row.uses, { external_rpc: "publish" }); }
  change(r);
  return r;
}

/** A finished world: chain with block 150 final, two nodes, the registry, one source. */
async function scene({ reads = FULL, partitions = [DEP], flags = {}, options = {}, capabilities, sink = "contract", more = {} } = {}) {
  const chains = new Map(["ethereum", "optimism"].map((id, i) => {
    const c = createChain({ seed: "ingest-" + id, networkId: "eip155:" + [1, 10][i], clock: createClock(Math.floor(NOW / 1000) - 2400) });
    c.advance(200); c.finalize(150);
    return [id, c];
  }));
  const world = createWorld({ chains }), contracts = answers(), calls = [];
  const db = await seedRegistry({ chains, family: "ingest", capabilities: capabilities ?? ["latest_block", "finalized_block", "state_at_block"] });
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), ENVIRONMENT: "production", INGEST_ENABLED: "1", INGEST_SUBREQUEST_BUDGET: "1000",
    CHAIN_READER_MODE: "on", CHAIN_READER_FAMILIES: "ingest", CHAIN_READER_CHAINS: "ethereum,optimism", ...flags };
  for (const id of chains.keys()) for (const p of ["fx-a", "fx-b"]) {
    env[bindingOf(`${p}:${id}`)] = world.addNode(`${p}-${id}`, id);
    world.state.node[`${p}-${id}`].callAnswer = (req) => {
      calls.push(req.params);
      return contracts[req.params[0].to.toLowerCase()]?.[req.params[0].data.slice(0, 10)] ?? null;
    };
  }
  const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  await run("INSERT INTO registry_assets (id, asset_kind, status, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator) VALUES (?, 'fungible', 'active', 1, 'steward:fixture', 1, 1, 'steward:fixture', 'fixture')", "ast_" + "0".repeat(26));
  for (const [id, chain, address, status] of [[DEP, "1", TOKEN, "active"], [OP_DEP, "10", TOKEN, "active"], [GONE, "1", LOCK, "withdrawn"]]) {
    await run(`INSERT INTO registry_deployments (id, asset_id, natural_key, chain_namespace, chain_reference, asset_namespace, asset_reference, token_standard, decimals, status, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator)
      VALUES (?, ?, ?, 'eip155', ?, 'erc20', ?, 'erc20', 6, ?, 1, 'steward:fixture', 1, 1, 'steward:fixture', 'fixture')`, id, "ast_" + "0".repeat(26), `eip155:${chain}/erc20:${address}`, chain, address, status);
  }
  const adapter = createChainStateAdapter({ record: record(), clock: () => NOW, ...options });
  const sources = [{ source_id: "fixture-chain-state", adapter: "chain-state", sink, partitions, reads, ...more }];
  let clock = NOW;
  const s = {
    db, env, world, chains, contracts, calls, eth: chains.get("ethereum"), sources,
    nodes: (id = "ethereum") => ["fx-a", "fx-b"].map((p) => world.state.node[`${p}-${id}`]),
    async tick({ adapters = { "chain-state": adapter }, later = 0 } = {}) {
      world.hits.length = 0; clock += later;
      const { log, warn } = console; console.log = console.warn = () => {};
      try { return await runScheduledIngest(env, { waitUntil() {} }, { adapters, sources, now: clock, fetch: world.fetch }); } finally { Object.assign(console, { log, warn }); }
    },
    rows: async () => (await db.prepare("SELECT * FROM observations ORDER BY rowid").all()).results.map((r) => ({ ...r, envelope: JSON.parse(r.envelope_json) })),
    async page(cursor = null, extra = {}) {
      const { log } = console; console.log = () => {};
      try { return await adapter.fetchObservations("fixture-chain-state", partitions[0], cursor, { env, fetch: world.fetch, now: NOW, settings: sources[0], ...extra }); } finally { console.log = log; }
    },
  };
  return s;
}
const part = (r) => r.partitions?.[0] ?? r.report?.[0] ?? r;

/* ---------- a whole cycle ---------- */
{
  const s = await scene(), r = await s.tick(), rows = await s.rows(), final = s.eth.blockByNumber(150), of = (d) => rows.find((x) => x.envelope.dataset === d)?.envelope;
  check("a cycle stores one observation for each read, over several pages", rows.length === 5 && r.outcome === "ok", [r, rows.length]);
  check("every observation carries number and hash of the final block, not of the newest", rows.every(({ envelope: e }) => e.chain_id === 1 && e.block_number === 150 && e.block_hash === final.hash && e.finality === "finalized" && Date.parse(e.observed_at) === final.timestamp * 1000), rows[0]);
  check("every envelope is accepted, and a licence that nobody registered is a warning", rows.every(({ envelope: e }) => { const v = validateEnvelope({ ...e, ingested_at: e.observed_at }); return v.reasons.length === 0 && v.warnings.join() === "raw_ref_pending_196,licence_pending_195"; }), rows[0] && validateEnvelope({ ...rows[0].envelope, ingested_at: rows[0].envelope.observed_at }));
  check("values are the contract's own figures, as text", of("erc20.total_supply")?.value.totalSupply === "5000000000000" && of("erc20.total_supply").value.decimals === "6" && of("timelock.delay@" + LOCK).value.minDelay === "172800"
    && of("multisig.threshold@" + SAFE).value.owners.length === 3 && of("feed.latest_answer@" + FEED).value.answer === "-5", rows.map((x) => x.envelope.value));
  check("an observed zero is stored as an observed zero", of("erc20.balance_of:" + HOLDER)?.status === "observed_zero" && of("erc20.balance_of:" + HOLDER).value.balance === "0" && of("erc20.total_supply").status === "observed", of("erc20.balance_of:" + HOLDER));
  check("only the nodes are asked, every call names the final block, and no locator holds an address of a node", s.world.hits.every((h) => h.host.endsWith(".node.test.invalid")) && s.calls.every((c) => JSON.stringify(c[1]).includes(final.hash) || BigInt(c[1]) === 150n) && rows.every((x) => !/https?:|test\.invalid/.test(x.envelope.locator) && x.envelope.locator.endsWith("block:150 via fx-a:ethereum")), [s.calls[0], rows[0]?.envelope.locator]);
  const again = await s.tick(), after = await s.rows();
  check("a second run at the same block writes nothing new", again.outcome === "ok" && s.world.hits.length > 0 && JSON.stringify(after) === JSON.stringify(rows), [again, after.length]);
  s.nodes()[0].down = true;
  const other = await s.tick();
  check("…also when another endpoint answers: the endpoint is provenance, not a fact", other.outcome === "ok" && (await s.rows()).length === 5, [other, (await s.rows()).length]);
  s.nodes()[0].down = false; s.eth.advance(5); s.eth.finalize(160); s.contracts[TOKEN]["0x18160ddd"] = words(7);
  await s.tick();
  check("a later final block adds rows and changes none", (await s.rows()).length === 10 && JSON.stringify((await s.rows()).slice(0, 5)) === JSON.stringify(rows), (await s.rows()).length);
}
{
  const s = await scene(), p = await s.page(), b = s.eth.blockByNumber(150);
  check("a page names its block, with the parent hash and the chain", JSON.stringify(p.block) === JSON.stringify({ number: 150, hash: b.hash, parent_hash: b.parentHash, chain_id: 1 }) && p.asOf === b.timestamp * 1000, p.block);
  check("a page reports the requests it really made, below its reservation", p.subrequests === s.world.hits.length && p.subrequests > 0 && p.subrequests <= PAGE_REQUESTS, [p.subrequests, s.world.hits.length]);
  const most = [];
  for (const down of [false, true]) { s.nodes()[0].down = down; let cursor = null; do { s.world.hits.length = 0; const q = await s.page(cursor); most.push([q.status, q.subrequests]); cursor = q.nextCursor; } while (cursor); }
  check(`the reservation holds for every page, also after a failover (most: ${Math.max(...most.map((m) => m[1]))} of ${PAGE_REQUESTS})`, most.every(([st, n]) => st === "ok" && n <= PAGE_REQUESTS), most);
  const v = await scene({ reads: [{ read: "vault.share_rate", at: VAULT }, { read: "pool.v3_state", at: PAIR }, { read: "native.balance", of: HOLDER }] }), one = await v.page(), two = await v.page(one.nextCursor);
  check("a share rate asks for one whole share, by the decimals of the vault", one.observations[0]?.envelope.value.assets === "1050000" && v.calls.some((c) => c[0].data === "0x07a2d13a" + w(10n ** 18n)), one);
  check("a pool state decodes a negative tick", one.observations[1]?.envelope.value.tick === "-120" && one.observations[1].envelope.value.liquidity === "77", one.observations[1]);
  check("a native balance is an account balance at the same block", two.observations?.[0]?.envelope.sub_kind === "account_balance" && two.observations[0].envelope.block_number === 150 && /^\d+$/.test(two.observations[0].envelope.value.balance), two);
  const st = await scene({ sink: "staging" }); await st.tick();
  const staged = (await st.db.prepare("SELECT * FROM ingest_staging ORDER BY rowid").all()).results;
  check("the staging sink gets the same figures", staged.length === 5 && staged[0].value === "5000000000000" && staged[1].status === "observed_zero" && staged[1].value === "0", staged.slice(0, 2));
}

/* ---------- nothing is read or stored ---------- */
const nothing = async (name, opts, reason, { before = () => {}, asks = false, disabled = false } = {}) => {
  const s = await scene(opts); await before(s);
  const r = await s.tick(), p = await s.page(), rows = await s.rows();
  check(name, rows.length === 0 && p.status === (disabled ? "disabled" : "unavailable") && p.reason === reason && p.observations.length === 0 && (asks || s.world.hits.length === 0) && r.written !== 5, [p.status, p.reason, rows.length, s.world.hits.length, part(r)]);
  return s;
};
await nothing("reader off: unavailable, reader_off, no request", { flags: { CHAIN_READER_MODE: "off" } }, "reader_off");
await nothing("reader on for other families only: reader_off", { flags: { CHAIN_READER_FAMILIES: "lending" } }, "reader_off");
await nothing("reader in shadow: nothing is compared, so nothing is read", { flags: { CHAIN_READER_MODE: "shadow" } }, "reader_shadow_only");
{
  const s = await scene({ options: { record: undefined } });
  const p = await s.page();
  check("on with the committed record, which nobody approved: nothing is read", p.reason === "reader_shadow_only" && s.world.hits.length === 0, p);
}
await nothing("a chain without an approved finality rule: refused, though the record would allow it", { partitions: [OP_DEP] }, "no_policy", { asks: true });
await nothing("an endpoint that has not verified the final block is not used", { capabilities: ["latest_block", "state_at_block"] }, "no_routable_endpoint");
await nothing("no node answers: unavailable", {}, "unavailable", { asks: true, before: (s) => { for (const n of s.nodes()) n.down = true; } });
await nothing("a failed contract read is unavailable, never 0, and the read before it is not stored", { reads: ["erc20.total_supply", { read: "timelock.delay", at: LOCK }] }, "unavailable", { asks: true, before: (s) => { delete s.contracts[LOCK]["0xf27a0c92"]; } });
for (const [what, data] of [["no data", "0x"], ["half a word", "0x" + "0".repeat(32)], ["a number too large for its type", words(2n ** 200n)]]) {
  const s = await scene({ reads: ["erc20.total_supply"] }); s.contracts[TOKEN]["0x313ce567"] = data;
  const p = await s.page();
  check(`${what} is no answer`, p.status === "unavailable" && p.observations.length === 0, p);
}
{
  // The final block of this source changes its hash from the k-th answer on. A real final block does not; a wrong source can.
  const other = "0x" + "ee".repeat(32), got = [];
  const broken = async (k) => {
    const s = await scene(), hash = s.eth.blockByNumber(150).hash, real = s.world.fetch;
    let n = 0;
    const seen = { changed: false };
    s.world.fetch = async (...a) => {
      const r = await real(...a), text = await r.text(), late = ++n >= k;
      if (late && text.includes(hash)) seen.changed = true;
      return new Response(late ? text.replaceAll(hash, other) : text, { status: r.status, headers: r.headers });
    };
    return { s, hash, seen };
  };
  for (let k = 1; k <= PAGE_REQUESTS; k++) {
    const { s, hash, seen } = await broken(k), p = await s.page(), hashes = new Set([p.block?.hash, ...p.observations.map((o) => o.envelope.block_hash)]);
    got.push(p.status === "ok" ? (hashes.size === 1 && (p.block.hash === other || !seen.changed) ? "one block" : "MIXED") : p.observations.length ? "ROWS" : "unavailable");
  }
  const { s } = await broken(got.indexOf("unavailable") + 1), r = await s.tick();
  check(`the hash of the chosen block changes at any of ${PAGE_REQUESTS} answers of a page: the page is unavailable, or all of it is of one block`, got.every((g) => ["one block", "unavailable"].includes(g)) && got.filter((g) => g === "unavailable").length > 5 && got.at(-1) === "one block", got);
  check("…and nothing of such a page is stored", (await s.rows()).length === 0 && r.outcome === "failed", part(r));
}

{
  // Every node stops answering from the k-th answer on, so each step of a page fails once, the last block read included.
  const got = [];
  for (let k = 1; k <= PAGE_REQUESTS; k++) {
    const s = await scene(), real = s.world.fetch; let n = 0;
    s.world.fetch = async (...a) => { const r = await real(...a); return ++n < k ? r : new Response("{}", { status: 503 }); };
    try { const p = await s.page(); got.push(p.status === "ok" ? "ok" : p.observations.length ? "ROWS" : p.reason ? "unavailable" : "NO REASON"); } catch (e) { got.push("THROWN " + e.message); }
  }
  const first = got.indexOf("ok");
  check("the nodes stop at any answer of a page: unavailable with a reason, never thrown, until the page is complete", first > 5 && got.every((g, i) => g === (i < first ? "unavailable" : "ok")), got);
}

/* ---------- what may be asked ---------- */
await nothing("a read that is not in the list is refused before any request", { reads: ["erc20.total_supply", "erc20.allowance"] }, "unknown_read:erc20.allowance", { disabled: true });
await nothing("…also the name of an object property", { reads: ["constructor"] }, "unknown_read:constructor", { disabled: true });
await nothing("a source without reads is refused", { reads: undefined, more: { reads: [] } }, "no_reads", { disabled: true });
await nothing("a deployment that the registry does not have is refused", { partitions: ["dep_" + "3".repeat(26)] }, "unknown_deployment", { disabled: true });
await nothing("a withdrawn deployment is refused", { partitions: [GONE] }, "deployment_not_active", { disabled: true });
check("a balance without a holder, an address that is none and the same read twice are refused", [["erc20.balance_of"], [{ read: "timelock.delay", at: "0x12" }], [{ read: "erc20.total_supply", of: HOLDER }], ["control.paused", "control.paused"]].every((r) => /^(invalid|duplicate)_read:/.test(plannedReads({ reads: r }).problem)));
{
  const s = await scene(), p = await s.page(null, { backfill: true, settings: null, env: undefined });
  check("a backfill gets no answer and no request: the adapter reads the final block of now", p.status === "unavailable" && p.reason === "no_backfill" && s.world.hits.length === 0, p);
}
{
  const list = JSON.parse(readFileSync("docs/data-contracts/chain-state-inputs.json", "utf8")).rows.filter((r) => r.read.kind === "chain");
  const wrong = Object.entries(CHAIN_STATE_READS).filter(([name, spec]) => {
    const rows = list.filter((r) => r.read.shared_read === name && r.finality === "published" && !r.read.per_contract);
    return !rows.length || !rows.every((r) => JSON.stringify([...(r.read.functions ?? [])].sort()) === JSON.stringify(spec.calls.map((c) => c[0]).sort()));
  });
  check("every read is a shared read of the #1721 list, with exactly its functions, for published facts", wrong.length === 0, wrong.map(([n]) => n));
  const left = [...new Set(list.filter((r) => r.finality === "published" && r.read.operation === "callAt" && !r.read.per_contract && !CHAIN_STATE_READS[r.read.shared_read]).map((r) => r.read.shared_read))].sort();
  const doc = readFileSync("docs/data-contracts/ingest.md", "utf8");
  check(`the contract page names the ${left.length} fixed contract reads that are still missing`, left.every((n) => doc.includes("`" + n + "`")), left.filter((n) => !doc.includes("`" + n + "`")));
}
check("answers of another form give nothing", decodeOutputs(["paused:bool"], words(2)) === undefined && decodeOutputs(["a:address"], words(2n ** 161n)) === undefined && decodeOutputs(["owners:address[]"], words(32, 4, 1)) === undefined && decodeOutputs(["owners:address[]"], words(32)) === undefined
  && decodeOutputs(["owners:address[]"], words(32, 0)).owners.length === 0 && decodeOutputs(["tick:int24"], words(2n ** 30n)) === undefined && decodeOutputs(["paused:bool"], words(1)).paused === true);

/* ---------- budget and cursor ---------- */
{
  const s = await scene({ flags: { INGEST_SUBREQUEST_BUDGET: String(PAGE_REQUESTS) } }), first = await s.tick(), stored = (await s.rows()).length;
  check("the run stops at its budget with part of the cycle stored", first.outcome === "aborted" && stored === 2 && s.world.hits.length <= PAGE_REQUESTS, [first, stored, s.world.hits.length]);
  let n = 1; while ((await s.rows()).length < 5 && n < 6) { await s.tick(); n++; }
  const rows = await s.rows();
  check("…and the next runs go on from the cursor until the cycle is complete, each read once", rows.length === 5 && n === 3 && new Set(rows.map((r) => r.envelope.dataset)).size === 5, [rows.length, n]);
  const p = await s.page("erc20.gone");
  check("a cursor whose read left the list starts the cycle again", p.observations[0]?.quantity === "erc20.total_supply", p.reason);
}
{
  const s = await scene(); for (const n of s.nodes()) n.down = true;
  const bad = await s.tick(); for (const n of s.nodes()) n.down = false;
  const waits = await s.tick(), later = await s.tick({ later: 301_000 });
  check("after a failure the partition waits, then reads again and stores everything once", bad.outcome === "failed" && waits.outcome !== "failed" && later.outcome === "ok" && (await s.rows()).length === 5, [bad.outcome, waits, later.outcome]);
}
check("the scheduler knows the adapter, and ingestion stays off in wrangler.jsonc", ADAPTERS["chain-state"]?.id === "chain-state" && /"INGEST_ENABLED":\s*"0"/.test(readFileSync("wrangler.jsonc", "utf8")) && !/CHAIN_READER_MODE/.test(readFileSync("wrangler.jsonc", "utf8")));

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed (simulated chain only)`);
process.exitCode = passed === results.length ? 0 : 1;
