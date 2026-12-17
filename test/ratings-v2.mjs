/* /api/v2 ratings, evidence and stress (#797): contract tests on synthetic fixtures.
 * Standalone: `node test/ratings-v2.mjs`. No network, no D1, no AI.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleRatingsV2, V2_RATINGS_ROUTES } from "../worker/handlers/ratings-v2.js";
import { KINDS, STRESS_LIMITS, STRESS_ASSUMPTIONS, ERRORS, stressMarkets } from "../worker/lib/ratings-v2.js";
import { buildRevision } from "../assets/js/pro/revision.js";
import { previewModel, defaultLayout } from "../assets/js/pro/composer.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}

const FX = JSON.parse(read("test/fixtures/ratings-v2/publications.json"));
const EX = JSON.parse(read("test/fixtures/pro-reports/ex-104.json"));
const REV = buildRevision(EX).revision;
const NOW = Date.parse("2026-12-02T00:00:00Z");

function memoryStore(over = {}) {
  const ev = new Map(FX.evidence.map((e) => [e.id, { ...e, ...(over.evidence?.[e.id] || {}) }]));
  return {
    reads: 0,
    async subject(id) { this.reads++; return FX.subjects.find((s) => s.id === id) || null; },
    async revisions(id) { this.reads++; return FX.revisions[id] || []; },
    async evidence(id) { this.reads++; return ev.get(id) || null; },
    async report(book, digest) { this.reads++; return book === REV.book_id && digest === REV.digest ? REV : null; },
  };
}
function tenant(over = {}) {
  let left = over.quota ?? 1000;
  return { tenant_id: "tn_test", kinds: [...KINDS], books: ["bk_ex104"], ...over,
    quota: { take: async () => (left-- > 0 ? { ok: true } : { ok: false, retry_after_s: 30 }) } };
}
const ENV = { RATINGS_V2_ENABLED: "true" };
async function call(method, p, { body, t = tenant(), store = memoryStore(), env = ENV } = {}) {
  const req = new Request("https://x.test" + p, { method, body, headers: body ? { "content-type": "application/json" } : {} });
  const res = await handleRatingsV2(req, env, { tenant: async () => t, store, now: () => NOW });
  if (res === null) return { res: null };
  const text = await res.text();
  return { res, status: res.status, body: JSON.parse(text), text, headers: res.headers };
}
const stressBody = (scenarios, over = {}) => JSON.stringify({ book_id: "bk_ex104", report_revision: REV.digest, scenarios, ...over });

// ── routing, flag, headers ─────────────────────────────────────────────────
{
  check("legacy paths are not owned: /api/wallet-score, /api/v1/assets, /api/v2/reports return null", (await Promise.all(
    ["/api/wallet-score?address=0x0", "/api/v1/assets", "/api/v2/reports/capabilities", "/api/protocols"].map((p) => call("GET", p)))).every((r) => r.res === null));
  const off = await call("GET", "/api/v2/ratings/asset/sub_asset00001", { env: {} });
  check("off by default: 404 feature_disabled without RATINGS_V2_ENABLED", off.status === 404 && off.body.error === "feature_disabled");
  const noStore = await handleRatingsV2(new Request("https://x.test/api/v2/ratings/asset/sub_asset00001"), ENV, { tenant: async () => tenant() });
  check("no store bound: 503 store_unavailable with Retry-After", noStore.status === 503 && noStore.headers.get("retry-after") === "60");
  const ok = await call("GET", "/api/v2/ratings/asset/sub_asset00001");
  check("every answer is no-store (no private caching) and names the version", ok.headers.get("cache-control") === "no-store" && ok.headers.get("x-api-version") === "ratings-v2/1");
  const anon = await call("GET", "/api/v2/ratings/asset/sub_asset00001", { t: null });
  check("no tenant: 401 not_authenticated", anon.status === 401 && anon.body.error === "not_authenticated");
  const m = await call("POST", "/api/v2/ratings/asset/sub_asset00001");
  check("wrong method: 405 with Allow", m.status === 405 && m.headers.get("allow") === "GET");
}

// ── the four subject kinds ─────────────────────────────────────────────────
for (const [kind, id] of [["wallet", "sub_wallet0001"], ["protocol", "sub_protocol01"], ["asset", "sub_asset00001"], ["portfolio", "sub_portfolio1"]]) {
  const r = await call("GET", `/api/v2/ratings/${kind}/${id}`);
  const b = r.body;
  check(`${kind}: 200 with typed decimal string, scale, direction, status, denominator, timing, method, source, digest`,
    r.status === 200 && typeof b.rating.value === "string" && b.rating.scale.min === "0" && typeof b.rating.scale.places === "number" && b.rating.direction === "higher_is_safer"
      && ["approved", "unavailable"].includes(b.status) && b.assessed_denominator && b.timing.observed_at && b.timing.published_at && "block" in b.timing && "deployment" in b.timing
      && b.method.id && b.method.version && b.source === "fixture" && /^sha256:/.test(b.digest) && b.subject.kind === kind, b);
}
{
  const w = (await call("GET", "/api/v2/ratings/wallet/sub_wallet0001")).body;
  check("approved wallet rating: value \"72.5\", 3 of 3 assessed, evidence pointers", w.status === "approved" && w.rating.value === "72.5" && w.assessed_denominator.assessed === "3" && w.evidence.join() === "/api/v2/evidence/ev_pos_c1,/api/v2/evidence/ev_pos_d1");
  const text = (await call("GET", "/api/v2/ratings/wallet/sub_wallet0001")).text;
  check("no raw upstream passthrough: a stored raw_upstream field never leaves", !text.includes("raw_upstream") && !text.includes("must never leave"));
}

// ── null is never a score ─────────────────────────────────────────────────
{
  const a = (await call("GET", "/api/v2/ratings/asset/sub_asset00001")).body;
  const oracle = a.components.find((c) => c.id === "oracle");
  check("unavailable component: value null, status unavailable, reason kept; the rating still names its partial denominator",
    oracle.value === null && oracle.status === "unavailable" && oracle.reason === "source_unavailable" && a.assessed_denominator.assessed === "4" && a.reasons.includes("partial_coverage"));
  const n = (await call("GET", "/api/v2/ratings/asset/sub_asset00002")).body;
  check("null rating: status unavailable, value null (never 0), reason given", n.status === "unavailable" && n.rating.value === null && n.reasons.includes("insufficient_coverage"));
}

// ── refusals ──────────────────────────────────────────────────────────────
{
  const cases = [
    ["unsupported kind → 422", "/api/v2/ratings/vault/sub_asset00001", 422, "unsupported_kind"],
    ["non-opaque subject (an address) → 422", "/api/v2/ratings/wallet/0x1111111111111111111111111111111111111111", 422, "invalid_subject"],
    ["kind and subject disagree → 404", "/api/v2/ratings/wallet/sub_asset00001", 404, "not_found"],
    ["unknown subject → 404", "/api/v2/ratings/asset/sub_unknown000", 404, "not_found"],
    ["denied book → 403 book_denied", "/api/v2/ratings/wallet/sub_wallet0002", 403, "book_denied"],
    ["no data rights → 403 data_rights", "/api/v2/ratings/asset/sub_asset00003", 403, "data_rights"],
    ["malformed as_of → 422", "/api/v2/ratings/asset/sub_asset00001?as_of=2026-12-01", 422, "invalid_as_of"],
    ["as_of before the first revision → 404", "/api/v2/ratings/asset/sub_asset00001?as_of=2026-01-01T00:00:00Z", 404, "not_found"],
  ];
  for (const [name, p, status, code] of cases) { const r = await call("GET", p); check(name, r.status === status && r.body.error === code, [r.status, r.body]); }
  const g = await call("GET", "/api/v2/ratings/protocol/sub_protocol01", { t: tenant({ kinds: ["asset"] }) });
  check("kind not granted → 403 grant_missing", g.status === 403 && g.body.error === "grant_missing");
  const t1 = tenant({ quota: 1 });
  await call("GET", "/api/v2/ratings/asset/sub_asset00001", { t: t1 });
  const q = await call("GET", "/api/v2/ratings/asset/sub_asset00001", { t: t1 });
  check("quota exhausted → 429 with Retry-After", q.status === 429 && q.body.error === "quota_exhausted" && q.headers.get("retry-after") === "30");
  const s = await call("GET", "/api/v2/ratings/protocol/sub_protocol02");
  check("current read past its withhold time → 503 stale with Retry-After, value not served", s.status === 503 && s.body.error === "stale" && s.headers.get("retry-after") === "300" && !s.text.includes("70.0"));
  const sh = await call("GET", "/api/v2/ratings/protocol/sub_protocol02?as_of=2026-11-10T00:00:00Z");
  check("…the same revision is retrievable historically, labelled historical", sh.status === 200 && sh.body.historical === true && sh.body.rating.value === "70");
}
{
  const store = memoryStore();
  await call("GET", "/api/v2/ratings/wallet/sub_wallet0002", { store });
  check("a denied book reads only the subject record, never its revisions or evidence", store.reads === 1, store.reads);
  const store2 = memoryStore();
  const t1 = tenant({ quota: 0 });
  await call("GET", "/api/v2/ratings/asset/sub_asset00001", { t: t1, store: store2 });
  check("quota is resolved before any revision is read", store2.reads === 1, store2.reads);
}

// ── supersession and history ──────────────────────────────────────────────
{
  const cur = (await call("GET", "/api/v2/ratings/protocol/sub_protocol01")).body;
  check("current read returns the successor revision, approved", cur.revision === "rv_p1_2" && cur.status === "approved" && cur.rating.value === "61.5" && cur.reasons.includes("correction:rv_p1_1"));
  const old = (await call("GET", "/api/v2/ratings/protocol/sub_protocol01?as_of=2026-11-25T00:00:00Z")).body;
  check("historical read returns the old revision as superseded, naming its successor", old.revision === "rv_p1_1" && old.status === "superseded" && old.superseded_by === "rv_p1_2" && old.historical === true && old.rating.value === "58");
}

// ── evidence ──────────────────────────────────────────────────────────────
{
  const e = await call("GET", "/api/v2/evidence/ev_pos_c1");
  check("evidence: digest, observed_at, block, finality, method; internal notes never leave",
    e.status === 200 && e.body.digest.startsWith("sha256:1111") && e.body.final === true && e.body.block === "21300000" && !e.text.includes("internal only"));
  const x = await call("GET", "/api/v2/evidence/ev_other_1");
  check("evidence of another book → 403 book_denied", x.status === 403 && x.body.error === "book_denied");
  const u = await call("GET", "/api/v2/evidence/ev_nope");
  check("unknown evidence → 404", u.status === 404);
}

// ── stress: EX-104 −15% pinned, parity with the report revision ────────────
{
  const r = await call("POST", "/api/v2/stress", { body: stressBody([{ id: "base", shock: "0" }, { id: "shock_15", shock: "-0.15" }, { id: "shock_20", shock: "-0.20" }]) });
  const sc = Object.fromEntries((r.body.scenarios || []).map((s) => [s.id, s.markets[0]]));
  check("EX-104 −15%: HF 1.0625, buffer 500, with the assumptions", r.status === 200 && sc.shock_15.health_factor === "1.0625" && sc.shock_15.buffer === "500"
    && JSON.stringify(r.body.assumptions) === JSON.stringify(STRESS_ASSUMPTIONS), r.body);
  check("EX-104 baseline HF 1.25; −20% at threshold (HF 1)", sc.base.health_factor === "1.25" && sc.shock_20.health_factor === "1" && sc.shock_20.at_or_below_threshold === true);
  const pm = previewModel(REV, defaultLayout(REV.sections), { audience: "owner" });
  const pmBy = Object.fromEntries(pm.scenarios.map((s) => [s.id, s.markets[0]]));
  const parity = ["shock_15", "shock_20"].every((id) => pmBy[id].health_factor === sc[id].health_factor && pmBy[id].buffer.value === sc[id].buffer)
    && pmBy.baseline.health_factor === sc.base.health_factor;
  check("parity: the same report revision gives the same HF and buffer in the Pro report preview", parity, { pm: pmBy, v2: sc });
  check("parity: the response names the report revision digest it was computed on", r.body.report_revision === REV.digest);
  const pf = (await call("GET", "/api/v2/ratings/portfolio/sub_portfolio1")).body;
  check("parity: the portfolio rating on the same revision digest is the baseline HF", pf.digest === REV.digest && pf.rating.value === sc.base.health_factor);
  check("stress names excluded positions instead of valuing them", stressMarkets(REV, "0").excluded.length === 0 && r.body.scenarios[0].markets.length === 1);
}
{
  const bad = [
    ["more than the scenario cap", stressBody(Array.from({ length: STRESS_LIMITS.max_scenarios + 1 }, (_, i) => ({ id: "s" + i, shock: "-0.1" })))],
    ["shock beyond −95%", stressBody([{ id: "a", shock: "-0.99" }])],
    ["shock with more than 4 places", stressBody([{ id: "a", shock: "-0.15001" }])],
    ["shock as a number, not a decimal string", stressBody([{ id: "a", shock: -0.15 }])],
    ["unknown top-level field", stressBody([{ id: "a", shock: "-0.1" }], { positions: [] })],
    ["unknown scenario field", stressBody([{ id: "a", shock: "-0.1", price: "1" }])],
    ["duplicate scenario id", stressBody([{ id: "a", shock: "-0.1" }, { id: "a", shock: "-0.2" }])],
    ["not JSON", "shock=-0.15"],
  ];
  for (const [name, body] of bad) { const r = await call("POST", "/api/v2/stress", { body }); check(`bounded input: ${name} → 422`, r.status === 422 && r.body.error === "invalid_scenario", r.body); }
  const big = await call("POST", "/api/v2/stress", { body: stressBody([{ id: "a", shock: "-0.1" }], {}).replace("}", `,"pad":"${"x".repeat(5000)}"}`) });
  check("bounded input: a body over 4 KB → 413", big.status === 413 && big.body.error === "body_too_large");
  const other = await call("POST", "/api/v2/stress", { body: stressBody([{ id: "a", shock: "-0.1" }], { book_id: "bk_other" }) });
  check("stress on a book the tenant may not read → 403", other.status === 403 && other.body.error === "book_denied");
  const wrongRev = await call("POST", "/api/v2/stress", { body: stressBody([{ id: "a", shock: "-0.1" }], { report_revision: "sha256:" + "0".repeat(64) }) });
  check("stress on an unknown report revision → 404 (no recomputation from current data)", wrongRev.status === 404);
  const cross = await call("POST", "/api/v2/stress", { body: stressBody([{ id: "a", shock: "-0.15" }]), store: memoryStore({ evidence: { ev_pos_d1: { book_id: "bk_other" } } }) });
  check("cross-book evidence behind a position → 403 cross_book_evidence", cross.status === 403 && cross.body.error === "cross_book_evidence" && cross.body.detail === "ev_pos_d1");
  const fin = await call("POST", "/api/v2/stress", { body: stressBody([{ id: "a", shock: "-0.15" }]), store: memoryStore({ evidence: { ev_pos_c1: { final: false } } }) });
  check("evidence without finality → 422 finality_missing", fin.status === 422 && fin.body.error === "finality_missing" && fin.body.detail === "ev_pos_c1");
}

// ── contract documents ────────────────────────────────────────────────────
{
  const api = JSON.parse(read("docs/data-contracts/schemas/ratings-v2.openapi.json"));
  const paths = Object.keys(api.paths || {});
  check("OpenAPI lists exactly the three routes", JSON.stringify(paths.sort()) === JSON.stringify(V2_RATINGS_ROUTES.map((r) => r.path).sort()), paths);
  const codes = new Set(Object.keys(ERRORS));
  const enumCodes = api.components?.schemas?.Error?.properties?.error?.enum || [];
  check("OpenAPI error enum covers every typed error", [...codes].every((c) => enumCodes.includes(c)), [...codes].filter((c) => !enumCodes.includes(c)));
  const ex = api.paths["/api/v2/stress"].post.responses["200"].content["application/json"].example;
  const live = (await call("POST", "/api/v2/stress", { body: stressBody([{ id: "shock_15", shock: "-0.15" }]) })).body;
  check("OpenAPI stress example equals the handler's answer for EX-104 −15% (served_at aside)", JSON.stringify({ ...ex, served_at: null }) === JSON.stringify({ ...live, served_at: null }), { ex, live });
  const rex = api.paths["/api/v2/ratings/{kind}/{subject}"].get.responses["200"].content["application/json"].example;
  const rlive = (await call("GET", "/api/v2/ratings/protocol/sub_protocol01?as_of=2026-11-25T00:00:00Z")).body;
  check("OpenAPI rating example equals the handler's historical answer (served_at aside)", JSON.stringify({ ...rex, timing: { ...rex.timing, served_at: null } }) === JSON.stringify({ ...rlive, timing: { ...rlive.timing, served_at: null } }), { rex, rlive });
  const doc = read("docs/data-contracts/ratings-v2.md");
  check("contract states the deprecation rules and that legacy routes keep their meaning", /## Versioning and deprecation/.test(doc) && /legacy/i.test(doc));
  const index = read("worker/index.js");
  check("not routed: worker/index.js does not import the v2 ratings handler (route requested on #200)", !index.includes("ratings-v2"));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
