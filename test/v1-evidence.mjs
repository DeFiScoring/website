/* GET /api/v1/assets/{id}/evidence (#222, #184 extension): the signed-out evidence of one
 * published risk snapshot, and its JSON and CSV export.
 *
 * Over a synthetic first-cohort snapshot (test/fixtures/risk-cohort), a revision of it and a
 * later snapshot, this checks that:
 *  - the endpoint body, the JSON export and the CSV export (server ?format= and the browser
 *    builder assets/js/research-export.js) describe the same snapshot with the same values;
 *  - withheld, unavailable, stale and licence-restricted rows are labelled the same in all three;
 *  - a past as_of answers the snapshot then current (marked superseded) or a typed no-snapshot;
 *  - an unknown asset answers not_found with a resolver hint;
 *  - responses are cached per snapshot and made without writes or outbound requests;
 *  - #184 evidence items keep their stance (counterevidence labelled as such), and an expired
 *    override is never shown as applied.
 * Synthetic and offline. Standalone: `node test/v1-evidence.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { suiteResult } from "./lib/suite-result.mjs";
import { computeAndRecord, SYNTHETIC_FIXTURE_REGISTER } from "../worker/lib/risk-features.js";
import { protocolTokenFeatureEvaluator, coverageContext } from "../worker/lib/risk-cohort.js";
import { runPublicationJob } from "../worker/lib/snapshot.js";
import { createOverride } from "../worker/lib/overrides.js";
import { recordEvidenceItem, reviewEvidenceItem } from "../worker/lib/evidence.js";
import { DATA_STATUS } from "../worker/lib/read-envelope.js";
import { handleV1Evidence, resolveRegister } from "../worker/handlers/v1/evidence.js";
import { sourceRegisterFor } from "../worker/lib/licence-register.js";
import { handleV1, V1_ROUTES } from "../worker/handlers/v1/index.js";
import { setupRegistry, FAMILY, SYNTHETIC_RUN, T0 } from "./fixtures/risk-cohort/setup.mjs";
import { collectCohort } from "./fixtures/risk-evidence/pages.mjs";
import { buildSnapshot, persistSnapshot } from "../worker/lib/rank-snapshot.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";
import { MEMBERS, FRESH, FRESH_2, AS_OF, AS_OF_2 } from "./fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const HOUR = 3600000;
const at = (base, h) => new Date(Date.parse(base) + h * HOUR).toISOString();

// ── the browser export, loaded as the page loads it ──────────────────────────
const sandbox = { window: {}, URLSearchParams };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, "assets/js/research-export.js"), "utf8"), sandbox);
const X = sandbox.window.DefiResearchExport;

// ── a published cohort over collected evidence ───────────────────────────────
const db = new D1(path.join(root, "migrations"));
await setupRegistry(db, root);
const M = JSON.parse(fs.readFileSync(path.join(root, "docs/models/evidence-manifest.json"), "utf8"));
const pt = MEMBERS.filter((m) => m.class === "protocol_token");
const classOf = Object.fromEntries(MEMBERS.map((m) => [m.subject_id, m.class]));
const fopts = { manifest: M, register: SYNTHETIC_FIXTURE_REGISTER, budgets: Object.fromEntries(M.entries.map((e) => [e.id, SYNTHETIC_RUN.budget_seconds])), chain_family: "evm", published_reads: ["evm"] };
const EVAL = { "protocol-token-risk": protocolTokenFeatureEvaluator };
const COHORT = "first-25-synthetic";
async function publish(fresh, asOf, { published_at = asOf, history_days = SYNTHETIC_RUN.history_days, revision_of = null, collect = true, drop = false } = {}) {
  if (collect) await collectCohort(db, pt.map((m) => ({ subject_id: m.subject_id, features: m.features(fresh) })), { ingested_at: fresh, review_by: "2027-06-01T00:00:00.000Z" });
  const cov = {};
  for (const m of pt) cov[m.subject_id] = (await computeAndRecord(db, { subject_type: "asset", subject_id: m.subject_id }, asOf, fopts)).coverage;
  return runPublicationJob(db, { cohort_id: COHORT, familyFor: (c) => FAMILY[c], subjects: MEMBERS.filter((m) => !(drop && m.dropped_in_second)).map((m) => ({ subject_type: "asset", subject_id: m.subject_id })), as_of: asOf, published_at,
    evaluators: EVAL, contextFor: async (s) => coverageContext(cov[s.subject_id] || null, { class_label: classOf[s.subject_id], history_days, evaluation: { subject_state: "assessable" } }),
    ...(revision_of ? { revision_of, revision_reason: "history_days corrected (synthetic)", revision: { revision_kind: "data_correction", actor_role: "data_steward" } } : {}) });
}

// Overrides on tok_full, recorded before the first as-of: one that expired before it, one in force
// at it that expires before the second as-of.
const OV = (over) => ({ subject_type: "asset", subject_id: "tok_full", kind: "cap_dimension", dimension_key: "treasury", min_severity: 50, reason_code: "source_dispute",
  reason_text: "Synthetic dispute over the treasury figure.", evidence_refs: ["sha256:" + "c3".repeat(32)], actor_role: "risk_reviewer", approval_ref: "review-log#synthetic-222", ...over });
const ovOpts = (atT) => ({ max_seconds: 60 * 86400, at: atT, evidence: async () => [] });
const expiredOv = await createOverride(db, OV({ starts_at: T0, expires_at: at(T0, 24), review_by: at(T0, 12), min_severity: 90 }), ovOpts(T0));
const liveOv = await createOverride(db, OV({ starts_at: at(AS_OF, -2), expires_at: at(AS_OF, 6), review_by: at(AS_OF, 3) }), ovOpts(at(AS_OF, -2)));

// #184 evidence items on tok_full: one supporting, one counterevidence (accepted before the as-of),
// and one recorded only after the first snapshot.
const hexOf = (n) => n.toString(16).padStart(2, "0").repeat(32);
const obj = (n, source_id) => {
  db.db.prepare(`INSERT INTO evidence_objects (ref, key, cls, size, request_identity, evidence_type, source_id, licence_class, observed_at, ingested_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(`sha256:${hexOf(n)}`, `evidence/sha256/${hexOf(n).slice(0, 2)}/${hexOf(n)}`, "evidence", 10, null, "issuer_disclosure", source_id, "synthetic", "2026-11-30", "2026-11-30T00:00:00Z");
  return hexOf(n);
};
const EI = (h, extra) => ({ subject_type: "asset", subject_id: "tok_full", dimension: "treasury", evidence_type: "issuer_disclosure", document_kind: "filing", source_id: "synthetic_curated",
  published_at: "2026-11-29", retrieved_at: "2026-11-30T00:00:00Z", content_hash: h, storage_ref: `sha256:${h}`, reviewer_role: "risk_research", summary: "Synthetic treasury filing.",
  doc_url: "https://example.test/doc/" + h.slice(0, 8), ...extra });
const accept = (item_id, atT) => reviewEvidenceItem(db, { item_id, decision: "accepted", reviewer_role: "model_reviewer", reason: "document read", at: atT });
const supId = (await recordEvidenceItem(db, EI(obj(1, "synthetic_curated"), { stance: "supports" }), { at: "2026-11-30T01:00:00Z" })).item_id;
await accept(supId, "2026-11-30T02:00:00Z");
const conId = (await recordEvidenceItem(db, EI(obj(2, "synthetic_curated"), { stance: "contradicts", material: false, contradicts_item_id: supId, document_kind: "incident_report",
  summary: "Synthetic report questioning the treasury figure." }), { at: "2026-11-30T03:00:00Z" })).item_id;
await accept(conId, "2026-11-30T04:00:00Z");
const lateId = (await recordEvidenceItem(db, EI(obj(3, "synthetic_curated"), { stance: "context", summary: "Recorded after the first snapshot." }), { at: at(AS_OF, 3) })).item_id;
await accept(lateId, at(AS_OF, 4));

const S1 = await publish(FRESH, AS_OF);
const R1 = await publish(FRESH, AS_OF, { published_at: at(AS_OF, 1), history_days: 61, revision_of: S1.snapshot_id, collect: false });
const S2 = await publish(FRESH_2, AS_OF_2, { drop: true });
check("fixture: a snapshot, its revision and a later snapshot are published",
  [S1, R1, S2].every((p) => p.state === "published") && new Set([S1, R1, S2].map((p) => p.snapshot_id)).size === 3, [S1, R1, S2]);

// Register in the browser export's shape: the market source is display-only.
const REG = { register_version: "test-222", sources: {
  synthetic_indexer_a: { redistribution: "allowed", licence: "Synthetic open terms" }, synthetic_indexer_b: { redistribution: "allowed", licence: "Synthetic open terms" },
  synthetic_curated: { redistribution: "allowed", licence: "Synthetic research" }, synthetic_market: { redistribution: "forbidden", licence: "Synthetic vendor terms (display only)" } } };
const OPEN = JSON.parse(JSON.stringify(REG)); OPEN.sources.synthetic_market.redistribution = "allowed";

// ── guards: no writes, no outbound requests ──────────────────────────────────
let writes = 0;
const guarded = { prepare(sql) { if (/^\s*(INSERT|UPDATE|DELETE|CREATE|DROP)/i.test(sql)) writes++; return db.prepare(sql); }, batch: (s) => { writes++; return db.batch(s); } };
const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input) => { calls.push(String(input?.url ?? input)); throw new Error("v1-evidence: outbound fetch on a public read"); };

const NOW = Date.parse(at(AS_OF_2, 1));
const env = { HEALTH_DB: guarded };
// opts, when given, replaces { register } (the default-register path passes no register at all).
const get = async (p, { register = REG, headers = {}, method = "GET", e = env, opts = null } = {}) => {
  const res = await handleV1Evidence(new Request("https://x.test" + p, { method, headers }), e, { now: () => NOW, ...(opts ?? { register }) });
  const text = res.status === 304 ? "" : await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { res, text, body };
};
const path_ = (id, q = "") => `/api/v1/assets/${id}/evidence${q}`;

// ── 1. signed-out read of the current snapshot ───────────────────────────────
const cur = await get(path_("tok_full"));
const d = cur.body?.data;
check("signed out (no cookie, no key): 200 with the v1 envelope, no cookie set",
  cur.res.status === 200 && cur.body.meta && cur.body.links && !cur.res.headers.get("set-cookie") && /application\/json/.test(cur.res.headers.get("content-type")), cur.res.status);
check("no as_of: the cohort's current snapshot (the later one)", d.snapshot.snapshot_id === S2.snapshot_id && d.snapshot.as_of === AS_OF_2 && cur.body.meta.as_of === AS_OF_2, d.snapshot);
check("the body names snapshot id, as-of, publication, model version, content hash and the model card",
  d.snapshot.published_at === AS_OF_2 && d.snapshot.model_version === "protocol-token-risk@0.1.0-draft" && /^[0-9a-f]{64}$/.test(d.snapshot.content_hash) &&
  d.snapshot.model_card_url === "/docs/models/cards/protocol-token/" && cur.body.meta.methodology_url === d.snapshot.model_card_url, d.snapshot);
const feats = (body) => body.data.snapshot.dimensions.flatMap((x) => x.features);
check("every driver lists the features behind it (16 protocol-token features over 5 drivers)",
  d.snapshot.dimensions.length === 5 && feats(cur.body).length === 16 && d.snapshot.unattributed_features.length === 0, d.snapshot.dimensions.map((x) => [x.key, x.features.length]));
const valued = feats(cur.body).filter((f) => f.value != null);
check("every feature value carries unit, #119 status, observed-at, age and source", valued.length > 0 &&
  valued.every((f) => f.unit && DATA_STATUS.includes(f.status) && f.observed_at && Number.isInteger(f.age_seconds) && f.source.length), valued.filter((f) => !(f.unit && f.source.length)));
const obs = feats(cur.body).flatMap((f) => f.observations);
check("every observation carries value or a licence marker, unit, status, source, source class, observed-at, ingested-at and age",
  obs.length > 0 && obs.every((o) => (o.value != null || o.withheld_under_licence) && o.unit && o.status && o.source && o.source_class && o.observed_at && o.ingested_at && Number.isInteger(o.age_seconds)), obs.slice(0, 2));
check("a measured zero is exported as 0 with status observed_zero, not as missing",
  feats(cur.body).some((f) => f.key === "pt.incidents_in_lookback" && f.value === "0" && f.status === "observed_zero"));
check("worst-of aggregation: no weight is invented (null), drivers carry severity and band", d.snapshot.aggregation === "worst_of" &&
  d.snapshot.dimensions.every((x) => x.weight === null && x.severity != null && x.band), d.snapshot.dimensions);
check("an asset in no published ranking has no capitalization: labelled unavailable, with the reason and the link",
  d.snapshot.cap_usd === null && d.snapshot.cap_status === "unavailable" && d.snapshot.rank_reason === "not_in_a_published_ranking" && /capitalization$/.test(d.snapshot.links.capitalization));

// ── 2. withheld, unavailable, stale and licence states ───────────────────────
const miss = (await get(path_("tok_missing"))).body.data;
const tr = miss.snapshot.dimensions.find((x) => x.key === "treasury");
check("tok_missing: rating has no value and names its reason; the missing input is null with its reason",
  miss.snapshot.rating.value === null && miss.snapshot.rating.status === "partially_assessed" && miss.snapshot.rating.withheld_reason === "required_dimension_insufficient" &&
  tr.status === "insufficient" && tr.severity === null && tr.features[0].value === null && tr.features[0].status === "insufficient" && tr.features[0].reason === "input_missing", tr);
const stb = await get(path_("stb_1"));
check("stb_1 (withheld before evaluation): 200, status withheld with class_model_not_ready, no value, no driver",
  stb.res.status === 200 && stb.body.data.snapshot.rating.status === "withheld" && stb.body.data.snapshot.rating.reasons[0] === "class_model_not_ready" &&
  stb.body.data.snapshot.rating.value === null && stb.body.data.snapshot.dimensions.length === 0, stb.body.data.snapshot.rating);
const staleBody = (await get(path_("tok_stale"), { register: OPEN })).body;
const liq = staleBody.data.snapshot.dimensions.find((x) => x.key === "realizable_liquidity");
check("tok_stale: the driver is stale and every 20-day-old input is flagged stale per row, with its age",
  liq.status === "stale" && liq.features.length === 4 && liq.features.every((f) => f.status === "stale" && f.reason === "older_than_max_input_age" && f.age_seconds >= 20 * 86400), liq.features.map((f) => [f.key, f.status, f.age_seconds]));
const fullLiq = d.snapshot.dimensions.find((x) => x.key === "realizable_liquidity").features;
const mkt = fullLiq.filter((f) => f.sources.includes("synthetic_market"));
check("licence: inputs from the display-only source carry no value, an explicit marker and the licence name",
  mkt.length === 3 && mkt.every((f) => f.value === null && f.withheld_under_licence === true && f.source === "synthetic_market" && f.licence === "Synthetic vendor terms (display only)" &&
  f.observations.every((o) => o.value === null && o.withheld_under_licence)), mkt);
{
  const all = [...feats({ data: d }), ...feats({ data: d }).flatMap((f) => f.observations), ...d.snapshot.evidence];
  const held = all.filter((x) => x.withheld_under_licence), shown = all.filter((x) => !x.withheld_under_licence);
  const zeros = (await db.prepare("SELECT observation_id FROM observations WHERE source_id = 'synthetic_market' AND status = 'observed_zero'").all()).results.map((r) => r.observation_id);
  check("licence: the fixture withholds a value that is zero", held.some((x) => zeros.includes(x.observation_id || x.id)));
  check("licence: a withheld value's status never says it was zero", held.every((x) => x.status !== "observed_zero" && x.feature_status !== "observed_zero"),
    held.filter((x) => x.status === "observed_zero").map((x) => x.key || x.observation_id || x.id));
  check("licence: a published zero keeps observed_zero", shown.some((x) => x.status === "observed_zero"));
}
check("licence: no observation evidence summary from that source is published", d.snapshot.evidence.filter((e) => e.source === "synthetic_market").every((e) => e.summary === null && e.withheld_under_licence));
const openFull = (await get(path_("tok_full"), { register: OPEN })).body.data;
check("licence: allowing the source in the register puts its values back (the register decides, not code)",
  openFull.snapshot.dimensions.find((x) => x.key === "realizable_liquidity").features.some((f) => f.key === "pt.liq_ref_cost_bps" && f.value === "20"));
const noReg = (await get(path_("tok_full"), { register: null })).body.data;
check("licence: without a register nothing is cleared (fail closed): every value withheld and named",
  feats({ data: noReg }).filter((f) => f.feature_status !== "insufficient").every((f) => f.value === null && f.withheld_under_licence) && noReg.licence_register === null);

// ── 2b. default register: the channel register (owner decision 2026-12-16, #222/#195) ──
// What the router passes (no register): docs/data-contracts/source-licences.json, bundled,
// read for the api channel. Every row there is under_review today, and the fixture's sources
// are not in it, so every value is withheld and named; nothing is fetched or written.
const CHANNEL = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/source-licences.json"), "utf8"));
const chanSources = sourceRegisterFor(CHANNEL, "api", NOW);
check("default register: the channel register converts for the api channel; an under_review source is forbidden with its licence id and reason",
  chanSources && chanSources.register_version === `source-licences/1@${CHANNEL.reviewed_at}:api` &&
  chanSources.sources.coingecko?.redistribution === "forbidden" && chanSources.sources.coingecko.licence === "lic-coingecko-public-api (licence_under_review)" &&
  Object.values(chanSources.sources).every((x) => x.redistribution === "forbidden"), chanSources);
const defBody = (await get(path_("tok_full"), { opts: {} })).body.data;
check("default register (no opts.register): the endpoint uses the channel register, named in licence_register",
  defBody.licence_register === chanSources.register_version && JSON.stringify(resolveRegister({}, NOW)) === JSON.stringify(chanSources), defBody.licence_register);
check("default register: a source absent from the channel register is withheld (fail closed) with marker {withheld_under_licence, source, licence}",
  feats({ data: defBody }).filter((f) => f.feature_status !== "insufficient").every((f) => f.value === null && f.withheld_under_licence === true &&
    typeof f.source === "string" && f.licence === "not in the licence register" && f.observations.every((o) => o.value === null && o.withheld_under_licence)));
// The same conversion with a source-licences/1 document that grants rights (synthetic, injected).
const LIC = (id, source, redistribution, extra = {}) => ({ licence_id: id, source, state: "active", redistribution, attribution: null, upstreams: [source],
  effective: "2026-01-01", expires: null, decision_ref: "test-222-owner-decision", reviewer: "test", ...extra });
const GRANT = { schema: "source-licences/1", reviewed_at: "2026-12-16", licences: [
  LIC("lic-synth-a", "synthetic_indexer_a", "api"), LIC("lic-synth-b", "synthetic_indexer_b", "api"), LIC("lic-synth-curated", "synthetic_curated", "api"),
  LIC("lic-synth-market", "synthetic_market", "display_only")] };
const granted = (await get(path_("tok_full"), { opts: { licenceRegister: GRANT } })).body.data;
const gLiq = granted.snapshot.dimensions.find((x) => x.key === "realizable_liquidity").features;
const gAllowed = feats({ data: granted }).filter((f) => f.feature_status !== "insufficient" && !f.sources.includes("synthetic_market"));
check("default-path conversion: a source the register permits on the api channel shows its value",
  gAllowed.length > 0 && gAllowed.every((f) => f.value !== null && !f.withheld_under_licence), gAllowed.filter((f) => f.value === null).map((f) => f.key));
check("default-path conversion: a display-only source is withheld on the api channel with marker {withheld_under_licence, source, licence}",
  gLiq.filter((f) => f.sources.includes("synthetic_market")).length === 3 && gLiq.filter((f) => f.sources.includes("synthetic_market")).every((f) => f.value === null &&
    f.withheld_under_licence === true && f.source === "synthetic_market" && f.licence === "lic-synth-market (licence_display_only_excludes_api)"), gLiq);
const broken = [null, { schema: "nope" }, { ...GRANT, licences: [...GRANT.licences, LIC("lic-x", "synthetic_indexer_a", "api", { decision_ref: null })] }, "not json"];
const brokenBodies = await Promise.all(broken.map((doc) => get(path_("tok_full"), { opts: { licenceRegister: doc } })));
check("missing or broken channel register (null, wrong schema, active row without decision_ref, not an object): every value withheld, licence_register null",
  brokenBodies.every((b) => b.res.status === 200 && b.body.data.licence_register === null &&
    feats(b.body).filter((f) => f.feature_status !== "insufficient").every((f) => f.value === null && f.withheld_under_licence && f.licence === "not in the licence register")),
  brokenBodies.map((b) => b.body?.data?.licence_register));
check("explicit register injection still wins over the channel register", (await get(path_("tok_full"), { opts: { register: REG, licenceRegister: GRANT } })).body.data.licence_register === "test-222");

// ── 3. endpoint, JSON export and CSV export describe the same snapshot ──────
function parseCSV(text) {
  const out = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\r") { /* CRLF */ }
    else if (c === "\n") { row.push(cell); out.push(row); row = []; cell = ""; }
    else cell += c;
  }
  return out;
}
const neutral = (v) => (/^[=+\-@\t\r]/.test(v) && !/^-\d+(\.\d+)?$/.test(v) ? "'" + v : v);
async function parity(id, q, register, tag, opts = null) {
  const ep = (await get(path_(id, q), { register, opts })).body;
  const j = await get(path_(id, (q ? q + "&" : "?") + "format=json"), { register, opts });
  const c = await get(path_(id, (q ? q + "&" : "?") + "format=csv"), { register, opts });
  // The page builds from the register the endpoint resolved (default path: the channel register for the api channel).
  const client = X.build(JSON.parse(JSON.stringify(ep.data)), opts ? resolveRegister(opts, NOW) : register);
  const jx = JSON.parse(j.text);
  const rows = parseCSV(c.text);
  const col = (n) => X.COLUMNS.indexOf(n);
  const sid = ep.data.snapshot.snapshot_id;
  check(`${tag}: server JSON export is byte-identical to the browser builder over the endpoint body`, j.text === X.toJSON(client));
  check(`${tag}: server CSV export is byte-identical to the browser builder over the endpoint body`, c.text === X.toCSV(client));
  check(`${tag}: download headers name the file by asset and snapshot`,
    c.res.headers.get("content-disposition").startsWith(`attachment; filename="`) && c.res.headers.get("content-disposition").includes(id) && c.res.headers.get("content-disposition").includes(sid) && /text\/csv/.test(c.res.headers.get("content-type")));
  check(`${tag}: endpoint, JSON and CSV carry the same snapshot id, as-of and model version`,
    jx.snapshot.snapshot_id === sid && jx.snapshot.as_of === ep.data.snapshot.as_of && jx.snapshot.model_version === ep.data.snapshot.model_version &&
    rows.slice(1).every((r) => r[col("snapshot_id")] === sid && r[col("model_version")] === ep.data.snapshot.model_version) &&
    rows.some((r) => r[0] === "snapshot" && r[2] === "as_of" && r[3] === ep.data.snapshot.as_of) && ep.meta.as_of === ep.data.snapshot.as_of, { sid, j: jx.snapshot });
  // Every feature: same value, status and reason (or the same licence marker) in all three.
  const bad = [];
  for (const dim of ep.data.snapshot.dimensions) for (const f of dim.features) {
    const ji = jx.dimensions.find((x) => x.key === dim.key).inputs.find((x) => x.key === f.key);
    const cr = rows.find((r) => r[0] === "input" && r[1] === `${dim.key}/${f.key}`);
    if (f.withheld_under_licence) {
      if (!(ji.withheld_under_licence && ji.licence === f.licence && ji.value === undefined && cr[col("value")] === "" && cr[col("reason")] === "withheld_under_licence: " + f.licence && cr[col("source")] === f.source)) bad.push(["licence", f.key]);
    } else if (!(ji.value === f.value && ji.status === f.status && (ji.reason || null) === (f.reason || null) && ji.observed_at === f.observed_at &&
      cr[col("value")] === neutral(f.value ?? "") && cr[col("status")] === f.status && cr[col("reason")] === (f.reason || "") && cr[col("observed_at")] === (f.observed_at || "") &&
      cr[col("unit")] === (f.unit || "") && ji.source === f.source.join(" + "))) bad.push(["value", f.key, f, ji, cr]);
  }
  check(`${tag}: every input has the same value, unit, status, reason and observed-at (or the same licence marker) in endpoint, JSON and CSV`, bad.length === 0, bad.slice(0, 2));
  const dimBad = ep.data.snapshot.dimensions.filter((dim) => {
    const jd = jx.dimensions.find((x) => x.key === dim.key);
    const sev = rows.find((r) => r[0] === "dimension" && r[1] === dim.key && r[2] === "severity");
    return !(jd.status === dim.status && String(jd.severity.value ?? "") === String(dim.severity ?? "") && sev[col("value")] === String(dim.severity ?? "") && sev[col("status")] === dim.status);
  });
  check(`${tag}: every driver has the same severity and status in endpoint, JSON and CSV`, dimBad.length === 0, dimBad);
  const r = ep.data.snapshot.rating;
  check(`${tag}: rating value, lifecycle and reason codes agree in all three`,
    (r.value == null ? !("value" in jx.rating) && !rows.some((x) => x[0] === "rating" && x[2] === "value") : jx.rating.value.value === String(r.value) && rows.some((x) => x[0] === "rating" && x[2] === "value" && x[3] === String(r.value))) &&
    jx.rating.lifecycle === r.status && rows.some((x) => x[0] === "rating" && x[2] === "lifecycle" && x[3] === r.status) &&
    JSON.stringify(jx.rating.reason_codes) === JSON.stringify(r.withheld_reason ? [r.withheld_reason] : []), { r, j: jx.rating });
  return { ep, jx, rows, c, j };
}
const pFull = await parity("tok_full", "", REG, "tok_full current");
const pMiss = await parity("tok_missing", "", REG, "tok_missing (partially assessed)");
check("tok_missing: the missing input is listed in the export with its reason, no placeholder number",
  pMiss.jx.rating.missing_inputs.some((m) => m.input === "pt.treasury_own_share" && m.reason === "input_missing") && !pMiss.rows.some((r) => r[0] === "rating" && r[2] === "value"));
const pStale = await parity("tok_stale", "", OPEN, "tok_stale (register open)");
check("tok_stale: stale survives into both formats per row", pStale.rows.filter((r) => r[0] === "input" && r[1].startsWith("realizable_liquidity/")).every((r) => r[5] === "stale") &&
  pStale.jx.dimensions.find((x) => x.key === "realizable_liquidity").inputs.every((f) => f.status === "stale"));
await parity("stb_1", "", REG, "stb_1 (withheld before evaluation)");
await parity("tok_full", "", null, "tok_full default (channel register)", {});
await parity("tok_missing", "", null, "tok_missing default (channel register)", {});
const pGrant = await parity("tok_full", "", null, "tok_full default path, granting source-licences/1 document", { licenceRegister: GRANT });
check("default path: permitted values reach JSON and CSV, the display-only market values do not",
  pGrant.rows.some((r) => r[0] === "input" && r[3] !== "") && !pGrant.rows.some((r) => r[0] === "input" && /liq_(ref_cost_bps|venue_coverage)$/.test(r[1]) && r[3] !== ""));
check("tok_missing (partially assessed, no score): envelope status stays partial on the default path",
  (await get(path_("tok_missing"), { opts: {} })).body.status === "partial" && (await get(path_("tok_full"), { opts: {} })).body.status === "populated");
check("licence: the withheld market values appear in no format (cost 20 bps, 3 venues)",
  !pFull.rows.some((r) => r[0] === "input" && /liq_(ref_cost_bps|venue_coverage)$/.test(r[1]) && r[3] !== "") &&
  !/"pt\.liq_ref_cost_bps: 20/.test(pFull.j.text) && !/pt\.liq_venue_coverage: 3/.test(pFull.c.text) && !/liq_ref_cost_bps: 20/.test(JSON.stringify(pFull.ep)));

// ── 4. past as_of, explicit snapshot, superseded, no snapshot ────────────────
const past = await get(path_("tok_full", "?as_of=" + encodeURIComponent(at(AS_OF, 0.5))));
check("#156: the answer states its subject in the contract shape, current and past, with the id `asset` and evidence_items name",
  [cur, past].every((r) => JSON.stringify(r.body.data.subject) === JSON.stringify({ subject_type: "asset", subject_id: "tok_full" }) &&
    r.body.data.asset.asset_id === "tok_full" && r.body.data.asset.subject_type === "asset" &&
    JSON.stringify(r.body.data.evidence_items.subject) === JSON.stringify(r.body.data.subject)), [cur.body.data.subject, past.body.data.evidence_items.subject]);
check("past as_of before the revision was published: the original snapshot, marked superseded by the revision",
  past.body.data.snapshot.snapshot_id === S1.snapshot_id && past.body.data.superseded_by?.snapshot_id === R1.snapshot_id && past.body.data.snapshot.as_of === AS_OF, past.body.data.superseded_by);
const afterRev = await get(path_("tok_full", "?as_of=" + encodeURIComponent(at(AS_OF, 2))));
check("past as_of after the revision: the revision (what was current then), not the later snapshot",
  afterRev.body.data.snapshot.snapshot_id === R1.snapshot_id && afterRev.body.data.superseded_by === null && afterRev.body.data.snapshot.revision_of === S1.snapshot_id);
const bySnap = await parity("tok_full", "?snapshot=" + S1.snapshot_id, REG, "tok_full ?snapshot=S1");
check("?snapshot= serves that snapshot as published, superseded in endpoint, JSON and CSV",
  bySnap.ep.data.snapshot.snapshot_id === S1.snapshot_id && bySnap.jx.snapshot.superseded_by.snapshot_id === R1.snapshot_id &&
  bySnap.rows.some((r) => r[0] === "snapshot" && r[2] === "superseded_by" && r[3] === R1.snapshot_id));
check("a past read never shows current data under an old date: the observations are those of the first collection",
  feats(past.body).filter((f) => f.value != null).every((f) => f.observed_at === FRESH) && feats(cur.body).filter((f) => f.value != null).every((f) => f.observed_at === FRESH_2));
const early = await get(path_("tok_full", "?as_of=2026-11-01"));
check("as_of before any snapshot: typed 404 not_found, reason no_snapshot, listing the snapshots that exist",
  early.res.status === 404 && early.body.data.error.code === "not_found" && early.body.data.error.reason === "no_snapshot" && early.body.data.error.snapshots.length === 3 && early.body.status === "error", early.body);
const dropped = await get(path_("tok_dropped"));
check("a subject not in the current snapshot (dropped from the cohort): typed 404 no_current_snapshot, past snapshots listed",
  dropped.res.status === 404 && dropped.body.data.error?.reason === "no_current_snapshot" && dropped.body.data.error.snapshots.length === 2, [dropped.res.status, dropped.body.data.error ?? dropped.body.data.snapshot?.snapshot_id]);
check("…and that subject's past snapshot is still served by as_of", (await get(path_("tok_dropped", "?as_of=" + encodeURIComponent(AS_OF)))).body.data.snapshot.snapshot_id === S1.snapshot_id);
const wrongSnap = await get(path_("tok_full", "?snapshot=" + "0".repeat(64)));
check("?snapshot= naming a snapshot without this asset: 404 no_snapshot", wrongSnap.res.status === 404 && wrongSnap.body.data.error.reason === "no_snapshot");

// ── 5. unknown asset, bad input, unavailable store ───────────────────────────
const unk = await get(path_("tok_fulll"));
check("unknown asset: 404 not_found with the resolver hint and the nearest published identifiers",
  unk.res.status === 404 && unk.body.data.error.reason === "unknown_subject" && unk.body.data.error.hint.resolver === "/api/v1/resolve?ticker=tok_fulll" &&
  unk.body.data.error.hint.candidates.includes("tok_full"), unk.body.data.error);
const bads = await Promise.all([path_("%3Dcmd"), path_("tok_full", "?format=xml"), path_("tok_full", "?snapshot=nope"), path_("tok_full", "?as_of=yesterday"),
  path_("tok_full", `?snapshot=${S1.snapshot_id}&as_of=2026-12-01`)].map((p) => get(p)));
check("bad identifier, format, snapshot, as_of, or both selectors: typed 400s", bads.map((b) => b.res.status).join() === "400,400,400,400,400" &&
  bads.map((b) => b.body.data.error.code).join() === "invalid_id,invalid_parameter,invalid_parameter,invalid_as_of,invalid_parameter", bads.map((b) => b.body?.data?.error));
check("non-GET: 405", (await get(path_("tok_full"), { method: "POST" })).res.status === 405);
const down = await get(path_("tok_full"), { e: {} });
check("no database: 503 unavailable, not an empty export, not cached", down.res.status === 503 && down.body.status === "unavailable" && down.res.headers.get("cache-control") === "no-store");
check("other paths are not this handler's", (await handleV1Evidence(new Request("https://x.test/api/v1/assets/tok_full"), env, {})) === null &&
  (await handleV1Evidence(new Request("https://x.test/api/v1/assets/tok_full/evidence/x"), env, {})) === null);

// ── 6. cache per snapshot ─────────────────────────────────────────────────────
const etag = cur.res.headers.get("etag");
check("cache: ETag starts with the snapshot id; public, five minutes", etag.startsWith(`"${S2.snapshot_id}.`) && cur.res.headers.get("cache-control") === "public, max-age=300", [etag, cur.res.headers.get("cache-control")]);
check("cache: two reads of one snapshot carry the same ETag", (await get(path_("tok_full"))).res.headers.get("etag") === etag);
check("cache: If-None-Match answers 304", (await get(path_("tok_full"), { headers: { "if-none-match": etag } })).res.status === 304);
check("cache: a past snapshot has its own ETag", past.res.headers.get("etag").startsWith(`"${S1.snapshot_id}.`));
check("cache: each export format has its own ETag on the snapshot", pFull.c.res.headers.get("etag").startsWith(`"${S2.snapshot_id}.csv.`) && pFull.j.res.headers.get("etag").startsWith(`"${S2.snapshot_id}.json.`));

// ── 7. CSV injection through the endpoint's export path ─────────────────────
{
  const body = JSON.parse(JSON.stringify(cur.body.data));
  body.asset.name = '=HYPERLINK("http://x","y")'; body.asset.symbol = "+SUM(A1)";
  const f0 = body.snapshot.dimensions[0].features[0];
  f0.value = "@cmd"; f0.unit = "-2+3"; f0.source = ["=evil"];
  const reg = { ...REG, sources: { ...REG.sources, "=evil": { redistribution: "allowed", licence: "x" } } };
  const csvText = globalThis.DefiResearchExport.toCSV(globalThis.DefiResearchExport.build(body, reg));
  const cells = parseCSV(csvText).flat();
  check("CSV built from an endpoint body: formula-leading cells are neutralised (the server uses the page's own builder)",
    cells.includes(`'=HYPERLINK("http://x","y")`) && cells.includes("'+SUM(A1)") && cells.includes("'@cmd") && cells.includes("'=evil") && !cells.some((c) => /^[=+@]/.test(c)) && csvText === X.toCSV(X.build(body, reg)));
}

// ── 8. #184 extension: evidence items with stance, override markers ─────────
const items1 = past.body.data.evidence_items;
const con = items1.evidence.find((e) => e.id === conId);
check("#184: evidence items are served beside the driver observations, recorded by the snapshot's as-of",
  items1.status === "recorded" && items1.evidence.length === 2 && items1.evidence.some((e) => e.id === supId && e.stance === "supports" && e.role === "supporting"), items1.evidence);
check("#184: a counterevidence item comes back labelled as such, with its source document link and target",
  con && con.stance === "contradicts" && con.role === "counterevidence" && con.contradicts === supId && con.doc_url === "https://example.test/doc/" + hexOf(2).slice(0, 8), con);
check("#184: the counterevidence rule is reported for its driver (immaterial → confidence lowered one level)",
  items1.counterevidence.treasury?.effect === "confidence_lowered" && items1.counts.contradicts === 1);
check("#184: an item recorded after the snapshot's as-of is absent from that snapshot's view and present in the later one",
  !items1.evidence.some((e) => e.id === lateId) && d.evidence_items.evidence.some((e) => e.id === lateId));
const ov1 = past.body.data.evidence_items.overrides;
check("overrides: the override in force at publication is shown applied, with reason code and expiry, and is expired now",
  ov1.applied.length === 1 && ov1.applied[0].override_id === liveOv.override_id && ov1.applied[0].reason_code === "source_dispute" && ov1.applied[0].expires_at === at(AS_OF, 6) &&
  ov1.applied[0].applied_in_snapshot === true && ov1.applied[0].state_now === "expired", ov1);
check("overrides: the snapshot part of the answer, which the export reads, carries the same applied markers",
  JSON.stringify((past.body.data.snapshot.overrides || []).map((o) => [o.override_id, o.reason_code, o.expires_at])) === JSON.stringify(ov1.applied.map((o) => [o.override_id, o.reason_code, o.expires_at])), past.body.data.snapshot.overrides);
check("overrides: an override that expired before the as-of is listed as not applied (state expired), never as applied",
  ov1.not_applied.some((o) => o.override_id === expiredOv.override_id && o.applied_in_snapshot === false && o.state_at_snapshot === "expired") &&
  !ov1.applied.some((o) => o.override_id === expiredOv.override_id) &&
  past.body.data.snapshot.dimensions.find((x) => x.key === "treasury").severity === 50, ov1);
const ov2 = d.evidence_items.overrides;
check("overrides: in the later snapshot the expired override is not applied (no marker, state expired at its as-of)",
  ov2.applied.length === 0 && ov2.not_applied.filter((o) => o.state_at_snapshot === "expired").length === 2 && d.snapshot.dimensions.find((x) => x.key === "treasury").severity !== 50, ov2);

// ── 9. no writes, no outbound requests; routed through the dispatcher ───────
check("no read wrote to the database", writes === 0, writes);
check("no read made an outbound request", calls.length === 0, calls);
const viaDispatch = await handleV1(new Request("https://x.test" + path_("tok_full")), { HEALTH_DB: db }, { now: () => NOW });
check("the route is declared in V1_ROUTES and the dispatcher answers it",
  V1_ROUTES.some((r) => r.method === "GET" && r.path === "/api/v1/assets/{id}/evidence" && r.handler === "handleV1Evidence") && viaDispatch.status === 200 &&
  JSON.parse(await viaDispatch.text()).data.snapshot.snapshot_id === S2.snapshot_id);
check("…and through the dispatcher still no outbound request", calls.length === 0, calls);
check("the dispatcher passes no register, so the endpoint reads the channel register",
  (await (await handleV1(new Request("https://x.test" + path_("tok_full")), { HEALTH_DB: db }, { now: () => NOW })).json()).data.licence_register === chanSources.register_version);

// ── #754: the model behind the current rating is withdrawn ───────────────────
{
  const send = (p, headers = {}, method = "GET") => handleV1(new Request("https://x.test" + p, { headers, method }), { HEALTH_DB: db }, { now: () => NOW });
  const COHORT_Q = `/api/v1/snapshots/latest?cohort=${COHORT}`;
  const named = path_("tok_full", `?snapshot=${S2.snapshot_id}`), csv = named + "&format=csv";
  const itemUrl = `/api/v1/snapshots/${S2.snapshot_id}/items/asset/tok_full`;
  const before = Object.fromEntries(await Promise.all([path_("tok_full"), named, csv, itemUrl, COHORT_Q].map(async (p) => [p, await send(p)])));
  check("#754 control: before the withdrawal every read is 200, cacheable and has an ETag", Object.values(before).every((r) => r.status === 200 && /public/.test(r.headers.get("cache-control")) && r.headers.get("etag")),
    Object.entries(before).map(([p, r]) => [p, r.status, r.headers.get("cache-control")]));
  const version = (await (await send(itemUrl)).json()).item.model_version;
  // One redacted row per case, from the real dispatcher: ids are aliases, and no body is kept.
  const table = [];
  const alias = (id) => (id === S1.snapshot_id ? "A" : id === S2.snapshot_id ? "B" : id ? "other" : null);
  async function row(id, what, p, { headers = {}, method = "GET", via = send } = {}) {
    const r = await via(p, headers, method), t = await r.text();
    let b = null; try { b = JSON.parse(t); } catch { /* no body, or CSV */ }
    const snap = b?.data?.snapshot ?? b?.snapshot ?? null, err = b?.data?.error ?? b?.error ?? null;
    table.push({ case: id, what, route: p.split("?")[0].replace(S2.snapshot_id, "{B}").replace(S1.snapshot_id, "{A}"), selector: /snapshot=|snapshots\/snap/.test(p) || p.includes(S2.snapshot_id) ? "named" : "current", method, conditional: !!headers["if-none-match"],
      http: r.status, cache_control: r.headers.get("cache-control"), etag: !!r.headers.get("etag"), body: t ? (err ? (err.reason ?? err.code ?? err) : "result") : "none",
      package: alias(snap?.snapshot_id), superseded: b?.data?.superseded_by != null || undefined, withdrawn: snap?.model_withdrawn === true || b?.item?.model_withdrawn === true || undefined });
  }
  const tagA = (await send(path_("tok_full", `?snapshot=${S1.snapshot_id}`))).headers.get("etag"), tagB = before[path_("tok_full")].headers.get("etag");
  await row("R01", "B is current", path_("tok_full"));
  await row("R02", "B unchanged, revalidated", path_("tok_full"), { headers: { "if-none-match": tagB } });
  await row("R03", "current read holding A's validator after B's promotion", path_("tok_full"), { headers: { "if-none-match": tagA } });
  await row("R04", "A by name, superseded", path_("tok_full", `?snapshot=${S1.snapshot_id}`));
  // The authority record cannot be read: nobody knows whether the rating still stands.
  const dark = { prepare: (sql) => { if (/FROM model_versions/.test(sql)) throw new Error("D1_ERROR: authority read failed: secret-detail"); return db.prepare(sql); }, batch: (b) => db.batch(b) };
  const down = (p, headers = {}, method = "GET") => handleV1(new Request("https://x.test" + p, { headers, method }), { HEALTH_DB: dark }, { now: () => NOW });
  const routes = [path_("tok_full"), named, csv, itemUrl, COHORT_Q, `/api/v1/snapshots/${S2.snapshot_id}`];
  const outage = [];
  const isSnap = (p) => p.startsWith("/api/v1/snapshots/");
  { const err = console.error; console.error = () => {};
    try {
      for (const p of routes) for (const [m, h] of [["GET", {}], ["HEAD", {}], ["GET", { "if-none-match": before[p]?.headers.get("etag") || `"${S2.snapshot_id}"` }]]) {
        let r; try { r = await down(p, h, m); } catch (e) { outage.push([p, m, "threw " + e.message]); continue; }
        const t = await r.text();
        if (r.status !== (m === "HEAD" && isSnap(p) ? 405 : 503) || r.status !== 405 && isSnap(p) && !/"snapshots_unavailable"/.test(t) || r.headers.get("cache-control") !== "no-store" || /"severity"|"overall"|secret-detail/.test(t)) outage.push([p, m, Object.keys(h).length, r.status, r.headers.get("cache-control"), t.slice(0, 120)]);
      }
    } finally { console.error = err; } }
  check("#754: while the authority record cannot be read, GET, HEAD and a conditional read of every rating route are 503 no-store (HEAD of a snapshot route stays 405), never 200 or 304, with no value and no error detail", outage.length === 0, outage);
  check("snapshots: a path that cannot be decoded is 400, not an outage", (await send("/api/v1/snapshots/%E0%A4%A")).status === 400);
  { const err = console.error; console.error = () => {};
    try {
      await row("R05", "authority record unreadable", path_("tok_full"), { via: down });
      await row("R06", "authority record unreadable, conditional", path_("tok_full"), { via: down, headers: { "if-none-match": tagB } });
    } finally { console.error = err; } }
  check("#754: once it can be read again, the same conditional read revalidates", (await send(named, { "if-none-match": before[named].headers.get("etag") })).status === 304);

  // The read only looks at the version's state; the rollback path itself is test/model-change.mjs.
  db.db.exec("DROP TRIGGER model_versions_state_follows_transition");
  db.db.prepare("UPDATE model_versions SET state = 'rolled_back' WHERE version_id = ?").run(version);

  await row("R07", "B withdrawn, conditional current read", path_("tok_full"), { headers: { "if-none-match": tagB } });
  await row("R08", "B withdrawn, HEAD", path_("tok_full"), { method: "HEAD" });
  await row("R09", "B withdrawn, read by name with its old validator", named, { headers: { "if-none-match": before[named].headers.get("etag") } });
  await row("R10", "B withdrawn, snapshot item", itemUrl);
  {
    const file = path.join(root, "test/fixtures/publication-authority/route-verdicts.json");
    const text = JSON.stringify({ note: "Real /api/v1 routes over synthetic snapshots A and B (#754). Aliases and outcomes only. Regenerate: node test/v1-evidence.mjs --write", rows: table }, null, 1) + "\n";
    if (process.argv.includes("--write")) fs.writeFileSync(file, text);
    check("#754: the committed table of ten serving cases matches the real routes", fs.existsSync(file) && fs.readFileSync(file, "utf8") === text, table);
    const of = (id) => table.find((r) => r.case === id);
    check("#754: only the unchanged current package gives a 304", table.filter((r) => r.http === 304).map((r) => r.case).join() === "R02");
    check("#754: A by name says it is superseded", of("R04").superseded === true && of("R04").package === "A", of("R04"));
    check("#754: A's validator never confirms a current read of B", of("R03").http === 200 && of("R03").package === "B");
    check("#754: unreadable or withdrawn cases are never stored and carry no validator that could be confirmed later", ["R05", "R06", "R07", "R08", "R09", "R10"].every((id) => of(id).cache_control === "no-store"), table);
    check("#754: the table holds no score, subject body or raw snapshot id", !text.includes(S1.snapshot_id) && !text.includes(S2.snapshot_id) && !/severity|overall/.test(text));
  }

  const cond = (p) => ({ "if-none-match": before[p]?.headers.get("etag") });
  const now1 = await send(path_("tok_full"), cond(path_("tok_full"))), nb = await now1.json();
  check("#754: the current read serves no rating: 404 model_withdrawn, no-store, naming the snapshot to read instead", now1.status === 404 && now1.headers.get("cache-control") === "no-store" &&
    nb.data.error.reason === "model_withdrawn" && nb.data.error.snapshots[0].snapshot_id === S2.snapshot_id && !JSON.stringify(nb).includes('"severity"'), nb);
  const head = await send(path_("tok_full"), cond(path_("tok_full")), "HEAD");
  check("#754: HEAD of the current read is 404 too, not 200 or 304", head.status === 404 && head.headers.get("cache-control") === "no-store", head.status);
  const hist = await send(named), hb = await hist.json();
  check("#754: the named snapshot still answers, marked withdrawn, and is not stored", hist.status === 200 && hb.data.snapshot.model_withdrawn === true && hist.headers.get("cache-control") === "no-store", hist.headers.get("cache-control"));
  check("#754: neither the old nor the new ETag of the named snapshot gives a 304, in JSON or CSV", (await Promise.all([
    send(named, cond(named)), send(named, { "if-none-match": hist.headers.get("etag") }), send(csv, cond(csv)),
    send(csv, { "if-none-match": (await send(csv)).headers.get("etag") })])).every((r) => r.status === 200 && r.headers.get("cache-control") === "no-store"));
  const csvText = await (await send(csv)).text(), jsonFile = await (await send(named + "&format=json")).json();
  check("#754: the CSV and JSON files name the withdrawal themselves", /^"?snapshot"?,[^\n]*model_withdrawn"?,"?true/m.test(csvText) && jsonFile.snapshot.model_withdrawn === true, [csvText.split("\n").slice(0, 9), jsonFile.snapshot]);
  const rebuilt = await send(itemUrl + "/reconstruct", { "if-none-match": `"${S2.snapshot_id}"` }), rb = await rebuilt.json();
  check("#754: a reconstruction of a withdrawn rating is marked, no-store and has no ETag", rebuilt.status === 200 && rb.model_withdrawn === true && rebuilt.headers.get("cache-control") === "no-store" && !rebuilt.headers.get("etag"), [rebuilt.status, rb.model_withdrawn, rebuilt.headers.get("cache-control")]);
  const it = await send(itemUrl), ib = await it.json(), latest = await send(COHORT_Q), lb = await latest.json(), whole = await send(`/api/v1/snapshots/${S2.snapshot_id}`);
  check("#754: snapshot and item by id are no-store without an ETag, and the item is marked", [it, whole].every((r) => r.status === 200 && r.headers.get("cache-control") === "no-store" && !r.headers.get("etag")) && ib.item.model_withdrawn === true);
  check("#754: snapshots/latest names the withdrawn version and is not stored", lb.withdrawn_versions.includes(version) && latest.headers.get("cache-control") === "no-store" && !latest.headers.get("etag"), lb);
  check("#754: latest is not 'withdrawn' while other model versions in the cohort stand", lb.snapshot.model_versions.length > 1 && lb.status !== "withdrawn", [lb.status, lb.snapshot.model_versions]);
  db.db.exec("UPDATE model_versions SET state = 'rolled_back'");
  check("#754: once every version is withdrawn, latest says withdrawn", (await (await send(COHORT_Q)).json()).status === "withdrawn");
}
// ── capitalization of the ranking known at the risk snapshot (#222) ──────────
{
  // Loaded here because this world grants test licences in the shared register, and the default-register checks above need it as it ships.
  const { buildLiveWorld, AS_OF: LIVE_AS_OF } = await import("./lib/research-live-world.mjs");
  const w = await buildLiveWorld(), at_ = Date.parse(LIVE_AS_OF) + HOUR;
  const allow = (l) => ({ redistribution: "allowed", licence: l });
  const reg = { register_version: "cap-test", sources: { ...OPEN.sources, "src:fixture": allow("Synthetic fixture licence") } };
  const read = async (q = "", { register = reg, db: use = w.db, id = w.rated, opts = {} } = {}) => {
    const res = await handleV1Evidence(new Request(`https://x.test/api/v1/assets/${id}/evidence${q}`), { HEALTH_DB: use }, { now: () => at_, register, ...opts });
    return { res, text: await res.text() };
  };
  const json = await read("?format=json"), csv = await read("?format=csv"), body = JSON.parse((await read()).text).data, c = JSON.parse(json.text).capitalization;
  check("the file holds the capitalization with price, supply, units, times and sources, and price x supply gives it",
    c.value.status === "observed" && Number(c.price.value) * Number(c.circulating_supply.value) === Number(c.value.value) && c.price.value === "10.5" && c.circulating_supply.value === "1000000" &&
    [c.price, c.circulating_supply].every((x) => x.unit && x.observed_at && x.source === "src:fixture") && c.formula === "cap_usd = price_usd x circulating_supply" && c.rank.value === "1", c);
  check("body, JSON and CSV hold the same capitalization", X.toJSON(X.build(body, reg)) === json.text && X.toCSV(X.build(body, reg)) === csv.text && csv.text.includes("circulating_supply"));
  const held = JSON.parse((await read("?format=json", { register: { ...reg, sources: OPEN.sources } })).text).capitalization;
  check("under a source licence price, supply and value are left out, and the licence is named",
    [held.value, held.price, held.circulating_supply].every((x) => x.value === null) && /^withheld_under_licence: /.test(held.price.reason) && !JSON.stringify(held).includes("10.5"), held);
  const broken = { prepare: (sql) => { if (/rank_snapshot/.test(sql)) throw new Error("ranking storage down"); return w.db.prepare(sql); } };
  const down = await read("?format=json", { db: broken }), dc = JSON.parse(down.text).capitalization;
  check("when the ranking cannot be read the evidence is served, says so and is not cached", down.res.status === 200 && down.res.headers.get("cache-control") === "no-store" && dc.value.value === null && dc.value.reason === "capitalization_unreadable" && dc.rank.value === null, dc);
  // A ranking published after the risk snapshot is not in its file, also when the file is asked for later.
  const T1 = new Date(at_).toISOString();
  await persistSnapshot(w.db, await buildSnapshot({ cohort_id: "fungible", snapshot_at: T1, max_observation_age_s: 86400, policies: { inclusion: "fixture-1", source: "fixture-1", netting: "fixture-1" }, crawl: { complete: true },
    members: [{ subject_type: "asset", subject_id: w.rated, decision: "excluded", reason: "not-eligible" }] }), { now: at(T1, 1), reconcile: false });
  const id2 = JSON.parse((await read(`?format=json&snapshot=${w.riskSnapshot}`, { opts: { now: () => at_ + 400 * 24 * HOUR } })).text).capitalization;
  const now2 = (await (await handleV1Rankings(new Request(`https://x.test/api/v1/assets/${w.rated}/capitalization`), { HEALTH_DB: w.db }, { now: () => at_ + 400 * 24 * HOUR, register: reg })).json()).data;
  check("a ranking published later changes the current answer, and not the file of the older snapshot", now2.rank === null && JSON.stringify(id2) === JSON.stringify(c), { now2, id2 });
}

globalThis.fetch = realFetch;

console.log(failed ? `\n${failed} check(s) failed` : "\nall v1 evidence checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
