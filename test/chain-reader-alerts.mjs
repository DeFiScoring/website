// Alert scans through the chain reader, up to the final block (#1720). The real scan, reader, registry and
// adapters on simulated chains; fetch is a stand-in. The golden was recorded with this change absent.
//   node --no-warnings test/chain-reader-alerts.mjs
import fs from "node:fs";
import { APPROVED_RULES } from "../worker/lib/chain/finality-policies.js";
import { publishable } from "../worker/lib/chain/finality.js";
import { CHAINS } from "../worker/lib/chains.js";
import { APPROVAL_FINAL_JOB, keepIds } from "../worker/lib/approval-final.js";
import { READER_MIN_ALERT_BUDGET, scanAlertRules } from "../worker/handlers/cron.js";
import { alertChains, alertDatabase, alertEnv, createAlertWorld, cursors, presentStory, references, spender, tick, TIER1, WALLET } from "./lib/chain-reader-alert-world.mjs";
import { approvedRecord, bindingOf, seedRegistry } from "./lib/chain-reader-registry.mjs";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 1200)}`}`); };
console.warn = () => {};
const GOLDEN = JSON.parse(fs.readFileSync(new URL("./fixtures/chain-reader/alert-scan-golden.json", import.meta.url), "utf8"));
const record = approvedRecord({ family: "alerts", uses: { external_rpc: "publish" } });
const CAPS = ["latest_block", "finalized_block", "state_at_block", "logs"];
const flags = (mode, chains = TIER1.map((c) => c.id)) => ({ CHAIN_READER_MODE: mode, CHAIN_READER_FAMILIES: "alerts", CHAIN_READER_CHAINS: chains.join(","), ENVIRONMENT: "production", ALERT_LIVE_BUDGET: "1000" });
const registry = async (range = 1000, capabilities = CAPS) => {
  const db = await seedRegistry({ chains: alertChains(), family: "alerts", capabilities });
  if (range) await db.prepare("UPDATE provider_endpoint_capabilities SET max_log_range = ? WHERE capability = 'logs' AND endpoint_id LIKE 'fx-%'").bind(range).run();
  return db;
};
const addNodes = (world, env) => {
  for (const c of TIER1) for (const p of ["fx-a", "fx-b"]) env[bindingOf(`${p}:${c.id}`)] = world.addNode(`${p}-${c.id}`, c.id);
};

/** One member with an approval rule, and what each tick sends. */
async function scene({ mode = "on", chains = ["ethereum"], rules = [["r-app", "approval_change", {}]], more = {}, range = 1000, options = {}, db = null } = {}) {
  const world = createAlertWorld(), d = await alertDatabase(db ?? await registry(range), rules), env = alertEnv(d, { ...flags(mode, chains), ...more }), lines = [];
  addNodes(world, env);
  const eth = world.chains.get("ethereum");
  const s = { world, d, env, lines, eth,
    nodes: (set) => { for (const n of Object.values(world.state.node)) Object.assign(n, set); },
    async tick() {
      world.sent.length = world.hits.length = world.ranges.length = lines.length = 0;
      s.result = await tick(scanAlertRules, world, env, { readerOptions: { record, log: (l) => lines.push(l), ...options } });
      return world.sent.length;
    },
    cursor: async () => Number((await cursors(d)).ethereum),
    row: async () => JSON.parse((await cursors(d, APPROVAL_FINAL_JOB)).ethereum ?? "null"),
    spenders: () => world.sent.flatMap((m) => [...new Set(JSON.stringify(m).match(/0x(\d\d)\1{19}/g) || [])]).map((x) => Number(x.slice(2, 4))),
    reasons: () => lines.filter((l) => l.event === "chain_reader_fallback").map((l) => `${l.chain}:${l.input}:${l.reason}`) };
  return s;
}
const isNode = (h) => h.host.endsWith(".node.test.invalid");

/* ---------- off and shadow ---------- */
{
  const same = (out) => out.map((x, i) => (JSON.stringify(x) === JSON.stringify(GOLDEN[i]) ? null : [x.name, Object.keys(x).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(GOLDEN[i][k])).map((k) => [k, x[k], GOLDEN[i][k]])])).filter(Boolean);
  const ways = { "no variable": {}, "mode off": flags("off"), "another family": { ...flags("on"), CHAIN_READER_FAMILIES: "lending" }, "too small an allowance for the reader": { ...flags("on"), ALERT_LIVE_BUDGET: "30" } };
  const bad = [];
  for (const [way, env] of Object.entries(ways)) {
    delete env.ALERT_LIVE_BUDGET;
    const diff = same(await presentStory(scanAlertRules, { env, db: await registry(), nodes: addNodes, options: { readerOptions: { record, log() {} } } }));
    if (diff.length) bad.push([way, diff]);
  }
  check(`off (${Object.keys(ways).join(", ")}): requests, alerts, cursors and rule references equal the golden in ${GOLDEN.length} ticks`, bad.length === 0, bad);
  check("golden: it holds sent approval alerts, a failed log scan and its retry", GOLDEN.filter((x) => x.sent.some((m) => m.includes("approval"))).length === 2 && GOLDEN[3].sent.length === 0, GOLDEN.map((x) => x.sent.length));

  const lines = [], shadow = await presentStory(scanAlertRules, { env: { ...flags("shadow"), ALERT_LIVE_BUDGET: undefined }, db: await registry(), nodes: addNodes, options: { readerOptions: { record, log: (l) => lines.push(l) } } });
  check("shadow, with the present allowance: requests, alerts, cursors and rule references equal the golden", same(shadow).length === 0, same(shadow));

  const s = await scene({ mode: "shadow", rules: [["r-app", "approval_change", {}], ["r-hf", "health_factor", { threshold: 3, direction: "below" }]], chains: TIER1.map((c) => c.id), options: { limits: { shadowMs: 20_000, maxShadowReads: 2000 } } });
  await s.tick(); s.eth.advance(5); s.world.grant("ethereum", 203);
  await s.tick();
  const cmp = s.lines.filter((l) => l.event === "chain_reader_shadow"), of = (i) => cmp.filter((l) => l.input === i).map((l) => l.match);
  check("shadow: approvals and health factors are compared, and agree", of("approvals").length === 1 && of("lending_health").length > 10 && cmp.every((l) => l.match === true), cmp.filter((l) => l.match !== true).slice(0, 4));
  check("shadow: nodes are asked after every present read, and no second row is kept", s.world.hits.findIndex(isNode) > s.world.hits.findLastIndex((h) => !isNode(h)) && await s.row() === null, s.world.hits.map((h) => h.host));
  check("no log line names the wallet or an approval", !JSON.stringify([lines, s.lines]).toLowerCase().includes(WALLET.slice(2)) && !JSON.stringify(s.lines).includes(spender(1)));
}

/* ---------- on: final blocks only ---------- */
{
  const s = await scene();
  await s.tick();
  check("on: the first look sets the cursor to the final block and sends nothing", s.world.sent.length === 0 && await s.cursor() === 150 && (await s.row()).hash === s.eth.blockByNumber(150).hash, [await s.cursor(), await s.row()]);
  s.eth.advance(5); s.world.grant("ethereum", 203);
  check("on: an approval in a block that is not final gives no alert yet", await s.tick() === 0 && await s.cursor() === 150);
  s.eth.reorg(4, [], { length: 6 }); s.eth.finalize(206); s.eth.advance(1);
  check("on: its block was replaced before it was final, so it never gives one", await s.tick() === 0 && await s.cursor() === 206, s.world.sent);
  s.world.grant("ethereum", 207, { to: 2, tx: "7b" }); s.eth.advance(3); s.eth.finalize(208);
  check("on: an approval in a final block is sent once", await s.tick() === 1 && s.spenders().join() === "2" && await s.tick() === 0, s.world.sent);
  const eth = s.world.ranges;
  check("on: no log request for Ethereum went to Etherscan, and the reader named no reason to fall back there", !eth.some((r) => r[0] === "etherscan" && r[1] === "ethereum") && s.reasons().length === 0, [eth, s.reasons()]);
  s.eth.advance(4); s.eth.finalize(210); await s.tick();
  const line = s.lines.find((l) => l.event === "chain_reader_alert_scan");
  check("on: the tick logs the final block it read up to", line?.chains.ethereum.approvals.final_block.number === 210 && line.chains.ethereum.approvals.final_block.hash === s.eth.blockByNumber(210).hash, line);
}
{
  const s = await scene({ rules: [["r-app", "approval_change", {}], ["r-slow", "approval_change", {}, 7200]] });
  await s.tick();
  s.world.grant("ethereum", 160); s.eth.finalize(165); const first = await s.tick();
  s.world.grant("ethereum", 170, { to: 2, tx: "7b" }); s.eth.finalize(175); const second = await s.tick();
  await s.d.prepare("UPDATE alert_rules SET last_fired_at = NULL WHERE id = 'r-slow'").run();
  const third = await s.tick();
  check("on: a rule that is waiting after an alert still gets the approval it did not send, and no other rule gets it twice", first === 2 && second === 1 && third === 1 && s.spenders().join() === "2", [first, second, third, s.spenders()]);
}

/* ---------- a cursor that the present path set ---------- */
{
  // The node fails, the present path reads up to the newest block, and then those blocks are replaced.
  const story = async (after) => {
    const s = await scene();
    await s.tick();
    s.world.grant("ethereum", 190); s.nodes({ down: true });
    const during = await s.tick(), at = await s.cursor(), reasons = s.reasons();
    s.nodes({ down: false });
    const back = await s.tick(), held = await s.cursor();
    after(s);
    return { s, during, at, reasons, back, held, sent: await s.tick(), spenders: s.spenders(), end: await s.cursor(), again: await s.tick() };
  };
  const same = await story((s) => { s.eth.advance(10); s.eth.finalize(205); });
  check("fallback: with the nodes down the present path sends the alert, as today, and says why", same.during === 1 && same.at === 200 && same.reasons.includes("ethereum:approvals:unavailable"), same.reasons);
  check("the final block is behind the cursor: no scan, and the cursor stays", same.back === 0 && same.held === 200);
  check("an approval that was already sent is not sent again when its blocks are read a second time", same.sent === 0 && same.end === 205 && same.again === 0, same.spenders);
  const moved = await story((s) => { s.eth.reorg(15, [], { length: 20 }); s.world.grant("ethereum", 187, { shift: 3 }); s.eth.finalize(204); });
  check("…nor when it returns in another block with another log index", moved.sent === 0 && moved.end === 204, moved.spenders);
  const later = await story((s) => { s.eth.reorg(15, [], { length: 20 }); s.world.grant("ethereum", 203); s.eth.finalize(204); });
  check("…nor when it returns above the old cursor", later.sent === 0 && later.end === 204, later.spenders);
  const other = await story((s) => { s.eth.reorg(15, [], { length: 20 }); s.world.grant("ethereum", 188, { to: 3, tx: "7c" }); s.eth.finalize(204); });
  check("an approval that only the replacing block holds, below the cursor, is sent once", other.sent === 1 && other.spenders.join() === "3" && other.again === 0, other.spenders);

  const s = await scene({ rules: [["r-app", "approval_change", {}], ["r-slow", "approval_change", {}, 7200]] });
  await s.tick(); s.world.grant("ethereum", 190); s.nodes({ down: true }); const a = await s.tick(); s.nodes({ down: false });
  s.eth.reorg(15, [], { length: 20 }); s.world.grant("ethereum", 188, { to: 3, tx: "7c" }); s.eth.finalize(204);
  const b = await s.tick();
  await s.d.prepare("UPDATE alert_rules SET last_fired_at = NULL WHERE id = 'r-slow'").run();
  s.eth.finalize(205);
  const c = await s.tick();
  check("…also to a rule that was waiting when it was found", a === 2 && b === 1 && c === 1 && s.spenders().join() === "3", [a, b, c, s.spenders()]);
}
{
  // The second row is lost, or cannot be read, after the present path had read newer blocks.
  const bad = [];
  for (const [name, sql] of Object.entries({ missing: `DELETE FROM job_checkpoints WHERE job = '${APPROVAL_FINAL_JOB}'`, unreadable: `UPDATE job_checkpoints SET cursor = '{"block":' WHERE job = '${APPROVAL_FINAL_JOB}'` })) {
    const s = await scene();
    await s.tick(); s.nodes({ down: true }); await s.tick(); s.nodes({ down: false });
    await s.d.prepare(sql).run();
    s.eth.reorg(15, [], { length: 20 }); s.world.grant("ethereum", 188, { to: 3, tx: "7c" }); s.world.grant("ethereum", 202, { to: 4, tx: "7d" }); s.eth.advance(30); s.eth.finalize(204);
    const n = await s.tick(), who = s.spenders().sort().join(), again = await s.tick();
    if (n !== 1 || who !== "3,4" || again !== 0 || await s.cursor() !== 204) bad.push([name, n, who, again, s.world.ranges]);
  }
  check("a second row that is missing or unreadable skips no block: what is new below and above the cursor is sent, once", bad.length === 0, bad);
}

/* ---------- the switch goes off and on again ---------- */
{
  const s = await scene(), mode = (m) => { s.env.CHAIN_READER_MODE = m; };
  await s.tick(); mode("off");
  const off = [];
  for (let i = 1; i <= 4; i++) { s.eth.advance(100); s.world.grant("ethereum", 150 + 100 * i, { to: i, tx: "1" + i }); s.eth.finalize(160 + 100 * i); off.push(await s.tick()); }
  s.eth.advance(5); await s.tick(); mode("on");
  s.eth.advance(60); s.world.grant("ethereum", 640, { to: 5, tx: "15" }); s.eth.finalize(650);
  const n = await s.tick(), who = s.spenders().join(), again = await s.tick();
  check("on, off, on: the alerts of the time in between are not sent again, and a new one is", off.join() === "1,1,1,1" && n === 1 && who === "5" && again === 0 && await s.cursor() === 650 && (await s.row()).final === 650, [off, n, who, again, s.world.ranges]);

  const t = await scene({ mode: "off" });
  await t.tick(); t.eth.advance(5); await t.tick(); t.env.CHAIN_READER_MODE = "on"; await t.tick();
  let sent = 0;
  for (let i = 1; i <= 10; i++) {
    t.env.CHAIN_READER_MODE = i % 2 ? "off" : "on";
    t.eth.advance(20); t.world.grant("ethereum", t.eth.head.number, { to: 10 + i, tx: "" + (20 + i) }); t.eth.finalize(t.eth.head.number - 10);
    await t.tick(); sent += new Set(t.spenders()).size;
  }
  t.env.CHAIN_READER_MODE = "on"; t.eth.advance(20); t.eth.finalize(t.eth.head.number - 10); await t.tick(); sent += new Set(t.spenders()).size;
  check("the switch changes at every tick: each approval is sent at least once", sent >= 10, sent);
}

/* ---------- a long failure ---------- */
{
  // 300 blocks without a node, and a node that gives at most 20 blocks at a time: more than ten requests.
  const gap = async (range, blocks) => {
    const s = await scene({ range });
    await s.tick(); s.nodes({ down: true });
    s.eth.advance(blocks / 2); s.world.grant("ethereum", 160, { to: 1, tx: "11" }); const first = await s.tick();
    s.eth.advance(blocks / 2); s.world.grant("ethereum", s.eth.head.number - 5, { to: 2, tx: "12" }); s.eth.finalize(s.eth.head.number - 50);
    const second = await s.tick();
    s.nodes({ down: false });
    return { s, during: first + second };
  };
  const { s, during } = await gap(20, 300), why = [];
  let sent = 0;
  for (let i = 0; i < 4; i++) { s.eth.advance(25); s.eth.finalize(s.eth.head.number - 20); sent += await s.tick(); why.push(s.reasons().join()); }
  const widest = Math.max(...s.world.ranges.filter((r) => r[1] === "ethereum").map((r) => r[3] - r[2] + 1));
  check("after a failure of more than ten ranges the reader takes the wallet back, and nothing is sent twice", during === 2 && sent === 0 && why.at(-1) === "" && (await s.row()).final === s.eth.finalizedNumber && (await s.row()).hash !== null && widest <= 20, [during, sent, why, await s.row()]);
  s.eth.advance(5); s.world.grant("ethereum", s.eth.head.number, { to: 3, tx: "13" });
  check("…and approvals wait for the final block again", await s.tick() === 0, s.spenders());

  const far = await gap(20, 300);
  far.s.eth.reorg(40, [], { length: 60 }); const at = far.s.eth.head.number - 40;
  far.s.world.grant("ethereum", at, { to: 4, tx: "14" }); far.s.eth.finalize(far.s.eth.head.number - 10);
  const caught = await far.s.tick();
  check("…and an approval that only a replacing block holds is found, as far back as a block was not final", caught === 1 && far.s.spenders().join() === "4", [at, far.s.spenders(), far.s.reasons(), far.s.world.ranges]);

  // Wide ranges reach further back than the record of what was sent.
  const wide = await gap(5000, 8000);
  wide.s.eth.advance(50); wide.s.eth.finalize(wide.s.eth.head.number - 20);
  check("a failure longer than the record of sent approvals: an old one is not sent again", wide.during === 2 && await wide.s.tick() === 0 && wide.s.reasons().length === 0, [wide.during, wide.s.spenders(), wide.s.reasons()]);
}
{
  const s = await scene();
  await s.tick();
  const row = await s.row();
  await s.d.prepare(`UPDATE job_checkpoints SET cursor = ? WHERE job = '${APPROVAL_FINAL_JOB}'`).bind(JSON.stringify({ ...row, hash: "0x" + "ee".repeat(32) })).run();
  s.world.grant("ethereum", 158); s.eth.finalize(165);
  const n = await s.tick();
  check("a final block with another hash than the one on record is named in the log, and the present path sends the alert", n === 1 && s.reasons().includes("ethereum:approvals:final_block_replaced"), [n, s.reasons()]);
}

/* ---------- failures ---------- */
{
  const bad = [], reasons = {};
  const cases = {
    "nodes down": [(s) => s.nodes({ down: true }), "unavailable"], "log request fails": [(s) => s.nodes({ logs: "down" }), "unavailable"],
    "logs of somebody else": [(s) => s.nodes({ logs: "unfiltered" }), "malformed"],
    "final block an hour old": [(s) => { s.old = true; }, "final_block_too_old"],
  };
  for (const [name, [set, why]] of Object.entries(cases)) {
    const s = await scene();
    await s.tick(); s.world.grant("ethereum", 160); s.eth.finalize(165); set(s);
    const real = Date.now;
    if (s.old) Date.now = () => real() + 3 * 3600_000;
    const n = await s.tick().finally(() => { Date.now = real; });
    reasons[name] = s.reasons();
    if (n !== 1 || s.spenders().join() !== "1" || await s.cursor() !== 200 || !s.reasons().includes("ethereum:approvals:" + why)) bad.push([name, n, await s.cursor(), s.reasons()]);
  }
  for (const [name, range, why] of [["no recorded log range", null, "no_recorded_log_range"], ["a range that needs too many requests", 1, "log_range_too_long"]]) {
    const s = await scene({ range });
    await s.tick(); s.world.grant("ethereum", 160); s.eth.finalize(165);
    const n = await s.tick();
    if (n !== 1 || await s.cursor() !== 200 || s.reasons().join() !== "ethereum:approvals:" + why) bad.push([name, n, s.reasons()]);
  }
  check("reader failure (nodes down, log request, foreign logs, old final block, no or too short a range): the present path runs and sends the alert", bad.length === 0, bad);

  const s = await scene();
  await s.tick(); s.world.grant("ethereum", 160); s.eth.finalize(165); s.nodes({ down: true }); s.world.state.logs = "down";
  const none = await s.tick(), kept = [await s.cursor(), (await s.row()).block, (await references(s.d))["r-app"]];
  s.nodes({ down: false }); s.world.state.logs = "ok";
  check("both paths fail: the cursor and the second row stay, and the next tick sends the alert", none === 0 && kept[0] === 150 && kept[1] === 150 && await s.tick() === 1, kept);

  const w = await scene();
  await w.tick(); w.world.grant("ethereum", 160); w.eth.finalize(165);
  const prepare = w.d.prepare.bind(w.d);
  w.d.prepare = (sql) => { const st = prepare(sql); if (!/job_checkpoints/.test(sql) || !/INSERT|UPDATE/.test(sql)) return st; return { bind: (...a) => (a.includes(APPROVAL_FINAL_JOB) ? { run: async () => { throw new Error("synthetic D1 failure"); } } : st.bind(...a)) }; };
  const failed = await w.tick(), at = await w.cursor();
  w.d.prepare = prepare;
  check("the second row cannot be stored: the cursor stays, and the approval that was sent is read again and not sent again", failed === 1 && at === 150 && await w.tick() === 0 && await w.cursor() === 165 && await w.tick() === 0, [failed, at]);

  const split = await scene({ range: 10 });
  await split.tick(); split.world.grant("ethereum", 160); split.world.grant("ethereum", 171, { to: 2, tx: "7b" }); split.eth.finalize(175);
  check("a wide range is read in parts no wider than the recorded one", await split.tick() === 1 && split.spenders().sort().join() === "1,2" && split.world.ranges.length === 3 && split.world.ranges.every((r) => r[3] - r[2] < 10), split.world.ranges);
}

/* ---------- health factors ---------- */
{
  const ALL = TIER1.map((c) => c.id), rules = [["r-hf", "health_factor", { threshold: 3, direction: "below" }]];
  const factor = (s) => JSON.stringify(s.world.sent.map((m) => JSON.stringify(m).match(/\d\.\d+/g)?.slice(0, 2)));
  const off = await scene({ mode: "off", chains: ALL, rules }), on = await scene({ chains: ALL, rules });
  const a = await off.tick(), b = await on.tick();
  check("on: the health alert is the one of the present path, read from the nodes of all five chains", a === 1 && b === 1 && factor(off) === factor(on) && factor(on).length > 6 && !on.world.hits.some((h) => !isNode(h) && h.method === "eth_call"), [factor(off), factor(on), on.world.hits.filter((h) => !isNode(h)).slice(0, 5)]);
  const line = on.lines.find((l) => l.event === "chain_reader_alert_scan");
  check("on: the tick logs source, read status and block for each chain", ALL.every((id) => line.chains[id].lending_health.source.effective === `fx-a:${id}` && line.chains[id].lending_health.read_status === "complete" && line.chains[id].lending_health.block.hash.length === 66), line);

  const still = await scene({ chains: ALL, rules });
  const real = Date.now;
  Date.now = () => real() + 900_000;
  const n = await still.tick().finally(() => { Date.now = real; });
  check("a node that stands still is not asked for a health factor: the present path answers", n === 1 && still.reasons().length === 5 && still.reasons().every((r) => r.endsWith("lending_health:head_too_old")) && !still.world.hits.some((h) => isNode(h) && h.method === "eth_call"), still.reasons());
  const down = await scene({ chains: ALL, rules });
  down.nodes({ down: true });
  check("nodes down: the same health alert from the present path", await down.tick() === 1 && factor(down) === factor(off), down.world.sent);
  const nobody = await scene({ chains: ALL, rules });
  nobody.nodes({ down: true }); nobody.world.state.etherscan = nobody.world.state.publicRpc = "down";
  check("nobody answers: no alert, and the read is not taken for a wallet without loans", await nobody.tick() === 0 && !(await nobody.env.DEFI_CACHE.get("hfpos:v1:" + WALLET)));
}

/* ---------- the allowance of a tick ---------- */
{
  const ALL = TIER1.map((c) => c.id), rules = [["r-app", "approval_change", {}], ["r-hf", "health_factor", { threshold: 3, direction: "below" }]], used = {}, bad = [];
  for (const [name, set] of Object.entries({ healthy: {}, down: { down: true }, late: { callAnswer: () => "0x" } })) {
    const s = await scene({ chains: ALL, rules, more: { ALERT_LIVE_BUDGET: String(READER_MIN_ALERT_BUDGET) } });
    s.nodes(set);
    const sent = await s.tick(), reads = s.world.hits.length;
    used[name] = reads;
    if (sent !== 1 || s.result.live_read_refused || reads > READER_MIN_ALERT_BUDGET) bad.push([name, sent, s.result, reads]);
  }
  check(`requests for a wallet with loans on five chains: ${used.healthy} on, ${used.down} with the nodes down, ${used.late} when they answer nothing useful; never more than the allowance of ${READER_MIN_ALERT_BUDGET}, and nothing is left unread`, bad.length === 0, bad);
  {
    // Fourteen wallets on five chains need more than the allowance, so here the limit is reached.
    const s = await scene({ chains: ALL, rules: [], more: { ALERT_LIVE_BUDGET: String(READER_MIN_ALERT_BUDGET) } }), counts = [], real = s.world.fetch;
    for (let i = 0; i < 14; i++) for (const [k, kind, params] of [["a", "approval_change", {}], ["h", "health_factor", { threshold: 3, direction: "below" }]]) {
      await s.d.prepare("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, created_at, updated_at) VALUES (?, 'u1', ?, ?, ?, '[\"webhook\"]', 1, 0, 0)").bind(`r${String(i).padStart(2, "0")}${k}`, "0x" + (i + 16).toString(16).repeat(20), kind, JSON.stringify(params)).run();
    }
    s.world.fetch = async (u, init) => { // the simulated nodes only know the logs of one wallet
      if (!init?.body || !/eth_getLogs/.test(init.body)) return real(u, init);
      s.world.hits.push({ host: "x.node.test.invalid", method: "eth_getLogs" });
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(init.body).id, result: [] });
    };
    for (let i = 0; i < 3; i++) { await s.tick(); counts.push(s.world.hits.length); }
    check(`with more wallets than the allowance pays for, the nodes are asked up to it and no further (${counts.join(", ")} requests)`, Math.max(...counts) > READER_MIN_ALERT_BUDGET - 60 && Math.max(...counts) <= READER_MIN_ALERT_BUDGET && s.result.live_read_refused, [counts, s.result]);
  }
  const small = await scene({ chains: ALL, rules, more: { ALERT_LIVE_BUDGET: String(READER_MIN_ALERT_BUDGET - 1) } });
  await small.tick();
  check("with a smaller allowance the scan keeps the present path and says so", !small.world.hits.some(isNode) && small.lines.some((l) => l.reason === "live_budget_too_small"), small.lines);
  const d1 = [];
  for (const d1Budget of [24, 40, 60, 100, 200]) {
    const s = await scene({ rules });
    await s.tick(); s.world.grant("ethereum", 160); s.eth.finalize(165); s.world.sent.length = 0;
    const r = await tick(scanAlertRules, s.world, s.env, { d1Budget, readerOptions: { record, log() {} } });
    if (r.d1_calls > d1Budget) d1.push([d1Budget, r]);
  }
  check("a tick with a D1 allowance stays inside it with the reader on", d1.length === 0, d1);
}

/* ---------- the approved rule ---------- */
{
  const ok = CHAINS.filter((c) => publishable(APPROVED_RULES.get(c.id)).ok).map((c) => c.id);
  check("only Ethereum has an approved finality rule (D07 on #208): the finalized tag, with its approval", ok.join() === "ethereum" && APPROVED_RULES.size === 1 && APPROVED_RULES.get("ethereum").method === "finalized_tag" && APPROVED_RULES.get("ethereum").approved_at === Date.UTC(2026, 11, 23), [...APPROVED_RULES]);
  const s = await scene({ chains: TIER1.map((c) => c.id) });
  await s.tick();
  const base = s.world.chains.get("base"); base.advance(5); s.world.grant("base", 204, { to: 5, tx: "7e" });
  check("on, a chain without an approved rule: the approval scan is the present one, and says why", await s.tick() === 1 && s.spenders().join() === "5" && s.world.ranges.some((r) => r[0] === "etherscan" && r[1] === "base") && !s.world.ranges.some((r) => r[0] === "node" && r[1] !== "ethereum") && s.reasons().includes("base:approvals:no_approved_finality_rule"), s.reasons());
  const proposed = await scene({ options: { record: undefined } });
  await proposed.tick();
  check("on with the committed record, which nobody approved: it runs in shadow", await proposed.cursor() === 200 && await proposed.row() === null);
  const source = (f) => fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
  check("the schedule passes no reader option", /track\("alert-scan", \(\) => scanAlertRules\(env, ctx\)\)/.test(source("worker/index.js")));
}

/* ---------- the approvals that were dealt with ---------- */
{
  const one = (id, blockNumber) => ({ approvals: [{ blockNumber }], ids: [id] });
  const many = keepIds(Array.from({ length: 300 }, (_, i) => ({ id: "x" + i, block: 1000 + i })), one("y", 2000), 2000);
  check("the second row keeps at most 100 approvals, the newest, for about a day; one found again takes its new block", many.length === 100 && many.at(-1).id === "y" && keepIds(many, one("z", 60_000), 60_000).length === 1
    && JSON.stringify(keepIds([{ id: "a", block: 100 }], one("a", 90), 130)) === JSON.stringify([{ id: "a", block: 90 }]));
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
