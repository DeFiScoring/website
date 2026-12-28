// Runtime chain reader (NODE-02, NODE-04, #212) and the source-mode record it
// obeys (NODE-01, #115). Offline: endpoints are the fixture chain of test/sim,
// the registry is the real migrations on node:sqlite. Synthetic data only.
//   node --no-warnings test/chain-reader.mjs
import fs from "node:fs";
import * as iface from "../worker/lib/chain/interface.js";
import { chainReader, permittedPlan, shadowCompare, sourceClass, READER_LIMITS } from "../worker/lib/chain/reader.js";
import { validatePolicy } from "../worker/lib/chain/finality.js";
import { fingerprint } from "../worker/lib/chain/credentials.js";
import { ALL_CHAIN_IDS } from "../worker/lib/chains.js";
import { checkSourceModes, renderSourceModes } from "../scripts/rating-source-modes.mjs";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { D1 } from "./d1.mjs";
import { approvedRecord, seedRegistry } from "./lib/chain-reader-registry.mjs";
import { lendingChecks } from "./lib/chain-reader-lending-checks.mjs";

let pass = 0, total = 0;
const check = (name, ok, detail) => {
  total++; if (ok) pass++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 700)}`}`);
};
const read = (f) => fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
const clone = (x) => JSON.parse(JSON.stringify(x));

/* ---------- the record (NODE-01) ---------- */
const RECORD = JSON.parse(read("docs/decisions/rating-source-modes.json"));
const ADMISSION = JSON.parse(read("docs/decisions/cloudflare-network-admission.json"));
const codes = (r) => checkSourceModes(r, { admission: ADMISSION }).map((p) => p.code);
{
  check(`record: ${Object.keys(RECORD.families).length} families on all ${ALL_CHAIN_IDS.length} chains, every cell present and valid`, codes(RECORD).length === 0 && RECORD.rows.length === Object.keys(RECORD.families).length * 11, codes(RECORD));
  const approved = RECORD.rows.filter((r) => r.approved);
  check("record: the owner approved one row, control events on Ethereum from our own nodes; every other row is a proposal and no question is answered",
    RECORD.status === "approved" && RECORD.approval.on === "2026-12-28" && approved.length === 1 && approved[0].family === "control_events" && approved[0].chain === "ethereum" &&
    Object.entries(approved[0].uses).filter(([, v]) => v === "publish").map(([k]) => k).join() === "self_hosted_node" && RECORD.questions.every((q) => q.answer === null), approved);
  const plans = RECORD.rows.map((r) => [r, permittedPlan(RECORD, r.family, r.chain, "on")]);
  check("record: so no other family or chain can leave shadow", plans.filter(([, p]) => p?.mode === "on").map(([r]) => r.family + "|" + r.chain).join() === "control_events|ethereum");
  const nothing = { ...clone(RECORD), status: "proposed", approval: null, rows: RECORD.rows.map((r) => ({ ...r, approved: false })) };
  check("record: the committed view is current, names the approved row, and a record without one says so", read("docs/decisions/rating-source-modes.md") === renderSourceModes(RECORD) &&
    renderSourceModes(RECORD).includes("Approved: **control_events on ethereum**") && codes(nothing).length === 0 && /Nothing in this record is approved/.test(renderSourceModes(nothing)));
  const linked = (value) => value === "docs/decisions/rating-source-modes.json";
  check("record: decision D02 and the data plane record link to it", linked(JSON.parse(read("docs/decisions/source-activation-packet.json")).decisions.find((d) => d.id === "D02-strict-mode-adoption").see) && linked(JSON.parse(read("docs/architecture/data-plane.json")).node_independence.sources_per_rating));
  const edit = (fn) => { const r = clone(RECORD); fn(r); return codes(r); };
  const cell = (r, f, c) => r.rows.find((x) => x.family === f && x.chain === c);
  const cases = {
    missing_cell: edit((r) => r.rows.splice(3, 1)),
    duplicate_cell: edit((r) => r.rows.push(clone(r.rows[0]))),
    source_forbidden_by_strict_mode: edit((r) => { cell(r, "lending_pilot", "ethereum").uses.self_hosted_node = "shadow"; }),
    strict_source_outside_strict_mode: edit((r) => { cell(r, "lending", "ethereum").uses.strict_gateway = "shadow"; }),
    strict_network_blocked: edit((r) => { cell(r, "lending_pilot", "base").uses.strict_gateway = "shadow"; }),
    strict_network_not_admitted: edit((r) => { cell(r, "lending_pilot", "ethereum").uses.strict_gateway = "publish"; }),
    approved_without_decision: edit((r) => { r.status = "proposed"; r.approval = null; }),
    none_without_reason: edit((r) => { delete cell(r, "gas", "base").reason; }),
    approval: edit((r) => { r.approval = null; }),
    invalid_uses: edit((r) => { r.rows[0].uses.managed_provider = "yes"; }),
  };
  check(`record: ${Object.keys(cases).length} wrong records are refused, each with its own code`, Object.entries(cases).every(([k, v]) => v.includes(k)), cases);
}

/* ---------- a registry with two fixture endpoints on Ethereum ---------- */
const A = "0x" + "aa".repeat(20);
const chain = createChain({ seed: "chain-reader", networkId: "eip155:1" });
chain.mint(A, 500n); chain.advance(3);
const TOKEN = chain.token.address, BALANCE = "0x70a08231" + A.slice(2).padStart(64, "0");
const LEGACY = "0x" + (500n).toString(16).padStart(64, "0");
const chains = new Map([["ethereum", chain]]);
const db = await seedRegistry({ chains });
const FLAGS = { CHAIN_READER_MODE: "on", CHAIN_READER_FAMILIES: "lending", CHAIN_READER_CHAINS: "ethereum", ENVIRONMENT: "production" };
const APPROVED = approvedRecord();
const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };

/** A reader whose endpoints are simulated views of the chain; `views` sets their behaviour. */
async function mk({ flags = {}, views = {}, database = db, record = APPROVED, wrap = (x) => x, ...rest } = {}) {
  const lines = [], ends = {};
  const reader = await chainReader({ ...FLAGS, HEALTH_DB: database, ...flags }, {
    family: "lending", record, log: (l) => lines.push(l),
    buildAdapter: (e) => { ends[e.id] = createEndpoint(chain, { id: e.id, ...(views[e.provider_id] || {}) }); return wrap(createSimulator205Adapter(iface, ends[e.id], { expected })); },
    ...rest,
  });
  return { reader, lines, ends };
}
const countingDb = (d) => { const o = { n: 0, prepare(q) { o.n++; return d.prepare(q); } }; return o; };
const legacyOf = (value = LEGACY, tier = "legacy_etherscan") => { const f = async (served) => { f.calls++; if (value !== null) served(tier); return value; }; f.calls = 0; return f; };

/* ---------- off ---------- */
{
  const spy = countingDb(db);
  const cases = [
    [{ ENVIRONMENT: undefined }, "environment_unset"], [{ CHAIN_READER_MODE: undefined }, "flag_off"], [{ CHAIN_READER_MODE: "off" }, "flag_off"],
    [{ CHAIN_READER_MODE: "ON" }, "unknown_mode"], [{ CHAIN_READER_MODE: "true" }, "unknown_mode"], [{ CHAIN_READER_MODE: "" }, "unknown_mode"],
    [{ CHAIN_READER_FAMILIES: undefined }, "family_not_listed"], [{ CHAIN_READER_FAMILIES: "wallet_score,alerts" }, "family_not_listed"], [{ CHAIN_READER_FAMILIES: "lending_pilot" }, "family_not_listed"],
    [{ CHAIN_READER_CHAINS: undefined }, "no_chain_listed"], [{ CHAIN_READER_CHAINS: "atlantis" }, "no_chain_listed"],
    [{ CHAIN_READER_CHAINS: "zksync,bnb" }, "not_permitted"],
  ];
  const got = [];
  for (const [flags, want] of cases) { const { reader } = await mk({ flags, database: spy }); got.push([want, reader]); }
  check("off: an absent or unknown flag, an unlisted family or chain, and a cell of the record that says none all answer { mode: off } with a reason", got.every(([want, r]) => r.mode === "off" && r.reason === want && Object.keys(r).join() === "mode,reason"), got);
  check("off: none of these makes a database read", spy.n === 0, spy.n);
  const strict = await mk({ flags: { CHAIN_READER_FAMILIES: "lending_pilot" }, family: "lending_pilot", record: RECORD });
  check("off: a strict-mode family is never read by this reader, even when it is listed", strict.reader.mode === "off" && strict.reader.reason === "not_permitted", strict.reader);
  check("off: without a database binding", (await mk({ database: null })).reader.reason === "no_database");
}
{
  const noRegistry = { prepare() { return { all: async () => { throw new Error("D1_ERROR: no such table: chains: SQLITE_ERROR"); }, first: async () => null }; } };
  const old = new D1("./migrations"); old.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE routing_active");
  const broken = { prepare() { return { all: async () => { throw new Error("D1_ERROR: internal error"); }, first: async () => null }; } };
  const slow = { prepare: () => ({ all: () => new Promise(() => {}), first: () => new Promise(() => {}) }) };
  const why = [];
  for (const database of [noRegistry, old, broken, slow]) why.push((await mk({ database, limits: { loadMs: 40 } })).reader);
  check("off: a schema without the registry or the routing tables, a failing database and a slow one", why.every((r) => r.mode === "off") && why.map((r) => r.reason).join() === "migration_not_applied,migration_not_applied,registry_unavailable,registry_timeout", why);
}

/* ---------- the record caps the flag ---------- */
{
  const { reader } = await mk({ record: RECORD });
  check("on, while the record is only proposed: the reader runs in shadow and says why", reader.mode === "shadow" && reader.modeOf("ethereum") === "shadow" && reader.reason === "record_not_approved", reader.mode);
  const half = clone(APPROVED); half.rows.find((r) => r.family === "lending" && r.chain === "ethereum").approved = false;
  const plans = [permittedPlan(half, "lending", "ethereum", "on"), permittedPlan(approvedRecord({ uses: { external_rpc: "shadow", managed_provider: "none" } }), "lending", "ethereum", "on"), permittedPlan(APPROVED, "lending", "bnb", "on"), permittedPlan(null, "lending", "ethereum", "on")];
  check("on needs the record and the row approved, and a source that may be published", plans[0].mode === "shadow" && plans[1].mode === "shadow" && plans[1].reason === "shadow_only" && plans[2] === null && plans[3] === null, plans);
  const owner = await seedRegistry({ chains, owner: "designated_owner" });
  const { reader: r2, ends } = await mk({ database: owner, views: { "fx-a": { connected: false } } });
  const v = await r2.callLatest("ethereum", TOKEN, BALANCE);
  check("on: a node of the owner that the record allows in shadow only is never asked for a published value", !v.ok && !ends["fx-b:ethereum"] && !!ends["fx-a:ethereum"], v);
  const byHosting = {};
  for (const hosting of ["on_prem", "private_vm", "external_rpc", null]) {
    const hosted = await seedRegistry({ chains });
    await hosted.prepare("UPDATE provider_endpoints SET hosting = ? WHERE id = 'fx-a:ethereum'").bind(hosting).run();
    const one = await mk({ database: hosted });
    byHosting[hosting] = [await one.reader.call("ethereum", TOKEN, BALANCE, legacyOf()), one.reader.sourceOf("ethereum").source.effective, !!one.ends["fx-a:ethereum"]];
  }
  check("on: an endpoint hosted on_prem or private_vm is a node of the owner whatever its provider row says, so it is not asked while that source is shadow only",
    ["on_prem", "private_vm"].every((h) => byHosting[h].join() === [LEGACY, "fx-b:ethereum", false].join()) && ["external_rpc", null].every((h) => byHosting[h].join() === [LEGACY, "fx-a:ethereum", true].join()), byHosting);
  const p = { kind: "https_rpc", owner_class: "third_party" };
  check("sourceClass: the owner's node by owner class or by hosting, for every provider kind", sourceClass(p, {}) === "external_rpc" && sourceClass({ ...p, kind: "managed" }, {}) === "managed_provider"
    && sourceClass({ ...p, owner_class: "designated_owner" }, { hosting: "external_rpc" }) === "self_hosted_node" && sourceClass({ ...p, kind: "managed" }, { hosting: "on_prem" }) === "self_hosted_node");
  check("record: a node of the owner behind RPC_URL_<chainId> is self_hosted_node, so the two sources do not overlap", /RPC_URL_<chainId>.*only when.*not.*owner/.test(RECORD.sources.external_rpc) && /whatever binding/.test(RECORD.sources.self_hosted_node), RECORD.sources);
}

/* ---------- on ---------- */
{
  const { reader, ends, lines } = await mk();
  const legacy = legacyOf("0xdead");
  const v = await reader.call("ethereum", TOKEN, BALANCE, legacy);
  check("on: the routed value is used, the legacy path is not called, and the source is the endpoint", v === LEGACY && legacy.calls === 0 && JSON.stringify(reader.sourceOf("ethereum")) === '{"source":{"requested":"chain_reader","effective":"fx-a:ethereum"}}' && lines.length === 0, [v, reader.sourceOf("ethereum"), lines]);
  await Promise.all([1, 2, 3].map(() => reader.call("ethereum", TOKEN, BALANCE, legacy)));
  check("on: the head is read once per chain and request", ends["fx-a:ethereum"].stats.byOp.head === 1, ends["fx-a:ethereum"].stats);
  check("on: a chain that is not listed keeps the legacy path and gets no source", (await reader.call("base", TOKEN, BALANCE, legacy)) === "0xdead" && reader.sourceOf("base") === null && reader.modeOf("base") === "off" && (await reader.read("base", "getHead", { tag: "latest" })).reason === "not_permitted");
  const a = await reader.adapterFor("ethereum", "state_at_block"), none = await reader.adapterFor("ethereum", "logs");
  check("adapterFor: the adapter the active revision asks first; null for a capability nobody verified and for a chain that is not on", a?.id === "fx-a:ethereum" && none === null && (await reader.adapterFor("base", "state_at_block")) === null && (await (await mk({ record: RECORD })).reader.adapterFor("ethereum", "state_at_block")) === null, [a?.id, none]);

  const standby = await mk({ views: { "fx-a": { connected: false } } });
  const sv = await standby.reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xdead"));
  check("on: when the primary is down the standby answers, and the source says so", sv === LEGACY && standby.reader.sourceOf("ethereum").source.effective === "fx-b:ethereum", standby.reader.trace());
}
{
  const hang = (a) => ({ ...a, callAt: () => new Promise(() => {}) });
  const wrong = { wrongNetwork: true };
  const unpublished = await seedRegistry({ chains, publish: false });
  const empty = new D1("./migrations");
  const cases = [
    ["unavailable", { views: { "fx-a": { connected: false }, "fx-b": { connected: false } } }],
    ["wrong_network", { views: { "fx-a": wrong, "fx-b": wrong } }],
    ["timeout", { wrap: hang, limits: { readMs: 40 } }],
    ["no_routable_endpoint", { database: empty }],
    ["no_routing_revision", { database: unpublished }],
    ["no_routable_endpoint", { isHealthy: () => false }],
    ["empty_answer", { wrap: (a) => ({ ...a, callAt: async (r) => ({ ...(await a.callAt(r)), value: "0x" }) }) }],
    ["read_limit", { limits: { maxReads: 1 } }],
    ["time_limit", { limits: { totalMs: 0 } }],
  ];
  const out = [];
  for (const [want, opts] of cases) {
    const { reader, lines } = await mk(opts), legacy = legacyOf();
    const t = Date.now(), values = [await reader.call("ethereum", TOKEN, BALANCE, legacy), await reader.call("ethereum", TOKEN, BALANCE, legacy)];
    const s = reader.sourceOf("ethereum");
    out.push({ want, ok: values.every((v) => v === LEGACY) && legacy.calls === 2 && s.source.effective === "legacy_etherscan" && s.source.reason === want
      && lines.filter((l) => l.event === "chain_reader_fallback").length === 1 && lines.find((l) => l.event === "chain_reader_fallback").reason === want && Date.now() - t < 1500, s, lines });
  }
  check(`on: ${cases.length} kinds of failure give the legacy value with their reason, logged once per chain (${[...new Set(cases.map((c) => c[0]))].join(", ")})`, out.every((o) => o.ok), out.filter((o) => !o.ok));

  const w = await mk({ views: { "fx-a": wrong } });
  const v = await w.reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xdead"));
  const used = w.ends["fx-a:ethereum"].stats.byOp;
  check("on: an endpoint that answers for another network is never used: it is asked for its identity only, and the standby answers", v === LEGACY && w.reader.sourceOf("ethereum").source.effective === "fx-b:ethereum" && Object.keys(used).join() === "identity" && w.lines.some((l) => l.event === "chain_reader_wrong_network" && l.endpoint_id === "fx-a:ethereum"), [v, used, w.lines]);

  const nothing = await mk({ views: { "fx-a": { connected: false }, "fx-b": { connected: false } } });
  const nv = await nothing.reader.call("ethereum", TOKEN, BALANCE, legacyOf(null));
  check("on: when neither the reader nor the legacy path answers, the value stays null and the source is none", nv === null && nothing.reader.sourceOf("ethereum").source.effective === "none", nothing.reader.trace());
  const pub = await mk({ database: empty });
  await pub.reader.call("ethereum", TOKEN, BALANCE, legacyOf(LEGACY, "legacy_etherscan"));
  await pub.reader.call("ethereum", TOKEN, BALANCE, legacyOf(LEGACY, "legacy_public"));
  const ps = pub.reader.sourceOf("ethereum");
  check("on: a chain with one answer from the public RPC names that source and is marked unverified", ps.source.effective === "legacy_public" && ps.source.mixed === true && ps.unverified_source === true, ps);

  const batch = await mk();
  const calls = [{ to: TOKEN, data: BALANCE }, { to: TOKEN, data: "0x313ce567" }];
  const good = await batch.reader.callMany("ethereum", calls, async () => { throw new Error("not reached"); });
  const bad = await batch.reader.callMany("ethereum", [...calls, { to: TOKEN, data: "0xffffffff" }], async (served) => { served("legacy_etherscan"); return ["L", "L", "L"]; });
  check("on: a batch is answered whole by the reader or whole by the legacy path, never half and half", good.length === 2 && good[0] === LEGACY && bad.join() === "L,L,L" && batch.reader.sourceOf("ethereum").source.mixed === true, [good, bad]);
  let threw = null;
  try { await nothing.reader.callMany("ethereum", calls, async () => { throw new Error("legacy batch failed"); }); } catch (e) { threw = e.message; }
  check("on: a legacy path that throws still throws", threw === "legacy batch failed", threw);
}

/* ---------- one block for all answers of a request ---------- */
{
  // A chain of its own: replacing its last blocks changes no other check.
  const forked = async (seed) => {
    const c = createChain({ seed, networkId: "eip155:1" });
    c.mint(A, 500n); c.advance(3);
    const m = await mk({ database: await seedRegistry({ chains: new Map([["ethereum", c]]) }), buildAdapter: (e) => createSimulator205Adapter(iface, createEndpoint(c, { id: e.id }), { expected: { networkId: c.networkId, genesisHash: c.genesisHash } }) });
    return { ...m, c, data: [{ to: c.token.address, data: BALANCE }, { to: c.token.address, data: "0x313ce567" }] };
  };
  const { reader, lines, c, data } = await forked("one-block"), read1 = (r, l) => r.call("ethereum", data[0].to, data[0].data, l);
  check("trace: nothing is read yet", reader.trace().ethereum.read_status === "not_read" && reader.trace().ethereum.block === null, reader.trace());
  const first = c.head, v1 = await read1(reader, legacyOf("0xdead")), t1 = reader.trace().ethereum;
  check("trace: the number, the hash and the finality of the block, and that every read was answered at it", v1 === LEGACY && t1.read_status === "complete" && JSON.stringify(t1.block) === JSON.stringify({ number: first.number, hash: first.hash, finality: "latest" }), t1);
  c.reorg(2);
  const v2 = await read1(reader, legacyOf("0xbeef")), t2 = reader.trace().ethereum;
  check("on: after a reorg between two reads the answer of the new block does not join the first one: the present path answers, and the reason is block_replaced",
    c.head.number === first.number && c.head.hash !== first.hash && v2 === "0xbeef" && t2.source.reason === "block_replaced" && t2.source.mixed === true && t2.read_status === "mixed", t2);
  await read1(reader, legacyOf("0xbeef"));
  check("on: the chain is not asked again in that request, and the reason is logged once", lines.filter((l) => l.reason === "block_replaced").length === 1 && reader.sourceOf("ethereum").source.reason === "block_replaced", lines);
  const next = await forked("one-block-batch"), calls = next.data;
  await next.reader.callMany("ethereum", calls, async () => ["L", "L"]);
  next.c.reorg(1);
  check("on: a batch after a reorg comes whole from the present path", (await next.reader.callMany("ethereum", calls, async (served) => { served("legacy_node"); return ["L", "L"]; })).join() === "L,L");

  // Two endpoints that are both up and disagree about the newest block.
  const other = createChain({ seed: "one-block-other", networkId: "eip155:1" });
  let n = 0;
  const swap = await mk({ wrap: (a) => ({ ...a, callAt: async (q) => { const r = await a.callAt(q); return n++ ? { ...r, block: { number: r.block.number, hash: other.genesisHash } } : r; } }) });
  const same = await swap.reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xdead")), fork = await swap.reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xbeef"));
  check("on: an answer from another fork at the same number is refused", same === LEGACY && fork === "0xbeef" && swap.reader.sourceOf("ethereum").source.reason === "block_replaced", swap.reader.trace());

  const sh = await forked("one-block-shadow"), shadow = await mk({ flags: { CHAIN_READER_MODE: "shadow" }, wrap: (a) => ({ ...a, callAt: async (q) => { const r = await a.callAt(q); return { ...r, block: { ...r.block, hash: sh.c.genesisHash } }; } }) });
  const sv = await shadow.reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xdead")); await shadow.reader.settle();
  check("shadow: a replaced block is no comparison, neither a match nor a mismatch, and the present value stands", sv === "0xdead" && shadow.lines.length === 1 && shadow.lines[0].match === null && shadow.lines[0].reason === "block_replaced", shadow.lines);

  const half = await mk({ limits: { maxReads: 2 } });
  await half.reader.call("ethereum", TOKEN, BALANCE, legacyOf());
  await half.reader.call("ethereum", TOKEN, BALANCE, legacyOf(null));
  const holes = await mk({ limits: { maxReads: 0 } });
  const hv = await holes.reader.callMany("ethereum", [{ to: TOKEN, data: BALANCE }, { to: TOKEN, data: "0x313ce567" }], async (served) => { served("legacy_node"); return [LEGACY, null]; });
  check("trace: a batch of the present path in which one call failed is partial, not mixed", hv[1] === null && holes.reader.trace().ethereum.read_status === "partial", holes.reader.trace());
  const none = await mk({ database: new D1("./migrations") });
  let threw = null;
  try { await none.reader.call("ethereum", TOKEN, BALANCE, async () => { throw new Error("present path down"); }); } catch (e) { threw = e.message; }
  check("trace: a read that nobody answered makes the chain partial, or failed when nothing was answered; never complete", half.reader.trace().ethereum.read_status === "partial" && none.reader.trace().ethereum.read_status === "failed" && threw === "present path down", [half.reader.trace(), none.reader.trace(), threw]);
}

/* ---------- published reads need an approved finality rule ---------- */
{
  // Fixture values. No chain has a stored rule, and none is proposed here.
  const rule = (o = {}) => validatePolicy({ chain_id: "ethereum", method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture rule", status: "approved", approved_by: "fixture", approved_at: 1, ...o });
  const c = createChain({ seed: "published", networkId: "eip155:1" });
  c.mint(A, 500n); c.advance(6); c.finalize(2);
  c.mint(A, 7n); c.advance(1); // newer than the final block: a published read must not see it
  const database = await seedRegistry({ chains: new Map([["ethereum", c]]), capabilities: ["latest_block", "finalized_block", "state_at_block"] }), data = { to: c.token.address, data: BALANCE };
  const ask = async (readClass, policy, cfg = {}) => {
    const m = await mk({ database, readClass, ...(policy === undefined ? {} : { finalityPolicies: new Map([["ethereum", policy]]) }), buildAdapter: (e) => createSimulator205Adapter(iface, createEndpoint(c, { id: e.id, ...cfg }), { expected: { networkId: c.networkId, genesisHash: c.genesisHash } }) });
    return { v: await m.reader.call("ethereum", data.to, data.data, legacyOf("0xdead")), t: m.reader.trace().ethereum };
  };
  const tag = await ask("published", rule()), deep = await ask("published", rule({ method: "confirmation_depth", depth: 3 })), newest = await ask("interactive");
  check("published: the answer is the one of the finalized block, not of the newest", BigInt(tag.v) === 500n && tag.t.block.number === 2 && tag.t.block.finality === "finalized_tag" && BigInt(newest.v) === 507n && newest.t.block.finality === "latest", [tag, newest]);
  check("published: a rule by depth reads that many blocks below the head", BigInt(deep.v) === 500n && deep.t.block.number === c.head.number - 3 && deep.t.block.finality === "confirmation_depth", deep);
  const refusals = {
    no_policy: await ask("published"), policy_draft: await ask("published", rule({ status: "draft", approved_by: undefined, approved_at: undefined })),
    policy_suspended: await ask("published", rule({ status: "suspended" })), policy_of_another_chain: await ask("published", rule({ chain_id: "base" })),
  };
  check(`published: refused without an approved rule of that chain (${Object.keys(refusals).join(", ")})`, Object.entries(refusals).every(([why, { v, t }]) => v === "0xdead" && t.source.reason === why && t.block === null), refusals);
  const noTag = await ask("published", rule(), { capabilities: { finalized_block: false } });
  check("published: an endpoint that knows no finalized block does not answer with its newest one", noTag.v === "0xdead" && noTag.t.block === null, noTag);
}

/* ---------- an endpoint whose provider needs a credential ---------- */
{
  // `row` is the credential of fx-a:ethereum: null for none, else the state it reaches and the secret it names.
  const declared = async (row) => {
    const d = await seedRegistry({ chains });
    await d.prepare("UPDATE providers SET credential_ref = 'cred:FX_A' WHERE id = 'fx-a'").bind().run();
    if (row) {
      await d.prepare("INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, fingerprint, state, created_by, created_at, verified_at, expires_at) VALUES ('cred:FX_A', 'fx-a:ethereum', 'FX_SECRET', 'fixture', ?, 'pending_verification', 'fx', 0, 0, ?)").bind(fingerprint("synthetic-value"), row.expires ?? null).run();
      for (const state of row.states) await d.prepare("UPDATE chain_credentials SET state = ? WHERE ref = 'cred:FX_A'").bind(state).run();
    }
    return d;
  };
  const secret = { FX_SECRET: "synthetic-value" };
  const cases = { none: [null, {}], pending: [{ states: [] }, secret], revoked: [{ states: ["revoked"] }, secret], expired: [{ states: ["active"], expires: 1 }, secret], "secret missing": [{ states: ["active"] }, {}] };
  const alone = { "fx-b": { connected: false } }, bad = [];
  for (const [name, [row, flags]] of Object.entries(cases)) {
    const database = await declared(row);
    await database.prepare("UPDATE provider_endpoints SET enrollment_state = 'quarantined', traffic_bps = 0 WHERE id = 'fx-b:ethereum'").bind().run();
    const { reader, ends } = await mk({ database, flags });
    const v = await reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xdead")), s = reader.sourceOf("ethereum").source;
    if (v !== "0xdead" || s.effective !== "legacy_etherscan" || s.reason !== "no_routable_endpoint" || (ends["fx-a:ethereum"]?.stats.requests ?? 0) !== 0) bad.push([name, v, s]);
  }
  check(`on: an endpoint whose provider declares a credential is not asked without a usable one (${Object.keys(cases).join(", ")}): the legacy value, no_routable_endpoint`, bad.length === 0, bad);
  const next = await mk({ database: await declared(null) });
  check("on: the standby, which declares none, answers in its place", (await next.reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xdead"))) === LEGACY && next.reader.sourceOf("ethereum").source.effective === "fx-b:ethereum", next.reader.trace());
  const good = await mk({ database: await declared({ states: ["active"] }), flags: secret, views: alone });
  check("on: with a usable credential it is asked", (await good.reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xdead"))) === LEGACY && good.reader.sourceOf("ethereum").source.effective === "fx-a:ethereum" && !JSON.stringify([good.reader.trace(), good.lines]).includes("synthetic-value"), good.reader.trace());
}

/* ---------- shadow ---------- */
{
  const order = [];
  // This generator leaves the queue in the order it was filled.
  const { reader, lines, ends } = await mk({ flags: { CHAIN_READER_MODE: "shadow" }, random: () => 0.999 });
  const v = await reader.call("ethereum", TOKEN, BALANCE, async () => { order.push("legacy"); return LEGACY; });
  const before = ends["fx-a:ethereum"]?.stats.requests ?? 0;
  const m = await reader.call("ethereum", TOKEN, BALANCE, legacyOf("0xdead"));
  await reader.settle();
  const shadow = lines.filter((l) => l.event === "chain_reader_shadow");
  check("shadow: the legacy value is returned on a match and on a mismatch, and no endpoint is asked before it is", v === LEGACY && m === "0xdead" && before === 0 && reader.sourceOf("ethereum") === null, [v, m, before]);
  check("shadow: one log line per comparison, with match, endpoint and latency", shadow.length === 2 && shadow.map((l) => l.match).join() === "true,false" && shadow.every((l) => l.endpoint_id === "fx-a:ethereum" && Number.isFinite(l.latency_ms) && l.chain === "ethereum"), shadow);
  check("shadow: no log line holds an address, call data or an answer", !/aa{8,}|0x[0-9a-f]{9,}/i.test(JSON.stringify(lines)), lines);

  const slow = await mk({ flags: { CHAIN_READER_MODE: "shadow" }, wrap: (a) => ({ ...a, callAt: () => new Promise(() => {}) }), limits: { shadowMs: 80 } });
  const t = Date.now(), vals = [];
  for (let i = 0; i < 12; i++) vals.push(await slow.reader.call("ethereum", TOKEN, BALANCE, legacyOf()));
  const legacyMs = Date.now() - t;
  await slow.reader.settle();
  const all = Date.now() - t;
  check(`shadow: twelve reads against an endpoint that never answers add one bound, not twelve (bound 80 ms, took ${all} ms)`, vals.every((x) => x === LEGACY) && legacyMs < 400 && all < 700 && slow.lines.some((l) => l.reason === "timeout"), [legacyMs, all, slow.lines]);
  const dead = await mk({ flags: { CHAIN_READER_MODE: "shadow" }, views: { "fx-a": { connected: false }, "fx-b": { connected: false } } });
  const dv = await dead.reader.call("ethereum", TOKEN, BALANCE, legacyOf()); await dead.reader.settle();
  check("shadow: a reader error is logged and the legacy value stands", dv === LEGACY && dead.lines.length === 1 && dead.lines[0].match === null && dead.lines[0].reason === "unavailable", dead.lines);
  const many = await mk({ flags: { CHAIN_READER_MODE: "shadow" }, limits: { maxShadowReads: 4 } });
  for (let i = 0; i < 9; i++) await many.reader.call("ethereum", TOKEN, BALANCE, legacyOf());
  await many.reader.settle();
  check("shadow: at most the allowed number of routed reads leaves, and what was skipped is counted", many.ends["fx-a:ethereum"].stats.byOp.call <= 4 && many.lines.some((l) => l.event === "chain_reader_shadow_skipped" && l.skipped > 0 && l.reason === "read_limit"), many.lines);
}
{
  const lines = [], log = (l) => lines.push(l);
  const vals = [
    await shadowCompare("x", async () => 7, async () => ({ ok: true, value: 7, endpointId: "e" }), { log }),
    await shadowCompare("x", async () => 7, async () => ({ ok: true, value: 8, endpointId: "e" }), { log }),
    await shadowCompare("x", async () => 7, async () => { throw new Error("secret detail"); }, { log }),
    await shadowCompare("x", async () => 7, () => new Promise(() => {}), { log, boundMs: 20 }),
    await shadowCompare("x", async () => 7, async () => ({ ok: true, value: 7 }), { log: () => { throw new Error("log"); } }),
  ];
  let thrown = null; try { await shadowCompare("x", async () => { throw new Error("legacy"); }, async () => ({ ok: true, value: 1 }), { log }); } catch (e) { thrown = e.message; }
  check("shadowCompare: the legacy value on match, mismatch, reader error, reader timeout and a failing log; a legacy failure is unchanged", vals.every((v) => v === 7) && thrown === "legacy" && lines.map((l) => l.reason ?? l.match).join() === "true,false,reader_error,timeout" && !JSON.stringify(lines).includes("secret"), [vals, thrown, lines]);
  check("the limits are fixed numbers, so no flag can lift them", Object.isFrozen(READER_LIMITS) && Object.values(READER_LIMITS).every(Number.isFinite));
}

/* ---------- GET /api/defi (NODE-04) ---------- */
await lendingChecks(check);

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
