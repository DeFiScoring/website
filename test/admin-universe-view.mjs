// Read-only universe, coverage, licences and freshness view (#241).
// Real migrations on the node:sqlite D1 shim; synthetic data only; offline.
//   node test/admin-universe-view.mjs
//
// Covers: GET only and the universe.read permission for every role; no
// mutation; console coverage equals the published snapshot's coverage
// (GET /api/v1/coverage) and header totals; freshness rows are the shared
// evaluator's output; unknown is never 0; the empty licence register is shown
// as not built; partial and unavailable states keep no server text.
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import { findOrCreateUser, createSession, signSessionToken, buildSessionCookie } from "../worker/lib/auth.js";
import { MATRIX, ROLES } from "../worker/lib/permissions.js";
import { buildSnapshot, persistSnapshot } from "../worker/lib/rank-snapshot.js";
import { computeCoverage, persistCoverage, ALL_CHAINS } from "../worker/lib/coverage.js";
import { recordDecision } from "../worker/lib/inclusion.js";
import { freshness, DATASETS } from "../worker/lib/freshness.js";
import { handleV1Coverage } from "../worker/handlers/v1/coverage.js";
import { handleAdminUniverseRead, universeReadModel, publicOutputMissing, READ_ACTION } from "../worker/handlers/admin/universe-read.js";
import { renderUniverse, renderReadGate, ratioPct, count } from "../assets/js/admin-universe-view.js";
import { licenceForTest } from "./lib/test-licences.mjs";

licenceForTest("src:fixture");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const CONTROL = /<\s*(button|form|input|select|textarea)\b|\bon[a-z]+\s*=|javascript:/i;
const SIGN_IN = /sign[\s-]?in|log[\s-]?in/i;
const ZERO_CELL = />\s*0\s*</;
const ORIGIN = "https://defiscoring.com";
const iso = (t) => new Date(t).toISOString();
const DAY = 86400000, HOUR = 3600000;
const NOW = Date.parse("2026-12-15T12:00:00Z");
const T1 = Date.parse("2026-12-14T00:00:00Z"), T0 = T1 - DAY;
const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
const E18 = "000000000000000000";
const sid = (n) => "ast_" + ("0".repeat(23) + String(n).padStart(3, "0")).slice(-26);
const ETH = "eip155:1";

// ---- harness ---------------------------------------------------------------------
const db = new D1(path.join(root, "migrations"));
const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", AUTHZ_MODE: "roles" };
let n = 0;
async function cookieFor(role) {
  const addr = "0x" + (0xfa000 + ++n).toString(16).padStart(40, "0");
  const user = await findOrCreateUser(env, addr);
  if (role) db.db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES (?,?,?,?,?,?,?)")
    .run(`ra_fx_${n}`, user.id, role, "active", "fixture", NOW - DAY, "fixture");
  const s = await createSession(env, { userId: user.id, walletAddress: addr });
  return buildSessionCookie(signSessionToken(s.id, env.SESSION_HMAC_KEY)).split(";")[0];
}
const req = (method = "GET", cookie = null, p = "/api/admin/universe") =>
  new Request(ORIGIN + p, { method, headers: { ...(cookie ? { cookie } : {}), origin: ORIGIN, ...(method === "GET" ? {} : { "content-type": "application/json" }) }, body: method === "GET" ? undefined : "{}" });
function tableCounts() {
  const names = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('sessions', 'role_assignments', 'users')").all().map((r) => r.name);
  return Object.fromEntries(names.map((t) => [t, db.db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n]));
}

// ---- empty registry ----------------------------------------------------------------
{
  const body = await universeReadModel(env, { now: NOW });
  check("empty: universe reads empty, coverage none_yet (nothing populated yet)", body.sections.universe.status === "empty" && body.sections.coverage.status === "none_yet", body.sections);
  const html = renderUniverse(body);
  check("empty: renders 'No assets are catalogued yet' and shows no count of 0", html.includes("No assets are catalogued yet") && !ZERO_CELL.test(html.split('data-section="coverage"')[0]));
  check("empty: no published snapshot reads as such, not 0%", html.includes("No snapshot has been published yet") && !/0(\.0+)?%/.test(html));
}

// ---- fixtures: 25 synthetic assets ------------------------------------------------------
// 21 ranked; one without supply and one with a stale price (withheld); two excluded.
function members(t) {
  const m = [];
  for (let i = 1; i <= 21; i++) m.push({ subject_type: "asset", subject_id: sid(i), decision: "eligible", inputs: { nft: { floor_source_id: "src:fixture", eligible_supply_source_id: "src:fixture" } },
    price: { amount: String(i), currency: "USD", observed_at: iso(t) }, supply: { base: "1000" + E18, decimals: 18, observed_at: iso(t) } });
  m.push({ subject_type: "asset", subject_id: sid(22), decision: "eligible", inputs: null, price: { amount: "1", currency: "USD", observed_at: iso(t) } });
  m.push({ subject_type: "asset", subject_id: sid(23), decision: "eligible", inputs: null,
    price: { amount: "1", currency: "USD", observed_at: iso(t - 3 * DAY) }, supply: { base: "1" + E18, decimals: 18, observed_at: iso(t - 3 * DAY) } });
  m.push({ subject_type: "asset", subject_id: sid(24), decision: "excluded", reason: "ticker-clone-impersonation", inputs: null });
  m.push({ subject_type: "asset", subject_id: sid(25), decision: "excluded", reason: "duplicate-representation", inputs: null });
  return m;
}
const chains = new Map(Array.from({ length: 25 }, (_, i) => [sid(i + 1), [ETH]]));
const legs = new Map(Array.from({ length: 21 }, (_, i) => [sid(i + 1), [{ chain: ETH, leg: "native", counted: true, supply: { base: "1000" + E18, decimals: 18 } }]]));
async function publish(cohort, t, refTotal) {
  const built = await buildSnapshot({ cohort_id: cohort, snapshot_at: iso(t), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: members(t) });
  const p = await persistSnapshot(db, built, { now: iso(t + HOUR), reconcile: false });
  const h = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(p.snapshot_id).first();
  const c = computeCoverage({ header: h, rows: built.rows.map((r) => ({ ...r })), chains, legs,
    references: { [ALL_CHAINS]: { total: refTotal, source: "src:reference-fixture", as_of: iso(t - DAY), licence: null } } });
  await persistCoverage(db, h, c, { now: iso(t + HOUR) });
  return h;
}
const h0 = await publish("fungible", T0, "400000");
const h1 = await publish("fungible", T1, "300000");
const hB = await publish("fungible-b", T1, "300000");
const decided = (i, decision, reasons) => recordDecision(db, { subject: { subject_type: "asset", subject_id: sid(i) }, decided_at: T1, class: "stablecoin", chains: [ETH],
  result: { decision, reasons, policy_version: "1.0.0", under_review: false, risk_rating_eligible: decision === "included" } });
for (let i = 1; i <= 21; i++) await decided(i, "included", []);
await decided(22, "unranked", ["supply-not-attributable"]);
await decided(23, "unranked", ["stale-data"]);
await decided(24, "excluded", ["ticker-clone-impersonation"]);
await decided(25, "excluded", ["duplicate-representation"]);
// A second source with a licence reference recorded, beside the three seeded providers without one.
db.db.prepare("INSERT INTO providers (id, name, kind, owner_class, licence_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
  .run("fx-feed", "Fixture feed", "managed", "third_party", "lic-fixture-1", "active", NOW, NOW);
// Freshness: rescore near its stale budget, sanctions over it, the rest with no recorded as-of.
const run = (job, finished) => db.db.prepare("INSERT INTO job_runs (job, started_at, lease_expires_at, finished_at, outcome) VALUES (?,?,?,?, 'ok')").run(job, finished - 60000, finished + 60000, finished);
run("rescore", NOW - 47 * HOUR);
run("sanctions-refresh", NOW - 3 * DAY);

// ---- permission and method gate, for every role ---------------------------------------
const cookies = {};
for (const role of Object.keys(ROLES)) cookies[role] = await cookieFor(role);
cookies.none = await cookieFor(null);
const before = tableCounts();
{
  const r = await handleAdminUniverseRead(req("GET", null), env, { now: NOW });
  check("no session: 401", r.status === 401);
  const r2 = await handleAdminUniverseRead(req("GET", cookies.none), env, { now: NOW });
  const t2 = await r2.text();
  check("signed in without a role: 403 and no section data", r2.status === 403 && !/sections|counts|cohorts/.test(t2), t2);
  const cells = [];
  for (const role of Object.keys(ROLES)) {
    const res = await handleAdminUniverseRead(req("GET", cookies[role]), env, { now: NOW });
    cells.push([role, res.status, MATRIX[role].includes(READ_ACTION) ? 200 : 403]);
  }
  check("each role gets 200 exactly when the matrix gives it universe.read, else 403", cells.every(([, got, want]) => got === want), cells);
  check("analyst and auditor can read all four sections", ["analyst", "auditor"].every((r) => cells.find((c) => c[0] === r)[1] === 200));
  const writes = [];
  for (const role of [...Object.keys(ROLES), "none"]) for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
    const res = await handleAdminUniverseRead(req(m, cookies[role]), env, { now: NOW });
    writes.push([role, m, res.status, res.headers.get("allow")]);
  }
  check("every non-GET method is 405 (Allow: GET) for every role, data steward included", writes.every((w) => w[2] === 405 && w[3] === "GET"), writes.filter((w) => w[2] !== 405));
}

const res = await handleAdminUniverseRead(req("GET", cookies.auditor), env, { now: NOW });
const body = await res.json();
const S = body.sections;
check("200 read: contract 1.0.0, read_only, four sections", res.status === 200 && body.contract_version === "1.0.0" && body.read_only === true
  && ["universe", "coverage", "licences", "freshness"].every((k) => S[k]), Object.keys(S));
const after = tableCounts();
check("no request changed any row in any table", JSON.stringify(after) === JSON.stringify(before), Object.keys(after).filter((k) => after[k] !== before[k]));

// ---- universe ----------------------------------------------------------------------
check("universe counts reconcile: 21 included + 2 unranked + 2 excluded = 25 catalogued",
  S.universe.counts.included === 21 && S.universe.counts.unranked === 2 && S.universe.counts.excluded === 2 && S.universe.counts.catalogued === 25, S.universe.counts);
check("the queue lists the excluded and unranked subjects with their reasons",
  S.universe.queue.length === 4 && S.universe.queue.find((q) => q.subject_id === sid(22)).reasons[0] === "supply-not-attributable", S.universe.queue);
check("policy version is the one in force", S.universe.policy_version === "1.0.0");

// ---- coverage equals the published snapshot ----------------------------------------------
{
  const cov = S.coverage.cohorts.find((c) => c.cohort === "fungible");
  const pub = await (await handleV1Coverage(new Request(`${ORIGIN}/api/v1/coverage?snapshot=${encodeURIComponent(h1.snapshot_id)}`), env)).json();
  check("coverage reads the latest published snapshot of the cohort", cov.snapshot.snapshot_id === h1.snapshot_id);
  check("console coverage rows equal GET /api/v1/coverage for the snapshot, field for field (entity and cap-weighted, stored precision)",
    JSON.stringify(cov.rows) === JSON.stringify(pub.data), { console: cov.rows, published: pub.data });
  const hdr = db.db.prepare("SELECT n_catalogued, n_eligible, n_ranked, n_withheld, n_excluded, n_pending FROM rank_snapshots WHERE snapshot_id = ?").get(h1.snapshot_id);
  check("console totals equal the published header totals", ["n_catalogued", "n_eligible", "n_ranked", "n_withheld", "n_excluded", "n_pending"].every((k) => cov.snapshot[k] === hdr[k]), { cov: cov.snapshot, hdr });
  const ent = cov.rows.find((r) => r.chain === ALL_CHAINS && r.metric === "entity");
  check("entity coverage numerator is the ranked count", Number(ent.numerator) === hdr.n_ranked && hdr.n_ranked === 21, ent);
  check("withheld rows are counted by reason (missing supply, stale price)", cov.withheld.length === 2 && cov.withheld.reduce((s, w) => s + w.count, 0) === 2, cov.withheld);
  const capT = cov.trend.find((t) => t.metric === "cap_weighted");
  check("trend names the previous published snapshot's ratio", capT.previous_snapshot_id === h0.snapshot_id && capT.previous_ratio != null && capT.ratio !== capT.previous_ratio, capT);
  const html = renderUniverse(body);
  const capRow = cov.rows.find((r) => r.chain === ALL_CHAINS && r.metric === "cap_weighted");
  check("the rendered cap-weighted value is the stored ratio as a percentage (no float rounding)", html.includes(`>${ratioPct(capRow.ratio)}<`) && ratioPct("0.833333") === "83.3333%" && ratioPct("1") === "100%", capRow.ratio);
  check("a reference without a licence reads 'Terms not recorded'", html.includes("Terms not recorded"));
}

// ---- licences ----------------------------------------------------------------------
{
  const L = S.licences;
  check("the register reads not built (#195) and has no entries", L.register.status === "not_built" && L.register.issue === "#195" && L.register.entries === null);
  const seeded = L.sources.filter((s) => s.source_id !== "fx-feed");
  check("a source without a licence reference names licence_id as missing", seeded.length >= 3 && seeded.every((s) => s.public_output_missing.includes("licence_id")), seeded.map((s) => s.public_output_missing));
  check("every source names the missing register entry; none is enabled for public output",
    L.sources.every((s) => s.public_output_missing.includes("licence_register_entry")) && publicOutputMissing({ licence_id: "x" }, { registerBuilt: true }).length === 0);
  check("every basis field is null, never guessed", L.sources.every((s) => Object.values(s.basis).every((v) => v === null)));
  const html = renderUniverse(body);
  const lic = html.slice(html.indexOf('data-section="licences"'), html.indexOf('data-section="freshness"'));
  check("rendered: the register is shown as not built and basis cells read 'Not recorded'", lic.includes('data-register="not_built"') && (lic.match(/Not recorded/g) || []).length >= 6 * L.sources.length);
  check("rendered: each source says it cannot be enabled and names the missing field", lic.includes("Missing: licence reference (licence_id); licence register entry (#195)") && lic.includes("Missing: licence register entry (#195)"));
  check("no console text describes a licence review as a guarantee or as compliance", !/guarantee|complian|certif|approved by legal/i.test(html));
}

// ---- freshness ---------------------------------------------------------------------
{
  const F = S.freshness;
  const keys = ["dataset", "as_of", "stale_after_ms", "withhold_after_ms", "budget", "freshness", "status", "age_ms", "usable"];
  const asOf = { wallet_score: iso(NOW - 47 * HOUR), sanctions_list: iso(NOW - 3 * DAY) };
  const same = F.rows.every((r) => JSON.stringify(keys.map((k) => r[k])) === JSON.stringify(keys.map((k) => freshness(r.dataset, asOf[r.dataset] ?? null, NOW)[k])));
  check("every freshness row is freshness()'s own output for the recorded as-of (the evaluator the source monitor uses)", same && F.rows.length === Object.keys(DATASETS).length, F.rows);
  const by = Object.fromEntries(F.rows.map((r) => [r.dataset, r]));
  check("near budget reads fresh, over budget reads stale, no as-of reads unknown-age", by.wallet_score.freshness === "fresh" && by.sanctions_list.freshness === "stale" && by.price_observation.freshness === "unknown-age");
  check("datasets whose owner job is not catalogued say their as-of is not recorded", by.price_observation.as_of_source === "not_recorded" && by.wallet_score.as_of_source === "job_runs:rescore");
  const src = fs.readFileSync(path.join(root, "worker/handlers/admin/universe-read.js"), "utf8") + fs.readFileSync(path.join(root, "assets/js/admin-universe-view.js"), "utf8");
  check("neither the handler nor the view compares an age with a budget", !/(age_ms|stale_after_ms|withhold_after_ms)\s*[<>]=?|[<>]=?\s*(r\.)?(stale_after_ms|withhold_after_ms)/.test(src));
  const html = renderUniverse(body);
  const fr = html.slice(html.indexOf('data-section="freshness"'));
  check("rendered: unknown age reads 'Unknown: no as-of recorded'; backlog and quarantine read 'Not recorded', never 0",
    fr.includes("Unknown: no as-of recorded") && fr.includes("Over its stale budget") && !ZERO_CELL.test(fr) && fr.includes("Provisional"));
}

// ---- rendering: read-only, escaped, accessible ------------------------------------------------
{
  const html = renderUniverse(body);
  check("no control, form or inline handler is rendered", !CONTROL.test(html));
  // Tables come from the shared module (#535): each has a caption and a header row.
  check("every table has column headers and a caption", (html.match(/<table/g) || []).length === (html.match(/<caption [^>]*>[^<]+<\/caption><thead><tr><th scope="col"/g) || []).length && (html.match(/<table class="dt ds-admin__table /g) || []).length >= 5);
  const evil = structuredClone(body);
  evil.sections.universe.queue[0].subject_id = "<img src=x onerror=alert(1)>";
  evil.sections.licences.sources[0].name = "<script>x</script>";
  const eh = renderUniverse(evil);
  check("all text is escaped", !/<img|<script/.test(eh) && eh.includes("&lt;img"));
  check("count() reads Unknown for null and NaN, the number otherwise", count(null) === "Unknown" && count(NaN) === "Unknown" && count(0) === "0");
}

// ---- gates and failure states -----------------------------------------------------------
{
  const LEAK = "fx-" + crypto.randomBytes(6).toString("hex");
  check("401 reads Sign in required, with a way to do it and come back", /<h2>Sign in required<.*or your session has ended.*href="\/account\/\?next=%2Fadmin%2F"/.test(renderUniverse({ error: LEAK }, { httpStatus: 401 })));
  for (const s of [403, 404]) check(`${s} reads Not found, never a sign-in prompt`, renderReadGate(s).includes("Not found") && !SIGN_IN.test(renderUniverse({}, { httpStatus: s })));
  const g = [500, 503].map((s) => renderUniverse({ success: false, error: LEAK, message: LEAK }, { httpStatus: s }));
  check("5xx reads unavailable, says it is not an empty result, and echoes no server text", g.every((h) => h.includes("Service unavailable") && h.includes("not an empty result") && !h.includes(LEAK)));

  // One cohort unreadable: the section is partial and names it.
  const faulty = {
    prepare(sql) {
      const st = db.prepare(sql);
      return { bind: (...a) => (a.includes(hB.snapshot_id) ? { all: async () => { throw new Error(LEAK); }, first: async () => { throw new Error(LEAK); } } : st.bind(...a)), all: () => st.all(), first: (c) => st.first(c) };
    },
  };
  const part = await universeReadModel({ ...env, HEALTH_DB: faulty }, { now: NOW });
  check("partial: one unreadable cohort makes coverage partial and is named", part.sections.coverage.status === "partial" && part.sections.coverage.unavailable_cohorts.join() === "fungible-b", part.sections.coverage);
  const ph = renderUniverse(part);
  check("partial: rendered names the cohort, says not zero coverage, and keeps no error text", ph.includes("Some cohorts cannot be read: fungible-b") && ph.includes("This is not zero coverage") && !ph.includes(LEAK));

  // Database gone: every section unavailable; counts unknown, never 0.
  const broken = { prepare() { throw new Error(LEAK); } };
  const down = await universeReadModel({ ...env, HEALTH_DB: broken }, { now: NOW });
  check("unavailable: every section reads unavailable", Object.values(down.sections).every((s) => s.status === "unavailable"), down.sections);
  const dh = renderUniverse(down);
  check("unavailable: rendered says counts are unknown, not zero, with no 0 and no error text", dh.includes("Counts are unknown, not zero") && !ZERO_CELL.test(dh) && !dh.includes(LEAK) && !/0(\.0+)?%/.test(dh));
}

// ---- static: the handler cannot write -------------------------------------------------------
{
  const src = fs.readFileSync(path.join(root, "worker/handlers/admin/universe-read.js"), "utf8");
  check("the handler holds no INSERT, UPDATE, DELETE, batch or run call", !/\b(INSERT|UPDATE|DELETE)\b|\.batch\(|\.run\(/.test(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")));
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
