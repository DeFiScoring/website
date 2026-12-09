/* Replay datasets (#199): manifest and hash verification, deterministic
 * generator, fail-closed replay fetch, recorder redaction, network guard, and
 * every scenario read back to the #119 statuses its expect.json states.
 *
 * Offline: every request in this suite is served by a dataset or refused.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  verifyDataset, loadDataset, createReplayFetch, withReplay, datasetHash,
  UnmatchedRequestError, ExhaustedEntryError, SYNTHETIC_DISCLAIMER,
} from "./lib/replay.mjs";
import {
  SCENARIOS, generateScenario, checkCommitted, DATASET_ROOT, FEEDS, AS_OF,
} from "../scripts/gen-dataset.mjs";
import { captureEntries, buildRecordedDataset, assertWritable, pseudonym } from "../scripts/record-dataset.mjs";
import { COMMITTABLE_LICENCE_CLASSES } from "../worker/lib/licence-class.js";
import { findCredentialDeep } from "../worker/lib/request-identity.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "replay-test-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

/* ---------- named scenarios exist and verify ---------- */

const REQUIRED = ["clean", "malformed", "empty", "stale", "partial", "conflicting", "redacted", "timeout"];
for (const name of REQUIRED) {
  check(`scenario ${name} is generated`, name in SCENARIOS, name);
  const v = verifyDataset(path.join(DATASET_ROOT, name));
  check(`dataset ${name} verifies against its manifest`, v.ok, v.errors);
}
const committed = fs.readdirSync(DATASET_ROOT);
for (const d of committed) {
  const v = verifyDataset(path.join(DATASET_ROOT, d));
  const m = v.manifest || {};
  check(`dataset ${d}: committed licence class permits committing`, COMMITTABLE_LICENCE_CLASSES.includes(m.licence_class), m.licence_class);
  check(`dataset ${d}: recorded provenance only with a committable licence`,
    m.provenance !== "recorded" || COMMITTABLE_LICENCE_CLASSES.includes(m.licence_class), m);
  check(`dataset ${d}: synthetic manifest states it describes no customer wallet or verified incident`,
    m.provenance !== "synthetic" || m.disclaimer === SYNTHETIC_DISCLAIMER, m.disclaimer);
  check(`dataset ${d}: no credential anywhere in its files`,
    !findCredentialDeep(JSON.parse(fs.readFileSync(path.join(DATASET_ROOT, d, "responses.json"), "utf8"))), d);
}

/* ---------- determinism ---------- */

check("committed datasets are byte-identical to generator output", checkCommitted().length === 0, checkCommitted());
{
  const a = generateScenario("conflicting", { seed: 42, cohort: 100 });
  const b = generateScenario("conflicting", { seed: 42, cohort: 100 });
  const c = generateScenario("conflicting", { seed: 43, cohort: 100 });
  check("two runs with the same seed are byte-identical",
    JSON.stringify(a.files) === JSON.stringify(b.files), [a.manifest.dataset_hash, b.manifest.dataset_hash]);
  check("a different seed gives a different dataset hash", a.manifest.dataset_hash !== c.manifest.dataset_hash);
  check("a 100-subject cohort is supported", JSON.parse(a.files["expect.json"]).subjects.length === 100);
  const out = spawnSync(process.execPath, ["scripts/gen-dataset.mjs", "--scenario", "stale", "--seed", "9", "--cohort", "3", "--out", path.join(tmp, "stale")], { cwd: root, encoding: "utf8" });
  check("generator CLI writes a verifiable dataset", out.status === 0 && verifyDataset(path.join(tmp, "stale")).ok, out.stderr);
}

/* ---------- tampering fails before any test runs ---------- */

function copyDataset(name, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const f of fs.readdirSync(path.join(DATASET_ROOT, name))) fs.copyFileSync(path.join(DATASET_ROOT, name, f), path.join(to, f));
  return to;
}
{
  const d = copyDataset("clean", path.join(tmp, "t1", "clean"));
  const p = path.join(d, "responses.json");
  fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace('"price_usd":"', '"price_usd":"9'));
  const v = verifyDataset(d);
  check("an altered response file fails verification", !v.ok && v.errors.includes("hash_mismatch:responses.json"), v.errors);
  let threw = null;
  try { loadDataset(d); } catch (e) { threw = e.message; }
  check("loadDataset refuses the altered dataset", threw && threw.includes("hash_mismatch"), threw);
}
{
  const d = copyDataset("clean", path.join(tmp, "t2", "clean"));
  fs.writeFileSync(path.join(d, "extra.json"), "{}");
  check("an unlisted file fails verification", verifyDataset(d).errors.includes("unlisted_file:extra.json"));
}
{
  const d = copyDataset("clean", path.join(tmp, "t3", "clean"));
  const m = JSON.parse(fs.readFileSync(path.join(d, "manifest.json"), "utf8"));
  m.licence_class = "vendor_terms_restricted"; m.provenance = "recorded";
  fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify(m));
  check("recorded vendor-restricted data fails verification", verifyDataset(d).errors.includes("licence_not_committable"));
}
{
  const d = copyDataset("clean", path.join(tmp, "t4", "clean"));
  const m = JSON.parse(fs.readFileSync(path.join(d, "manifest.json"), "utf8"));
  delete m.disclaimer;
  fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify(m));
  check("a synthetic manifest without the disclaimer fails", verifyDataset(d).errors.includes("missing_field:disclaimer"));
}
check("dataset hash is order-independent",
  datasetHash([{ path: "a", sha256: "x" }, { path: "b", sha256: "y" }]) === datasetHash([{ path: "b", sha256: "y" }, { path: "a", sha256: "x" }]));

/* ---------- replay fetch: fail closed, count, fault, exhaust ---------- */

{
  const ds = loadDataset(path.join(DATASET_ROOT, "clean"));
  const rf = createReplayFetch(ds);
  const subject = JSON.parse(fs.readFileSync(path.join(DATASET_ROOT, "clean", "expect.json"), "utf8")).subjects[0];
  const r = await rf.fetch(`https://${FEEDS.feed_a.host}/v1/price?asset=${subject}&apikey=SOME-OTHER-KEY-123`);
  const j = await r.json();
  check("a request with a different key value matches the redacted entry", r.status === 200 && j.asset === subject, j);
  const r2 = await rf.fetch(new Request(`https://${FEEDS.feed_b.host}/v1/price?asset=${subject}`));
  check("a Request object is matched too", r2.status === 200);
  let err = null;
  try { await rf.fetch("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd&x_cg_pro_api_key=REAL"); } catch (e) { err = e; }
  check("an unmatched request throws UnmatchedRequestError", err instanceof UnmatchedRequestError, String(err));
  check("the error names the request identity", err && err.message.includes("GET api.coingecko.com/api/v3/simple/price?"), err && err.message);
  check("the error carries no credential", err && !err.message.includes("REAL"), err && err.message);
  check("subrequests are counted, unmatched included", rf.stats.subrequests === 3 && rf.stats.matched === 2 && rf.stats.unmatched.length === 1, rf.stats);
  check("per-host counts", rf.stats.byHost[FEEDS.feed_a.host] === 1 && rf.stats.byHost["api.coingecko.com"] === 1, rf.stats.byHost);
  check("unused() lists entries never requested", rf.unused().length === ds.entries.length - 2);
}
{
  const ds = { entries: [{ key: "GET seq.synthetic.invalid/x", responses: [{ status: 503, body: {} }, { status: 200, body: { ok: true } }] }] };
  const rf = createReplayFetch(ds);
  const a = await rf.fetch("https://seq.synthetic.invalid/x");
  const b = await rf.fetch("https://seq.synthetic.invalid/x");
  let e = null;
  try { await rf.fetch("https://seq.synthetic.invalid/x"); } catch (x) { e = x; }
  check("a response sequence is served in order (retry after 503)", a.status === 503 && b.status === 200);
  check("a sequence is exhausted, not repeated", e instanceof ExhaustedEntryError && rf.stats.exhausted.length === 1, String(e));
}
{
  let dup = null;
  try { createReplayFetch({ entries: [{ key: "GET a.invalid/", response: {} }, { key: "GET a.invalid/", response: {} }] }); } catch (e) { dup = e.message; }
  check("duplicate entry keys are refused", dup && dup.includes("duplicate"), dup);
}
{
  const prev = globalThis.fetch;
  const ds = loadDataset(path.join(DATASET_ROOT, "clean"));
  const { stats } = await withReplay(ds, async () => { await fetch(`https://${FEEDS.feed_b.host}/v1/price?asset=x`).catch(() => {}); });
  check("withReplay restores the previous fetch", globalThis.fetch === prev && stats.unmatched.length === 1);
}

/* ---------- every scenario reads back to its stated #119 statuses ---------- */

// Reference reader: how a consumer should classify one feed answer. Budget and
// tolerance come from the scenario's own expect.json, not from this suite.
async function readFeed(f, feed, subject, budgetMs) {
  const url = `https://${FEEDS[feed].host}/v1/price?asset=${subject}${FEEDS[feed].key ? "&apikey=ANY" : ""}`;
  let r;
  try { r = await f(url); } catch (e) {
    if (e && e.name === "TimeoutError") return { status: "unavailable", reason: "timeout" };
    throw e;
  }
  if (!r.ok) return { status: "unavailable", reason: `http_${r.status}` };
  let j;
  try { j = await r.json(); } catch { return { status: "unavailable", reason: "malformed_body" }; }
  if (j.found === false) return { status: "observed_zero" };
  const age = Date.parse(AS_OF) - Date.parse(j.observed_at);
  return { status: age > budgetMs ? "stale" : "observed", price: Number(j.price_usd), age };
}

function combine(a, b, tolBp) {
  const usable = (x) => ["observed", "stale"].includes(x.status);
  if (a.status === "observed_zero" && b.status === "observed_zero") return "observed_zero";
  if (usable(a) && usable(b)) {
    const bp = Math.abs(b.price - a.price) / a.price * 10_000;
    if (bp > tolBp) return "conflicting";
    return a.status === "stale" || b.status === "stale" ? "stale" : "observed";
  }
  if (usable(a) || usable(b)) return "partial";
  return "unavailable";
}

for (const name of REQUIRED) {
  const dir = path.join(DATASET_ROOT, name);
  const ds = loadDataset(dir);
  const ex = JSON.parse(fs.readFileSync(path.join(dir, "expect.json"), "utf8"));
  const rf = createReplayFetch(ds);
  const mismatches = [];
  for (const subject of ex.subjects) {
    const e = ex.expect[subject];
    const budget = e.budget_ms_assumed ?? 24 * 3600_000;
    const a = await readFeed(rf.fetch, "feed_a", subject, budget);
    const b = await readFeed(rf.fetch, "feed_b", subject, budget);
    const c = combine(a, b, e.tolerance_bp_assumed ?? 200);
    if (a.status !== e.feed_a || b.status !== e.feed_b || c !== e.combined) mismatches.push({ subject, got: [a.status, b.status, c], want: [e.feed_a, e.feed_b, e.combined] });
    if (e.feed_a_reason && a.reason !== e.feed_a_reason) mismatches.push({ subject, reason: a.reason, want: e.feed_a_reason });
  }
  check(`scenario ${name}: every subject reads back to expect.json`, mismatches.length === 0, mismatches.slice(0, 3));
  check(`scenario ${name}: no request left unmatched and every entry used`, rf.stats.unmatched.length === 0 && rf.unused().length === 0, { unmatched: rf.stats.unmatched.slice(0, 2), unused: rf.unused().slice(0, 2) });
  const statuses = new Set(Object.values(ex.expect).map((e) => e.combined));
  if (name !== "clean" && name !== "redacted") check(`scenario ${name}: exercises a non-clean case`, [...statuses].some((s) => s !== "observed"), [...statuses]);
}

/* ---------- recorder: redaction at capture ---------- */

{
  const FAKE_KEY = "FAKEKEYabc123def456";
  const FAKE_ADDR = "0x1234567890abcdef1234567890abcdef12345678";
  const OTHER = "0xfeedfacefeedfacefeedfacefeedfacefeedface";
  const captures = [{
    request: { url: `https://api.example.invalid/v1/wallet/${FAKE_ADDR}/balances?apikey=${FAKE_KEY}`, method: "GET", headers: { "x-api-key": FAKE_KEY } },
    response: { status: 200, headers: { "content-type": "application/json", "set-cookie": "s=1" },
      bodyText: JSON.stringify({ owner: FAKE_ADDR, echo: `key ${FAKE_KEY}`, token: OTHER, owner_mixed: FAKE_ADDR.toUpperCase().replace("0X", "0x") }) },
  }, {
    request: { url: `https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`, method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [FAKE_ADDR, "latest"] }) },
    response: { status: 200, headers: { "content-type": "application/json" }, bodyText: '{"jsonrpc":"2.0","id":1,"result":"0x0"}' },
  }];
  const entries = captureEntries(captures, { salt: "test-salt", observedAt: AS_OF, ingestedAt: AS_OF });
  const files = buildRecordedDataset({ id: "sample", licenceClass: "vendor_terms_restricted", licenceId: "example-terms", entries });
  const all = Object.values(files).join("\n");
  check("recorder output contains no fake key", !all.includes(FAKE_KEY), all.slice(0, 300));
  check("recorder output contains no fake address (any case)", !all.toLowerCase().includes(FAKE_ADDR.toLowerCase()), all.slice(0, 300));
  check("the address is replaced by its salted pseudonym", all.includes(pseudonym(FAKE_ADDR, "test-salt")));
  check("an address not in the request is kept (token contract)", all.includes(OTHER));
  check("response headers other than content-type are dropped", !all.includes("set-cookie"));
  check("recorder output passes the credential scan", !findCredentialDeep(JSON.parse(files["responses.json"])));
  let refused = null;
  try { assertWritable(path.join(root, "test/datasets/replay/sample"), "vendor_terms_restricted"); } catch (e) { refused = e.message; }
  check("recorder refuses to write restricted data inside the repository", refused && refused.includes("may not be written"), refused);
  let ok = true;
  try { assertWritable(path.join(os.tmpdir(), "x"), "vendor_terms_restricted"); assertWritable(path.join(root, "test/datasets/replay/x"), "synthetic"); } catch { ok = false; }
  check("recorder allows restricted data outside the repo and synthetic data inside", ok);
}

/* ---------- network guard ---------- */

{
  const probe = path.join(tmp, "probe.mjs");
  fs.writeFileSync(probe, `
    try { await fetch("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd&apikey=LEAKME"); console.log("REACHED"); }
    catch (e) { console.log(e.name + ": " + e.message); }
    const net = await import("node:net");
    await new Promise((res) => { const s = net.connect(443, "example.com"); s.on("error", (e) => { console.log("SOCKET " + e.name); res(); }); s.on("connect", () => { console.log("SOCKET CONNECTED"); s.destroy(); res(); }); });
  `);
  const r = spawnSync(process.execPath, ["--no-warnings", "--import", path.join(root, "test/lib/no-network.mjs"), probe], { encoding: "utf8", timeout: 20_000 });
  const out = r.stdout || "";
  check("guard: an unstubbed fetch fails with the request identity", out.includes("NetworkDisabledError: network disabled in tests: GET api.coingecko.com/api/v3/simple/price?"), out);
  check("guard: the failure message carries no credential", !out.includes("LEAKME") && !out.includes("REACHED"), out);
  check("guard: a raw socket to a public host is refused", out.includes("SOCKET NetworkDisabledError"), out);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
