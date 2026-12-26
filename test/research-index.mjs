// Public asset index (#217): the dated demo fixtures, the data-source adapter
// that stands in for GET /api/v1/rankings/{cohort}, and the rule that the page
// script never ranks or computes a capitalization.
//
// Fixtures are synthetic. These checks keep them honest about what they model:
// every figure dated, every missing figure carrying a reason, ranks consistent
// with the published tie policy.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(root, "assets/fixtures/research");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const read = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));

// ── Fixture contract ────────────────────────────────────────────────────────
const man = read("index.json");
const BANDS = [[80, "severe"], [60, "high"], [40, "elevated"], [20, "moderate"], [0, "low"]];
const bandOf = (v) => BANDS.find(([f]) => v >= f)[1];
const CODES = new Set(["subject_tombstoned", "subject_excluded", "subject_model_mismatch", "override_withholding", "class_model_not_ready",
  "below_onboarding_threshold", "required_dimension_insufficient", "sources_in_conflict", "input_stale"]);
const ID = /^(ast|col)_[0-9a-hjkmnp-tv-z]{26}$/;

for (const c of man.cohorts) {
  for (const d of c.snapshots) {
    const f = `rankings-${c.id}-${d}.json`;
    check(`${f} exists for manifest entry`, fs.existsSync(path.join(FIX, f)));
    const { snapshot: s, rows } = read(f);
    check(`${f}: snapshot is dated ${d}, labelled demo, and names its cohort`, s.as_of.startsWith(d) && s.demo === true && s.cohort === c.id, s);
    check(`${f}: universe denominator, tie policy and both coverage figures present`,
      Number.isInteger(s.universe_count) && s.tie_policy && Number.isInteger(s.coverage.entities_rated) && Number.isInteger(s.coverage.entities_total) && typeof s.coverage.cap_weighted === "string", s);
    check(`${f}: coverage count matches the rows`, s.coverage.entities_rated === rows.filter((r) => r.rating.status === "rated").length && s.coverage.entities_total === rows.length);
    check(`${f}: identifiers follow the #149 shape and are unique`, rows.every((r) => ID.test(r.asset_id)) && new Set(rows.map((r) => r.asset_id)).size === rows.length,
      rows.filter((r) => !ID.test(r.asset_id)).map((r) => r.asset_id));
    check(`${f}: decimal quantities are strings`, rows.every((r) => r.cap_usd === null || /^\d+(\.\d+)?$/.test(r.cap_usd)));
    check(`${f}: every cap and every rating carries an as-of`, rows.every((r) => r.cap_as_of && r.rating.as_of));
    check(`${f}: severity direction is higher_is_more_risk everywhere`, rows.every((r) => r.rating.direction === "higher_is_more_risk"));
    for (const r of rows) {
      const g = r.rating;
      if (g.value == null) {
        check(`${f} ${r.symbol}: no severity → no band and a #178 reason code`, g.band === null && CODES.has(g.withheld_reason), g);
      } else {
        check(`${f} ${r.symbol}: band matches the reference floors`, g.band === bandOf(g.value), g);
      }
      if (r.rank == null) check(`${f} ${r.symbol}: unranked row has rank_status unranked and a reason`, r.rank_status === "unranked" && !!r.rank_reason, r);
    }
    // Distinct ranks by cap, equal caps by asset ID, as the tie policy says.
    const ranked = rows.filter((r) => r.rank != null);
    const byCap = [...ranked].sort((a, b) => (BigInt(b.cap_usd) > BigInt(a.cap_usd) ? 1 : BigInt(b.cap_usd) < BigInt(a.cap_usd) ? -1 : a.asset_id < b.asset_id ? -1 : 1));
    let ok = true;
    byCap.forEach((r, i) => {
      const equal = byCap.some((x) => x !== r && x.cap_usd === r.cap_usd);
      if (r.rank !== i + 1 || (r.rank_status === "tied") !== equal) ok = false;
    });
    check(`${f}: ranks follow capitalization, one each; equal caps by asset ID and marked tied`, ok);
    check(`${f}: rows are published in rank order, unranked last`,
      rows.every((r, i) => i === 0 || r.rank == null || (rows[i - 1].rank != null && rows[i - 1].rank <= r.rank)));
  }
}
const fung = read("rankings-fungible-2026-12-01.json").rows;
const sym = (s) => fung.filter((r) => r.symbol === s);
check("fixture has the 30 rows #217 asks for", fung.length === 30);
check("fixture has two tied caps", fung.filter((r) => r.rank_status === "tied").length === 2);
check("fixture has a withheld rating", fung.some((r) => r.rating.status === "withheld" && r.rank != null));
check("fixture has an unranked row with a reason", fung.some((r) => r.rank == null && r.rank_reason));
check("fixture has a stale row", fung.some((r) => r.cap_status === "stale"));
check("fixture has an asset with two class labels", fung.some((r) => r.classes.length === 2));
check("fixture has a duplicate symbol on two different assets", sym("KEL").length === 2 && sym("KEL")[0].asset_id !== sym("KEL")[1].asset_id);
check("fixture has a partially assessed rating", fung.some((r) => r.rating.status === "partially_assessed"));

// Owner decision, 2026-12-23 (#161, #171): real-world assets are ranked apart.
{
  const rwa = read("rankings-rwa-2026-12-01.json"), nft = read("rankings-nft-2026-12-01.json"), general = read("rankings-fungible-2026-12-01.json");
  const isRwa = (r) => r.classes.includes("rwa") && !r.classes.includes("stablecoin");
  check("no asset whose primary class is rwa is in the general list; all are in the rwa list", !fung.some(isRwa) && rwa.rows.length === 3 && rwa.rows.every(isRwa));
  check("a stablecoin that also carries the rwa label is ranked once, in the general list", fung.some((r) => r.symbol === "TBL26") && !rwa.rows.some((r) => r.symbol === "TBL26"));
  const ids = [general, rwa, nft].flatMap((x) => x.rows.map((r) => r.asset_id));
  check("no asset is in two lists", new Set(ids).size === ids.length);
  check("only the general list is ordered by capitalization; the others name their measure",
    !general.snapshot.measure && rwa.snapshot.measure.key === "rwa_nav_value" && nft.snapshot.measure.key === "indicative_value" &&
    [rwa, nft].every((x) => /not market cap/.test(x.snapshot.measure.note) && !/capitali[sz]ation/i.test(x.snapshot.universe_note + x.snapshot.tie_policy + x.snapshot.coverage.note)));
  for (const x of [general, rwa, nft]) {
    const sum = (rs) => rs.reduce((n, r) => n + BigInt(r.cap_usd || 0), 0n), rated = x.rows.filter((r) => r.rating.status === "rated");
    const share = Number((sum(rated) * 1000000n) / sum(x.rows)) / 1e6;
    check(`${x.snapshot.cohort}: stated coverage is what its rows add up to`, x.snapshot.coverage.entities_rated === rated.length && x.snapshot.coverage.entities_total === x.rows.length &&
      Math.abs(Number(x.snapshot.coverage.cap_weighted) - share) <= 0.00051, { stated: x.snapshot.coverage, share });
  }
}

// The files are generated: an edit made by hand is lost on the next run, so
// wording changes belong in the generator.
{
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "research-fixtures-"));
  execFileSync("python3", [path.join(root, "scripts/research-fixtures.py")], { env: { ...process.env, RESEARCH_FIXTURES_OUT: out }, stdio: "ignore" });
  const list = (d) => fs.readdirSync(d, { recursive: true }).map(String).filter((f) => f.endsWith(".json")).sort();
  const a = list(FIX), b = list(out), differ = a.filter((f) => !b.includes(f) || fs.readFileSync(path.join(FIX, f), "utf8") !== fs.readFileSync(path.join(out, f), "utf8")).concat(b.filter((f) => !a.includes(f)));
  check("every committed fixture is exactly what scripts/research-fixtures.py writes", differ.length === 0, differ);
  fs.rmSync(out, { recursive: true, force: true });
}

// ── Source adapter (fixture mode) ───────────────────────────────────────────
let fail500 = false, boundaryTie = null;
const sandbox = {
  window: {}, URLSearchParams,
  fetch: async (url) => {
    const f = path.join(root, url.replace(/^\//, ""));
    if (boundaryTie && url.includes("rankings-fungible-2026-12-01")) return { ok: true, status: 200, json: async () => boundaryTie };
    if (fail500 && url.includes("rankings-")) return { ok: false, status: 500, json: async () => ({}) };
    if (!fs.existsSync(f)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(f, "utf8")) };
  },
};
sandbox.globalThis = sandbox.window;
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/research-source.js"), "utf8"), sandbox);
const SRC = sandbox.window.DefiResearchSource;
check("source defaults to fixture mode", SRC.mode() === "fixture");

let a = await SRC.rankings({});
check("default answer: fungible, latest snapshot, demo", a.ok && a.snapshot.cohort === "fungible" && a.latest && a.demo, a.snapshot && a.snapshot.id);
check("default order is the published rank order", JSON.stringify(a.rows.map((r) => r.asset_id)) === JSON.stringify(fung.slice(0, 25).map((r) => r.asset_id)));
check("pagination: 25 per page, 2 pages", a.rows.length === 25 && a.pages === 2 && a.total === 30);
a = await SRC.rankings({ page: 2 });
check("page 2 holds the remaining 5, unranked last", a.rows.length === 5 && a.rows[4].rank == null);
// A tie split by the page boundary keeps its published ranks on both pages: the
// adapter pages the published order and never renumbers by position.
{
  const t = read("rankings-fungible-2026-12-01.json");
  const at = SRC.PAGE_SIZE - 1;
  for (const r of t.rows) if (r.rank_status === "tied") { r.rank_status = "ranked"; }
  for (const i of [at, at + 1]) { t.rows[i].rank_status = "tied"; }
  boundaryTie = t;
  const p1 = await SRC.rankings({}), p2 = await SRC.rankings({ page: 2 });
  const last = p1.rows.at(-1), first = p2.rows[0];
  check("tie across the page boundary: consecutive ranks on page 1's last row and page 2's first, both marked tied",
    last.rank + 1 === first.rank && last.rank_status === "tied" && first.rank_status === "tied" && last.asset_id !== first.asset_id, { last: last.rank, first: first.rank });
  const d1 = await SRC.rankings({ sort: "-rank" }), all = d1.rows.concat((await SRC.rankings({ sort: "-rank", page: 2 })).rows);
  check("tie across the boundary: no row lost or repeated across pages, either order",
    new Set(p1.rows.concat(p2.rows).map((r) => r.asset_id)).size === t.rows.length && new Set(all.map((r) => r.asset_id)).size === t.rows.length);
  boundaryTie = null;
}
a = await SRC.rankings({ sort: "-rank" });
check("descending rank keeps unranked rows last", a.rows[0].rank === 29 && (await SRC.rankings({ sort: "-rank", page: 2 })).rows.at(-1).rank == null);
a = await SRC.rankings({ sort: "severity" });
check("severity sort puts unrated rows last", a.rows[0].rating.value === 18);
const sevAll = [...(await SRC.rankings({ sort: "severity" })).rows, ...(await SRC.rankings({ sort: "severity", page: 2 })).rows];
check("severity sort: every null severity after every number", sevAll.findIndex((r) => r.rating.value == null) > sevAll.findLastIndex((r) => r.rating.value != null));
a = await SRC.rankings({ q: "kel" });
check("search by ticker finds both KEL assets", a.total === 2);
a = await SRC.rankings({ q: fung[0].asset_id.slice(0, 12) });
check("search by identifier prefix", a.total === 1 && a.rows[0].asset_id === fung[0].asset_id);
a = await SRC.rankings({ chain: "eip155:990002" });
check("chain filter: only assets on that chain, with the rank they have in the whole list", a.total === 3 && a.rows.every((r) => r.chains.join() === "eip155:990002") && a.rows.every((r) => r.rank > 1) && a.chains.length === 2, a);
check("chain filter: a chain no asset is on matches nothing", (await SRC.rankings({ chain: "eip155:1" })).total === 0);
a = await SRC.rankings({ cls: "rwa" });
check("class filter includes multi-class assets", a.rows.some((r) => r.symbol === "TBL26") && a.rows.every((r) => r.classes.includes("rwa")));
a = await SRC.rankings({ band: "none" });
check("band 'none' lists the not-scored rows", a.total === 3 && a.rows.every((r) => r.rating.value == null));
a = await SRC.rankings({ q: "zzzz-no-match" });
check("zero matches is ok with total 0 and the unfiltered count", a.ok && a.total === 0 && a.unfiltered === 30);
a = await SRC.rankings({ as_of: "2026-11-24" });
check("historical snapshot by as_of, not latest", a.ok && !a.latest && a.snapshot.id === "ds-demo-2026-11-24");
a = await SRC.rankings({ as_of: "2025-01-01" });
check("as_of before every snapshot is not-found with the dates that exist", !a.ok && a.reason === "not-found" && a.snapshots.length === 2 && /on or before 2025-01-01/.test(a.message));
a = await SRC.rankings({ as_of: "2026-11-30" });
check("as_of between snapshots resolves to the one in force, and says which date was asked", a.ok && a.snapshot.id === "ds-demo-2026-11-24" && !a.latest && a.requested_as_of === "2026-11-30");
a = await SRC.rankings({ as_of: "2026-11-24" });
check("as_of on a snapshot date reports no separate request date", a.ok && a.requested_as_of === null);
a = await SRC.rankings({ as_of: "garbage" });
check("a non-date as_of is not-found, never a silent latest", !a.ok && a.reason === "not-found" && /not a date/.test(a.message));
a = await SRC.rankings({ cohort: "nft" });
check("nft cohort answers with collection identifiers", a.ok && a.rows.every((r) => r.asset_id.startsWith("col_")));
fail500 = true;
a = await SRC.rankings({});
check("snapshot load failure is unavailable and offers the last good snapshot", !a.ok && a.reason === "unavailable" && a.lastGood === "2026-11-24", a);
fail500 = false;

// ── The page script shows; it does not compute ──────────────────────────────
const page = fs.readFileSync(path.join(root, "assets/js/research-index.js"), "utf8");
const code = page.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
check("research-index.js does no arithmetic on cap fields",
  !/cap_usd\s*[-+*/%]|[-+*/%]\s*[\w.]*cap_usd|Number\([^)]*cap_usd|parse(Float|Int)\([^)]*cap_usd/.test(code));
check("research-index.js never sorts or filters rows itself", !/rows\.(sort|filter)\(/.test(code));
check("research-index.js reads data only through DefiResearchSource", !/fetch\(/.test(code) && code.includes("SRC.rankings("));
check("research page is noindex and out of the sitemap while data is demo",
  /^noindex: true$/m.test(fs.readFileSync(path.join(root, "research/index.html"), "utf8")) && /^sitemap: false$/m.test(fs.readFileSync(path.join(root, "research/index.html"), "utf8")));

{
  const { CHAINS } = await import("../worker/lib/chains.js");
  const list = (Array.isArray(CHAINS) ? CHAINS : Object.values(CHAINS)).filter((c) => c.chainId), names = SRC.CHAIN;
  check("chain names in the filter are the ones the rest of the product uses", list.length >= 11 && list.every((c) => names["eip155:" + c.chainId] === c.name), list.filter((c) => names["eip155:" + c.chainId] !== c.name).map((c) => c.name));
}

// ── Codes in words: every code the API or the demo can send has a label ──────
{
  const bands = await import("../worker/lib/asset-bands.js"), classes = await import("../worker/lib/classification.js");
  const { SOURCE_CLASSES } = await import("../worker/lib/class-gate.js"), { EVENT_TYPES } = await import("../worker/handlers/v1/timeline.js");
  const demo = { classes: man.cohorts.flatMap((c) => c.snapshots.flatMap((d) => read(`rankings-${c.id}-${d}.json`).rows.flatMap((r) => r.classes))), evidence: [], events: [] };
  for (const f of fs.readdirSync(path.join(FIX, "assets"))) {
    const a = read("assets/" + f);
    demo.classes.push(...a.asset.classes); demo.events.push(...a.timeline.events.map((e) => e.type));
    for (const s of Object.values(a.snapshots)) demo.evidence.push(...s.evidence.map((e) => e.type));
  }
  const map = (file, name) => vm.runInNewContext("(" + new RegExp("var " + name + " = (\\{[\\s\\S]*?\\});").exec(fs.readFileSync(path.join(root, "assets/js", file), "utf8"))[1] + ")");
  const wordless = (words, codes) => [...new Set(codes)].filter((c) => !/^[A-Z][A-Za-z -]+$/.test(words[c] || ""));
  const all = [["asset classes", SRC.CLASS, [...classes.CLASS_NAMES, classes.UNCLASSIFIED, ...demo.classes]]];
  for (const f of ["research-index.js", "research-asset.js"]) all.push([f + " bands", map(f, "BAND_LABEL"), bands.BAND_KEYS], [f + " reasons for no rating", Object.fromEntries(Object.entries(map(f, "REASON")).map(([k, v]) => [k, v.replace(/[;,]/g, "")])), bands.REASON_CODES]);
  all.push(["index: rating statuses", map("research-index.js", "STATUS_LABEL"), bands.STATES], ["asset page: evidence types", map("research-asset.js", "EV_TYPE"), [...SOURCE_CLASSES, ...demo.evidence]], ["asset page: timeline events", map("research-asset.js", "TL_TYPE"), [...EVENT_TYPES, ...demo.events]]);
  for (const [what, words, codes] of all) check("in words, " + what, codes.length >= 3 && wordless(words, codes).length === 0, wordless(words, codes));
  const warned = [];
  sandbox.console = { warn: (...a) => warned.push(a.join(" ")) };
  check("a class without words goes to the console, not to the page", SRC.classes(["native", "new_kind"]) === "Native crypto asset, Other" && warned.length === 1 && /new_kind/.test(warned[0]) && SRC.classes([]) === "", warned);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall research index checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
