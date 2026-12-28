/* Frozen legacy API surface (#180).
 *
 * The unversioned score endpoints are a legacy contract: paths, field names,
 * JSON types, scales, band keys and HTTP statuses do not change. New fields
 * may be added. This suite replays each legacy endpoint against the real
 * router (third-party HTTP stubbed as in test/api-contract.mjs) and compares
 * the response *shape* (keys and types, not values) with a golden record
 * captured once:
 *
 *   node test/api-legacy-shapes.mjs --capture   # writes test/fixtures/legacy-api-shapes.json
 *
 * Re-capturing is a contract change and needs review: a removed, renamed or
 * retyped key, a changed status, scale bound or band key fails here.
 * Badge and share-card bytes for a fixed stored row are pinned by hash.
 *
 * It also checks that no unversioned route can reach asset-risk code, and
 * that the migration notes exist, are linked from api.md, and contain no
 * conversion formula or accuracy claim.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CONSOLE_READ_ROUTES, handleAdminConsoleRead } from "../worker/handlers/admin/console-read.js";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { formatAlertWebhook } from "../worker/lib/alerts.js";
import { band as protocolBand } from "../worker/lib/protocol-score.js";
import { bandForScore } from "../worker/lib/score.js";
import { SCORE_MIN, SCORE_MAX, BAND_META } from "../worker/lib/bands.js";
import { installStubs, EMPTY_WALLET, unexpected } from "./fixtures/legacy-api-stubs.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GOLDEN = path.join(root, "test/fixtures/legacy-api-shapes.json");
const CAPTURE = process.argv.includes("--capture");
const ORIGIN = "https://defiscoring.com";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

const WALLET = "0x71c7656ec7ab88b098defb751b7401b5f6d8976f";
const STORED = "0x00000000000000000000000000000000000000c3";
const jsonType = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
/** Shape: objects → { key: shape }, arrays → [shape of first element] or [], primitives → type name. */
function shape(v) {
  const t = jsonType(v);
  if (t === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])]));
  if (t === "array") return v.length ? [shape(v[0])] : [];
  return t;
}
/** Every golden key must exist with the same type. Extra keys are additive and allowed. A golden "null" matches any type;
 * a key that had a value and is now null is a change, because a caller reading it breaks. */
function regressions(gold, real, at = "") {
  const out = [];
  if (typeof gold === "string") {
    if (gold !== "null" && gold !== real) out.push(`${at || "(root)"}: was ${gold}, now ${typeof real === "string" ? real : jsonType(real)}`);
    return out;
  }
  if (Array.isArray(gold)) {
    if (!Array.isArray(real)) { out.push(`${at}: was array`); return out; }
    if (gold.length && real.length) out.push(...regressions(gold[0], real[0], `${at}[0]`));
    return out;
  }
  if (typeof real !== "object" || Array.isArray(real)) { out.push(`${at}: was object`); return out; }
  for (const k of Object.keys(gold)) {
    const p = at ? `${at}.${k}` : k;
    if (!(k in real)) out.push(`missing ${p}`);
    else out.push(...regressions(gold[k], real[k], p));
  }
  return out;
}
function additions(gold, real, at = "") {
  if (!gold || typeof gold !== "object" || Array.isArray(gold) || !real || typeof real !== "object" || Array.isArray(real)) return [];
  return Object.keys(real).flatMap((k) => (k in gold ? additions(gold[k], real[k], at ? `${at}.${k}` : k) : [at ? `${at}.${k}` : k]));
}

// ── run the legacy surface ─────────────────────────────────────────────────
installStubs();
const env = { HEALTH_DB: new D1(path.join(root, "migrations")), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub", ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
await env.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
  .bind(STORED, 742, JSON.stringify({ coverage: 0.8, model: "2026.11" }), Date.UTC(2026, 7, 20)).run();

// One stored row on each side of every band floor, and both ends of the scale (#180).
const BOUNDARY = { 300: "poor", 579: "poor", 580: "fair", 659: "fair", 660: "good", 719: "good", 720: "excellent", 850: "excellent" };
const boundaryWallet = (score) => "0x" + String(score).padStart(40, "0");
for (const score of Object.keys(BOUNDARY)) {
  await env.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
    .bind(boundaryWallet(score), Number(score), JSON.stringify({ coverage: 0.8, model: "2026.11" }), Date.UTC(2026, 7, 20)).run();
}

const CASES = [
  { id: "wallet_scored", method: "GET", target: `/api/wallet-score?address=${WALLET}` },
  { id: "wallet_scored_alias", method: "GET", target: `/api/wallet-score?wallet=${WALLET}` },
  { id: "wallet_unscored", method: "GET", target: `/api/wallet-score?wallet=${EMPTY_WALLET}` },
  { id: "wallet_invalid", method: "GET", target: "/api/wallet-score?wallet=0x1234" },
  { id: "protocol_scored", method: "GET", target: "/api/score/aave-v3" },
  { id: "protocol_unknown", method: "GET", target: "/api/score/not-a-protocol" },
  { id: "protocol_invalid_slug", method: "GET", target: "/api/score/aave_v3" },
  { id: "health_history", method: "GET", target: `/api/health-score/${STORED}/history?limit=5` },
  { id: "badge_stored", method: "GET", target: `/badge/${STORED}.svg`, bytes: true },
  { id: "badge_unknown", method: "GET", target: "/badge/0x00000000000000000000000000000000000000d4.svg", bytes: true },
  { id: "health_score_post", method: "POST", target: "/api/health-score", json: { wallet: WALLET } },
  { id: "protocol_upstream_down", method: "GET", target: "/api/score/upstream-down" },
  { id: "protocol_withheld", method: "GET", target: "/api/score/name-only" },
  { id: "health_history_invalid", method: "GET", target: "/api/health-score/0x1234/history" },
  { id: "health_score_post_invalid", method: "POST", target: "/api/health-score", json: { wallet: "0x1234" } },
  { id: "health_score_post_empty", method: "POST", target: "/api/health-score", json: {} },
  ...Object.keys(BOUNDARY).map((score) => ({ id: `badge_at_${score}`, method: "GET", target: `/badge/${boundaryWallet(score)}.svg`, bytes: true })),
  { id: "card_stored", method: "GET", target: `/card/${STORED}.svg`, bytes: true },
];
const observed = {};
for (const c of CASES) {
  const res = await worker.fetch(new Request(ORIGIN + c.target, { method: c.method, headers: { "CF-Connecting-IP": `203.0.113.${CASES.indexOf(c) + 1}`, ...(c.json ? { "Content-Type": "application/json" } : {}) }, ...(c.json ? { body: JSON.stringify(c.json) } : {}) }), env, { waitUntil() {} });
  const text = await res.text();
  if (c.bytes) {
    observed[c.id] = { status: res.status, content_type: res.headers.get("content-type"), sha256: crypto.createHash("sha256").update(text).digest("hex") };
  } else {
    let body; try { body = JSON.parse(text); } catch { body = { __non_json: text.slice(0, 60) }; }
    observed[c.id] = { status: res.status, shape: shape(body), body };
  }
}
// Webhook body, from the alert formatter the delivery uses.
const hook = formatAlertWebhook({ id: "r_1", kind: "score_change", wallet_address: WALLET },
  { fire: true, reason: "score moved 52 points", snapshot: { score: 702, previous: 650, delta: 52 } });
observed.webhook_score_change = { status: null, shape: shape(hook), body: hook };

if (CAPTURE) {
  const golden = { captured_from: "main before /api/v1", note: "Keys and types only. Re-capturing is a contract change (#180): review the diff.",
    cases: Object.fromEntries(Object.entries(observed).map(([k, v]) => [k, v.sha256 ? v : { status: v.status, shape: v.shape }])) };
  fs.writeFileSync(GOLDEN, JSON.stringify(golden, null, 2) + "\n");
  console.log(`captured ${Object.keys(observed).length} cases → ${path.relative(root, GOLDEN)}`);
  process.exit(0);
}

const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8")).cases;
check("the golden record covers every legacy case", Object.keys(golden).sort().join() === Object.keys(observed).sort().join(), Object.keys(golden));
const added = [];
for (const [id, g] of Object.entries(golden)) {
  const o = observed[id];
  if (!o) continue;
  if (g.sha256) {
    check(`${id}: status, content type and bytes are identical`, o.status === g.status && o.content_type === g.content_type && o.sha256 === g.sha256, { was: g, now: o });
    continue;
  }
  check(`${id}: status unchanged (${g.status})`, o.status === g.status, { was: g.status, now: o.status });
  const r = regressions(g.shape, o.shape);
  check(`${id}: no legacy key removed, renamed or retyped`, r.length === 0, r);
  added.push(...additions(g.shape, o.shape).map((k) => `${id}:${k}`));
}
{
  // The comparison itself: each kind of change to a recorded shape is found, and an added key is not one.
  const g = golden.health_score_post.shape, edit = (f) => { const c = structuredClone(g); f(c); return regressions(g, c).length; };
  const found = { removed: edit((c) => { delete c.score; }), renamed: edit((c) => { c.points = c.score; delete c.score; }), retyped: edit((c) => { c.score = "string"; }),
    nulled: edit((c) => { c.score = "null"; }), nulled_object: edit((c) => { c.pillars = "null"; }), nulled_list: edit((c) => { c.history = "null"; }) };
  check("a removed, renamed, retyped or nulled legacy key is found; an added key is allowed",
    Object.values(found).every((n) => n > 0) && edit((c) => { c.extra = "string"; }) === 0 && edit(() => {}) === 0, found);
}
if (added.length) console.log(`note  additive keys present (allowed): ${added.join(", ")}`);

// ── scales and band keys ──────────────────────────────────────────────────
const WALLET_BANDS = new Set([...BAND_META.map((b) => b.key), "unscored"]);
for (const id of ["wallet_scored", "wallet_scored_alias", "wallet_unscored"]) {
  const b = observed[id].body;
  const okScore = b.score === null || (Number.isInteger(b.score) && b.score >= 300 && b.score <= 850);
  check(`${id}: score is null or an integer within 300–850, band key from the frozen set`, okScore && WALLET_BANDS.has(b.score_band), { score: b.score, band: b.score_band });
}
check("the wallet scale bounds are still 300 and 850", SCORE_MIN === 300 && SCORE_MAX === 850);
check("the wallet band keys are still excellent/good/fair/poor (+unscored)", [...WALLET_BANDS].sort().join() === "excellent,fair,good,poor,unscored", [...WALLET_BANDS]);
const p = observed.protocol_scored.body;
check("protocol score is 0–100 with a green/yellow/red band", Number.isFinite(p.score) && p.score >= 0 && p.score <= 100 && ["green", "yellow", "red"].includes(p.band), { score: p.score, band: p.band });
{
  // The published cut-offs and keys (methodology.md §3.5), written out here: a renamed key or a moved floor is a contract change.
  const want = (s) => (s >= 80 ? "green" : s >= 50 ? "yellow" : "red");
  const wrong = Array.from({ length: 101 }, (_, s) => s).filter((s) => protocolBand(s) !== want(s));
  check("every protocol score from 0 to 100 keeps its published band", wrong.length === 0, wrong.slice(0, 5).map((s) => [s, protocolBand(s)]));
  const wallet = Object.entries(BOUNDARY).filter(([s, key]) => bandForScore(Number(s)) !== key);
  check("a wallet score on either side of every band floor keeps its published band", wallet.length === 0, wallet);
}
check("webhook score_change keeps wallet-point units", observed.webhook_score_change.body.snapshot.score === 702 && observed.webhook_score_change.body.snapshot.delta === 52);

// ── no asset severity on an unversioned path ───────────────────────────────
const SEVERITY_KEYS = /^(risk_severity|severity|model_confidence|severity_band)$/;
const leaks = [];
const walk = (v, at, id) => {
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
    if (SEVERITY_KEYS.test(k)) leaks.push(`${id}:${at}${k}`);
    if (k === "quantity" && x === "risk_severity") leaks.push(`${id}:${at}quantity=risk_severity`);
    walk(x, `${at}${k}.`, id);
  }
};
for (const [id, o] of Object.entries(observed)) if (o.body) walk(o.body, "", id);
check("no legacy response carries an asset-severity field", leaks.length === 0, leaks);
// Every unversioned path the router names (#180), not only the golden cases:
// signed out, by GET and by POST. The static check below covers what a
// signed-out caller cannot reach.
{
  const src = fs.readFileSync(path.join(root, "worker/index.js"), "utf8");
  const routes = new Map();
  for (const m of src.matchAll(/url\.pathname\s*(===|\.startsWith\()\s*["'](\/[^"']*)["']/g)) routes.set(m[2], m[1] === "===" ? "exact" : "prefix");
  const unversioned = [...routes].filter(([p]) => p !== "/api/" && p !== "/api/v1" && !p.startsWith("/api/v1/"));
  const mentions = (src.match(/url\.pathname\s*(===|\.startsWith\(|\.match\(|\.test\(|\.includes\()/g) || []).length;
  const literal = (src.match(/url\.pathname\s*(===|\.startsWith\()\s*["']\//g) || []).length;
  check("every path test in the router is a literal this scan can read", mentions === literal, { mentions, literal });
  const before = leaks.length, silent = [];
  let n = 0;
  for (const [p, kind] of unversioned) for (const method of ["GET", "POST"]) {
    const target = kind === "prefix" ? p + (/score\//.test(p) && !/health/.test(p) ? "aave-v3" : STORED) : p;
    let res;
    try {
      res = await worker.fetch(new Request(ORIGIN + target, { method, headers: { "CF-Connecting-IP": `198.51.100.${(n++ % 250) + 1}`, "Content-Type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) }), env, { waitUntil() {} });
    } catch (e) { silent.push(`${method} ${target}: ${e.message}`); continue; }
    const text = await res.text();
    try { walk(JSON.parse(text), "", `${method} ${target}`); } catch { /* not JSON: no field to carry */ }
  }
  check(`no unversioned route returns an asset-severity value (${unversioned.length} paths read from the router, GET and POST)`, unversioned.length > 60 && leaks.length === before, leaks.slice(before));
  check("every one of those requests was answered", silent.length === 0, silent);
  const probe = []; const keep = leaks.length;
  walk({ data: [{ quantity: "risk_severity", band: "x" }] }, "", "probe"); probe.push(...leaks.splice(keep));
  check("the leak scan sees a nested severity field", probe.length === 1, probe);
}
// The reverse (#180): no pinned /api/v1 payload carries the legacy wallet
// scale or bands — no `score_band`, no 300..850 integer under a `score` key,
// no green/yellow/red band value, no safety/health score field.
{
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/v1-payloads");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const v1Leaks = [];
  for (const f of files) {
    (function walk(v, at) {
      if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${at}[${i}]`));
      if (!v || typeof v !== "object") return;
      for (const [k, x] of Object.entries(v)) {
        if (at.endsWith(".shape") || k === "shape") continue;
        if (k === "score_band" || k === "safety_score" || k === "health_score") v1Leaks.push(`${at}.${k}`);
        if (/^(score|wallet_score)$/.test(k) && Number.isInteger(x) && x >= 300 && x <= 850) v1Leaks.push(`${at}.${k}=${x}`);
        if (/band|grade|light/i.test(k) && typeof x === "string" && /^(green|yellow|red)$/i.test(x)) v1Leaks.push(`${at}.${k}=${x}`);
        walk(x, `${at}.${k}`);
      }
    })(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).body, f);
  }
  check(`no pinned /api/v1 payload (${files.length}) carries a legacy 300–850 score, score_band or green/yellow/red band`,
    files.length >= 10 && v1Leaks.length === 0, v1Leaks);
}

// Static: the modules that compute or serve asset risk are reachable from the router only under /api/v1/.
// The list is read from the tree: the band and class modules, and everything that imports one of them directly.
const workerFiles = fs.readdirSync(path.join(root, "worker"), { recursive: true }).filter((f) => f.endsWith(".js"));
const SEEDS = workerFiles.filter((f) => /^lib\/(asset-bands|snapshot|risk-cohort|class-[a-z-]+)\.js$/.test(f));
const importsSeed = (f) => [...fs.readFileSync(path.join(root, "worker", f), "utf8").matchAll(/from\s*['"](\.[^'"]+)['"]/g)]
  .some((m) => SEEDS.includes(path.relative(path.join(root, "worker"), path.resolve(path.join(root, "worker", path.dirname(f)), m[1]))));
// lib/risk/ holds demo and report libraries that share only the band table; they are not a rating source.
const ASSET_MODULES = [...new Set([...SEEDS, "lib/overrides.js", "lib/lineage.js", ...workerFiles.filter((f) => !f.startsWith("lib/risk/") && f !== "index.js" && !f.startsWith("handlers/v1/") && importsSeed(f))])];
check(`the asset-risk module list is read from the tree (${ASSET_MODULES.length}) and holds the seven named before`,
  ["lib/asset-bands.js", "lib/snapshot.js", "handlers/snapshots.js", "lib/model-change.js", "lib/overrides.js", "lib/class-gate.js", "lib/lineage.js"].every((m) => ASSET_MODULES.includes(m)) &&
  workerFiles.filter((f) => /^lib\/class-/.test(f)).every((m) => ASSET_MODULES.includes(m)), ASSET_MODULES);
const graph = new Map();
const importsOf = (file) => {
  if (graph.has(file)) return graph.get(file);
  const src = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const deps = [...src.matchAll(/^\s*import\s[^'"]*['"](\.[^'"]+)['"]/gm)].map((m) => path.resolve(path.dirname(file), m[1]));
  graph.set(file, deps);
  return deps;
};
const indexFile = path.join(root, "worker/index.js");
const indexSrc = fs.readFileSync(indexFile, "utf8");
const assetAbs = new Set(ASSET_MODULES.map((m) => path.join(root, "worker", m)));
// The /api/v1 dispatcher answers only /api/v1 paths (handleV1 returns null for any
// other), so the asset-risk modules its handlers reach (#222 evidence) are checked
// like a direct import: by the guard on its dispatch below.
const V1_ENTRY = path.join(root, "worker/handlers/v1/index.js");
// The staff console shows model versions and restated snapshots (#244). Its own
// dispatch is checked below: only under /api/admin/, read-only, off by default.
const CONSOLE_ENTRY = path.join(root, "worker/handlers/admin/console-read.js");
// A scheduled job answers no request, so it may read asset-risk records. It counts as
// one only when every name the router imports from it is used inside scheduled() alone.
const scheduledAt = indexSrc.search(/^  async scheduled\(/m);
const outsideJobs = scheduledAt < 0 ? indexSrc : indexSrc.slice(0, scheduledAt) + indexSrc.slice(indexSrc.indexOf("\n  },\n", scheduledAt));
const jobOnly = (dep) => {
  const names = [...indexSrc.matchAll(/^\s*import\s*\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/gm)]
    .filter((m) => path.resolve(path.dirname(indexFile), m[2]) === dep)
    .flatMap((m) => m[1].split(",").map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean));
  const rest = outsideJobs.replace(/^\s*import\s[^'"]*['"][^'"]+['"];?/gm, "");
  return names.length > 0 && names.every((n) => !new RegExp(`\\b${n}\\b`).test(rest));
};
const viaLegacy = [];
for (const dep of importsOf(indexFile)) {
  if (assetAbs.has(dep) || dep === V1_ENTRY || dep === CONSOLE_ENTRY) continue; // a direct import is checked by its dispatch below
  if (jobOnly(dep)) continue;
  const seen = new Set(), stack = [dep];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    if (assetAbs.has(f)) { viaLegacy.push(`${path.relative(root, dep)} → ${path.relative(root, f)}`); continue; }
    stack.push(...importsOf(f));
  }
}
check("no legacy handler imports asset-risk code", viaLegacy.length === 0, viaLegacy);
{
  const lines0 = (src, re) => src.split("\n").flatMap((l, i, all) => (re.test(l) ? [{ line: i + 1, before: all[i - 1] }] : []));
  const calls = lines0(indexSrc, /\bhandleAdminConsoleRead\(/), keys = Object.keys(CONSOLE_READ_ROUTES);
  check("the staff console is dispatched once, under /api/admin/ only, and answers only paths there",
    calls.length === 1 && calls[0].before.includes('url.pathname.startsWith("/api/admin/")') && keys.length > 0 && keys.every((k) => k.startsWith("/api/admin/")), calls);
  const off = await handleAdminConsoleRead(new Request("https://x.example/api/admin/models"), {}, new URL("https://x.example/api/admin/models"));
  const legacy = await handleAdminConsoleRead(new Request("https://x.example/api/health-score"), { ADMIN_CONSOLE_READS_ENABLED: "true" }, new URL("https://x.example/api/health-score"));
  check("it answers nothing while switched off, and never a legacy path", off === null && legacy === null, [off, legacy]);
}
const direct = [...indexSrc.matchAll(/^\s*import\s*\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/gm)]
  .filter((m) => assetAbs.has(path.resolve(path.dirname(indexFile), m[2])) || path.resolve(path.dirname(indexFile), m[2]) === V1_ENTRY)
  .filter((m) => !jobOnly(path.resolve(path.dirname(indexFile), m[2])))
  .flatMap((m) => m[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()).filter(Boolean));
const lines = indexSrc.split("\n");
const badDispatch = direct.flatMap((name) => lines.map((l, i) => [l, i]).filter(([l]) => new RegExp(`\\b${name}\\(`).test(l) && !/^\s*import/.test(l))
  .filter(([, i]) => !lines.slice(Math.max(0, i - 4), i + 1).some((x) => x.includes("/api/v1/"))).map(([, i]) => `${name} at worker/index.js:${i + 1}`));
check("any asset-risk handler the router imports is dispatched only under /api/v1/", badDispatch.length === 0, badDispatch);

// Asset bands, where present, never reuse a wallet band key or label.
const abPath = path.join(root, "worker/lib/asset-bands.js");
if (fs.existsSync(abPath)) {
  const ab = await import(abPath);
  const walletLabels = new Set(BAND_META.map((b) => b.label));
  check("no asset-severity band reuses a wallet band key or label",
    ab.BAND_KEYS.every((k) => !WALLET_BANDS.has(k)) && Object.values(ab.BAND_LABELS).every((l) => !walletLabels.has(l)), { keys: ab.BAND_KEYS, labels: ab.BAND_LABELS });
} else {
  check("asset bands are not on this branch yet (#178): nothing to collide", true);
}

// ── migration notes ────────────────────────────────────────────────────────
const notes = fs.readFileSync(path.join(root, "docs/api-migration.md"), "utf8");
const apiMd = fs.readFileSync(path.join(root, "api.md"), "utf8");
check("api.md links the published migration notes (/api/migration/; docs/ is never published, #555)", /\]\(\/api\/migration\/\)/.test(apiMd));
check("the changelog records the freeze", /legacy score endpoints are frozen/i.test(fs.readFileSync(path.join(root, "docs/changelog/released.md"), "utf8")));
for (const field of ["score", "score_band", "model", "coverage", "scored", "reason", "band"]) {
  check(`migration notes describe legacy field \`${field}\``, new RegExp("`" + field + "`").test(notes));
}
check("migration notes state direction and non-comparability for both scales",
  /higher (is|means) (more creditworthy|a stronger on-chain record|better)/i.test(notes) && /higher (is|means) safer/i.test(notes) && /not comparable/i.test(notes));
const prose = notes.replace(/`[^`]*`/g, "");
check("migration notes contain no conversion formula", !/[=×*÷]\s*\d|\bconvert(ed|s)? (it|them|the score)? ?(to|into)\b(?![^.]*\bno\b)/i.test(prose.replace(/\bno conversion\b[^.]*\./gi, "")));
check("migration notes make no accuracy claim", !/\b(accurate|accuracy|predicts?|guarantee[sd]?)\b/i.test(prose.replace(/\bno (accuracy|guarantee)[^.]*\./gi, "")));
check("no live third-party call escaped the stubs", unexpected.length === 0, unexpected);

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks passed`);
process.exit(fails ? 1 : 0);
