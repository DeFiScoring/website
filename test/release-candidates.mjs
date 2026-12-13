#!/usr/bin/env node
// Release gates over real candidate code (#246, #83, #124).
//
// scripts/release-gates.mjs (#314) evaluates a release-evidence bundle. Its
// fixtures are hand-written. This harness builds the bundle's contract and
// no_fabrication sections from the ACTUAL modules of pinned candidate heads,
// run offline against stubbed upstreams, and evaluates them with the same
// gate code. Every case records the PR and head it came from, the route it
// stands for, the snapshot id where one exists, and what the gate expected;
// a failure names all of them and never prints wallet data beyond the
// synthetic fixture address.
//
//   node test/release-candidates.mjs                      # in-repo modules (main)
//   node test/release-candidates.mjs --prs 362@14881b9c 392@4c42c463 ...
//   node test/release-candidates.mjs --pins test/fixtures/release-candidates/pins.json
//   add --json for the machine-readable report.
//
// With --prs/--pins each head is fetched read-only (git fetch pull/N/head)
// and its worker/ and assets/ trees are extracted with git archive into a
// temporary directory; nothing is checked out, rebased or pushed. A producer
// whose module is missing at that root reports "not tested" with the path it
// looked for, never pass. #393 owns its causal outage fixture: this harness
// only runs that PR's own test/causal-outage.mjs at its pinned head and
// records the result, it does not re-implement it.
//
// Fixture-only: no network (fetch is replaced by a stub that fails or answers
// from the case), no credentials, no production data.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluate, contentHash, valueObjectProblems, STATUSES } from "../scripts/release-gates.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", a, { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 << 20 }).trim();

// The evaluation clock and the synthetic subject. Nothing here is a real wallet.
export const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const WALLET = "0x00000000000000000000000000000000000c0ffe";
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60e3, HOUR = 3600e3;

// ── roots ──────────────────────────────────────────────────────────────────
function extractHead(pr, pin, keep) {
  git("fetch", "-q", "origin", `pull/${pr}/head`);
  const sha = git("rev-parse", "FETCH_HEAD");
  if (pin && !sha.startsWith(pin)) return { pr, pin, sha, error: `pinned ${pin} but head is ${sha.slice(0, 8)}; re-pin after reviewing the new head` };
  const dir = mkdtempSync(path.join(tmpdir(), `relcand-${pr}-`));
  keep.push(dir);
  const paths = ["worker", "assets", "test"].filter((p) => { try { git("cat-file", "-e", `${sha}:${p}`); return true; } catch { return false; } });
  const tar = execFileSync("git", ["archive", sha, ...paths], { cwd: repoRoot, maxBuffer: 512 << 20 });
  spawnSync("tar", ["-x", "-C", dir], { input: tar });
  return { pr, pin, sha, dir };
}

const has = (root, rel) => existsSync(path.join(root, rel));
const imp = (root, rel) => import(pathToFileURL(path.join(root, rel)).href);
function loadUmd(root, rel, globalName) {
  const sandbox = { console, URLSearchParams, Date, JSON, Math, Object, Array, Number, String };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  const src = readFileSync(path.join(root, rel), "utf8");
  const mod = { exports: {} };
  vm.runInNewContext(src, Object.assign(sandbox, { module: mod, exports: mod.exports }), { filename: rel });
  // A UMD module that sees `module` exports the library there; otherwise it hangs it on window.
  if (mod.exports && typeof mod.exports === "object" && Object.keys(mod.exports).length) return mod.exports;
  return sandbox[globalName + "Lib"] || sandbox[globalName] || null;
}

// Replace fetch for the duration of fn. Default: every upstream times out.
async function withFetch(handler, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => handler(String(url), init);
  try { return await fn(); } finally { globalThis.fetch = real; }
}
const timeout = async () => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function kv(seed = {}) {
  const m = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, _m: m };
}

// ── producers ──────────────────────────────────────────────────────────────
// Each returns { produced: [...], notes: [...] } or throws NotTested. A
// produced item is { section: "contracts.x" | "gates.no_fabrication", item,
// meta: { pr, route, snapshot_id, expected } }.
class NotTested extends Error {}
const MEASURE_FIELDS = new Set(["cap_usd", "price", "circulating_supply", "value", "severity", "weight", "contribution", "coverage"]);
const need = (root, rel) => { if (!has(root, rel)) throw new NotTested(`${rel} not present at this root`); };

const PRODUCERS = [
  {
    key: "data-status-vocabulary", pr: 362, owner_issue: "#119/#124",
    async run(root) {
      need(root, "worker/lib/data-status.js");
      const ds = await imp(root, "worker/lib/data-status.js");
      const out = [];
      for (const s of ds.STATUSES) {
        const usable = ds.USABLE.includes(s);
        let v;
        try {
          // A partial is asked for with its coverage, as the contract requires;
          // a module that drops it still fails the gate below.
          v = ds.statusValue(s, s === "observed_zero" ? 0 : usable ? 1 : 5,
            { as_of: iso(NOW - MIN), source: "fixture", reason: s === "observed" || s === "observed_zero" ? null : `fixture_${s}`,
              ...(s === "partial" ? { coverage: 0.5 } : {}) });
        } catch (e) { v = { status: s, error: e.message }; }
        out.push({ section: "contracts.data_status", item: { label: `#362 statusValue(${s})`, ...v },
          meta: { route: "worker/lib/data-status.js statusValue", expected: `a #119 v1 value object for ${s}${s === "partial" ? " with coverage in [0,1)" : ""}` } });
      }
      // The module's own vocabulary must be the gate's.
      const extra = ds.STATUSES.filter((s) => !STATUSES.includes(s)), missing = STATUSES.filter((s) => !ds.STATUSES.includes(s));
      return { produced: out, vocabulary: { version: ds.STATUS_VERSION, extra, missing } };
    },
  },
  {
    key: "freshness-boundaries", pr: 362, owner_issue: "#146 (main: #283)",
    async run(root) {
      need(root, "worker/lib/freshness.js");
      const fr = await imp(root, "worker/lib/freshness.js");
      const out = [], budgets = {};
      for (const ds of Object.keys(fr.DATASETS)) {
        const b = fr.budgetFor(ds);
        budgets[ds] = { stale_after_ms: b.stale_after_ms, withhold_after_ms: b.withhold_after_ms };
        const ages = [["fresh", 0], ["just under stale", b.stale_after_ms - 1], ["at stale", b.stale_after_ms],
          ["just under withhold", b.withhold_after_ms - 1], ["at withhold", b.withhold_after_ms], ["unknown age", null],
          ["inside clock skew", -fr.CLOCK_SKEW_MS + 1], ["future beyond skew", -fr.CLOCK_SKEW_MS - 1]];
        for (const [name, age] of ages) {
          const asOf = age == null ? null : iso(NOW - age);
          const r = fr.freshness(ds, asOf, NOW);
          out.push({ section: "contracts.freshness", item: { label: `#362 freshness(${ds}, ${name})`, dataset: ds,
            output: { status: r.status, value: r.usable ? 1 : null, as_of: r.as_of, source: "fixture", reason: r.usable && r.status === "observed" ? undefined : r.freshness } },
            meta: { route: `worker/lib/freshness.js freshness("${ds}")`, expected: "status agrees with age against the dataset's budget (#146)" } });
        }
      }
      return { produced: out, budgets };
    },
  },
  {
    key: "wallet-score-outage", pr: 392, owner_issue: "#124",
    async run(root) {
      need(root, "worker/lib/score-inputs.js");
      const { computeWalletScore } = await imp(root, "worker/lib/score.js");
      const si = await imp(root, "worker/lib/score-inputs.js");
      // scored:false payloads carry reason, not status; the documented mapping is #119's fromWalletReason.
      const ds = has(root, "worker/lib/data-status.js") ? await imp(root, "worker/lib/data-status.js") : {};
      const statusOf = (r) => r.status ?? (r.scored === false && ds.fromWalletReason ? ds.fromWalletReason(r.reason) ?? undefined : undefined);
      const route = `GET /api/wallet-score/${WALLET.slice(0, 6)}…`;
      const env = { CACHE: kv(), ETHERSCAN_API_KEY: "test-placeholder", SNAPSHOT_API_URL: "http://snapshot.invalid/graphql" };
      const run = async (portfolio, defiByChain, handler) => withFetch(handler, async () => {
        const r = await computeWalletScore(env, WALLET, { portfolio, defiByChain });
        si.markFailedInputs(r, si.failedInputs({ portfolio, defiByChain, pillars: r.pillars }));
        return { ...r, stored: r.scored !== false && !si.hasFailedInputs(r) };
      });
      const tokens = [{ symbol: "AAA", valueFiat: 1500, balance: "1500" }, { symbol: "BBB", valueFiat: 500, balance: "2" }];
      const okChain = { chain: "ethereum", success: true, tokens, errors: [] };
      // 1. One chain's portfolio read failed, governance and first-tx lookups time out.
      const partial = await run(
        { success: true, portfolioFiat: 2000, activeChains: 1, totalTokens: 2, chains: [okChain, { chain: "base", success: false, tokens: [], errors: [{ source: "alchemy" }] }] },
        [{ chain: "ethereum", protocols: [] }, { chain: "base", error: "timeout", protocols: [] }], timeout);
      // 2. Every source unreadable.
      const down = await run({ success: false, chains: [], totalTokens: 0 }, [{ chain: "ethereum", error: "timeout", protocols: [] }], timeout);
      const pick = (r) => ({ status: statusOf(r), score: r.score ?? null, value: r.score ?? null,
        coverage: r.coverage, reason: r.reason ?? (r.inputs_failed ? "inputs_failed" : undefined), stored: r.stored,
        band: r.score_band === "unscored" ? null : r.score_band, inputs_failed: (r.inputs_failed || []).map((x) => `${x.input}:${x.chain ?? "-"}:${x.source}`) });
      const produced = [
        { section: "gates.no_fabrication", item: { path: "wallet", condition: "partial", output: pick(partial) },
          meta: { route, expected: "partial (or withheld) with coverage < 1, failed inputs listed, not stored" } },
        { section: "gates.no_fabrication", item: { path: "wallet", condition: "timeout", output: pick(down) },
          meta: { route, expected: "non-usable status, score null, not stored" } },
      ];
      if (down.scored === false) {
        produced.push({ section: "contracts.withheld", item: { label: `#392 ${route} all sources down`, output: { ...pick(down), score: down.score ?? null } },
          meta: { route, expected: "withheld: score null, non-usable status, reason, no band, not stored" } });
      }
      // Extra assertion the gate does not cover: a partial must not be stored.
      const extra = [];
      if (partial.stored) extra.push({ route, expected: "a score with failed inputs is not persisted (#392)", actual: "stored: true" });
      return { produced, extra };
    },
  },
  {
    key: "nft-outage-and-replay", pr: 363, owner_issue: "#123/#124",
    async run(root) {
      need(root, "worker/lib/nft.js");
      const nft = await imp(root, "worker/lib/nft.js");
      if (typeof nft.isReplayableNftEntry !== "function") throw new NotTested("isReplayableNftEntry not exported at this root");
      const { CHAINS } = await imp(root, "worker/lib/chains.js");
      const chain = CHAINS.find((c) => c.id === "ethereum");
      const route = `GET /api/nfts/${WALLET.slice(0, 6)}… (ethereum)`;
      const key = `nft:v2:${chain.id}:${WALLET}`;
      const envKeys = { ALCHEMY_KEY: "test-placeholder", MORALIS_KEY: "test-placeholder" };
      const produced = [], extra = [];
      // a) every tier times out, nothing cached
      const a = await withFetch(timeout, () => nft.getNftCollections(chain, { CACHE: kv(), ...envKeys }, WALLET));
      produced.push({ section: "gates.no_fabrication", item: { path: "nft", condition: "timeout", output: { status: a.status, value: a.collections, reason: a.reason, cached: a.cached } },
        meta: { route, expected: "unavailable, collections null, not cached" } });
      // b) a provider answers 200 with no list: malformed
      const b = await withFetch(async () => json({ unexpected: true }), () => nft.getNftCollections(chain, { CACHE: kv(), ...envKeys }, WALLET));
      produced.push({ section: "gates.no_fabrication", item: { path: "nft", condition: "malformed", output: { status: b.status, value: b.collections, reason: b.reason, cached: b.cached } },
        meta: { route, expected: "unavailable, never an empty list" } });
      // c) an unlabelled legacy cache entry ([]) during an outage must not replay
      const c = await withFetch(timeout, () => nft.getNftCollections(chain, { CACHE: kv({ [key]: [] }), ...envKeys }, WALLET));
      produced.push({ section: "gates.no_fabrication", item: { path: "nft", condition: "timeout", output: { status: c.status, value: c.collections, reason: c.reason, cached: c.cached } },
        meta: { route: route + " with an unlabelled cached []", expected: "unlabelled entry ignored; unavailable" } });
      // d) a labelled observed_zero entry inside the window replays as itself
      const labelled = { status: "observed_zero", collections: [], as_of: iso(Date.now() - MIN), source: "reservoir" };
      const d = await withFetch(timeout, () => nft.getNftCollections(chain, { CACHE: kv({ [key]: labelled }), ...envKeys }, WALLET));
      produced.push({ section: "contracts.genuine_zero", item: { label: `#363 ${route} labelled observed_zero replay`, upstream: "verified_empty", output: { status: d.status, value: d.collections } },
        meta: { route: route + " replay", expected: "observed_zero, value []" } });
      if (d.cached !== true) extra.push({ route: route + " replay", expected: "labelled entry replayed (cached: true)", actual: `cached: ${d.cached}` });
      // e) a labelled entry from the future is not replayed
      const future = { ...labelled, as_of: iso(Date.now() + HOUR) };
      if (nft.isReplayableNftEntry(future)) extra.push({ route: "isReplayableNftEntry", expected: "an as_of in the future is not replayable", actual: "true" });
      return { produced, extra };
    },
  },
  {
    key: "rwa-report-partial-scan", pr: 390, owner_issue: "#120/#124",
    async run(root) {
      need(root, "assets/js/rwa-report-snapshot.js");
      const R = loadUmd(root, "assets/js/rwa-report-snapshot.js", "DefiRwaReport");
      if (!R || typeof R.buildSnapshot !== "function") throw new NotTested("buildSnapshot not found");
      const route = "dashboard/portfolio-rwa-exposure.html → export";
      const at = iso(NOW - 2 * MIN);
      const mods = {};
      for (const [k] of R.MODULES) mods[k] = { status: "observed", value: 70, as_of: at, source: "fixture" };
      const input = (holdings) => ({ wallet: WALLET, generated_at: iso(NOW), modules: mods, holdings });
      const cases = {
        partial: { status: "partial", as_of: at, source: "fixture-scan", reason: "some_reads_failed",
          rows: [{ asset: "TBILL-A", issuer: "Fixture Issuer", value_usd: 1000, status: "observed", as_of: at, source: "fixture" }] },
        partial_empty: { status: "partial", as_of: at, source: "fixture-scan", reason: "some_reads_failed", rows: [] },
        stale: { status: "stale", as_of: iso(NOW - 3 * HOUR), source: "fixture-scan", rows: [{ asset: "TBILL-A", value_usd: 1000, status: "stale", as_of: iso(NOW - 3 * HOUR), source: "fixture" }] },
        unavailable: { status: "unavailable", reason: "scan_failed", rows: [] },
      };
      const produced = [], extra = [];
      for (const [name, h] of Object.entries(cases)) {
        const s1 = R.buildSnapshot(input(h)), s2 = R.buildSnapshot(input(JSON.parse(JSON.stringify(h))));
        const snapId = `${s1.schema_version || "rwa-report"}@${contentHash(s1).slice(7, 19)}`;
        produced.push({ section: "contracts.export_reproducible", item: { label: `#390 rwa report (${name}) ${snapId}`, snapshot: s1, snapshot_hash: contentHash(s1),
          renderings: { json: [R.toJson(s1), R.toJson(s2)], csv: [R.toCsv(s1), R.toCsv(s2)], html: [R.toHtmlSummary(s1), R.toHtmlSummary(s2)] } },
          meta: { route, snapshot_id: snapId, expected: "byte-identical renderings of one snapshot; JSON equals the snapshot" } });
        const h1 = s1.holdings || {};
        const cond = name === "unavailable" ? "timeout" : name.startsWith("partial") ? "partial" : "stale";
        // The total is the holdings section's total_usd / total_status; coverage is passed through as the module states it.
        produced.push({ section: "gates.no_fabrication", item: { path: "export", condition: cond,
          output: { status: h1.total_status, value: h1.total_usd ?? null, as_of: h1.as_of ?? null, source: h1.source ?? null, reason: h1.reason ?? undefined, coverage: h1.coverage } },
          meta: { route, snapshot_id: snapId, expected: name === "unavailable" ? "total unavailable, value null" : name === "stale" ? "total stale with its as_of" : "total partial (not observed_zero / not complete), coverage stated" } });
        if (name === "partial_empty" && (h1.status === "observed_zero" || h1.total_status === "observed_zero")) {
          extra.push({ route, snapshot_id: snapId, expected: "a partial scan with no rows is not 'no holdings'", actual: "observed_zero" });
        }
      }
      return { produced, extra };
    },
  },
  {
    key: "research-export", pr: 387, owner_issue: "#222",
    async run(root) {
      need(root, "assets/js/research-export.js");
      need(root, "assets/fixtures/research/licences.json");
      const X = loadUmd(root, "assets/js/research-export.js", "DefiResearchExport");
      const register = JSON.parse(readFileSync(path.join(root, "assets/fixtures/research/licences.json"), "utf8"));
      const reg = register.register || register;
      const dir = path.join(root, "assets/fixtures/research/assets");
      const produced = [], extra = [];
      let withheldSeen = 0, restrictedSeen = 0;
      for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
        const fx = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
        const dates = Object.keys(fx.snapshots || {}).sort();
        dates.forEach((d, i) => {
          const latest = fx.snapshots[dates[dates.length - 1]];
          const ans = { ok: true, demo: !!fx.demo, asset: fx.asset, snapshot: fx.snapshots[d], superseded_by: i < dates.length - 1 ? latest.snapshot_id : null };
          const x1 = X.build(ans, reg), x2 = X.build(JSON.parse(JSON.stringify(ans)), JSON.parse(JSON.stringify(reg)));
          const snapId = x1.snapshot.snapshot_id;
          const route = `/research/asset/?id=${fx.asset.asset_id}&as_of=${d} → export`;
          produced.push({ section: "contracts.export_reproducible", item: { label: `#387 ${fx.asset.symbol} ${snapId}`, snapshot: JSON.parse(X.toJSON(x1)), snapshot_hash: contentHash(JSON.parse(X.toJSON(x1))),
            renderings: { json: [X.toJSON(x1), X.toJSON(x2)], csv: [X.toCSV(x1), X.toCSV(x2)] } },
            meta: { route, snapshot_id: snapId, expected: "byte-identical JSON and CSV; JSON parses to the export object" } });
          // Every exported measurement is a #119 value object. Only value-carrying
          // fields are checked: subject/snapshot metadata, label rows whose value
          // is the status word itself, missing-input lists and evidence summaries
          // are not measurements. `rank` uses #165's rank vocabulary.
          for (const r of X.rows(x1)) {
            if (!MEASURE_FIELDS.has(r.field) || r.section === "evidence") continue;
            if (/^withheld_under_licence/.test(r.reason)) { if (r.value !== "") extra.push({ route, snapshot_id: snapId, expected: "a licence-withheld cell has no value", actual: `${r.section}/${r.item}/${r.field} = ${r.value}` }); continue; }
            if (!r.status) { extra.push({ route, snapshot_id: snapId, expected: "every exported measurement carries a #119 status", actual: `${r.section}/${r.item}/${r.field} has none` }); continue; }
            // #119 rule 2 (RULING): under conflicting the headline is null, and each
            // source's figure is kept as a labelled evidence row. #387 writes those
            // as section "disagreement"; they may carry a value only when labelled.
            if (r.section === "disagreement" && r.status === "conflicting") {
              if (!r.source || !r.observed_at) extra.push({ route, snapshot_id: snapId, expected: "a per-source disagreement row names its source and as_of (#119 rule 2)", actual: `${r.section}/${r.item}/${r.field}: source=${r.source || "none"} as_of=${r.observed_at || "none"}` });
              continue;
            }
            const v = { status: r.status, value: r.value === "" ? null : r.value, as_of: r.observed_at || null, source: r.source || null, reason: r.reason || null };
            for (const p of valueObjectProblems(v, `${r.section}/${r.item}/${r.field}`)) {
              // A partial cell states its coverage on the rating, not per cell.
              if (/partial without coverage/.test(p)) continue;
              extra.push({ route, snapshot_id: snapId, expected: "#119 value object", actual: p });
            }
          }
          const g = x1.rating;
          if (g.value == null) {
            withheldSeen++;
            produced.push({ section: "contracts.withheld", item: { label: `#387 ${fx.asset.symbol} ${snapId} withheld rating`,
              output: { score: null, status: g.status, reason: (g.reason_codes || [])[0], band: g.band, stored: false } },
              meta: { route, snapshot_id: snapId, expected: "withheld rating: reason code, no band, no placeholder number" } });
            if (!Array.isArray(g.missing_inputs)) extra.push({ route, snapshot_id: snapId, expected: "a withheld rating lists its missing inputs", actual: "missing_inputs absent" });
          }
          const text = X.toJSON(x1);
          if (/withheld_under_licence/.test(text)) restrictedSeen++;
        });
      }
      return { produced, extra, coverage: { withheld_ratings: withheldSeen, exports_with_licence_withholding: restrictedSeen } };
    },
  },
];

// #393's own causal outage test, run at its pinned head. Ownership stays there.
async function runOwnerTest(head, rel) {
  if (!head?.dir) return { status: "not tested", reason: head?.error || "no pinned head" };
  if (!has(head.dir, rel)) return { status: "not tested", reason: `${rel} not present at #${head.pr}` };
  // The suite imports the repo's test helpers and packages; give it a full tree.
  const wt = mkdtempSync(path.join(tmpdir(), `relcand-wt-${head.pr}-`));
  try {
    git("worktree", "add", "-q", "--detach", wt, head.sha);
    if (existsSync(path.join(repoRoot, "node_modules"))) symlinkSync(path.join(repoRoot, "node_modules"), path.join(wt, "node_modules"));
    const r = spawnSync(process.execPath, ["--no-warnings", rel], { cwd: wt, encoding: "utf8", timeout: 180e3 });
    const tail = (r.stdout + r.stderr).trim().split("\n").slice(-3).join(" | ");
    return { status: r.status === 0 ? "pass" : "fail", exit: r.status, tail };
  } finally {
    try { git("worktree", "remove", "--force", wt); } catch { rmSync(wt, { recursive: true, force: true }); }
  }
}

// ── assemble ───────────────────────────────────────────────────────────────
export async function runCandidates({ roots, owner393 } = {}) {
  const bundle = {
    schema: "release-evidence/1",
    candidate: { sha: "candidate-integration", label: "pinned candidate heads" },
    evaluated_at: iso(NOW), flags: { risk_snapshots: false, top25_ranking: false, research_views: false },
    gates: {}, contracts: {}, waivers: [],
  };
  const where = []; // index → meta
  const producers = [];
  const findings = [];
  for (const p of PRODUCERS) {
    const root = roots(p.pr);
    const rec = { key: p.key, pr: p.pr, owner_issue: p.owner_issue, head: root?.sha ?? null };
    if (!root || !root.dir) { producers.push({ ...rec, status: "not tested", reason: root?.error || "no root" }); continue; }
    try {
      const r = await p.run(root.dir);
      rec.status = "ran"; rec.cases = r.produced.length;
      for (const x of r.produced) {
        const [kind, key] = x.section.split(".");
        const tgt = (bundle[kind][key] ||= key === "no_fabrication" ? { cases: [] } : key === "export_reproducible" ? { exports: [] } : key === "data_status" ? { values: [] } : { cases: [] });
        const arr = tgt.cases || tgt.exports || tgt.values;
        if (key === "freshness") tgt.budgets = { ...(tgt.budgets || {}), ...(r.budgets || {}) };
        arr.push(x.item);
        where.push({ section: x.section, label: x.item.label || `${x.item.path}/${x.item.condition}`, item: x.item, meta: { ...x.meta, pr: p.pr, head: root.sha.slice(0, 8), owner_issue: p.owner_issue } });
      }
      for (const e of r.extra || []) findings.push({ pr: p.pr, head: root.sha.slice(0, 8), owner_issue: p.owner_issue, producer: p.key, ...classify(e.actual), ...e });
      if (r.vocabulary && (r.vocabulary.extra.length || r.vocabulary.missing.length)) {
        findings.push({ kind: "defect", pr: p.pr, head: root.sha.slice(0, 8), owner_issue: p.owner_issue, producer: p.key, route: "worker/lib/data-status.js STATUSES",
          expected: "the gate's v1 vocabulary", actual: `extra ${JSON.stringify(r.vocabulary.extra)}, missing ${JSON.stringify(r.vocabulary.missing)}` });
      }
      if (r.coverage) rec.coverage = r.coverage;
    } catch (e) {
      if (e instanceof NotTested) producers.push({ ...rec, status: "not tested", reason: e.message });
      else producers.push({ ...rec, status: "error", reason: e.stack.split("\n").slice(0, 3).join(" ") });
      continue;
    }
    producers.push(rec);
  }
  const report = evaluate(bundle, { now: iso(NOW) });
  // Attribute each gate/contract failure message to the case that produced it.
  const sections = { ...Object.fromEntries(Object.entries(report.contracts).map(([k, v]) => [`contracts.${k}`, v])), "gates.no_fabrication": report.gates.no_fabrication };
  const used = new Set();
  for (const [sec, res] of Object.entries(sections)) {
    if (!res?.failures) continue;
    // "No evidence" means no producer ran for it; the producers list says why.
    if (res.status === "error" && res.failures.every((m) => /no evidence supplied|^no outage cases/.test(m))) continue;
    for (const msg of res.failures) {
      // Cases sharing path/condition take failures in order; a case may fail several ways.
      const cands = where.filter((w) => w.section === sec).sort((a, b) => used.has(a) - used.has(b));
      const hit = cands.find((w) => msg.startsWith(w.label + ":")) ||
        cands.find((w) => w.item.path && msg.startsWith(`${w.item.path}/${w.item.condition}:`) && quotes(msg, w.item.output)) ||
        cands.find((w) => w.item.path && msg.startsWith(`${w.item.path}/${w.item.condition}:`));
      if (hit) used.add(hit);
      findings.push({ ...(hit ? hit.meta : {}), gate: sec, actual: msg, ...classify(msg), ...(hit ? {} : { route: "(unattributed)" }) });
    }
  }
  const cases = where.filter((w) => !/export_reproducible|data_status|freshness/.test(w.section))
    .map((w) => ({ section: w.section, label: w.label, pr: w.meta.pr, route: w.meta.route, snapshot_id: w.meta.snapshot_id ?? null, output: w.item.output }));
  if (owner393) producers.push({ key: "causal-outage (owned by #393)", pr: 393, head: owner393.head, status: owner393.status, reason: owner393.reason, tail: owner393.tail });
  return { report, producers, findings, cases };
}
function quotes(msg, o = {}) {
  return ["status", "value", "score", "coverage"].some((k) => o[k] !== undefined && msg.includes(String(o[k])));
}
// What kind of finding this is. The owner ruled on the three #119 questions
// on 2026-12-10 (RULING below), so they are defects for the named PR owner;
// the kind names which ruling, so the owner sees why.
export const RULING = "https://github.com/DeFiScoring/website/issues/119#issuecomment-7601215476";
export function classify(msg = "") {
  if (/status conflicting carries value/.test(msg)) {
    return { kind: "defect", ruling: "conflicting-headline-null", note: `conflicting: headline value null; per-source figures go in labelled evidence rows (${RULING}, rule 2)` };
  }
  if (/withheld with status (?!unavailable|insufficient|unpriced|demo|conflicting)\w+/.test(msg)) {
    return { kind: "defect", ruling: "rating-status-mapping", note: `map withheld → unavailable + licence reason, partially_assessed → partial + coverage; vocabulary stays v1 (${RULING}, rule 3)` };
  }
  if (/partial without coverage/.test(msg)) return { kind: "defect", ruling: "partial-requires-coverage", note: `partial carries coverage in [0,1) (${RULING}, rule 1)` };
  return { kind: "defect" };
}

// ── self-test: the harness must be able to fail ─────────────────────────────
async function selfTest() {
  let fails = 0;
  const ok = (c, m) => { console.log(`${c ? "  ✓" : "  ✗"} ${m}`); if (!c) fails++; };
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(tmpdir(), "relcand-self-"));
  try {
    const empty = await runCandidates({ roots: () => ({ sha: "0".repeat(40), dir }) });
    ok(empty.producers.every((p) => p.status === "not tested") && empty.report.gates.no_fabrication.status === "error",
      "a root without the modules is 'not tested', never pass");
    // Planted defects: a data-status module that keeps a value under unavailable,
    // and a wallet score that answers a full outage with a stored number.
    mkdirSync(path.join(dir, "worker/lib"), { recursive: true });
    writeFileSync(path.join(dir, "worker/lib/data-status.js"), `
      export const STATUS_VERSION = "1";
      export const STATUSES = ["observed","observed_zero","stale","partial","unavailable","insufficient","unpriced","demo","conflicting","pending"];
      export const USABLE = ["observed","observed_zero","stale","partial"];
      export function statusValue(status, value, o = {}) { return { status, value, as_of: o.as_of, source: o.source, reason: o.reason, coverage: status === "partial" ? 0.5 : undefined }; }`);
    writeFileSync(path.join(dir, "worker/lib/score-inputs.js"), `
      export const failedInputs = () => [];
      export const markFailedInputs = (r) => r;
      export const hasFailedInputs = () => false;`);
    writeFileSync(path.join(dir, "worker/lib/score.js"), `
      export async function computeWalletScore() { return { scored: true, score: 650, score_band: "good", status: "observed", coverage: 1 }; }`);
    const bad = await runCandidates({ roots: () => ({ sha: "f".repeat(40), dir }) });
    const msgs = bad.findings.map((f) => `${f.kind}|${f.pr}|${f.actual}`);
    ok(msgs.some((m) => /^defect\|362\|.*statusValue\(unavailable\): status unavailable carries value 5/.test(m)), "a value kept under unavailable is a #362 defect");
    ok(msgs.some((m) => /^defect\|362\|.*extra \["pending"\]/.test(m)), "a word outside the v1 vocabulary is reported");
    ok(msgs.some((m) => /^defect\|392\|wallet\/timeout: an unreadable source produced score 650/.test(m)), "a scored full outage is a #392 defect with its route");
    ok(bad.findings.some((f) => f.pr === 392 && /GET \/api\/wallet-score\//.test(f.route) && f.expected), "findings carry route and expected state");
    ok(classify("x: status conflicting carries value \"1\" (must be null)").ruling === "conflicting-headline-null", "conflicting-with-value is a defect under ruling 2");
    ok(classify("x: withheld with status partially_assessed").ruling === "rating-status-mapping", "an unmapped rating word is a defect under ruling 3");
    ok(classify("x: partial without coverage").ruling === "partial-requires-coverage", "partial without coverage is a defect under ruling 1");
    ok(classify("wallet/timeout: an unreadable source produced score 650").kind === "defect", "anything else is a defect");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return fails;
}

// ── CLI ────────────────────────────────────────────────────────────────────
async function main(argv) {
  if (argv.includes("--self-test") || !argv.length) {
    const f = await selfTest();
    console.log(f ? `\n${f} self-test check(s) failed` : "\nself-test passed");
    if (argv.length || f) return f ? 1 : 0;
    // With no arguments (as test/run.mjs would run it) also report the in-repo
    // modules, report-only: findings there do not fail the suite until the
    // candidates land and the owners have ruled on them.
    await main(["--report-only"]);
    return 0;
  }
  const asJson = argv.includes("--json");
  const pi = argv.indexOf("--pins");
  let specs = [];
  if (pi >= 0) specs = JSON.parse(readFileSync(path.resolve(argv[pi + 1]), "utf8")).heads.map((h) => `${h.pr}@${h.sha}`);
  const ai = argv.indexOf("--prs");
  if (ai >= 0) for (let i = ai + 1; i < argv.length && !argv[i].startsWith("--"); i++) specs.push(argv[i]);
  const keep = [];
  const heads = new Map();
  try {
    for (const s of specs) {
      const [pr, pin] = s.replace(/^#/, "").split("@");
      heads.set(Number(pr), extractHead(Number(pr), pin, keep));
    }
    const repo = { sha: (() => { try { return git("rev-parse", "HEAD"); } catch { return "worktree"; } })(), dir: repoRoot };
    const roots = (pr) => (specs.length ? heads.get(pr) ?? null : repo);
    const owner393 = heads.has(393) ? { head: heads.get(393).sha?.slice(0, 8), ...(await runOwnerTest(heads.get(393), "test/causal-outage.mjs")) } : null;
    const out = await runCandidates({ roots, owner393 });
    if (asJson) { console.log(JSON.stringify(out, null, 2)); return !out.producers.some((p) => p.status !== "not tested") ? 2 : out.findings.length ? 1 : 0; }
    console.log(`candidate integration at ${iso(NOW)} (${specs.length ? "pinned heads" : "in-repo modules"})`);
    for (const p of out.producers) {
      console.log(`  ${p.status === "ran" ? "▸" : p.status === "pass" ? "✓" : p.status === "fail" || p.status === "error" ? "✗" : "○"} ${p.key} #${p.pr}${p.head ? " @ " + String(p.head).slice(0, 8) : ""}: ${p.status}${p.cases != null ? ` (${p.cases} cases)` : ""}${p.reason ? ` — ${p.reason}` : ""}${p.tail ? ` — ${p.tail}` : ""}${p.coverage ? ` ${JSON.stringify(p.coverage)}` : ""}`);
    }
    console.log("gate report (report-only; flags off for the gates this harness does not feed):");
    for (const [k, v] of Object.entries(out.report.contracts)) console.log(`  contract ${k}: ${v.status}`);
    console.log(`  gate no_fabrication: ${out.report.gates.no_fabrication.status}`);
    const tested = out.producers.filter((p) => p.status !== "not tested").length;
    console.log(out.findings.length ? `findings (${out.findings.length}):` : tested ? "findings: none" : "findings: none — NOTHING WAS TESTED (every producer is 'not tested'); this is not a pass");
    for (const f of out.findings) {
      console.log(`  ✗ [${f.kind}] #${f.pr ?? "?"}${f.head ? " @ " + f.head : ""} ${f.owner_issue ?? ""} ${f.gate ?? f.producer ?? ""}${f.note ? `\n      note: ${f.note}` : ""}\n      route: ${f.route}${f.snapshot_id ? `\n      snapshot: ${f.snapshot_id}` : ""}\n      expected: ${f.expected ?? "-"}\n      actual: ${f.actual}`);
    }
    if (!tested) return 2;
    return out.findings.length || out.producers.some((p) => p.status === "error" || p.status === "fail") ? 1 : 0;
  } finally {
    for (const d of keep) rmSync(d, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
