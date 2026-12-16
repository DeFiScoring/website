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
//   node test/release-candidates.mjs                      # self-test, then in-repo modules (main), enforced
//   node test/release-candidates.mjs --prs 362@14881b9c 392@4c42c463 ...
//   node test/release-candidates.mjs --pins test/fixtures/release-candidates/pins.json
//   add --json for the machine-readable report, or --report-only to look
//   without failing (test/run.mjs passes neither).
//
// Enforcement (#554). The in-repo run is what test/run.mjs executes, and it is
// blocking for what main has enabled. Two reviewed files decide what that is:
//   test/fixtures/release-candidates/required.json    each feature, whether it
//     is enabled on main, the producers it requires and the bundle sections
//     they feed;
//   test/fixtures/release-candidates/exceptions.json  findings accepted for a
//     limited time: a role, an owning issue, a reason, an audit reference and
//     an expiry, matched to exactly one finding by its full text. The expiry
//     is checked against today's date, so the suite turns red the day one
//     lapses. For EXCEPTION_NOTICE_DAYS before that day every run says so, as
//     a warning annotation under GitHub Actions. `npm test` is also the test
//     job that deploy.yml builds after, so a lapsed exception stops deploys
//     too; whether they should depend on the calendar is the owner's call
//     (#554) and is not decided here.
// The run fails when a required producer of an enabled feature is absent, not
// tested, errored or ran zero cases; when a finding has no valid exception
// (a new finding, a changed one, an expired or role-less exception); when an
// exception matches nothing any more; when a feature marked not enabled is in
// fact present at the root; when a contract or gate section is neither
// evaluated nor awaited by a named not-enabled feature; and when a section an
// enabled feature claims ended in `error`, or in `fail` with no finding
// attached (`section-error`). "No evidence" errors are skipped only for
// sections no enabled feature claims. #246 introduced the
// gates report-only, to be made blocking one at a time: this makes blocking
// only what the manifest marks enabled. A finding that cannot be fixed at
// once goes into exceptions.json with an expiry; it does not send the run
// back to report-only. Pinned candidate heads (--prs/--pins) are not main, so
// the manifest does not apply to them; they keep the plain findings exit code.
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
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluate, contentHash, valueObjectProblems, withheldProblems, STATUSES, CONTRACTS, WAIVER_ROLES } from "../scripts/release-gates.mjs";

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
              output: { score: null, status: g.status, reason: (g.reason_codes || [])[0], band: g.band, stored: false,
                ...(g.coverage && g.coverage.value != null ? { coverage: Number(g.coverage.value) } : {}) } },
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
// `claimed`: the sections an enabled feature claims (claimedSections). The
// "no evidence" errors are skipped only for sections no enabled feature
// claims; for a claimed one they are findings like any other (#554).
export async function runCandidates({ roots, owner393, claimed = null } = {}) {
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
      rec.status = "ran"; rec.cases = r.produced.length; rec.sections = [...new Set(r.produced.map((x) => x.section))];
      for (const x of r.produced) {
        const [kind, key] = x.section.split(".");
        const tgt = (bundle[kind][key] ||= key === "no_fabrication" ? { cases: [] } : key === "export_reproducible" ? { exports: [] } : key === "data_status" ? { values: [] } : { cases: [] });
        const arr = tgt.cases || tgt.exports || tgt.values;
        if (key === "freshness") tgt.budgets = { ...(tgt.budgets || {}), ...(r.budgets || {}) };
        arr.push(x.item);
        where.push({ section: x.section, label: x.item.label || `${x.item.path}/${x.item.condition}`, item: x.item, meta: { ...x.meta, pr: p.pr, head: root.sha.slice(0, 8), owner_issue: p.owner_issue, producer: p.key } });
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
    // A section an enabled feature claims must have evidence, so there it is kept.
    if (res.status === "error" && res.failures.every((m) => /no evidence supplied|^no outage cases/.test(m)) && !claimed?.has(sec)) continue;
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
  return { report, producers, findings, cases, bundle };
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

// ── enforcement (#554) ─────────────────────────────────────────────────────
// What main requires, and which findings are accepted until when. See the
// header for the rules; both files are read from the repository, never from
// the root under test.
const FIXTURES = path.join(repoRoot, "test/fixtures/release-candidates");
export const MANIFEST_SCHEMA = "release-candidates-required/1";
export const EXCEPTIONS_SCHEMA = "release-candidates-exceptions/1";
export const SECTIONS = Object.freeze([...CONTRACTS.map((k) => `contracts.${k}`), "gates.no_fabrication"]);
// Provisional, like WAIVER_ROLES: product owns the waiver rule (#246). An
// exception that runs longer than this is not an expiring one.
export const MAX_EXCEPTION_DAYS = 90;
// How long before its expiry a valid exception is announced on every run.
// Provisional in the same way.
export const EXCEPTION_NOTICE_DAYS = 14;
// The self-test starts copies of this script in planted repositories. A copy
// finds this file beside its fixtures and does not plant copies of its own.
const SELF = fileURLToPath(import.meta.url);
const PLANTED_COPY = "test/fixtures/release-candidates/planted-copy";
const DAY = 24 * HOUR;
const filled = (s) => typeof s === "string" && s.trim().length > 0;
function isoMs(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export function loadEnforcement(dir = FIXTURES) {
  const read = (name) => JSON.parse(readFileSync(path.join(dir, name), "utf8"));
  const ex = existsSync(path.join(dir, "exceptions.json")) ? read("exceptions.json") : { schema: EXCEPTIONS_SCHEMA, exceptions: [] };
  if (ex.schema !== EXCEPTIONS_SCHEMA || !Array.isArray(ex.exceptions)) throw new Error(`exceptions.json: schema must be ${EXCEPTIONS_SCHEMA} with an exceptions array`);
  return { manifest: read("required.json"), exceptions: ex.exceptions };
}

/** Problems with the manifest itself, as strings ([] when it is usable). */
export function manifestProblems(m, known) {
  if (!m || m.schema !== MANIFEST_SCHEMA || !Array.isArray(m.features) || !m.features.length) return [`schema must be ${MANIFEST_SCHEMA} with a features array`];
  const p = [], keys = new Set(), owner = new Map();
  for (const [i, f] of m.features.entries()) {
    const w = `feature ${filled(f?.key) ? f.key : `[${i}]`}`;
    if (!f || !filled(f.key)) { p.push(`${w}: no key`); continue; }
    if (keys.has(f.key)) p.push(`${w}: listed twice`);
    keys.add(f.key);
    if (typeof f.enabled !== "boolean") p.push(`${w}: enabled must be true or false`);
    if (!filled(f.reason)) p.push(`${w}: no reason for its enabled state`);
    if (f.enabled === false && !filled(f.enables_with)) p.push(`${w}: not enabled without naming what enables it (enables_with)`);
    if (!Array.isArray(f.producers) || !f.producers.length) p.push(`${w}: no required producers`);
    for (const k of Array.isArray(f.producers) ? f.producers : []) {
      if (!known.includes(k)) p.push(`${w}: requires producer ${k}, which this harness does not have`);
      if (owner.has(k)) p.push(`${w}: producer ${k} already belongs to feature ${owner.get(k)}`);
      else owner.set(k, f.key);
    }
    if (!Array.isArray(f.sections) || !f.sections.length) p.push(`${w}: no sections`);
    for (const s of Array.isArray(f.sections) ? f.sections : []) if (!SECTIONS.includes(s)) p.push(`${w}: unknown section ${s}`);
  }
  for (const k of known) if (!owner.has(k)) p.push(`producer ${k} is in the harness but in no feature`);
  return p;
}

/** Why an exception may not resolve a finding, as strings ([] when it may). */
export function exceptionProblems(x, nowMs) {
  const p = [];
  if (!x || typeof x !== "object") return ["not an object"];
  if (!filled(x.id)) p.push("no id");
  if (!WAIVER_ROLES.includes(x.role)) p.push(`role ${x.role ?? "(none)"} may not hold an exception`);
  if (!/^#\d+$/.test(x.owner_issue ?? "")) p.push("no owning issue");
  if (!filled(x.reason)) p.push("no reason");
  if (!filled(x.audit_ref)) p.push("no audit reference");
  const from = isoMs(x.granted_at), exp = isoMs(x.expires_at);
  if (from === null) p.push("no grant date");
  else if (from > nowMs) p.push(`granted in the future (${x.granted_at})`);
  if (exp === null) p.push("no expiry");
  else if (exp <= nowMs) p.push(`expired ${x.expires_at}`);
  else if (from !== null && exp - from > MAX_EXCEPTION_DAYS * DAY) p.push(`runs longer than ${MAX_EXCEPTION_DAYS} days`);
  const f = x.finding;
  if (!f || !filled(f.producer) || !filled(f.route) || !filled(f.actual)) p.push("does not name one finding (producer, route, actual)");
  return p;
}
// An exception is for one finding, word for word: the same producer, gate,
// route, snapshot and message. Anything else is a different finding.
const FINDING_KEYS = ["producer", "gate", "route", "snapshot_id", "actual"];
const sameFinding = (a, b) => !!a && FINDING_KEYS.every((k) => (a[k] ?? "") === (b[k] ?? ""));

// The sections enabled features declare (#554): each must be evaluated,
// and evaluated without error.
export function claimedSections(manifest) {
  const features = Array.isArray(manifest?.features) ? manifest.features : [];
  return new Set(features.filter((f) => f && f.enabled === true).flatMap((f) => (Array.isArray(f.sections) ? f.sections : [])));
}

/**
 * Checks one run against the manifest and the exceptions. Returns every check
 * made ({ ok, kind, message }), the failed ones as `problems`, the findings an
 * exception resolved, the valid exceptions within EXCEPTION_NOTICE_DAYS of
 * their expiry, and how each bundle section is accounted for.
 */
export function enforce(out, { manifest, exceptions = [], now = Date.now(), known = PRODUCERS.map((p) => p.key) } = {}) {
  const checks = [];
  const check = (ok, kind, message, more) => { checks.push({ ok, kind, message, ...more }); return ok; };
  const mp = manifestProblems(manifest, known);
  if (!mp.length) check(true, "manifest", `manifest lists ${manifest.features.length} features and every producer`);
  for (const m of mp) check(false, "manifest", `manifest: ${m}`);
  const features = Array.isArray(manifest?.features) ? manifest.features.filter((f) => f && filled(f.key)) : [];
  const list = (a) => (Array.isArray(a) ? a : []);
  const ran = new Map(out.producers.map((p) => [p.key, p]));
  const featureOf = new Map();
  for (const f of features) for (const k of list(f.producers)) if (!featureOf.has(k)) featureOf.set(k, f);

  for (const f of features) {
    for (const k of list(f.producers)) {
      const p = ran.get(k), w = `feature ${f.key}: required producer ${k}`;
      if (f.enabled !== true) {
        const present = p && p.status !== "not tested";
        check(!present, "feature-present-but-not-enabled", present
          ? `feature ${f.key} is declared not enabled, but its producer ${k} ${p.status === "ran" ? `ran (${p.cases} cases)` : `is ${p.status}`} at this root: enable it in the manifest`
          : `feature ${f.key}: not enabled — ${f.reason}; enables with ${f.enables_with}`);
      } else if (!p) check(false, "producer-absent", `${w} is absent from the run`);
      else if (p.status === "not tested") check(false, "producer-not-tested", `${w} was not tested — ${p.reason}`);
      else if (p.status !== "ran") check(false, "producer-errored", `${w} ended in ${p.status} — ${p.reason ?? "no reason"}`);
      else if (!(p.cases > 0)) check(false, "producer-zero-cases", `${w} ran zero cases`);
      else check(true, "producer", `${w} ran (${p.cases} cases)`);
    }
    if (f.enabled !== true) continue;
    // An enabled feature feeds exactly the sections it declares.
    const fed = new Set(list(f.producers).flatMap((k) => ran.get(k)?.sections ?? []));
    for (const s of list(f.sections)) check(fed.has(s), "section-not-evaluated", `feature ${f.key}: ${fed.has(s) ? "feeds" : "is declared to feed"} ${s}${fed.has(s) ? "" : ", but its producers produced no case for it"}`);
    for (const s of fed) if (!list(f.sections).includes(s)) check(false, "section-undeclared", `feature ${f.key}: its producers feed ${s}, which the manifest does not declare`);
  }

  // No section is silently unsupplied: it is evaluated, or a not-enabled
  // feature is named as the one that will supply it.
  const sections = {};
  for (const s of SECTIONS) {
    const [kind, key] = s.split(".");
    const res = (kind === "contracts" ? out.report.contracts : out.report.gates)?.[key];
    const fedBy = out.producers.filter((p) => (p.sections ?? []).includes(s)).map((p) => p.key);
    const awaited = features.filter((f) => f.enabled !== true && list(f.sections).includes(s));
    if (fedBy.length && res && res.status !== "not_supplied") sections[s] = res.status;
    else if (awaited.length) sections[s] = `not enabled — awaits ${[...new Set(awaited.map((f) => f.enables_with))].join(", ")} (${awaited.map((f) => f.key).join(", ")})`;
    else sections[s] = "not evaluated";
    check(sections[s] !== "not evaluated", "section-unclaimed", sections[s] === "not evaluated"
      ? `${s} is not evaluated and no not-enabled feature in the manifest is named as its supplier`
      : `${s}: ${fedBy.length && res?.status !== "not_supplied" ? `evaluated from ${fedBy.join(", ")}` : sections[s]}`);
  }

  // An enabled feature's section must have been evaluated cleanly (#554):
  // `error` (the evaluator could not judge it, or had no evidence) is never
  // a result, and `fail` must come with the finding that says why; a failed
  // section with no finding attached has nothing an owner could review or
  // except. Sections no enabled feature claims are accounted for above.
  const enabledSections = new Set([...claimedSections(manifest),
    ...features.filter((f) => f.enabled === true).flatMap((f) => list(f.producers).flatMap((k) => ran.get(k)?.sections ?? []))]);
  for (const s of SECTIONS.filter((x) => enabledSections.has(x))) {
    const [kind, key] = s.split(".");
    const res = (kind === "contracts" ? out.report.contracts : out.report.gates)?.[key];
    const attached = out.findings.filter((f) => f.gate === s).length;
    const why = (res?.failures ?? []).slice(0, 2).join("; ") || "no failure message";
    if (res?.status === "error") check(false, "section-error", `${s} is claimed by an enabled feature and its evaluation ended in error: ${why}`);
    else if (res?.status === "fail" && !attached) check(false, "section-error", `${s} is claimed by an enabled feature and failed with no finding attached: ${why}`);
    else if (res?.status === "fail" || res?.status === "pass") check(true, "section", `${s}: ${res.status}${attached ? ` (${attached} finding(s))` : ""}`);
  }

  const valid = [], ids = new Set(), expiring = [];
  for (const x of exceptions) {
    const bad = exceptionProblems(x, now);
    if (x && filled(x.id) && ids.has(x.id)) bad.push("id used twice");
    if (x && filled(x.id)) ids.add(x.id);
    if (!bad.length) valid.push(x);
    // Still valid, so not a failed check; listed so the run can say it ahead of the day.
    if (!bad.length && isoMs(x.expires_at) - now <= EXCEPTION_NOTICE_DAYS * DAY) expiring.push({ id: x.id, owner_issue: x.owner_issue, expires_at: x.expires_at, days_left: Math.floor((isoMs(x.expires_at) - now) / DAY) });
    check(!bad.length, "exception-invalid", bad.length
      ? `exception ${x?.id ?? "(no id)"} resolves nothing: ${bad.join(", ")}`
      : `exception ${x.id} (${x.owner_issue}, ${x.role}) is valid until ${x.expires_at} (${Math.floor((isoMs(x.expires_at) - now) / DAY)} days left)`);
  }
  // Every finding blocks unless one valid exception names exactly it and its
  // producer belongs to an enabled feature. An unattributed finding has no
  // producer, so nothing can except it.
  const used = new Set(), resolved = [];
  for (const f of out.findings) {
    const x = featureOf.get(f.producer)?.enabled === true ? valid.find((e) => !used.has(e) && sameFinding(e.finding, f)) : null;
    const what = `${f.producer ?? "(unattributed)"}${f.snapshot_id ? ` ${f.snapshot_id}` : ""}: ${f.actual}`;
    if (x) { used.add(x); resolved.push({ finding: f, exception: x.id, expires_at: x.expires_at }); check(true, "finding", `finding under exception ${x.id}: ${what}`); continue; }
    const rejected = exceptions.find((e) => !valid.includes(e) && sameFinding(e?.finding, f));
    check(false, "finding-unresolved", `unresolved finding ${what}${rejected ? ` (exception ${rejected.id ?? "(no id)"} does not resolve it)` : ""}`, { finding: f });
  }
  for (const x of valid) {
    if (!used.has(x)) check(false, "exception-unmatched", `exception ${x.id} matches no finding at this root: the finding was fixed or has changed, so remove the exception or have the new finding reviewed`);
  }
  return { checks, problems: checks.filter((c) => !c.ok), resolved, expiring, sections, features: features.map((f) => ({ key: f.key, enabled: f.enabled === true, reason: f.reason, enables_with: f.enables_with ?? null })) };
}

/**
 * The suite path: the modules at one root, checked against the manifest and
 * the exceptions. code is what the process exits with: 2 when nothing ran,
 * 1 on any failed check, otherwise 0.
 */
export async function enforcedRun({ root, sha, manifest, exceptions, now = Date.now() }) {
  const out = await runCandidates({ roots: () => ({ sha, dir: root }), claimed: claimedSections(manifest) });
  const enforcement = enforce(out, { manifest, exceptions, now });
  const tested = out.producers.some((p) => p.status !== "not tested");
  return { out, enforcement, code: !tested ? 2 : enforcement.problems.length ? 1 : 0 };
}

// ── self-test: the harness must be able to fail ─────────────────────────────
// A stand-in export module for the planted enforcement cases: it exports the
// fixture's features as input rows, so a planted value under `conflicting`
// reaches the same check the real export goes through.
const STUB_EXPORT = `(function (root) {
  root.DefiResearchExport = {
    build: function (ans) { return { snapshot: { snapshot_id: ans.snapshot.snapshot_id }, rating: { value: 50, status: "rated" }, feats: ans.snapshot.feats }; },
    rows: function (x) { return x.feats.map(function (f) { return { section: "input", item: f.key, field: "value", value: f.value == null ? "" : String(f.value),
      status: f.status, reason: f.reason || "", observed_at: f.observed_at || "", source: f.source || "" }; }); },
    toJSON: function (x) { return JSON.stringify(x); },
    toCSV: function (x) { return x.feats.map(function (f) { return f.key + "," + f.value; }).join("\\n"); }
  };
})(typeof window !== "undefined" ? window : globalThis);`;

async function selfTest() {
  let fails = 0, passes = 0;
  // A failed check sets the exit status itself: the self-test then fails the
  // process even where the line that passes main()'s result on is lost (the
  // planted copies below are what looks at that line).
  const ok = (c, m) => { console.log(`${c ? "  ✓" : "  ✗"} ${m}`); if (c) passes++; else { fails++; process.exitCode = 1; } };
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const base = mkdtempSync(path.join(tmpdir(), "relcand-self-"));
  const plant = (name, files = {}) => {
    const d = path.join(base, name);
    mkdirSync(d, { recursive: true });
    for (const [rel, src] of Object.entries(files)) { mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); writeFileSync(path.join(d, rel), src); }
    return d;
  };
  const dir = plant("planted");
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
    // #554 / ruling 3: a partially assessed rating is `partial` with coverage in [0, 1); a withheld one is non-usable.
    const wh = (o) => withheldProblems([{ label: "w", output: { score: null, reason: "r", band: null, stored: false, ...o } }]);
    ok(wh({ status: "partial", coverage: 0.62 }).length === 0, "withheld gate: partial with coverage 0.62 passes (ruling 3)");
    ok(/partial without coverage/.test(wh({ status: "partial" }).join()), "withheld gate: partial without coverage fails");
    ok(/partial without coverage/.test(wh({ status: "partial", coverage: 1 }).join()), "withheld gate: partial with coverage 1 fails (must be below 1)");
    ok(wh({ status: "unavailable" }).length === 0 && /withheld with status observed/.test(wh({ status: "observed", coverage: 0.5 }).join()),
      "withheld gate: unavailable passes; another usable status fails even with a coverage figure");
    ok(classify("wallet/timeout: an unreadable source produced score 650").kind === "defect", "anything else is a defect");

    // ── enforcement (#554): what the suite path exits with ──
    // Each case is a planted root run through enforcedRun, the function the
    // no-argument run uses, against a manifest written for the case.
    const T0 = Date.parse("2026-12-13T00:00:00Z");
    const sha = "e".repeat(40);
    const exportRoot = (name, value, extra = {}) => plant(name, {
      "assets/js/research-export.js": STUB_EXPORT,
      "assets/fixtures/research/licences.json": JSON.stringify({ register: { sources: {} } }),
      "assets/fixtures/research/assets/a.json": JSON.stringify({ asset: { asset_id: "ast_selftest", symbol: "TST" }, snapshots: { "2026-12-01": { snapshot_id: "selftest-2026-12-01",
        feats: [{ key: "liquidity", value, status: "conflicting", reason: "rule_applied", source: "fixture feed", observed_at: "2026-12-01T00:00:00Z" }] } } }),
      ...extra,
    });
    // One feature per producer; the ones not enabled are named as the suppliers of every section unless told otherwise.
    const EXPORT_ONLY = { "research-export": ["contracts.export_reproducible"] };
    const mf = (sections = EXPORT_ONLY, pending = SECTIONS) => ({ schema: MANIFEST_SCHEMA, features: PRODUCERS.map((p) => ({ key: p.key, enabled: p.key in sections,
      reason: "self-test", enables_with: "PR #0", producers: [p.key], sections: sections[p.key] ?? pending })) });
    const kinds = (r) => [...new Set((r.enforcement ?? r).problems.map((c) => c.kind))].sort().join(",");
    const run = (root, manifest, exceptions = [], now = T0) => enforcedRun({ root, sha, manifest, exceptions, now });

    const clean = exportRoot("clean", null), conflict = exportRoot("conflict", "10000000");
    const good = await run(clean, mf());
    ok(good.code === 0 && !good.enforcement.problems.length && good.out.producers.find((p) => p.key === "research-export").cases > 0,
      "control: an enabled producer that ran, a null headline under conflicting and no findings exit 0");
    ok((await run(plant("nothing"), mf())).code === 2, "a root where nothing ran exits 2, not 0");

    // The four producer conditions.
    const gone = enforce({ ...good.out, producers: good.out.producers.filter((p) => p.key !== "research-export") }, { manifest: mf(), now: T0 });
    ok(kinds(gone).split(",").includes("producer-absent"), "a required producer absent from the run fails");
    const untested = await run(clean, mf({ ...EXPORT_ONLY, "data-status-vocabulary": ["contracts.data_status"] }));
    ok(untested.code === 1 && kinds(untested).split(",").includes("producer-not-tested"), "a required producer that is 'not tested' fails (exit 1)");
    const FRESH = { ...EXPORT_ONLY, "freshness-boundaries": ["contracts.freshness"] };
    const errored = await run(exportRoot("errored", null, { "worker/lib/freshness.js": `throw new Error("planted import failure");` }), mf(FRESH));
    ok(errored.code === 1 && kinds(errored).split(",").includes("producer-errored"), "a required producer that errored fails (exit 1)");
    const zero = await run(exportRoot("zero", null, { "worker/lib/freshness.js": `export const DATASETS = {}; export const CLOCK_SKEW_MS = 0; export const budgetFor = () => ({}); export const freshness = () => ({});` }), mf(FRESH));
    ok(zero.code === 1 && zero.out.producers.find((p) => p.key === "freshness-boundaries").status === "ran" && kinds(zero).split(",").includes("producer-zero-cases"),
      "a required producer that ran zero cases fails (exit 1)");

    // Findings and exceptions.
    const open = await run(conflict, mf());
    const f0 = open.out.findings[0] ?? {};
    ok(open.code === 1 && open.out.findings.length === 1 && /status conflicting carries value "10000000"/.test(f0.actual) && kinds(open) === "finding-unresolved",
      "a non-null headline under conflicting is an unresolved finding (exit 1)");
    const ex = { id: "self-test-1", role: WAIVER_ROLES[0], owner_issue: "#1", reason: "self-test", audit_ref: "#1", granted_at: "2026-12-01T00:00:00Z", expires_at: "2026-12-31T00:00:00Z",
      finding: { producer: f0.producer, route: f0.route, snapshot_id: f0.snapshot_id, actual: f0.actual } };
    const waived = await run(conflict, mf(), [ex]);
    ok(waived.code === 0 && waived.enforcement.resolved.length === 1 && waived.out.findings.length === 1, "a valid exception naming exactly that finding resolves it; the finding is still reported");
    const expired = await run(conflict, mf(), [ex], Date.parse("2026-12-31T00:00:00Z"));
    ok(expired.code === 1 && kinds(expired) === "exception-invalid,finding-unresolved", "an expired exception does not resolve a finding");
    const roleless = await run(conflict, mf(), [{ ...ex, role: undefined }]);
    const wrongRole = await run(conflict, mf(), [{ ...ex, role: "maintainer" }]);
    ok(roleless.code === 1 && wrongRole.code === 1 && kinds(roleless) === "exception-invalid,finding-unresolved", "an exception with no role, or a role that may not waive, does not resolve a finding");
    const invalid = [{ reason: " " }, { audit_ref: undefined }, { owner_issue: "nobody" }, { expires_at: undefined }, { granted_at: undefined }, { granted_at: "2026-12-20T00:00:00Z" },
      { expires_at: "2027-06-01T00:00:00Z" }, { finding: { producer: f0.producer } }, { id: "" }];
    ok(invalid.every((o) => exceptionProblems({ ...ex, ...o }, T0).length === 1) && !exceptionProblems(ex, T0).length,
      "an exception needs an id, owning issue, reason, audit reference, grant date, an expiry within " + MAX_EXCEPTION_DAYS + " days and one finding");
    const changed = await run(conflict, mf(), [{ ...ex, finding: { ...ex.finding, actual: f0.actual.replace("10000000", "9000000") } }]);
    ok(changed.code === 1 && kinds(changed) === "exception-unmatched,finding-unresolved", "a finding whose text changed is a new finding: the old exception does not cover it");
    // The other four keys are part of the match too: the same message on
    // another route, snapshot, gate or producer is another finding.
    const elsewhere = { route: `${f0.route} (another asset)`, snapshot_id: "selftest-2026-11-24", gate: "contracts.withheld", producer: "freshness-boundaries" };
    for (const [k, v] of Object.entries(elsewhere)) {
      const r = await run(conflict, mf(), [{ ...ex, finding: { ...ex.finding, [k]: v } }]);
      ok(r.code === 1 && kinds(r) === "exception-unmatched,finding-unresolved", `an exception for the same message under another ${k} does not cover the finding`);
    }
    const stale = await run(clean, mf(), [ex]);
    ok(stale.code === 1 && kinds(stale) === "exception-unmatched", "an exception left behind after its finding is fixed fails");
    const twice = enforce({ ...open.out, findings: [f0, { ...f0 }] }, { manifest: mf(), exceptions: [ex], now: T0 });
    ok(twice.resolved.length === 1 && kinds(twice) === "finding-unresolved", "one exception resolves one finding, not every finding that looks like it");
    const copied = enforce({ ...open.out, findings: [f0, { ...f0 }] }, { manifest: mf(), exceptions: [ex, { ...ex }], now: T0 });
    ok(copied.resolved.length === 1 && kinds(copied) === "exception-invalid,finding-unresolved" && copied.problems.some((c) => /id used twice/.test(c.message)),
      "an exception entered twice under one id counts once: the copy resolves nothing");
    const loose = enforce({ ...good.out, findings: [{ gate: "contracts.withheld", route: "(unattributed)", actual: "evaluator threw: planted" }] }, { manifest: mf(), now: T0 });
    ok(kinds(loose) === "finding-unresolved", "a finding no producer can be named for is unresolved");

    // The manifest cannot switch a present feature off, or leave a section unexplained.
    const off = await run(conflict, mf({}), [ex]);
    ok(off.code === 1 && kinds(off) === "exception-unmatched,feature-present-but-not-enabled,finding-unresolved",
      "a feature declared not enabled whose module is at the root fails, and its findings cannot be excepted");
    const unclaimed = await run(clean, mf(EXPORT_ONLY, ["gates.no_fabrication"]));
    ok(unclaimed.code === 1 && kinds(unclaimed) === "section-unclaimed" && unclaimed.enforcement.sections["contracts.data_status"] === "not evaluated",
      "a section that is neither evaluated nor awaited by a named feature fails");
    ok(/^not enabled — awaits PR #0 \(/.test(good.enforcement.sections["contracts.data_status"]) && good.enforcement.sections["contracts.export_reproducible"] === "pass",
      "an unsupplied section is reported as not enabled with what enables it, an evaluated one with its status");
    const unfed = await run(clean, mf({ "research-export": ["contracts.withheld"] }));
    ok(unfed.code === 1 && kinds(unfed) === "section-not-evaluated,section-undeclared", "an enabled feature must feed the sections it declares, and only those");

    // Errored evidence at section level (#554): an enabled feature's section
    // that ended in error, or failed with no finding attached, fails.
    const withSection = (o, sec, res, findings = o.findings) => {
      const [k, key] = sec.split(".");
      return { ...o, findings, report: { ...o.report, [k]: { ...o.report[k], [key]: res } } };
    };
    const noEvidence = enforce(withSection(good.out, "contracts.export_reproducible", { status: "error", failures: ["no evidence supplied"] }), { manifest: mf(), now: T0 });
    ok(kinds(noEvidence) === "section-error" && /export_reproducible .*error: no evidence supplied/.test(noEvidence.problems[0].message),
      "an enabled feature's section that ended in error with 'no evidence supplied' fails (section-error)");
    const noOutage = enforce(withSection(good.out, "contracts.export_reproducible", { status: "error", failures: ["no outage cases"] }), { manifest: mf(), now: T0 });
    ok(kinds(noOutage) === "section-error", "…and with 'no outage cases'");
    const thrown = enforce(withSection(good.out, "contracts.export_reproducible", { status: "error", failures: ["evaluator threw: planted"] },
      [{ producer: "research-export", gate: "contracts.export_reproducible", route: "(unattributed)", actual: "evaluator threw: planted" }]), { manifest: mf(), now: T0 });
    ok(kinds(thrown) === "finding-unresolved,section-error", "…and an error with a finding attached is still an error, not only a finding");
    const silentFail = enforce(withSection(good.out, "contracts.export_reproducible", { status: "fail", failures: [] }), { manifest: mf(), now: T0 });
    ok(kinds(silentFail) === "section-error" && /failed with no finding attached/.test(silentFail.problems[0].message), "a section that failed with no finding attached fails (section-error)");
    const awaitedErr = enforce(withSection(good.out, "contracts.data_status", { status: "error", failures: ["no evidence supplied"] }), { manifest: mf(), now: T0 });
    ok(!awaitedErr.problems.length && /^not enabled — awaits/.test(awaitedErr.sections["contracts.data_status"]),
      "control: 'no evidence' in a section no enabled feature claims is not a section error");
    ok(enforce(good.out, { manifest: mf(), now: T0 }).checks.some((c) => c.ok && c.kind === "section" && c.message === "contracts.export_reproducible: pass"),
      "control: an enabled feature's passing section is a passed section check");
    // The skip of "no evidence" errors in runCandidates applies only to unclaimed sections.
    const claimedNow = claimedSections(mf());
    ok(claimedNow.has("contracts.export_reproducible") && !claimedNow.has("contracts.data_status") && claimedSections(null).size === 0,
      "claimedSections: the sections enabled features declare, and none without a manifest");
    const bare = await runCandidates({ roots: () => ({ sha, dir: plant("bare-claimed") }), claimed: new Set(["gates.no_fabrication"]) });
    const bareSkipped = await runCandidates({ roots: () => ({ sha, dir: plant("bare-unclaimed") }) });
    ok(bare.findings.some((f) => f.gate === "gates.no_fabrication" && /no evidence supplied|no outage cases/.test(f.actual)) && !bareSkipped.findings.some((f) => f.gate === "gates.no_fabrication"),
      "runCandidates keeps a 'no evidence' error as a finding for a claimed section, and skips it for an unclaimed one");

    // The run itself: what the process exits with follows the checks. This is
    // the function the no-argument run returns from, pointed at a planted root.
    const quiet = { log: () => {} };
    const fx = (name, exceptions) => plant(name, { "required.json": JSON.stringify(mf()), "exceptions.json": JSON.stringify({ schema: EXCEPTIONS_SCHEMA, exceptions }) });
    const live = { ...ex, granted_at: iso(Date.now() - DAY), expires_at: iso(Date.now() + DAY) };
    const fxOpen = fx("fx-open", []), fxLive = fx("fx-live", [live]), fxLapsed = fx("fx-lapsed", [{ ...live, granted_at: iso(Date.now() - 2 * DAY), expires_at: iso(Date.now() - DAY) }]);
    ok(await candidateReport([], { root: conflict, fixtures: fxOpen, ...quiet }) === 1 && await candidateReport(["--json"], { root: conflict, fixtures: fxOpen, ...quiet }) === 1,
      "the run exits 1 on an unresolved finding (it used to print the finding and exit 0)");
    ok(await candidateReport([], { root: conflict, fixtures: fxLive, ...quiet }) === 0 && await candidateReport([], { root: clean, fixtures: fxOpen, ...quiet }) === 0,
      "the run exits 0 when the finding is under a valid exception, or absent");
    ok(await candidateReport([], { root: conflict, fixtures: fxLapsed, ...quiet }) === 1 && await candidateReport([], { root: clean, fixtures: fxLive, ...quiet }) === 1,
      "the run exits 1 once the exception has expired by today's clock, or its finding is gone");
    ok(await candidateReport(["--report-only"], { root: conflict, fixtures: fxOpen, ...quiet }) === 0 && await candidateReport(["--report-only"], { root: plant("nothing-2"), fixtures: fxOpen, ...quiet }) === 2,
      "--report-only is the only way to look without failing, and nothing tested still exits 2");

    // An exception close to its expiry is said ahead of the day, without failing.
    const due = (days) => ({ ...ex, granted_at: iso(Date.now() - DAY), expires_at: iso(Date.now() + days * DAY + HOUR) });
    let fxn = 0;
    const said = async (exceptions, annotate) => { const lines = []; const code = await candidateReport([], { root: conflict, fixtures: fx(`fx-due-${fxn++}`, exceptions), annotate, log: (l) => lines.push(l) }); return { code, lines }; };
    const near = await said([due(EXCEPTION_NOTICE_DAYS - 1)], false), far = await said([due(EXCEPTION_NOTICE_DAYS + 1)], true), noted = await said([due(3)], true);
    const notice = (r, re) => r.lines.filter((l) => re.test(l));
    ok(near.code === 0 && notice(near, /^WARN  exception self-test-1 \(#1\) expires .+ \(13 days left\)/).length === 1 && !notice(near, /^::warning/).length,
      `a valid exception within ${EXCEPTION_NOTICE_DAYS} days of its expiry is announced, and the run still exits 0`);
    ok(far.code === 0 && !notice(far, /^WARN|^::warning/).length, "one further from its expiry is not announced");
    ok(noted.code === 0 && notice(noted, /^::warning file=.*exceptions\.json,title=[^:]+::exception self-test-1 \(#1\) expires .+ \(3 days left\)/).length === 1 && !notice(noted, /^WARN/).length,
      "under GitHub Actions the announcement is a warning annotation on the run");
    ok(enforce(open.out, { manifest: mf(), exceptions: [{ ...ex, expires_at: "2026-12-14T00:00:00Z" }], now: Date.parse("2026-12-14T00:00:00Z") }).expiring.length === 0,
      "an expired exception is a failure, not an announcement");

    // The process, end to end: a copy of this script in a planted repository,
    // started with no arguments as test/run.mjs starts it. Its exit status is
    // all `npm test` reads, and it is set on the last lines of main() and of
    // this file, which no in-process check above passes through.
    if (existsSync(path.join(repoRoot, PLANTED_COPY))) console.log("  ○ a planted copy does not start copies of itself");
    else {
      const copy = (exceptions) => ({ "test/release-candidates.mjs": readFileSync(SELF), "scripts/release-gates.mjs": readFileSync(path.join(repoRoot, "scripts/release-gates.mjs")),
        "test/fixtures/release-candidates/required.json": JSON.stringify(mf()), "test/fixtures/release-candidates/exceptions.json": JSON.stringify({ schema: EXCEPTIONS_SCHEMA, exceptions }), [PLANTED_COPY]: "" });
      const start = (d) => spawnSync(process.execPath, [...process.execArgv, path.join(d, "test/release-candidates.mjs")], { encoding: "utf8", timeout: 120000 });
      const pOpen = start(exportRoot("proc-open", "10000000", copy([]))), pLive = start(exportRoot("proc-live", "10000000", copy([live]))), pNone = start(plant("proc-none", copy([])));
      ok(pOpen.status === 1 && /^self-test passed$/m.test(pOpen.stdout) && /^FAIL  unresolved finding research-export selftest-2026-12-01: /m.test(pOpen.stdout),
        "started with no arguments, the script exits 1 on an unresolved finding");
      ok(pLive.status === 0 && /^self-test passed$/m.test(pLive.stdout) && /findings: 1, 1 under a dated exception, 0 unresolved/.test(pLive.stdout),
        "started with no arguments, it exits 0 when that finding is under a valid exception");
      ok(pNone.status === 2 && /NOTHING WAS TESTED/.test(pNone.stdout), "started with no arguments at a root where nothing ran, it exits 2");
    }
    const known = PRODUCERS.map((p) => p.key);
    const part = mf(); part.features.pop();
    const named = mf(); named.features[0].producers = ["no-such-producer"];
    const vague = mf(); delete vague.features[0].enables_with; vague.features[1].enabled = "yes";
    ok(!manifestProblems(mf(), known).length && manifestProblems(part, known).length === 1 && manifestProblems(named, known).length === 2 && manifestProblems(vague, known).length === 2
      && enforce(good.out, { manifest: part, now: T0 }).problems.some((c) => c.kind === "manifest") && manifestProblems({ features: [] }, known).length === 1,
      "the manifest must name every producer once, give each feature a state, and say what enables a feature that is off");
  } finally { rmSync(base, { recursive: true, force: true }); }
  return { passed: passes, failed: fails };
}

// ── CLI ────────────────────────────────────────────────────────────────────
async function main(argv) {
  if (!argv.includes("--self-test") && argv.length) return candidateReport(argv);
  const self = await selfTest();
  console.log(self.failed ? `\n${self.failed} self-test check(s) failed` : "\nself-test passed");
  if (argv.length || self.failed) { console.log(`${self.passed}/${self.passed + self.failed} passed`); return self.failed ? 1 : 0; }
  // With no arguments (as test/run.mjs runs it) the in-repo modules follow,
  // enforced: see "Enforcement" in the header. The result is the exit code.
  return candidateReport([], { checked: self.passed });
}

// The report over pinned heads (--prs/--pins) or, without them, over the
// modules at `root` checked against the manifest and exceptions in `fixtures`.
// Returns the exit code. `checked` is the number of self-test checks already
// passed, for the final count. `annotate` writes an expiry notice as a GitHub
// Actions warning instead of a WARN line.
async function candidateReport(argv, { root = repoRoot, fixtures = FIXTURES, checked = 0, log = console.log, annotate = process.env.GITHUB_ACTIONS === "true" } = {}) {
  const asJson = argv.includes("--json"), reportOnly = argv.includes("--report-only");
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
    let out, enf = null, code;
    if (specs.length) {
      const owner393 = heads.has(393) ? { head: heads.get(393).sha?.slice(0, 8), ...(await runOwnerTest(heads.get(393), "test/causal-outage.mjs")) } : null;
      out = await runCandidates({ roots: (pr) => heads.get(pr) ?? null, owner393 });
      const failed = asJson ? out.findings.length : out.findings.length || out.producers.some((p) => p.status === "error" || p.status === "fail");
      code = !out.producers.some((p) => p.status !== "not tested") ? 2 : failed ? 1 : 0;
    } else {
      const sha = (() => { try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return "worktree"; } })();
      ({ out, enforcement: enf, code } = await enforcedRun({ root, sha, ...loadEnforcement(fixtures) }));
    }
    // Looking is allowed without failing, but nothing tested is never a pass.
    if (reportOnly && code === 1) code = 0;
    if (asJson) { log(JSON.stringify(enf ? { ...out, enforcement: enf } : out, null, 2)); return code; }
    log(`candidate integration at ${iso(NOW)} (${specs.length ? "pinned heads" : "in-repo modules"})`);
    for (const p of out.producers) {
      log(`  ${p.status === "ran" ? "▸" : p.status === "pass" ? "✓" : p.status === "fail" || p.status === "error" ? "✗" : "○"} ${p.key} #${p.pr}${p.head ? " @ " + String(p.head).slice(0, 8) : ""}: ${p.status}${p.cases != null ? ` (${p.cases} cases)` : ""}${p.reason ? ` — ${p.reason}` : ""}${p.tail ? ` — ${p.tail}` : ""}${p.coverage ? ` ${JSON.stringify(p.coverage)}` : ""}`);
    }
    log(`gate report (${enf ? "" : "report-only; "}flags off for the gates this harness does not feed):`);
    const state = (sec, v) => enf?.sections[sec] ?? v.status;
    for (const [k, v] of Object.entries(out.report.contracts)) log(`  contract ${k}: ${state(`contracts.${k}`, v)}`);
    log(`  gate no_fabrication: ${state("gates.no_fabrication", out.report.gates.no_fabrication)}`);
    const tested = out.producers.filter((p) => p.status !== "not tested").length;
    const excepted = new Map((enf?.resolved ?? []).map((r) => [r.finding, r]));
    const tally = enf ? `; ${excepted.size} under a dated exception, ${out.findings.length - excepted.size} unresolved` : "";
    log(out.findings.length ? `findings (${out.findings.length}${tally}):` : tested ? "findings: none" : "findings: none — NOTHING WAS TESTED (every producer is 'not tested'); this is not a pass");
    for (const f of out.findings) {
      const x = excepted.get(f);
      log(`  ${x ? "○" : "✗"} [${f.kind}] #${f.pr ?? "?"}${f.head ? " @ " + f.head : ""} ${f.owner_issue ?? ""} ${f.gate ?? f.producer ?? ""}${f.note ? `\n      note: ${f.note}` : ""}\n      route: ${f.route}${f.snapshot_id ? `\n      snapshot: ${f.snapshot_id}` : ""}\n      expected: ${f.expected ?? "-"}\n      actual: ${f.actual}${x ? `\n      exception: ${x.exception}, expires ${x.expires_at}` : ""}`);
    }
    if (enf) {
      log(`required evidence (${path.relative(repoRoot, path.join(fixtures, "required.json"))}, ${path.relative(repoRoot, path.join(fixtures, "exceptions.json"))})${reportOnly ? " — report-only, nothing here fails the run" : ""}:`);
      // A failed check starts its line with FAIL so test/run.mjs names it in the summary.
      for (const c of enf.checks) log(c.ok ? `  ✓ ${c.message}` : `FAIL  ${c.message}`);
      // Not a failure yet. Under GitHub Actions the line is an annotation on
      // the run (test/run.mjs streams this output unchanged).
      const file = path.relative(repoRoot, path.join(fixtures, "exceptions.json"));
      for (const w of enf.expiring) {
        const msg = `exception ${w.id} (${w.owner_issue}) expires ${w.expires_at} (${w.days_left} day${w.days_left === 1 ? "" : "s"} left): from then this suite fails, and with it every job that runs npm test, until the finding is fixed or the entry is renewed by a reviewed change`;
        log(annotate ? `::warning file=${file},title=Release exception about to expire::${msg}` : `WARN  ${msg}`);
      }
      const ran = out.producers.filter((p) => p.status === "ran");
      const off = enf.features.filter((f) => !f.enabled).map((f) => `${f.key} (${f.reason}; enables with ${f.enables_with})`);
      log(`summary: ${ran.length} of ${out.producers.length} producers ran, ${ran.reduce((n, p) => n + p.cases, 0)} cases; ` +
        `findings: ${out.findings.length}, ${excepted.size} under a dated exception, ${out.findings.length - excepted.size} unresolved; ` +
        `not enabled: ${off.length ? off.join("; ") : "none"}`);
      const total = checked + enf.checks.length, passed = total - enf.problems.length;
      log(`\n${passed}/${total} passed${enf.problems.length ? `, ${enf.problems.length} failed` : ""}`);
    }
    return code;
  } finally {
    for (const d of keep) rmSync(d, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
