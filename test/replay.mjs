/* Replay harness, datasets, network guard, recorder and binding shims (#199).
 *
 * Covers the issue's fixtures:
 *   - a dataset whose file hash was altered;
 *   - a request not present in the dataset;
 *   - a generator run twice with the same seed;
 *   - a recorded sample containing a fake key and a fake address.
 * Also checks that every committed dataset verifies and matches its
 * generator, that the real worker provider code reads the datasets through
 * the replay fetch, and that the R2 and queue shims behave as the bindings
 * do. Synthetic data only. Nothing here reaches the network.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, cpSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadDataset, verifyDataset, listDatasets, createReplay, requestIdentity, bodyDigest,
  R2Bucket, Queue, DatasetError, ReplayUnmatchedError, SYNTHETIC_DISCLAIMER, COMMITTABLE_RECORDED, DATASETS_DIR, PERMITTED_USE,
} from "./lib/replay.mjs";
import { SCENARIOS, buildDataset, staleDatasets } from "../scripts/gen-dataset.mjs";
import { makeRecorder, scrubCapture, recordedManifest, outputDir } from "../scripts/record-dataset.mjs";
import { etherscanCall } from "../worker/lib/providers.js";
import { containsCredential } from "../worker/lib/evidence.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function rejects(p) { try { await p; return null; } catch (e) { return e; } }
const tmp = mkdtempSync(path.join(os.tmpdir(), "replay-test-"));

// ------------------------------------------------------------ datasets
const ids = listDatasets();
check("every scenario named by the issue exists as a dataset",
  ["clean-cohort-25", "clean-cohort-100", "provider-timeout", "malformed-body", "verified-empty", "stale", "partial",
    "conflicting-sources", "restatement", "out-of-order-pages", "reorganization", "wrong-chain"].every((i) => ids.includes(i)), ids);
const problems = Object.fromEntries(ids.map((i) => [i, verifyDataset(path.join(DATASETS_DIR, i))]).filter(([, p]) => p.length));
check("every committed dataset verifies against its manifest", Object.keys(problems).length === 0, problems);
check("every committed dataset matches its generator byte for byte", staleDatasets().length === 0, staleDatasets());
const manifests = ids.map((i) => JSON.parse(readFileSync(path.join(DATASETS_DIR, i, "manifest.json"), "utf8")));
check("no committed dataset is recorded without a licence class that permits it",
  manifests.every((m) => m.provenance === "synthetic" ? m.licence_class === "synthetic" : COMMITTABLE_RECORDED.includes(m.licence_class)));
check("every synthetic manifest states it describes no customer wallet or production incident",
  manifests.filter((m) => m.provenance === "synthetic").every((m) => m.disclaimer === SYNTHETIC_DISCLAIMER && /customer wallet/.test(m.disclaimer) && /production incident/.test(m.disclaimer)));
check("no dataset request identity carries a credential",
  ids.every((i) => loadDataset(i).entries.every((e) => !containsCredential(e.request) && !/SYNTHETICKEY/.test(e.request))));

// ----------------------------------------------------------- generator
{
  const a = buildDataset("partial"), b = buildDataset("partial");
  check("two generator runs with the same seed are byte-identical",
    a.files["responses.json"] === b.files["responses.json"] && a.files["manifest.json"] === b.files["manifest.json"]);
  const c = buildDataset("partial", SCENARIOS.partial.seed + 1);
  check("a different seed gives a different hash", c.manifest.files["responses.json"] !== a.manifest.files["responses.json"]);
}

// ------------------------------------------------- manifest verification
{
  const dir = path.join(tmp, "verified-empty");
  cpSync(path.join(DATASETS_DIR, "verified-empty"), dir, { recursive: true });
  check("a fresh copy of a dataset verifies", verifyDataset(dir).length === 0, verifyDataset(dir));
  const f = path.join(dir, "responses.json");
  writeFileSync(f, readFileSync(f, "utf8").replace('"0x0"', '"0x1"'));
  check("an altered file fails verification with hash_mismatch", verifyDataset(dir).includes("hash_mismatch:responses.json"), verifyDataset(dir));
  let err = null;
  try { loadDataset(dir); } catch (e) { err = e; }
  check("loading an altered dataset throws before any entry is served", err instanceof DatasetError && err.code === "hash_mismatch:responses.json", err?.message);
  writeFileSync(path.join(dir, "extra.json"), "{}");
  check("a file the manifest does not list is reported", verifyDataset(dir).includes("unlisted_file:extra.json"));
}
{
  const dir = path.join(tmp, "rec-sample");
  mkdirSync(dir);
  const { files } = recordedManifest("rec-sample", [], { licenceClass: "restricted" });
  for (const [n, b] of Object.entries(files)) writeFileSync(path.join(dir, n), b);
  check("a recorded dataset with a restricted licence class fails verification", verifyDataset(dir).includes("recorded_without_permitting_licence"));
  const m = JSON.parse(files["manifest.json"]);
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...m, provenance: "synthetic", licence_class: "synthetic", disclaimer: "x" }));
  check("a synthetic dataset without the disclaimer fails verification", verifyDataset(dir).includes("synthetic_without_disclaimer"));
  check("a synthetic dataset without its generator seed fails verification", verifyDataset(dir).includes("synthetic_without_generator_seed"));
}
// #199: a recorded capture names its source, capture date and permitted use.
{
  const entries = [
    { request: requestIdentity("GET", "https://api.example.test/v1/balance?apikey=FAKEKEY-000000&a=1"), responses: [{ status: 200, json: {} }] },
    { request: requestIdentity("POST", "https://rpc.example.test:8545/", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber" })), responses: [{ status: 200, json: {} }] },
  ];
  const { files } = recordedManifest("rec-prov", entries, { licenceClass: "owner-cleared", capturedAt: "2026-12-16T09:00:00.000Z" });
  const m = JSON.parse(files["manifest.json"]);
  check("a recorded manifest names its source hosts, capture time and permitted use",
    JSON.stringify(m.source) === '["api.example.test","rpc.example.test"]' && m.captured_at === "2026-12-16T09:00:00.000Z" && m.permitted_use === PERMITTED_USE["owner-cleared"], m);
  check("the recorded source carries no credential", !files["manifest.json"].includes("FAKEKEY"));
  const dir = path.join(tmp, "rec-prov");
  mkdirSync(dir);
  for (const [n, b] of Object.entries(files)) writeFileSync(path.join(dir, n), b);
  check("a complete owner-cleared recording verifies", verifyDataset(dir).length === 0, verifyDataset(dir));
  for (const [field, code, bad] of [
    ["source", "recorded_without_source", undefined], ["source", "recorded_without_source", []],
    ["captured_at", "recorded_without_capture_date", undefined], ["captured_at", "recorded_without_capture_date", "16/12/2026"],
    ["permitted_use", "recorded_without_permitted_use", undefined], ["permitted_use", "recorded_without_permitted_use", PERMITTED_USE.redistributable],
  ]) {
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...m, [field]: bad }));
    check(`a recording with ${field} = ${JSON.stringify(bad)} fails with ${code}`, verifyDataset(dir).includes(code), verifyDataset(dir));
  }
}

// -------------------------------------------------------------- replay
{
  const r = createReplay(loadDataset("clean-cohort-25"), { failOnUnmatched: false });
  const [addr] = loadDataset("clean-cohort-25").manifest.subjects;
  const restore = r.install();
  const env = { ETHERSCAN_API_KEY: "TESTKEY-NOT-REAL-000000" };
  const wei = await etherscanCall({ chainId: 1 }, env, { module: "account", action: "balance", address: addr, tag: "latest" });
  check("the worker's own etherscanCall reads a dataset through the replay fetch", /^\d+$/.test(String(wei)), wei);
  const nonce = await etherscanCall({ chainId: 1 }, env, { module: "proxy", action: "eth_getTransactionCount", address: addr, tag: "latest" });
  check("a JSON-RPC proxy read is served too", /^0x[0-9a-f]+$/.test(nonce), nonce);
  const e = await rejects(etherscanCall({ chainId: 1 }, env, { module: "account", action: "balance", address: "0x" + "00".repeat(20), tag: "latest" }));
  check("a request not in the dataset throws with its identity in the message",
    e instanceof ReplayUnmatchedError && e.message.includes("address=0x0000000000000000000000000000000000000000") && !e.message.includes("TESTKEY"), e?.message);
  check("subrequests are counted, matched and unmatched alike", r.stats.subrequests === 3 && r.stats.matched === 2 && r.stats.unmatched.length === 1, r.stats);
  restore();
  r.close();
}
for (const [id, want] of [["provider-timeout", /abort|timeout/i], ["malformed-body", /json|unexpected|unterminated/i]]) {
  const ds = loadDataset(id);
  const r = createReplay(ds);
  const restore = r.install();
  const e = await rejects(etherscanCall({ chainId: 1 }, { ETHERSCAN_API_KEY: "k" }, { module: "account", action: "balance", address: ds.manifest.subjects[0], tag: "latest" }));
  restore();
  r.close();
  check(`${id}: the worker read raises instead of returning a value`, e && want.test(e.message), e?.message);
}
{
  const ds = loadDataset("out-of-order-pages");
  const r = createReplay(ds, { failOnUnmatched: false });
  const restore = r.install();
  const a = ds.manifest.subjects[0];
  const page = (n) => etherscanCall({ chainId: 1 }, { ETHERSCAN_API_KEY: "k" }, { module: "account", action: "txlist", address: a, page: n, offset: 3, sort: "asc" });
  const rows = [...(await page(1)), ...(await page(2)), ...(await page(3))];
  const again = await rejects(page(1));
  restore();
  r.close();
  check("out-of-order-pages: three pages, nine rows, one duplicate", rows.length === 9 && new Set(rows.map((x) => x.hash)).size === ds.manifest.expect.unique_rows);
  check("an entry with repeat:false is exhausted on a second read", again?.code === "E_REPLAY_EXHAUSTED" && r.stats.exhausted.length === 1, again?.message);
}
{
  const ds = loadDataset("restatement");
  const r = createReplay(ds);
  const u = "https://api.llama.fi/tvl/synthetic-protocol";
  const v1 = await (await r.fetch(u)).json(), v2 = await (await r.fetch(u)).json(), v3 = await (await r.fetch(u)).json();
  r.close();
  check("restatement: the first read and every later read differ as the manifest says",
    v1 === ds.manifest.expect.first && v2 === ds.manifest.expect.restated && v3 === v2);
}
{
  const rpcBody = (id) => JSON.stringify({ jsonrpc: "2.0", id, method: "eth_chainId", params: [] });
  check("a JSON-RPC id does not change the request identity", bodyDigest(rpcBody(1)) === bodyDigest(rpcBody(99)));
  const ident = requestIdentity("POST", "https://eth-mainnet.g.alchemy.com/v2/abcdefghijklmnopqrstuvwx", rpcBody(1));
  const r = createReplay([{ request: ident, responses: [{ json: { jsonrpc: "2.0", id: 1, result: "0x1" } }] }]);
  const j = await (await r.fetch("https://eth-mainnet.g.alchemy.com/v2/abcdefghijklmnopqrstuvwx", { method: "POST", body: rpcBody(42) })).json();
  r.close();
  check("a JSON-RPC answer carries the caller's id, and the path key is masked", j.id === 42 && j.result === "0x1" && ident.includes("/v2/<key>"), { j, ident });
}

// ------------------------------------------ fail-closed at process level
function child(code) {
  const f = path.join(tmp, `child-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(f, code);
  return spawnSync(process.execPath, ["--no-warnings", "--import", path.join(root, "test/lib/net-guard.mjs"), f], { cwd: root, encoding: "utf8", env: { ...process.env, DEFI_TEST_ALLOW_NETWORK: "" } });
}
{
  const c = child(`try { await fetch("https://api.etherscan.io/v2/api?chainid=1&apikey=LEAKYKEY123456&module=account&action=balance"); } catch {}\nconsole.log("swallowed");\n`);
  check("net guard: a deliberately unstubbed call fails its suite even when the error is caught", c.status === 1 && c.stdout.includes("swallowed"), { status: c.status, err: c.stderr });
  check("net guard: the failure names the request identity, without the key",
    c.stderr.includes("GET api.etherscan.io/v2/api?action=balance&chainid=1&module=account") && !c.stderr.includes("LEAKYKEY"), c.stderr);
  const s = child(`import net from "node:net";\nconst s = net.connect(443, "203.0.113.7"); s.on("error", () => {});\n`);
  check("net guard: a raw socket to a public address is refused too", s.status === 1 && s.stderr.includes("203.0.113.7:443"), s.stderr);
  const l = child(`import http from "node:http";\nconst srv = http.createServer((q, r) => r.end("ok")).listen(0, async () => { const t = await (await fetch("http://127.0.0.1:" + srv.address().port)).text(); console.log(t); srv.close(); });\n`);
  check("net guard: loopback stays allowed", l.status === 0 && l.stdout.trim() === "ok", { status: l.status, err: l.stderr });
  const rp = child(`import { createReplay } from ${JSON.stringify(path.join(root, "test/lib/replay.mjs"))};\nconst r = createReplay([]);\ntry { await r.fetch("https://coins.llama.fi/prices/current/coingecko:ethereum"); } catch {}\n`);
  check("replay: an unmatched request fails the process at exit, with its identity", rp.status === 1 && rp.stderr.includes("GET coins.llama.fi/prices/current/coingecko:ethereum"), rp.stderr);
}

// ------------------------------------------------------------ recorder
{
  const FAKE_KEY = "FAKEKEY9f8e7d6c5b4a39281706";
  const FAKE_ADDR = "0x1111222233334444555566667777888899990000";
  const KEEP = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  const upstream = async (url) => new Response(JSON.stringify({ status: "1", result: [{ from: FAKE_ADDR, to: KEEP, echo: url }] }), { headers: { "content-type": "application/json" } });
  const rec = makeRecorder(upstream, { secrets: [FAKE_KEY], keep: [KEEP] });
  await rec.fetch(`https://api.etherscan.io/v2/api?chainid=1&apikey=${FAKE_KEY}&module=account&action=txlist&address=${FAKE_ADDR}`);
  await rec.fetch(`https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [FAKE_ADDR, "latest"] }) });
  const out = JSON.stringify(rec.entries());
  check("recorder: the output contains neither the fake key nor the fake address",
    !out.includes(FAKE_KEY) && !out.toLowerCase().includes(FAKE_ADDR.toLowerCase()), out.slice(0, 300));
  check("recorder: a kept contract address survives, a personal one becomes a pseudonym",
    out.includes(KEEP) && /0x[0-9a-f]{40}/.test(out.replace(KEEP, "")));
  check("recorder: the final scrub check finds no original address", scrubCapture(rec.entries(), { secrets: [FAKE_KEY], originals: rec.originals() }).length === 0);
  const leak = [{ request: "GET x", responses: [{ json: { a: FAKE_ADDR } }] }];
  check("recorder: the final scrub check catches an address that slipped through", scrubCapture(leak, { originals: [FAKE_ADDR] }).length === 1);
  let refused = null;
  try { outputDir("cap", path.join(DATASETS_DIR), "restricted"); } catch (e) { refused = e; }
  check("recorder: a restricted capture may not be written under test/datasets/", /may not be written/.test(refused?.message || ""));
  check("recorder: a restricted capture defaults to a directory outside the repository", !outputDir("cap", undefined, "restricted").startsWith(root));
}

// --------------------------------------- recorder: unlisted credentials (#194 gap)
{
  // Credentials the developer did not pass with --secret-env, echoed by an upstream.
  const J = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const PATHKEY = "SYNTHETICpathKEY0123456789";
  const jwt = `${J({ alg: "HS256" })}.${J({ sub: "synthetic-test" })}.c3ludGhldGljLXNpZ25hdHVyZQ`;
  const gh = ["gh" + "p", "SYNTHETIC".padEnd(36, "0")].join("_");
  const stripe = ["sk", "live", "SYNTHETIC0000000000000000"].join("_");
  const upstream = async () => new Response(JSON.stringify({
    echo: `https://eth-mainnet.g.alchemy.com/v2/${PATHKEY}`, session: jwt, note: `token ${gh} and ${stripe}`,
    config: { apiKey: "SYNTHETIC-echoed-key", privateKey: "0x" + "ab".repeat(32) }, auth: `Bearer ${PATHKEY}`,
  }), { headers: { "content-type": "application/json" } });
  const rec = makeRecorder(upstream, { secrets: [] });
  await rec.fetch("https://api.example.invalid/x");
  const out = JSON.stringify(rec.entries());
  for (const [k, v] of Object.entries({ path_key: PATHKEY, jwt, github: gh, stripe, json_field: "SYNTHETIC-echoed-key" })) {
    check(`recorder: an unlisted ${k} echoed by the upstream is redacted`, !out.includes(v), out.slice(0, 400));
  }
  check("recorder: 0x-hex under a secret-named field is kept (it is not a credential)", out.includes("ab".repeat(32)));
  check("recorder: the scrubbed capture passes the final check", (() => { try { scrubCapture(rec.entries()); return true; } catch { return false; } })());
  // The key can be followed by anything in a text body (#1352).
  const KU = `https://node.example.invalid/v2/${PATHKEY}`;
  const recText = makeRecorder(async () => new Response(`at ${KU}, (${KU}) or ${KU}. "${KU.replaceAll("/", "\\/")}" ${KU}?a=1`, { headers: { "content-type": "text/plain" } }), { secrets: [] });
  await recText.fetch("https://api.example.invalid/x");
  const outText = JSON.stringify(recText.entries());
  check("recorder: a path key in a text body is redacted whatever follows it, and the capture passes the final check",
    !outText.includes(PATHKEY) && outText.split("<redacted>").length === 6 && (() => { try { scrubCapture(recText.entries()); return true; } catch { return false; } })(), outText);
  let caught = null;
  try { scrubCapture([{ request: "GET a.invalid/", responses: [{ json: { session: jwt } }] }]); } catch (e) { caught = e; }
  check("recorder: the final check refuses a capture with a bare JWT in a body", /credential/.test(caught?.message || ""));
  // An address segment under /v2/ or /v3/ is a subject, not a path key: two
  // wallets must keep two distinct pseudonymised locators (#405 review).
  const A1 = "0x" + "1a".repeat(20), A2 = "0x" + "2b".repeat(20);
  const rec2 = makeRecorder(async () => new Response("{}", { headers: { "content-type": "application/json" } }), { secrets: [] });
  for (const u of [`https://deep-index.example.invalid/api/v2/${A1}/erc20`, `https://deep-index.example.invalid/api/v2/${A2}/erc20`, `https://api.example.invalid/v3/${A1}`]) await rec2.fetch(u);
  const reqs = rec2.entries().map((e) => e.request);
  check("recorder: two wallets under /v2/ keep two distinct locators, pseudonymised, not <redacted>",
    new Set(reqs).size === 3 && reqs.every((r) => !r.includes("<redacted>") && !r.includes(A1) && !r.includes(A2) && /\/v[23]\/0x[0-9a-f]{40}/.test(r)), reqs);
}

// ------------------------------------------------------------- R2 shim
{
  const b = new R2Bucket();
  const put = await b.put("raw/2026/01/01/abc", '{"x":1}', { customMetadata: { source_id: "src_synthetic" } });
  const again = await b.put("raw/2026/01/01/abc", '{"x":2}', { onlyIf: { etagDoesNotMatch: "*" } });
  const got = await b.get("raw/2026/01/01/abc");
  check("R2 shim: create-only put refuses to overwrite, and the first body is kept", put && again === null && (await got.json()).x === 1 && got.customMetadata.source_id === "src_synthetic");
  for (const k of ["raw/a", "raw/b", "raw/c", "other/d"]) await b.put(k, k);
  const p1 = await b.list({ prefix: "raw/", limit: 2 });
  const p2 = await b.list({ prefix: "raw/", limit: 2, cursor: p1.cursor });
  check("R2 shim: list pages by prefix with a cursor", p1.truncated && p1.objects.length === 2 && !p2.truncated && p2.objects.length === 2);
  await b.delete("raw/a");
  check("R2 shim: head and get return null for a deleted key", (await b.head("raw/a")) === null && (await b.get("raw/a")) === null);
}

// ---------------------------------------------------------- Queue shim
{
  const q = new Queue("ingest", { maxRetries: 2 });
  await q.sendBatch([{ body: { n: 1 } }, { body: { n: 2 } }, { body: { n: 3 } }]);
  const seen = [];
  const r1 = await q.drain(async (batch) => {
    for (const m of batch.messages) {
      seen.push(`${m.body.n}@${m.attempts}`);
      if (m.body.n === 2) m.retry({ delaySeconds: 60 });
      else if (m.body.n === 3) throw new Error("boom");
      else m.ack();
    }
  }, { batchSize: 10, clockMs: 0, maxBatches: 1 });
  check("Queue shim: explicit ack, explicit retry with delay, and a throw retries what is undecided",
    r1.acked === 1 && r1.retried === 2 && q.size === 2 && q.acked[0].body.n === 1, { r1, size: q.size });
  const r2 = await q.drain(async (batch) => { for (const m of batch.messages) seen.push(`${m.body.n}@${m.attempts}`); throw new Error("down"); }, { clockMs: 0, maxBatches: 1 });
  check("Queue shim: a delayed message is not delivered before its delay", r2.delivered === 1 && seen.at(-1) === "3@2");
  await q.drain(async () => { throw new Error("down"); }, { clockMs: 3_600_000 });
  check("Queue shim: a message past maxRetries goes to the dead-letter list", q.deadLetter.some((m) => m.body.n === 3) && q.deadLetter.some((m) => m.body.n === 2), q.deadLetter.map((m) => [m.body.n, m.attempts]));
}

rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} replay checks passed`);
process.exit(failed.length ? 1 : 0);
