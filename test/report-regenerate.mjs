// Regenerate-and-verify from stored inputs (#234), on committed fixtures.
//
// An asset report is generated from the research fixture's Aurelia snapshots
// (assets/fixtures/research/assets/ast_xbc6mpn38wyyrvmpfhx3q9hfzr.json) and the
// committed licence register (assets/fixtures/research/licences.json) through
// the real research-export producer (assets/js/research-export.js), then
// regenerated from nothing but the record's stored identifiers. A portfolio
// report goes through the #120 producer (assets/js/rwa-report-snapshot.js).
// The fixture data is synthetic; the snapshot store below presents it as the
// published store a server would read. Offline: net-guard is loaded and every
// fetch is counted.
//
//   node --no-warnings test/report-regenerate.mjs
import "./lib/net-guard.mjs";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildReportRecord, canonicalJson, contentHash, verifyStored } from "../worker/lib/report-record.js";
import { FORMATS, renderReport } from "../worker/lib/report-render.js";
import {
  ASSET_SNAPSHOT_SCHEMA, SUPPORTED_TYPES, regenerateSnapshot, regenerateAndVerify,
} from "../worker/lib/report-regenerate.js";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const clone = (v) => JSON.parse(JSON.stringify(v));

// Every fetch from here on is counted; net-guard also refuses any non-loopback socket.
let fetches = 0;
const guarded = globalThis.fetch;
globalThis.fetch = (...a) => { fetches++; return guarded(...a); };

// The real producers, loaded the way the browser loads them.
const exportCtx = { window: {} };
vm.createContext(exportCtx);
vm.runInContext(fs.readFileSync(path.join(root, "assets/js/research-export.js"), "utf8"), exportCtx);
const EXPORT = exportCtx.window.DefiResearchExport;
const rwaMod = { exports: {} };
const rwaCtx = { module: rwaMod };
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/rwa-grade-bands.js"), "utf8"), rwaCtx);
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/rwa-report-snapshot.js"), "utf8"), rwaCtx);
const RWA = rwaMod.exports;

// ---- stores: published snapshots and licence registers, by identifier ----
const AUR = readJson("assets/fixtures/research/assets/ast_xbc6mpn38wyyrvmpfhx3q9hfzr.json");
const REGISTER = readJson("assets/fixtures/research/licences.json");
function assetStore(d) {
  const dates = Object.keys(d.snapshots).sort().reverse();
  const m = new Map();
  dates.forEach((date, i) => {
    const newer = i > 0 ? d.snapshots[dates[i - 1]] : null;
    m.set(d.snapshots[date].snapshot_id, { asset: d.asset, snapshot: d.snapshots[date], demo: false,
      superseded_by: newer ? { snapshot_id: newer.snapshot_id, as_of: newer.as_of } : null });
  });
  return m;
}
const snapshots = assetStore(AUR);
const registers = new Map([[REGISTER.register_version, REGISTER]]);
const deps = (over = {}) => ({
  loadSnapshot: (id) => (snapshots.has(id) ? clone(snapshots.get(id)) : null),
  loadRegister: (v) => (registers.has(v) ? clone(registers.get(v)) : null),
  exportBuilder: EXPORT, portfolioBuilder: RWA, ...over,
});

let seed = 0;
const rand = () => { seed++; const b = new Uint8Array(16); for (let i = 0; i < 16; i++) b[i] = (seed * 53 + i * 7 + 11) & 255; return b; };
const CREATED = "2026-12-02T09:00:00.000Z";

/** Generate a record the way the server would: the same producer call regeneration uses. */
function generate(type, subject, inputs, d = deps()) {
  const req = { type, inputs, created_at: CREATED };
  const s = regenerateSnapshot(req, d);
  if (!s.ok) throw new Error("generation failed: " + JSON.stringify(s));
  const r = buildReportRecord({ type, subject, inputs, created_at: CREATED, requested_by: "u_fixture", snapshot: s.snapshot }, { random: rand });
  if (!r.ok) throw new Error("record refused: " + JSON.stringify(r));
  return r.record;
}

const LATEST = AUR.snapshots["2026-12-01"], OLDER = AUR.snapshots["2026-11-24"];
const assetInputs = (snap) => ({ snapshot_ids: [snap.snapshot_id], model_versions: [snap.model_version], registry_version: REGISTER.register_version });
const RECORD = generate("asset", { type: "asset", id: AUR.asset.asset_id }, assetInputs(LATEST));
const STORED = Object.fromEntries(FORMATS.map((f) => [f, renderReport(RECORD, f).body]));

/* ---------- the record is built from the real fixture ---------- */
check("asset record: built from the committed Aurelia snapshot through research-export",
  RECORD.snapshot.schema_version === ASSET_SNAPSHOT_SCHEMA && RECORD.snapshot.snapshot.snapshot_id === LATEST.snapshot_id &&
  RECORD.snapshot.subject.asset_id === AUR.asset.asset_id && RECORD.snapshot.licence_register === REGISTER.register_version,
  RECORD.snapshot.snapshot);
check("asset record: the stored copy hashes to its content hash", verifyStored(RECORD).matches);
check("asset record: export version and model version are carried",
  RECORD.snapshot.export_version === EXPORT.EXPORT_VERSION && RECORD.snapshot.snapshot.model_version === LATEST.model_version);

/* ---------- regenerate twice: byte-identical, same hash ---------- */
const a1 = regenerateSnapshot(RECORD, deps()), a2 = regenerateSnapshot(RECORD, deps());
check("regenerating twice from stored identifiers: byte-identical canonical JSON",
  a1.ok && a2.ok && canonicalJson(a1.snapshot) === canonicalJson(a2.snapshot) && canonicalJson(a1.snapshot) === canonicalJson(RECORD.snapshot));
check("regenerating twice: the recomputed content hash equals the stored hash both times",
  contentHash({ ...RECORD, snapshot: a1.snapshot }) === RECORD.content_hash && contentHash({ ...RECORD, snapshot: a2.snapshot }) === RECORD.content_hash);
const v1 = regenerateAndVerify(RECORD, deps()), v2 = regenerateAndVerify(RECORD, deps());
check("regenerateAndVerify: matches, stored record intact, regenerated hash = stored hash",
  v1.ok && v1.matches && v1.content_hash.stored_intact && v1.content_hash.matches && v1.content_hash.regenerated === RECORD.content_hash, v1.content_hash);
check("regenerateAndVerify: every format re-renders byte-identical, no differences",
  FORMATS.every((f) => v1.formats[f].matches && v1.formats[f].artifact_matches_record && v1.formats[f].differences.length === 0 &&
    v1.formats[f].regenerated_hash === v1.formats[f].artifact_hash), v1.formats);
check("regenerateAndVerify twice: identical answers", canonicalJson(v1) === canonicalJson(v2));
const withArtifacts = regenerateAndVerify(RECORD, deps(), { artifacts: STORED });
check("stored artifacts of every format: each matches the regeneration",
  withArtifacts.matches && FORMATS.every((f) => withArtifacts.formats[f].artifact_supplied && withArtifacts.formats[f].matches));

/* ---------- an older, superseded snapshot regenerates as itself ---------- */
const OLD_RECORD = generate("asset", { type: "asset", id: AUR.asset.asset_id }, assetInputs(OLDER));
const vOld = regenerateAndVerify(OLD_RECORD, deps());
check("superseded snapshot: regenerates as itself with superseded_by, and matches",
  vOld.matches && OLD_RECORD.snapshot.snapshot.snapshot_id === OLDER.snapshot_id &&
  OLD_RECORD.snapshot.snapshot.superseded_by?.snapshot_id === LATEST.snapshot_id);

/* ---------- pruned inputs: input_missing naming the input ---------- */
const pruned = deps({ loadSnapshot: () => null });
const p1 = regenerateAndVerify(RECORD, pruned);
check("pruned snapshot: input_missing names snapshot_ids and the id, no result built",
  !p1.ok && p1.error === "input_missing" && p1.input === "snapshot_ids" && p1.id === LATEST.snapshot_id && !("formats" in p1), p1);
const p2 = regenerateAndVerify(RECORD, deps({ loadRegister: () => null }));
check("pruned register version: input_missing names registry_version and the version",
  !p2.ok && p2.error === "input_missing" && p2.input === "registry_version" && p2.version === REGISTER.register_version, p2);
const noInputs = { ...RECORD, inputs: { ...RECORD.inputs, model_versions: [] } };
const p3 = regenerateSnapshot(noInputs, deps());
check("a record without stored model versions: input_missing names model_versions", !p3.ok && p3.error === "input_missing" && p3.input === "model_versions", p3);
// Never silently current data: a store answering with another snapshot for the id is refused.
const wrong = regenerateSnapshot(RECORD, deps({ loadSnapshot: () => clone(snapshots.get(OLDER.snapshot_id)) }));
check("a store answering with a different snapshot: input_mismatch, not used", !wrong.ok && wrong.error === "input_mismatch" && wrong.found === OLDER.snapshot_id, wrong);
const wrongReg = regenerateSnapshot(RECORD, deps({ loadRegister: () => ({ ...clone(REGISTER), register_version: "demo-9" }) }));
check("a store answering with a different register version: input_mismatch, not used",
  !wrongReg.ok && wrongReg.error === "input_mismatch" && wrongReg.input === "registry_version" && wrongReg.found === "demo-9", wrongReg);
const wrongModel = regenerateSnapshot(RECORD, deps({ loadSnapshot: (id) => ({ ...clone(snapshots.get(id)), snapshot: { ...clone(snapshots.get(id).snapshot), model_version: "asset-2027.01" } }) }));
check("a stored snapshot under another model version: input_mismatch names model_versions",
  !wrongModel.ok && wrongModel.error === "input_mismatch" && wrongModel.input === "model_versions", wrongModel);

/* ---------- changed register version: mismatch with differences listed ---------- */
const REG2 = clone(REGISTER);
REG2.register_version = "demo-2";
REG2.sources["Demo chain reader"] = { redistribution: "forbidden", licence: "Demo chain terms v2 (display only)" };
registers.set("demo-2", REG2);
const reVersioned = { ...RECORD, inputs: { ...RECORD.inputs, registry_version: "demo-2" } };
// The altered record no longer renders (its hash fails), so the stored artifacts are compared.
const m1 = regenerateAndVerify(reVersioned, deps(), { artifacts: STORED });
check("record pointing at another register version: matches false",
  m1.ok && !m1.matches && !m1.snapshot.matches && !m1.content_hash.matches, m1.content_hash);
check("register change: differences list the register version and a withheld value",
  m1.snapshot.differences.some((d) => d.path === "/licence_register" && d.stored === "demo-1" && d.regenerated === "demo-2") &&
  m1.snapshot.differences.some((d) => /withheld_under_licence$/.test(d.path) && d.regenerated === true), m1.snapshot.differences.slice(0, 5));
check("register change: every stored artifact is a mismatch with field differences",
  FORMATS.every((f) => !m1.formats[f].matches && m1.formats[f].differences.some((d) => d.path === "/licence_register")), Object.fromEntries(FORMATS.map((f) => [f, m1.formats[f].differences.slice(0, 2)])));
// The register stored under the recorded version edited in place: the record is intact, the regeneration is not.
registers.set("demo-1", { ...clone(REGISTER), sources: { ...clone(REGISTER.sources), "Demo market feed A": { redistribution: "forbidden", licence: "changed" } } });
const m2 = regenerateAndVerify(RECORD, deps());
check("register edited under the same version: stored record intact, regeneration mismatch listed",
  m2.ok && !m2.matches && m2.content_hash.stored_intact && !m2.content_hash.matches && m2.snapshot.differences.length > 0 &&
  m2.snapshot.differences.every((d) => d.path !== "/licence_register"), m2.snapshot.differences.slice(0, 3));
registers.set("demo-1", REGISTER);
check("register restored: matches again", regenerateAndVerify(RECORD, deps()).matches);

/* ---------- tampered stored artifact: mismatch ---------- */
const tamperedJson = STORED.json.replace(`"snapshot_id":"${LATEST.snapshot_id}"`, `"snapshot_id":"ds-forged"`);
const tamperedCsv = STORED.csv.replace(/\n(field,\/rating\/value\/value,)"?([^\n]*)/, "\n$1\"\"\"999\"\"\"");
const t = regenerateAndVerify(RECORD, deps(), { artifacts: { json: tamperedJson, csv: tamperedCsv, html: STORED.html, pdf: STORED.pdf.replace("Values", "Va1ues") } });
check("tampered JSON artifact: mismatch, the changed field listed, the record itself still matches",
  tamperedJson !== STORED.json && !t.formats.json.matches && !t.formats.json.artifact_matches_record &&
  t.formats.json.differences.some((d) => d.path === "/snapshot/snapshot_id" && d.stored === "ds-forged") && t.snapshot.matches,
  t.formats.json.differences);
check("tampered CSV artifact: mismatch with the rating value listed",
  tamperedCsv !== STORED.csv && !t.formats.csv.matches && t.formats.csv.differences.some((d) => d.path === "/rating/value/value"), t.formats.csv.differences);
check("tampered PDF artifact: mismatch with a first differing line", !t.formats.pdf.matches && t.formats.pdf.first_difference != null);
check("untouched HTML artifact in the same call: matches", t.formats.html.matches);
check("any tampered format: overall matches false", !t.matches);
const garbled = regenerateAndVerify(RECORD, deps(), { artifacts: { json: "{not json" }, formats: ["json"] });
check("unreadable artifact: mismatch, said so", !garbled.formats.json.matches && garbled.formats.json.differences[0]?.stored === "artifact cannot be read back");
// A stored record whose content was altered after hashing.
const altered = clone(RECORD); altered.snapshot.rating.band = "Z";
const ta = regenerateAndVerify(altered, deps());
check("stored record altered after hashing: stored_intact false, mismatch with /rating/band listed",
  !ta.matches && !ta.content_hash.stored_intact && ta.snapshot.differences.some((d) => d.path === "/rating/band"), ta.snapshot.differences.slice(0, 3));

/* ---------- types and demo ---------- */
check("supported types", canonicalJson(SUPPORTED_TYPES) === '["asset","comparison","portfolio_exposure","lookthrough","scenario_run","incident"]');
for (const type of ["lookthrough", "scenario_run"]) {
  check(`${type}: a record without its run is input_missing (test/report-runs.mjs has the rest)`, regenerateSnapshot({ ...RECORD, type }, deps()).error === "input_missing");
}
for (const type of ["custom", null]) {
  const r = regenerateAndVerify({ ...RECORD, type }, deps());
  check(`${type}: typed unsupported_kind, nothing rebuilt`, !r.ok && r.error === "unsupported_kind" && r.type === type, r);
}
{
  // test/report-ratings.mjs has the comparison itself; here, what a record cites must be what it was compared from.
  const sub = (snapshot_id, model_version) => ({ asset_id: "x", rating: { snapshot_id }, model_version });
  const c = { as_of: "2026-12-01T00:00:00.000Z", comparability: { comparable: true }, subjects: [sub("s2", "m@1"), sub("s1", "m@1"), sub(null, null)] };
  const inputs = { as_of: c.as_of, snapshot_ids: ["s1", "s2"], model_versions: ["m@1"], registry_version: RECORD.inputs.registry_version };
  const go = (i = {}, d = { loadComparison: () => c }) => regenerateSnapshot({ type: "comparison", created_at: RECORD.created_at, inputs: { ...inputs, ...i } }, deps(d));
  check("comparison: rebuilt when it cites exactly what was compared", go().ok && go().snapshot.schema_version === "comparison-report/1" && go().snapshot.subjects.length === 3, go());
  check("comparison: another snapshot, model version or time is input_mismatch, named", [["snapshot_ids", ["s1"]], ["model_versions", ["m@2"]], ["as_of", "2026-12-02T00:00:00.000Z"]].every(([k, v]) => { const r = go({ [k]: v }); return r.error === "input_mismatch" && r.input === k; }));
  check("comparison: no time, no source, nothing found or no register version is input_missing", [go({ as_of: undefined }), go({}, {}), go({}, { loadComparison: () => null }), go({ registry_version: "gone" })].every((r) => r.error === "input_missing"));
}
const demo = regenerateSnapshot(RECORD, deps({ loadSnapshot: (id) => ({ ...clone(snapshots.get(id)), demo: true }) }));
check("a demo snapshot in the store: demo_not_recorded", !demo.ok && demo.error === "demo_not_recorded", demo);
check("no producer passed: producer_missing", regenerateSnapshot(RECORD, deps({ exportBuilder: null })).error === "producer_missing");

/* ---------- portfolio exposure through the #120 producer ---------- */
const WALLET = "0x00000000000000000000000000000000000000a1";
const PSTORE = new Map([
  ["hold_fixture_1", { kind: "holdings", wallet: WALLET, holdings: { status: "partial", reason: "some_calls_failed", coverage: 0.5,
    as_of: "2026-12-01T00:00:00.000Z", source: "wallet:eth_call",
    rows: [{ asset: "SYN-A", value_usd: 1000, status: "observed" }, { asset: "SYN-C", value_usd: null, status: "unpriced" }] } }],
  ["mod_fixture_custody", { kind: "module", key: "custodyPor", result: { status: "observed", value: 742, as_of: "2026-11-30",
    source: "curated-dossier", model_version: "custody-1", coverage: 1 } }],
]);
const pdeps = (over = {}) => deps({ loadSnapshot: (id) => (PSTORE.has(id) ? clone(PSTORE.get(id)) : null), ...over });
const PINPUTS = { snapshot_ids: ["hold_fixture_1", "mod_fixture_custody"], model_versions: ["custody-1"], registry_version: REGISTER.register_version };
const PREC = generate("portfolio_exposure", { type: "wallet", id: "w_fixture" }, PINPUTS, pdeps());
const pv1 = regenerateAndVerify(PREC, pdeps()), pv2 = regenerateAndVerify(PREC, pdeps());
check("portfolio: rwa-report/1 snapshot from stored holdings and module, regenerated twice identical and matching",
  PREC.snapshot.schema_version === RWA.SCHEMA_VERSION && pv1.matches && canonicalJson(pv1) === canonicalJson(pv2) && pv1.content_hash.regenerated === PREC.content_hash, pv1.content_hash);
check("portfolio: unpriced holding stays unpriced and out of the total",
  PREC.snapshot.holdings.rows.some((r) => r.asset === "SYN-C" && r.status === "unpriced" && r.value_usd === null) && PREC.snapshot.holdings.total_usd === 1000);
const pp = regenerateAndVerify(PREC, pdeps({ loadSnapshot: (id) => (id === "mod_fixture_custody" ? null : clone(PSTORE.get(id))) }));
check("portfolio: a pruned module snapshot answers input_missing naming it", !pp.ok && pp.error === "input_missing" && pp.id === "mod_fixture_custody", pp);
PSTORE.get("mod_fixture_custody").result.value = 760;
const pm = regenerateAndVerify(PREC, pdeps());
check("portfolio: a changed stored module result is a mismatch listing the module value",
  !pm.matches && pm.snapshot.differences.some((d) => d.path === "/modules/custodyPor/value" && d.stored === 742 && d.regenerated === 760), pm.snapshot.differences.slice(0, 3));

/* ---------- offline ---------- */
check("no outbound fetch during generation and regeneration", fetches === 0, { fetches });
const src = fs.readFileSync(path.join(root, "worker/lib/report-regenerate.js"), "utf8");
check("report-regenerate.js reads no network, storage or clock",
  !/\bfetch\s*\(|\benv\.|\bDate\.now|new Date\(|\.prepare\(/.test(src.replace(/\/\/.*$/gm, "")));

suiteResult(passed, failed);
