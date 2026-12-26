/* Pinned /api/v1 example payloads: the adapter contract for Session 06
 * (#157/#158/#166/#167, S04-030/040/069).
 *
 * Builds one synthetic world (registry lifecycle fixtures, a 6-candidate
 * cohort with a withheld row, an issuer entity, an accepted and a rejected
 * correction), calls every route in V1_ROUTES through handleV1 and
 * compares each response with
 * test/fixtures/v1-payloads/<name>.json. Ids are seeded, so payloads,
 * hashes and cursors are pinned exactly; nothing is normalized away.
 *
 *   node test/v1-payloads.mjs            # compare (CI)
 *   node test/v1-payloads.mjs --update   # rewrite the pinned files
 *
 * The world is built twice from scratch; both builds must produce byte-identical
 * payloads, so pinned files are reproducible. Synthetic only: these are
 * not rankings and are never published (#195).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import pages from "../functions-src/pages-router.js";
import { handleV1, V1_ROUTES } from "../worker/handlers/v1/index.js";
import { applyEvent, mintRegistryId } from "../worker/lib/registry-lifecycle.js";
import { createEntity, addRelationship } from "../worker/lib/registry.js";
import { recordDecision, evaluate, decisionAt, REASONS as INCLUSION_REASONS } from "../worker/lib/inclusion.js";
import { appendPrice, appendSupply, latestPrice, latestSupply } from "../worker/lib/observations.js";
import { registerLegacyModels } from "../worker/lib/model-registry.js";
import { selectCohort } from "../worker/lib/cohort-selection.js";
import { buildSnapshot, persistSnapshot } from "../worker/lib/rank-snapshot.js";
import { computeCoverage, persistCoverage } from "../worker/lib/coverage.js";
import { submitRequest, stewardAction, STATES, REPORTER_KINDS, REASON_CATEGORIES, FIELDS } from "../worker/lib/corrections.js";
import { ROW_STATUS } from "../worker/lib/rank-snapshot.js";
import { CAP_STATUS } from "../worker/lib/cap-math.js";
import { makeValidator } from "./lib/schema-lite.mjs";
import { licenceForTest } from "./lib/test-licences.mjs";

licenceForTest("src:fixture");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "test/fixtures/v1-payloads");
const UPDATE = process.argv.includes("--update");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}

const H = 3600000, DAY = 24 * H;
const T = Date.parse("2026-11-02T00:00:00Z");
const NOW = T + 2 * DAY;
const iso = (t) => new Date(t).toISOString();
const E18 = "000000000000000000";
const S = (id) => ({ subject_type: "asset", subject_id: id });
const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
const prov = (t, k) => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:v1-payloads#${k}`, evidenceHash: null });
const LC = Object.fromEntries(["01-ticker-collision", "02-contract-migration", "03-redenomination"].map((n) =>
  [n, JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/registry-lifecycle", `${n}.json`), "utf8"))]));
const good = (o = {}) => ({ identity: "resolved", class: "protocol_token", independent_sources: 3, supply_attributable: true,
  data_age_s: 3600, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token", ...o });

async function world() {
  const db = new D1(path.join(root, "migrations"));
  // Seeded ids: registry ids through the injectable `random`; observation
  // (pob_/sob_) and request (crq_) ids through a seeded crypto until the
  // capture ends (capture() restores it), so content hashes pin too.
  let seed = 0x5eed;
  const byte = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24);
  const random = () => Uint8Array.from({ length: 16 }, byte);
  crypto.randomUUID = () => [...random()].map((x) => x.toString(16).padStart(2, "0")).join("").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
  crypto.getRandomValues = (a) => { for (let i = 0; i < a.length; i++) a[i] = byte(); return a; };
  for (const n of Object.keys(LC)) for (const e of LC[n].events) await applyEvent(db, e);
  // Six candidates; candidate 1 has conflicting price sources (withheld).
  const cands = [];
  for (let i = 0; i < 6; i++) {
    const id = await mintRegistryId(db, "asset", { random });
    await applyEvent(db, { eventKey: `pl:create:${i}`, op: "create-asset", reason: "payload fixture", args: { id, effectiveAt: T - 30 * DAY }, prov: prov(T - 30 * DAY, `c${i}`) });
    await applyEvent(db, { eventKey: `pl:ticker:${i}`, op: "rename", reason: "payload fixture", args: { subjectId: id, nameKind: "ticker", value: `PL${i}`, effectiveAt: T - 30 * DAY }, prov: prov(T - 30 * DAY, `t${i}`) });
    await recordDecision(db, { subject: S(id), result: evaluate(good()), decided_at: T - DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:1"] });
    const ev = (k) => ({ subject: S(id), source_id: "src:fixture", evidence_locator: `fixture:v1-payloads#${k}${i}`, observed_at: T - H, ingested_at: T - H + 1000, status: "observed" });
    await appendPrice(db, { ...ev("p"), quote_currency: "USD", price: String(10 - i) + ".5", source_kind: "aggregator" });
    await appendSupply(db, { ...ev("s"), definition: "circulating", amount_base: "1000000" + E18, decimals: 18, units: "token", attribution: "third_party_computed", methodology_ref: "fixture" });
    cands.push({ id, i, flags: i === 1 ? { conflictingSources: true } : {} });
  }
  const members = [];
  for (const { id, flags } of cands) {
    const d = await decisionAt(db, S(id), T);
    const p = await latestPrice(db, S(id), { asOf: T });
    const s = await latestSupply(db, S(id), "circulating", { asOf: T });
    members.push({ subject: S(id), inclusion: { decision: d.decision, reasons: d.reasons },
      price: { amount: p.price, currency: p.quote_currency, observed_at: iso(p.observed_at) },
      supply: { base: s.amount_base, decimals: s.decimals, observed_at: iso(s.observed_at) }, flags,
      inputs: { price_obs_id: p.obs_id, supply_obs_id: s.obs_id, source_verdict: flags.conflictingSources ? "conflicting" : "agreed" } });
  }
  const sel = selectCohort(members, { size: 4 });
  const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: sel.members });
  const pub = await persistSnapshot(db, built, { now: iso(T + 2 * H) });
  if (pub.status !== "published") throw new Error(JSON.stringify(pub));
  const header = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(pub.snapshot_id).first();
  const rows = (await db.prepare("SELECT * FROM rank_snapshot_rows WHERE snapshot_id = ? ORDER BY subject_id").bind(pub.snapshot_id).all()).results;
  const legs = new Map(rows.filter((r) => r.row_status === "ranked").map((r) => [r.subject_id, [{ chain: "eip155:1", leg: "native", counted: true, supply: { base: "1000000" + E18, decimals: 18 } }]]));
  await persistCoverage(db, header, computeCoverage({ header, rows, chains: new Map(cands.map((c) => [c.id, ["eip155:1"]])), legs }), { now: iso(T + 2 * H) });

  // An excluded asset (impersonating name, no independent sources) outside the cohort.
  const X = await mintRegistryId(db, "asset", { random });
  await applyEvent(db, { eventKey: "pl:create:x", op: "create-asset", reason: "payload fixture", args: { id: X, effectiveAt: T - 30 * DAY }, prov: prov(T - 30 * DAY, "cx") });
  await recordDecision(db, { subject: S(X), result: evaluate(good({ symbol: "ETH", name: "Visit eth-claim.example to claim", independent_sources: 0 })), decided_at: T - DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:990001"] });

  // Issuer entity for the first ranked candidate.
  const ranked = cands[0].id, withheld = cands[1].id;
  const E = await mintRegistryId(db, "entity", { random });
  await createEntity(db, { id: E, kind: "issuer", validFrom: T - 30 * DAY }, prov(T - 30 * DAY, "e"), { reason: "issuer", eventKey: "pl:e" });
  await addRelationship(db, { kind: "issued_by", fromId: ranked, toId: E, validFrom: T - 30 * DAY }, prov(T - 30 * DAY, "r"), { reason: "issuer link", eventKey: "pl:r" });

  // Corrections: one rejected, one accepted through a #152 operation.
  const B = LC["01-ticker-collision"].ids.B;
  const rq1 = (await submitRequest(db, { subject_id: ranked, field: "issuer", claimed_value: "Someone else", evidence_links: ["https://x.example.invalid/a"], reporter_contact: "private@example.invalid", note: "private note" }, { now: T })).request_id;
  await stewardAction(db, rq1, { state: "rejected", actor: "steward:s1", reason: "evidence-insufficient" }, { now: T + H });
  const rq2 = (await submitRequest(db, { subject_id: B, field: "ticker", claimed_value: "ABD", evidence_links: ["https://x.example.invalid/b"] }, { now: T })).request_id;
  await stewardAction(db, rq2, { state: "accepted", actor: "steward:s1", reason: "applied-as-requested",
    apply: { op: "correct", reason: "corrections #158", args: { subjectId: B, nameKind: "ticker", value: "ABD" }, prov: prov(T + 2 * H, "corr") } }, { now: T + 2 * H });
  // The model registry as #176 registers it: the models already in use.
  await registerLegacyModels(db, iso(T - 30 * DAY));
  return { db, ranked, withheld, E, B, X, tomb: LC["03-redenomination"].ids.A, deployed: LC["02-contract-migration"].ids.A };
}

// Requests: every V1_ROUTES row at least once, plus the states Session 06 must render.
function requests(w) {
  const g = (name, url) => ({ name, method: "GET", url });
  return [
    g("directory-list", "/api/v1/assets?limit=3"),
    g("asset-detail", `/api/v1/assets/${w.ranked}`),
    g("asset-detail-tombstone", `/api/v1/assets/${w.tomb}`),
    g("asset-detail-corrected", `/api/v1/assets/${w.B}`),
    g("asset-detail-unknown", "/api/v1/assets/ast_00000000000000000000000000"),
    { ...g("asset-detail-licence-withheld", `/api/v1/assets/${w.deployed}`), withheldFields: ["deployments.decimals", "display_name"] },
    g("asset-detail-excluded", `/api/v1/assets/${w.X}`),
    { ...g("asset-detail-unavailable", `/api/v1/assets/${w.ranked}`), broken: true },
    g("resolve", "/api/v1/resolve?ticker=PL0"),
    g("excluded", "/api/v1/excluded"),
    g("entity", `/api/v1/entities/${w.E}`),
    g("registry-changes", "/api/v1/registry/changes?limit=3"),
    g("corrections-log", "/api/v1/corrections"),
    g("asset-corrections", `/api/v1/assets/${w.ranked}/corrections`),
    g("rankings", "/api/v1/rankings/fungible"),
    g("rankings-snapshots", "/api/v1/rankings/fungible/snapshots"),
    g("capitalization", `/api/v1/assets/${w.ranked}/capitalization`),
    g("capitalization-withheld", `/api/v1/assets/${w.withheld}/capitalization`),
    { ...g("capitalization-price-licence-withheld", `/api/v1/assets/${w.ranked}/capitalization`), withheldFields: ["price"] },
    { ...g("capitalization-unavailable", `/api/v1/assets/${w.ranked}/capitalization`), broken: true },
    g("capitalization-history", `/api/v1/assets/${w.ranked}/capitalization/history`),
    g("coverage", "/api/v1/coverage?cohort=fungible"),
    // #222: this world publishes no risk snapshot, so the evidence read is the typed not-found with the resolver hint.
    g("asset-evidence-unknown", `/api/v1/assets/${w.ranked}/evidence`),
    // #219: no class is recorded in this world, so there is no peer group and nothing is comparable.
    g("asset-peers", `/api/v1/assets/${w.ranked}/peers`),
    { ...g("asset-peers-unavailable", `/api/v1/assets/${w.ranked}/peers`), broken: true },
    g("compare", `/api/v1/compare?ids=${w.ranked},${w.withheld},${w.tomb}`),
    { ...g("compare-unavailable", `/api/v1/compare?ids=${w.ranked},${w.withheld}`), broken: true },
    // #217: no risk snapshot in this world, so there is no rating yet.
    g("ratings-none-yet", "/api/v1/ratings"),
    { ...g("ratings-unavailable", "/api/v1/ratings"), broken: true },
    // #218: registry events and an accepted correction; this world publishes no risk snapshot.
    g("asset-timeline", `/api/v1/assets/${w.B}/timeline`),
    g("asset-timeline-tombstoned", `/api/v1/assets/${w.tomb}/timeline`),
    { ...g("asset-timeline-unavailable", `/api/v1/assets/${w.ranked}/timeline`), broken: true },
    // #220: this world holds legacy models only, put into use without a change note.
    g("methodology-changes", "/api/v1/methodology/changes"),
    g("methodology-changes-empty", "/api/v1/methodology/changes?type=policy"),
    { ...g("methodology-changes-unavailable", "/api/v1/methodology/changes"), broken: true },
    { ...g("asset-evidence-unavailable", `/api/v1/assets/${w.ranked}/evidence`), broken: true },
    g("unknown-route", "/api/v1/nothing"),
    // Model registry reads (#176, #185).
    g("models", "/api/v1/models"),
    g("model", "/api/v1/models/wallet-credit@2026.11"),
    g("model-unknown", "/api/v1/models/wallet-credit@0.0.0"),
    g("model-transitions", "/api/v1/models/wallet-credit@2026.11/transitions"),
    g("model-changelog", "/api/v1/models/changelog?family=wallet-credit"),
    { ...g("models-unavailable", "/api/v1/models"), broken: true },
    // Model history, coverage history and revisions (#252). No risk snapshot
    // exists here; populated bodies are checked in test/model-history.mjs.
    g("model-history", "/api/v1/models/history?family=wallet-credit"),
    g("coverage-history-none", "/api/v1/coverage/history?cohort=fungible"),
    g("revisions-none", "/api/v1/revisions?cohort=fungible"),
    { ...g("revisions-unavailable", "/api/v1/revisions?cohort=fungible"), broken: true },
    // Snapshot reads (#179): routed, own body shape (not the envelope) until
    // S03 rules. No risk snapshot exists in this world, so these pin the
    // empty and unknown answers; populated bodies are pinned by test/snapshot.mjs.
    g("snapshot-latest-none-yet", "/api/v1/snapshots/latest?cohort=fungible"),
    g("snapshot-unknown", `/api/v1/snapshots/${"0".repeat(64)}`),
    g("snapshot-invalid-id", "/api/v1/snapshots/not-an-id"),
    g("snapshot-item-unknown", `/api/v1/snapshots/${"0".repeat(64)}/items/asset/${w.ranked}`),
    g("snapshot-reconstruct-unknown", `/api/v1/snapshots/${"0".repeat(64)}/items/asset/${w.ranked}/reconstruct`),
    { name: "correction-intake", method: "POST", url: "/api/v1/corrections",
      body: JSON.stringify({ subject_id: w.ranked, field: "ticker", claimed_value: "PLX", evidence_links: ["https://x.example.invalid/c"] }) },
  ];
}


// Key shape: type tree; arrays merge their elements' shapes.
function shape(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return [v.reduce((acc, x) => merge(acc, shape(x)), undefined) ?? "empty"];
  if (typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])]));
  return typeof v;
}
function merge(a, b) {
  if (a === undefined) return b;
  if (JSON.stringify(a) === JSON.stringify(b)) return a;
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const out = {};
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) out[k] = k in a && k in b ? merge(a[k], b[k]) : (a[k] ?? b[k]);
    return out;
  }
  const alts = new Set([a, b].flatMap((x) => (typeof x === "string" && x.includes("|") ? x.split("|") : [JSON.stringify(x)])));
  return [...alts].sort().join("|");
}

// Storage that cannot be read: every read must be a typed 503, never empty.
const BROKEN = { prepare() { throw new Error("D1 unavailable (fixture)"); }, batch() { throw new Error("D1 unavailable (fixture)"); } };

async function capture() {
  try { return await captureSeeded(); } finally { delete crypto.randomUUID; delete crypto.getRandomValues; }
}
async function captureSeeded() {
  const w = await world();
  const out = {};
  for (const r of requests(w)) {
    let routed = null;
    const res = await handleV1(new Request("https://defiscoring.test" + r.url, { method: r.method, body: r.body }),
      { HEALTH_DB: r.broken ? BROKEN : w.db, DEFI_CACHE: { get: async () => null, put: async () => {} } },
      { now: () => NOW, rateLimit: async () => null, onRoute: (n) => { routed = n; }, ...(r.withheldFields ? { withheldFields: r.withheldFields } : {}) });
    const text = await res.text();
    out[r.name] = ({
      request: { method: r.method, url: r.url, ...(r.withheldFields ? { withheld_fields: r.withheldFields } : {}), ...(r.broken ? { storage: "unavailable" } : {}) },
      handler: routed,
      status: res.status,
      headers: Object.fromEntries(["content-type", "cache-control", "etag"].filter((h) => res.headers.get(h) != null).map((h) => [h, res.headers.get(h)])),
      body: JSON.parse(text),
    });
    out[r.name].__raw = text;
  }
  return out;
}

async function checkFrontDoor() {
  const realNow = Date.now;
  try {
    Date.now = () => NOW;
    const w = await world();
    const assets = { async fetch() { return new Response("ASSETS_MARKER", { headers: { "content-type": "text/html" } }); } };
    const env = { HEALTH_DB: w.db, ASSETS: assets, DEFI_CACHE: { get: async () => null, put: async () => {} } };
    const throughPages = (request, workerEnv) => pages.fetch(request, {
      ASSETS: assets,
      ...(workerEnv ? { API: { fetch: (req) => worker.fetch(req, workerEnv) } } : {}),
    });

    for (const r of requests(w).filter((r) => r.method === "GET" && !r.withheldFields && !r.broken)) {
      const request = () => new Request("https://defiscoring.test" + r.url);
      const direct = await handleV1(request(), env, { now: () => NOW });
      const primary = await worker.fetch(request(), env);
      const bound = await throughPages(request(), env);
      const unbound = await throughPages(request());
      const expected = await direct.text();
      const primaryBody = await primary.text();
      const boundBody = await bound.text();
      check(`front door: ${r.name} matches the v1 dispatcher and both bindings return JSON`,
        [primary, bound].every((res) => res.status === direct.status &&
          res.headers.get("content-type") === direct.headers.get("content-type")) &&
        primaryBody === expected && boundBody === expected, [primary.status, bound.status, primaryBody, boundBody]);
      check(`front door: ${r.name} is isolated on unbound Pages`,
        unbound.status === 503 && unbound.headers.get("content-type") === "application/json" &&
        (await unbound.json()).error === "api_not_bound");
    }

    const submit = async (fetch) => {
      // Use separate worlds so the same submission is a fresh write on both paths.
      const state = await world();
      const intake = requests(state).find((r) => r.name === "correction-intake");
      const req = new Request("https://defiscoring.test" + intake.url, {
        method: intake.method, body: intake.body, headers: { "content-type": "application/json" },
      });
      return fetch(req, { ...env, HEALTH_DB: state.db });
    };
    const postWorker = await submit((req, workerEnv) => worker.fetch(req, workerEnv));
    const postPages = await submit(throughPages);
    const postBodies = await Promise.all([postWorker.text(), postPages.text()]);
    const postFixture = JSON.parse(fs.readFileSync(path.join(OUT, "correction-intake.json"), "utf8"));
    check("front door: configured corrections intake returns the documented JSON receipt on both paths",
      [postWorker, postPages].every((res) => res.status === postFixture.status &&
        res.headers.get("content-type") === postFixture.headers["content-type"]) &&
      postBodies[0] === postBodies[1] && JSON.stringify(JSON.parse(postBodies[0])) === JSON.stringify(postFixture.body),
      [postWorker.status, postPages.status, postBodies]);

    const disabledEnv = { ...env, V1_API_ENABLED: "false" };
    for (const method of ["GET", "POST"]) {
      const req = () => new Request("https://defiscoring.test/api/v1/corrections", { method });
      const off = [await worker.fetch(req(), disabledEnv), await throughPages(req(), disabledEnv)];
      const bodies = await Promise.all(off.map((res) => res.text()));
      check(`front door: disabled ${method} corrections return the same typed 404`,
        off.every((res) => res.status === 404 && res.headers.get("content-type").startsWith("application/json")) &&
        bodies[0] === bodies[1] && JSON.parse(bodies[0]).data.error.code === "not_found", bodies);
    }
    for (const workerEnv of [{ ASSETS: assets }, { ASSETS: assets, HEALTH_DB: w.db }]) {
      const req = () => new Request("https://defiscoring.test/api/v1/corrections", { method: "POST" });
      for (const res of [await worker.fetch(req(), workerEnv), await throughPages(req(), workerEnv)]) {
        check("front door: corrections cannot be submitted without limiter KV",
          res.status === 503 && (await res.json()).data.error.code === "registry_unavailable");
      }
    }
  } finally {
    Date.now = realNow;
    delete crypto.randomUUID;
    delete crypto.getRandomValues;
  }
}

const a = await capture();
const b = await capture();
await checkFrontDoor();
const strip = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => { const { __raw, ...rest } = v; return [k, rest]; }));
const A = strip(a), Bb = strip(b);
check("two independent builds give byte-identical payloads", JSON.stringify(A) === JSON.stringify(Bb),
  Object.keys(A).filter((k) => JSON.stringify(A[k]) !== JSON.stringify(Bb[k])));

// Every route in V1_ROUTES has at least one pinned example.
const tpl = (u) => u.split("?")[0].replace(/\/models\/[^/]+@[^/]+/, "/models/{id}").replace(/\/snapshots\/[0-9a-f]{64}/, "/snapshots/{id}").replace(/\/items\/[^/]+\/[^/]+/, "/items/{subject_type}/{subject_id}").replace(/\/(ast|ent)_[^/]+/g, "/$1").replace(/rankings\/fungible/, "rankings/{cohort}");
const covered = new Set(Object.values(A).map((p) => `${p.request.method} ${tpl(p.request.url).replace(/\/ast\b/, "/{id}").replace(/\/ent\b/, "/{id}")}`));
const missing = V1_ROUTES.filter((r) => !covered.has(`${r.method} ${r.path}`)).map((r) => `${r.method} ${r.path}`);
check("every V1_ROUTES row has a pinned example", missing.length === 0, missing);

// Privacy: what the reporter sent privately never appears.
check("no pinned payload carries reporter contact or note", Object.values(a).every((p) => !p.__raw.includes("private@example.invalid") && !p.__raw.includes("private note")));
// Every successful body carries the envelope keys the adapter reads.
// Snapshot reads (handleSnapshots, #179) keep their own shape until S03 rules
// on the envelope; they are held to that shape instead (JSON, a string
// `status` or `error`, never a 200 here) and to nothing looser.
const ENVELOPE = ["data", "status"];
const OWN_SHAPE = new Set(["handleSnapshots"]);
const enveloped = Object.entries(A).filter(([, p]) => !OWN_SHAPE.has(p.handler));
const own = Object.entries(A).filter(([, p]) => OWN_SHAPE.has(p.handler));
check("every payload is the typed envelope (data, status)", enveloped.every(([, p]) => ENVELOPE.every((k) => k in p.body)),
  enveloped.filter(([, p]) => !ENVELOPE.every((k) => k in p.body)).map(([k]) => k));
check("every error is typed (data.error.code)", enveloped.filter(([, p]) => p.status >= 400).every(([, p]) => typeof p.body.data?.error?.code === "string"));
check(`snapshot reads (${own.length}) are the handler's own shape: JSON with a string status or error, no envelope`,
  own.length === 5 && own.every(([, p]) => /application\/json/.test(p.headers["content-type"]) && (typeof p.body.status === "string" || typeof p.body.error === "string") && !("data" in p.body)),
  own.map(([k, p]) => [k, p.status, p.headers, p.body]));

if (UPDATE) {
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of fs.readdirSync(OUT)) if (f.endsWith(".json")) fs.unlinkSync(path.join(OUT, f));
  for (const [name, p] of Object.entries(A)) fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify({ ...p, shape: shape(p.body) }, null, 2) + "\n");
  console.log(`wrote ${Object.keys(A).length} files to ${path.relative(root, OUT)}`);
}
const pinned = fs.existsSync(OUT) ? Object.fromEntries(fs.readdirSync(OUT).filter((f) => f.endsWith(".json")).map((f) => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(OUT, f), "utf8"))])) : {};
check("pinned set = generated set", JSON.stringify(Object.keys(pinned).sort()) === JSON.stringify(Object.keys(A).sort()),
  { pinned: Object.keys(pinned).sort(), generated: Object.keys(A).sort() });
for (const [name, p] of Object.entries(A)) {
  const pin = pinned[name];
  if (!pin) continue;
  check(`${name}: key shape unchanged`, JSON.stringify(pin.shape) === JSON.stringify(shape(p.body)), { pinned: pin.shape, now: shape(p.body) });
  const { shape: _s, ...pinBody } = pin;
  check(`${name}: payload equals the pinned example`, JSON.stringify(pinBody) === JSON.stringify(p));
}

// ---- #166: the payload schemas. Each pinned body's data is validated against
// its $def in docs/data-contracts/schemas/read-api-v1.schema.json, the
// schema's enums are compared with the code's constants, and a mutated copy
// of each kind must be refused, so the schema cannot drift from the handlers
// or quietly accept anything.
{
  const SCHEMA = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/schemas/read-api-v1.schema.json"), "utf8"));
  const v = makeValidator(SCHEMA);
  const D = SCHEMA.$defs;
  // Which pinned payload carries which $def, and where.
  const rowsOf = (name, pick) => (A[name] ? [].concat(pick(A[name].body.data)) : []);
  const KINDS = {
    rankingRow: ["rankings"].flatMap((n) => rowsOf(n, (d) => d)),
    capitalizationDetail: ["capitalization", "capitalization-withheld", "capitalization-price-licence-withheld"].flatMap((n) => rowsOf(n, (d) => d)),
    historyPoint: ["capitalization-history"].flatMap((n) => rowsOf(n, (d) => d)),
    excludedEntry: rowsOf("excluded", (d) => d),
    registryChange: rowsOf("registry-changes", (d) => d),
    correctionEntry: [...rowsOf("corrections-log", (d) => d), ...rowsOf("asset-corrections", (d) => d.entries)],
  };
  // #157: directory items (list and detail). Every field the schema lets be
  // null must, when null, carry a null_reasons entry. The nullable set is read
  // from the schema, so a field added later is covered without editing this.
  KINDS.directoryItem = [...rowsOf("directory-list", (d) => d),
    ...["asset-detail", "asset-detail-excluded", "asset-detail-licence-withheld", "asset-detail-corrected"].flatMap((n) => rowsOf(n, (d) => d))];
  {
    const props = D.directoryItem.properties;
    const nullable = Object.keys(props).filter((k) => [].concat(props[k].type ?? []).includes("null"));
    const missingReasons = (items) => {
      const out = [];
      for (const it of items) {
        for (const k of nullable) if (it[k] === null && !it.null_reasons?.[k]) out.push(`${it.id}.${k}`);
        // Detail-only fields outside the schema's property list follow the same rule.
        for (const k of ["legal_name", "issuer"]) if (k in it && it[k] === null && !it.null_reasons?.[k]) out.push(`${it.id}.${k}`);
        for (const d of it.deployments || []) if (d.decimals === null && !it.null_reasons?.["deployments.decimals"]) out.push(`${it.id}.deployments.decimals`);
      }
      return out;
    };
    const missing = missingReasons(KINDS.directoryItem);
    const stripped = JSON.parse(JSON.stringify(KINDS.directoryItem.find((it) => it.class === null)));
    delete stripped.null_reasons.class;
    check("null reasons (#157): a null without its reason is caught (mutation: class reason removed)",
      JSON.stringify(missingReasons([stripped])) === JSON.stringify([`${stripped.id}.class`]), missingReasons([stripped]));
    check(`null reasons (#157): every null in a directory item carries a reason (nullable per schema: ${nullable.join(", ")})`,
      nullable.length > 0 && missing.length === 0, missing.slice(0, 5));
    check("null reasons (#157): lifecycle is never null; the schema requires one of the registry statuses",
      !nullable.includes("lifecycle") && D.directoryItem.required.includes("lifecycle") &&
      JSON.stringify(props.lifecycle.enum) === JSON.stringify(["candidate", "active", "delisted", "migrated", "redenominated", "merged", "retired"]));
    const migration = fs.readFileSync(path.join(root, "migrations/0018_registry.sql"), "utf8");
    const dbEnum = /status\s+TEXT\s+NOT NULL DEFAULT 'candidate'\s+CHECK \(status IN \(([^)]*)\)\)/.exec(migration);
    check("null reasons (#157): the lifecycle enum equals registry_assets.status in migration 0018",
      dbEnum && JSON.stringify(dbEnum[1].split(",").map((x) => x.trim().replace(/'/g, ""))) === JSON.stringify(props.lifecycle.enum), dbEnum && dbEnum[1]);
  }
  for (const [def, items] of Object.entries(KINDS)) {
    check(`schema (#166): $defs.${def} exists and the pinned payloads give it at least one example`, !!D[def] && items.length > 0, { def, n: items.length });
    const bad = items.map((x, i) => [i, v(def, x)]).filter(([, e]) => e.length);
    check(`schema (#166): every pinned ${def} validates (${items.length})`, bad.length === 0, bad.slice(0, 3));
  }
  // #156: a correction states its subject in the contract shape, next to the flat fields it already had.
  check("subject (#156): every correction's subject repeats its flat subject_type and subject_id",
    KINDS.correctionEntry.every((e) => e.subject?.subject_type === e.subject_type && e.subject?.subject_id === e.subject_id), KINDS.correctionEntry.map((e) => e.subject));
  const perAsset = A["asset-corrections"].body.data;
  check("subject (#156): one asset's log states the asset it is about, beside the flat subject_id",
    v("subject", perAsset.subject).length === 0 && perAsset.subject.subject_type === "asset" && perAsset.subject.subject_id === perAsset.subject_id, perAsset.subject);
  // Mutations: each must be refused.
  const mut = (x, f) => { const y = JSON.parse(JSON.stringify(x)); f(y); return y; };
  const M = [
    ["rankingRow", KINDS.rankingRow[0], (y) => { y.rank = "1"; }, "rank as a string"],
    ["rankingRow", KINDS.rankingRow[0], (y) => { y.rank_status = "hidden"; }, "unknown rank_status"],
    ["rankingRow", KINDS.rankingRow[0], (y) => { y.circulating_market_cap.value = 10500000; }, "cap value as a number, not an exact decimal string"],
    ["rankingRow", KINDS.rankingRow[0], (y) => { y.fully_diluted_valuation = { value: "1" }; }, "an FDV inside a ranking row"],
    ["capitalizationDetail", KINDS.capitalizationDetail[0], (y) => { delete y.null_reasons; }, "missing null_reasons"],
    ["capitalizationDetail", KINDS.capitalizationDetail[0], (y) => { y.circulating_market_cap.cap_status = "estimated"; }, "unknown cap_status"],
    ["capitalizationDetail", KINDS.capitalizationDetail[0], (y) => { y.protocol_tvl = { value: "5" }; }, "a TVL value where only null is published"],
    ["historyPoint", KINDS.historyPoint[0], (y) => { y.revision = "1"; }, "revision as a string"],
    ["directoryItem", KINDS.directoryItem[0], (y) => { y.lifecycle = null; }, "a null lifecycle"],
    ["directoryItem", KINDS.directoryItem[0], (y) => { delete y.lifecycle; }, "a missing lifecycle"],
    ["directoryItem", KINDS.directoryItem[0], (y) => { y.lifecycle = "hidden"; }, "an unknown lifecycle"],
    ["excludedEntry", KINDS.excludedEntry[0], (y) => { y.reasons = ["because"]; }, "a reason code the policy does not have"],
    ["excludedEntry", KINDS.excludedEntry[0], (y) => { y.status = "included"; }, "an included subject"],
    ["excludedEntry", KINDS.excludedEntry[0], (y) => { y.decided_at = null; }, "a decision without a date"],
    ["registryChange", KINDS.registryChange[0], (y) => { delete y.subject; }, "a missing subject"],
    ["registryChange", KINDS.registryChange[0], (y) => { y.recorded_by = "steward:x"; }, "who recorded it"],
    ["correctionEntry", KINDS.correctionEntry[0], (y) => { y.reporter_contact = "x@example.invalid"; }, "reporter contact published"],
    ["correctionEntry", KINDS.correctionEntry[0], (y) => { y.state = "approved"; }, "unknown state"],
    ["correctionEntry", KINDS.correctionEntry[0], (y) => { delete y.subject; }, "a missing subject"],
    ["correctionEntry", KINDS.correctionEntry[0], (y) => { y.subject = { type: y.subject_type, id: y.subject_id }; }, "a { type, id } subject"],
  ];
  for (const [def, base, f, label] of M) check(`schema (#166): ${def} refuses ${label}`, !!base && v(def, mut(base, f)).length > 0);
  // #172: the nft cohort uses indicative_value and never circulating_market_cap.
  const NFT_LABEL = "Indicative (floor × eligible supply), not market cap";
  const indicativeOf = (cap, { capStatus = true } = {}) => {
    const y = { value: cap.value, unit: cap.unit, reason: cap.reason, measure: "indicative", label: NFT_LABEL };
    if (capStatus) y.cap_status = cap.cap_status ?? null;
    return y;
  };
  const nftRow = mut(KINDS.rankingRow[0], (y) => { y.indicative_value = indicativeOf(y.circulating_market_cap); delete y.circulating_market_cap; });
  check("schema (#172): an nft ranking row validates under indicative_value", v("rankingRow", nftRow).length === 0, v("rankingRow", nftRow));
  check("schema (#172): a ranking row with both measure keys is refused",
    v("rankingRow", { ...KINDS.rankingRow[0], indicative_value: indicativeOf(KINDS.rankingRow[0].circulating_market_cap) }).length > 0);
  check("schema (#172): a ranking row with neither measure key is refused",
    v("rankingRow", mut(KINDS.rankingRow[0], (y) => { delete y.circulating_market_cap; })).length > 0);
  const nftPoint = mut(KINDS.historyPoint[0], (y) => { y.indicative_value = indicativeOf(y.circulating_market_cap, { capStatus: false }); delete y.circulating_market_cap; });
  check("schema (#172): an nft history point validates without cap_status", v("historyPoint", nftPoint).length === 0, v("historyPoint", nftPoint));
  const nftDetail = mut(KINDS.capitalizationDetail[0], (y) => { y.indicative_value = indicativeOf(y.circulating_market_cap); delete y.circulating_market_cap; });
  check("schema (#172): an nft capitalization detail validates under indicative_value", v("capitalizationDetail", nftDetail).length === 0, v("capitalizationDetail", nftDetail));
  // Enums agree with the code.
  const en = (def, prop) => (D[def]?.properties?.[prop]?.enum || D[def]?.enum || []).filter((x) => x !== null).slice().sort();
  const same = (a, b) => JSON.stringify(a) === JSON.stringify([...b].sort());
  check("schema (#166): rankStatus = ROW_STATUS plus not-catalogued", same(en("rankStatus"), [...Object.values(ROW_STATUS), "not-catalogued"]), en("rankStatus"));
  check("schema (#166): capValue.cap_status = CAP_STATUS", same(en("capValue", "cap_status"), Object.values(CAP_STATUS)), en("capValue", "cap_status"));
  check("schema (#157): excludedEntry reasons = the inclusion policy's, status = the decisions the queue lists",
    JSON.stringify(D.excludedEntry.properties.reasons.items.enum.slice().sort()) === JSON.stringify(Object.values(INCLUSION_REASONS).sort()) && same(en("excludedEntry", "status"), ["excluded", "unranked"]));
  check("subject (#156): every registry change names the subject its flat subject_id names", KINDS.registryChange.length > 0
    && KINDS.registryChange.every((e) => e.subject.subject_id === e.subject_id && e.subject.subject_type === "asset"));
  check("schema (#166): correctionEntry state, field, reporter_kind and reason_category = corrections.js",
    same(en("correctionEntry", "state"), STATES) && same(en("correctionEntry", "field"), FIELDS) &&
    same(en("correctionEntry", "reporter_kind"), REPORTER_KINDS) && same(en("correctionEntry", "reason_category"), REASON_CATEGORIES));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} v1-payloads checks passed`);
process.exit(failed.length ? 1 : 0);
