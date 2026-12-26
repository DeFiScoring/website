// Asset detail (#218): the per-asset demo fixtures and the source adapter's
// asset() and bySymbol(). The page shows what the snapshot publishes, so the
// snapshot itself must be internally consistent: overall severity equals the
// sum of the dimension contributions, matches the index row for that date,
// and a dimension without usable input has no contribution.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { REASON_CODES } from "../worker/lib/asset-bands.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(root, "assets/fixtures/research");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const read = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));

// #119 data-status contract: data-quality fields (dimension, input, evidence
// and cap status) use only its words. Publication states (rating.status,
// #269), rank_status and lifecycle.status are other contracts and are skipped.
const PINNED = { statuses: ["observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "unpriced", "demo", "conflicting"],
  usable: ["observed", "observed_zero", "stale", "partial"] };
const modPath = path.join(root, "worker/lib/data-status.js");
const C = fs.existsSync(modPath) ? await import(modPath).then((m) => ({ statuses: [...m.STATUSES], usable: [...m.USABLE] })) : PINNED;
const USABLE = C.usable;
const SKIP = new Set(["rating", "lifecycle"]);
function violations(o, at, out) {
  if (Array.isArray(o)) { o.forEach((x, i) => violations(x, at + "[" + i + "]", out)); return out; }
  if (!o || typeof o !== "object") return out;
  for (const [k, v] of Object.entries(o)) {
    if (SKIP.has(k)) continue;
    if ((k === "status" || (k.endsWith("_status") && k !== "rank_status")) && !(typeof v === "string" && C.statuses.includes(v))) out.push(at + "." + k + "=" + v);
    else if ((k === "status" || k.endsWith("_status")) && v !== "observed" && v !== "observed_zero" && k !== "rank_status" && !("reason" in o) && k === "status") out.push(at + ".reason missing for " + v);
    violations(v, at + "." + k, out);
  }
  return out;
}
const vocabBad = [];
for (const f of fs.readdirSync(FIX, { recursive: true }).filter((x) => x.endsWith(".json") && x !== "index.json" && x !== "peer-groups.json")) {
  violations(JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8")), f, vocabBad);
}
check("every data-quality status in the research fixtures is a #119 word, and every non-observed one has a reason", vocabBad.length === 0, vocabBad.slice(0, 8));

const index = {};
for (const f of fs.readdirSync(FIX).filter((x) => x.startsWith("rankings-"))) {
  const d = read(f);
  for (const r of d.rows) index[`${r.asset_id}@${d.snapshot.as_of.slice(0, 10)}`] = r;
}
const files = fs.readdirSync(path.join(FIX, "assets"));
check("a detail file for every asset in the latest token lists", ["fungible", "rwa"].flatMap((c) => read(`rankings-${c}-2026-12-01.json`).rows).every((r) => files.includes(r.asset_id + ".json")));

for (const f of files) {
  const d = read("assets/" + f);
  const a = d.asset;
  check(`${a.symbol} ${a.asset_id}: file name is the identifier, subject type asset, labelled demo`, f === a.asset_id + ".json" && a.subject_type === "asset" && d.demo === true);
  for (const [date, s] of Object.entries(d.snapshots)) {
    const tag = `${a.symbol} @${date}`;
    const row = index[`${a.asset_id}@${date}`];
    check(`${tag}: matches the index row (rank, cap, rating)`, row && row.rank === s.rank && row.cap_usd === s.cap_usd &&
      JSON.stringify(row.rating) === JSON.stringify(s.rating), { row: row && row.rating, snap: s.rating });
    check(`${tag}: snapshot dated, model named, rating dated`, s.as_of.startsWith(date) && s.model_version && s.rating.as_of);
    const contrib = s.dimensions.filter((x) => x.contribution != null);
    if (s.rating.value != null) {
      const sum = contrib.reduce((t, x) => t + Number(x.contribution), 0);
      check(`${tag}: overall ${s.rating.value} = sum of contributions (${sum.toFixed(1)})`, Math.abs(sum - s.rating.value) < 0.05);
      check(`${tag}: contribution = weight × severity for each dimension`,
        contrib.every((x) => Math.abs(Number(x.weight) * x.severity - Number(x.contribution)) < 0.05));
    } else {
      check(`${tag}: withheld or partial rating has no contribution anywhere`, contrib.length === 0, contrib.map((x) => x.key));
    }
    for (const x of s.dimensions) {
      const unusable = x.features.some((ft) => !USABLE.includes(ft.status) && ft.status !== "conflicting");
      if (unusable) check(`${tag} ${x.key}: no contribution or severity for an unusable input`, x.contribution == null && x.severity == null, x);
      check(`${tag} ${x.key}: evidence ids resolve to items in the snapshot`,
        x.evidence_ids.every((id) => s.evidence.some((e) => e.id === id)), x.evidence_ids);
    }
    check(`${tag}: every evidence item has type, source, observed and ingested times`, s.evidence.every((e) => e.type && e.source && e.observed_at && e.ingested_at));
  }
  const ev = d.timeline.events;
  check(`${a.symbol}: timeline is in occurred_at order`, ev.every((e, i) => i === 0 || ev[i - 1].occurred_at <= e.occurred_at));
  check(`${a.symbol}: amendments point at an existing event`, ev.filter((e) => e.amends).every((e) => ev.some((x) => x.id === e.amends)));
}

const byName = (n) => files.map((f) => read("assets/" + f)).find((d) => d.asset.name === n);
const aur = byName("Aurelia");
const aurPub = aur.timeline.events.filter((e) => e.type === "rating_published" && e.attribution);
check("AUR: band change attributed to the model with identical inputs",
  aurPub.length === 1 && aurPub[0].attribution.model_change && !aurPub[0].attribution.input_change &&
  aur.snapshots["2026-11-24"].rating.band !== aur.snapshots["2026-12-01"].rating.band &&
  JSON.stringify(aur.snapshots["2026-11-24"].dimensions.map((x) => x.features[0].value)) === JSON.stringify(aur.snapshots["2026-12-01"].dimensions.map((x) => x.features[0].value)));
const kel = byName("Kelvin Bridged AUR");
check("KEL bridged: change attributed to inputs, not the model",
  kel.timeline.events.some((e) => e.type === "rating_published" && e.attribution && e.attribution.input_change && !e.attribution.model_change));
check("KEL bridged: dated correction kept as a new event", kel.timeline.events.some((e) => e.type === "correction" && e.amends));
check("CVO: a recorded source disagreement", byName("Corvid Oracle").snapshots["2026-12-01"].dimensions.some((x) => x.disagreement));
const twc = byName("Tidewater Credit");
check("TWC: a coverage gap and a stale dimension", twc.timeline.coverage.gaps.length === 1 && twc.snapshots["2026-12-01"].dimensions.some((x) => x.status === "stale"));
check("FLX: withheld by override, no dimension values, no evidence shown", (() => {
  const s = byName("Fluxion").snapshots["2026-12-01"];
  return s.rating.withheld_reason === "override_withholding" && s.dimensions.every((x) => x.severity == null) && s.evidence.length === 0;
})());
check("MIN: no evidence yet and an empty timeline", byName("Minnow").snapshots["2026-12-01"].evidence.length === 0 && byName("Minnow").timeline.events.length === 0);
const tomb = files.map((f) => read("assets/" + f)).find((d) => d.asset.lifecycle.status === "tombstoned");
check("a tombstoned identifier with a successor that exists", tomb && files.includes(tomb.asset.lifecycle.successor_id + ".json"));

// ── Adapter ─────────────────────────────────────────────────────────────────
let fail = false;
const sandbox = { window: {}, URLSearchParams, fetch: async (url) => {
  const f = path.join(root, url.replace(/^\//, ""));
  if (fail && url.includes("/assets/ast_")) return { ok: false, status: 500, json: async () => ({}) };
  if (!fs.existsSync(f)) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(f, "utf8")) };
} };
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/research-source.js"), "utf8"), sandbox);
const SRC = sandbox.window.DefiResearchSource;
let r = await SRC.asset(aur.asset.asset_id);
check("asset(): latest snapshot by default", r.ok && r.latest && r.snapshot.as_of.startsWith("2026-12-01") && r.snapshots.length === 2);
r = await SRC.asset(aur.asset.asset_id, "2026-11-30");
check("asset(as_of): the snapshot in force on that date", r.ok && !r.latest && r.snapshot.as_of.startsWith("2026-11-24"));
r = await SRC.asset(aur.asset.asset_id, "2026-01-01");
check("asset(as_of before any snapshot): not-found with the dates that exist", !r.ok && r.reason === "not-found" && r.snapshots.length === 2 && r.lacks === "day" && /^No snapshot of .+ was published on or before/.test(r.message));
r = await SRC.asset("ast_00000000000000000000000000");
check("unknown identifier: not-found", !r.ok && r.reason === "not-found");
r = await SRC.asset("KEL");
check("a ticker is not accepted as an identifier", !r.ok && r.reason === "not-found");
check("a malformed identifier is quoted back", /'KEL' is not an asset identifier/.test(r.message), r.message);
r = await SRC.asset("");
check("no identifier at all says so instead of quoting an empty string (#1039)",
  !r.ok && r.reason === "not-found" && r.message === "This link has no asset identifier. Search by name or ticker on the research index.", r.message);
r = await SRC.asset(tomb.asset.asset_id);
check("tombstoned identifier answers with its lifecycle and no snapshot", r.ok && r.asset.lifecycle.status === "tombstoned" && r.snapshot === null);
fail = true;
r = await SRC.asset(aur.asset.asset_id);
check("load failure: unavailable, not not-found", !r.ok && r.reason === "unavailable");
fail = false;
const syms = await SRC.bySymbol("kel");
check("bySymbol lists both KEL assets and does not choose", syms.length === 2 && syms[0].asset_id !== syms[1].asset_id);

const page = fs.readFileSync(path.join(root, "assets/js/research-asset.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
check("research-asset.js reads data only through DefiResearchSource", !/fetch\(/.test(page));
check("research-asset.js sets the title from the name only", /document\.title = t \+/.test(page) && !/document\.title[^;]*value/.test(page));

// #178: every abstention reason code has a plain-language label on the pages that show a withheld rating.
for (const f of ["assets/js/research-asset.js", "assets/js/research-compare.js"]) {
  const src = fs.readFileSync(path.join(root, f), "utf8");
  const m = /var REASON = \{([\s\S]*?)\n  \};/.exec(src);
  const keys = m ? [...m[1].matchAll(/^\s+(\w+):/gm)].map((x) => x[1]) : [];
  const missing = REASON_CODES.filter((c) => !keys.includes(c));
  check(`${f}: every abstention reason code has a label (no raw code shown)`, m && missing.length === 0, missing);
}
{
  const snap = fs.readFileSync(path.join(root, "docs/models/snapshots.md"), "utf8");
  const listed = [...snap.matchAll(/^\| `(\w+)` \| /gm)].map((x) => x[1]).filter((c) => REASON_CODES.includes(c) || /^[a-z_]+$/.test(c));
  check("docs/models/snapshots.md lists exactly the abstention reason codes the v1 item read can return (#178)",
    REASON_CODES.every((c) => listed.includes(c)) && listed.filter((c) => !REASON_CODES.includes(c)).length === 0, { missing: REASON_CODES.filter((c) => !listed.includes(c)), extra: listed.filter((c) => !REASON_CODES.includes(c)) });
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall research detail checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
